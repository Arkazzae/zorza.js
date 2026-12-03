import { judgeRenderFrame, type RenderFrameJudgement, type RenderPictures } from './look-parity.ts';
import { pictureStats, type Picture } from './metrics.ts';
import { postEffects, postProbePixels, POST_FOCUS } from '../shared/post-scene.ts';

type Point = { x: number; y: number };
interface BloomProfile { total: number; rings: number[][] }
interface BloomDistance { overallPercent: number; worstRingPercent: number }
export interface ReportedBloomDistance { overallPercent: number | null; worstRingPercent: number | null }
export interface PostMeasurements {
  bloom?: ReportedBloomDistance & { references: ReportedBloomDistance };
  dof?: { nearPx: number[]; farPx: number[]; focus: RenderFrameJudgement['distances'] };
}
export interface PostFrameJudgement extends RenderFrameJudgement {
  post?: PostMeasurements;
}

export const POST_BLOOM_RINGS = [14, 22, 32, 44, 58] as const;
const BLOOM_TOTAL_LIMIT = 5, BLOOM_RING_LIMIT = 10, EDGE_LIMIT = 1;
const yAt = (rgb: Uint8Array, i: number): number =>
  0.2126 * rgb[i] + 0.7152 * rgb[i + 1] + 0.0722 * rgb[i + 2];

export function postControlScenes(scene: string): { off: string; bloom: string | null; dof: string | null } | null {
  const [name, query] = scene.split(':');
  if (name !== 'post') return null;
  const params = new URLSearchParams(query);
  const { bloom, dof } = postEffects(params);
  if (!bloom && !dof) return null;
  const variant = (useBloom: boolean, useDof: boolean): string => {
    const flags = new URLSearchParams(params);
    flags.set('bloom', useBloom ? '1' : '0');
    flags.set('dof', useDof ? '1' : '0');
    flags.sort();
    return `post:${flags}`;
  };
  return {
    off: variant(false, false),
    bloom: bloom ? dof ? variant(true, false) : scene : null,
    dof: dof ? bloom ? variant(false, true) : scene : null,
  };
}

/** Positive display-luma gain over the effect-off image, at the whole frame and on each probe's annuli. */
export function measureBloom(
  on: Picture, off: Picture, probes: readonly Point[], radii: readonly number[] = POST_BLOOM_RINGS,
): BloomProfile {
  const width = on.width, height = on.height, scale = height / 1080;
  const gain = (pixel: number): number => Math.max(0, yAt(on.rgb, pixel * 3) - yAt(off.rgb, pixel * 3));
  let total = 0;
  for (let i = 0; i < width * height; i++) total += gain(i);
  const limit = radii.at(-1)! * scale;
  const rings = probes.map(p => {
    const sums = new Float64Array(radii.length - 1), counts = new Uint32Array(sums.length);
    for (let y = Math.max(0, Math.floor(p.y - limit)); y < Math.min(height, Math.ceil(p.y + limit)); y++) {
      for (let x = Math.max(0, Math.floor(p.x - limit)); x < Math.min(width, Math.ceil(p.x + limit)); x++) {
        const radius = Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) / scale;
        const bin = radii.findIndex(edge => radius < edge) - 1;
        if (bin >= 0) { sums[bin] += gain(y * width + x); counts[bin]++; }
      }
    }
    return Array.from(sums, (sum, i) => counts[i] ? sum / counts[i] : 0);
  });
  return { total, rings };
}

/** Width of the deliberate rising edge. Average the middle scanlines and interpolate the 10% and 90% crossings. */
export function stepBlurWidth(picture: Picture, edge: Point): number | null {
  const { width, height, rgb } = picture;
  const scale = height / 1080;
  const half = Math.max(8, Math.round(32 * scale));
  const centerX = Math.floor(edge.x), centerY = Math.floor(edge.y);
  const dy = Math.max(1, Math.round(8 * scale));
  const left = centerX - half, right = centerX + half;
  if (left < 0 || right >= width || centerY - dy < 0 || centerY + dy >= height) return null;
  const row: number[] = [];
  for (let x = left; x <= right; x++) {
    let luma = 0;
    for (let y = centerY - dy; y <= centerY + dy; y++) luma += yAt(rgb, (y * width + x) * 3);
    row.push(luma / (2 * dy + 1));
  }
  const cap = Math.max(2, Math.round(6 * scale));
  const average = (a: number[]): number => a.reduce((sum, n) => sum + n, 0) / a.length;
  const dark = average(row.slice(0, cap)), contrast = average(row.slice(-cap)) - dark;
  if (contrast < 16) return null;
  function cross(fraction: number): number | null {
    const threshold = dark + contrast * fraction;
    for (let i = cap; i < row.length - cap; i++) {
      if (row[i - 1] < threshold && row[i] >= threshold) return i - 1 + (threshold - row[i - 1]) / (row[i] - row[i - 1]);
    }
    return null;
  }
  const lo = cross(0.1), hi = cross(0.9);
  return lo !== null && hi !== null && hi >= lo ? hi - lo : null;
}

function cropFocus(picture: Picture, edge: Point): Picture {
  const half = Math.max(2, Math.round(30 * picture.height / 1080));
  const x = Math.floor(edge.x) - half, y = Math.floor(edge.y) - half, side = half * 2;
  const rgb = new Uint8Array(side * side * 3);
  for (let row = 0; row < side; row++) {
    const start = ((y + row) * picture.width + x) * 3;
    rgb.set(picture.rgb.subarray(start, start + side * 3), row * side * 3);
  }
  return { width: side, height: side, rgb };
}

function complete(pictures: RenderPictures): pictures is readonly [Picture, Picture, Picture] {
  return pictures.every(picture => picture !== null && pictureStats(picture).litFraction >= 0.002);
}

function bloomDistance(a: BloomProfile, b: BloomProfile, symmetric = false): BloomDistance {
  const percentApart = (value: number, reference: number): number => {
    if (value === reference) return 0;
    const base = symmetric ? Math.min(value, reference) : reference;
    return Math.abs(value - reference) * 100 / base;
  };
  return {
    overallPercent: percentApart(a.total, b.total),
    worstRingPercent: Math.max(...a.rings.flatMap((row, i) => row.map((light, j) => percentApart(light, b.rings[i][j])))),
  };
}

function reportBloomDistance(distance: BloomDistance): ReportedBloomDistance {
  const { overallPercent, worstRingPercent } = distance;
  return {
    overallPercent: Number.isFinite(overallPercent) ? overallPercent : null,
    worstRingPercent: Number.isFinite(worstRingPercent) ? worstRingPercent : null,
  };
}

export function formatBloomPercent(value: number | null): string {
  return value === null ? 'unbounded (zero gain)' : `${value.toFixed(2)}%`;
}

export function judgePostFrame(
  on: RenderPictures, off: RenderPictures, bloomOnly: RenderPictures | null, dofOnly: RenderPictures | null, frame: number,
): PostFrameJudgement {
  const base = judgeRenderFrame(...off);
  if (base.verdict !== 'agrees') return { ...base, note: `effects-off control: ${base.note || base.verdict}` };
  const bloom = bloomOnly && complete(bloomOnly) ? bloomOnly : null;
  const dof = dofOnly && complete(dofOnly) ? dofOnly : null;
  if (!complete(on) || !complete(off) || (bloomOnly && !bloom) || (dofOnly && !dof)) {
    return { ...base, verdict: 'no picture', note: 'a post variant is blank or missing' };
  }
  const sizes = [...on, ...off, ...(bloom ?? []), ...(dof ?? [])];
  if (sizes.some(p => p.width !== off[0].width || p.height !== off[0].height)) {
    return { ...base, verdict: 'no picture', note: 'the post variants have different dimensions' };
  }
  const { emitters, edges } = postProbePixels(frame, off[0].width, off[0].height);
  const post: PostMeasurements = {};
  const failures: { verdict: RenderFrameJudgement['verdict']; note: string }[] = [];
  if (bloom && dof) {
    const sameRgb = (first: Picture, second: Picture): boolean => first.rgb.every((value, i) => value === second.rgb[i]);
    on.forEach((image, i) => {
      if (sameRgb(image, bloom[i]) || sameRgb(image, dof[i])) failures.push({
        verdict: i === 0 ? 'differs' : 'reference disagreement',
        note: `combined post frame for ${['candidate', 'three.js', 'Babylon.js'][i]} matches a single-effect control`,
      });
    });
  }
  if (bloom) {
    const [candidate, three, babylon] = bloom.map((image, i) => measureBloom(image, off[i], emitters));
    const refs = bloomDistance(three, babylon, true);
    const pairs = [bloomDistance(candidate, three), bloomDistance(candidate, babylon)];
    const worst = {
      overallPercent: Math.max(...pairs.map(pair => pair.overallPercent)),
      worstRingPercent: Math.max(...pairs.map(pair => pair.worstRingPercent)),
    };
    post.bloom = { ...reportBloomDistance(worst), references: reportBloomDistance(refs) };
    const within = (pair: BloomDistance): boolean =>
      pair.overallPercent <= BLOOM_TOTAL_LIMIT && pair.worstRingPercent <= BLOOM_RING_LIMIT;
    const visible = (profile: BloomProfile): boolean => profile.total > 0 && profile.rings.every(row => row.some(light => light > 0));
    const distanceNote = ({ overallPercent, worstRingPercent }: ReportedBloomDistance): string =>
      `${formatBloomPercent(overallPercent)} overall and ${formatBloomPercent(worstRingPercent)} in the worst ring`;
    if (![three, babylon].every(visible) || !within(refs)) {
      failures.push({ verdict: 'reference disagreement', note: `bloom reference differences were ${distanceNote(post.bloom.references)}` });
    } else if (!visible(candidate) || !within(worst)) {
      failures.push({ verdict: 'differs', note: `bloom differences were ${distanceNote(post.bloom)}` });
    }
  }
  if (dof) {
    const focus = edges.find(edge => edge.distance === POST_FOCUS)!;
    const sharp = judgeRenderFrame(cropFocus(dof[0], focus), cropFocus(dof[1], focus), cropFocus(dof[2], focus));
    const [near, far] = edges.filter(edge => edge !== focus);
    const nearPx = dof.map(image => stepBlurWidth(image, near));
    const farPx = dof.map(image => stepBlurWidth(image, far));
    const nearOff = off.map(image => stepBlurWidth(image, near)), farOff = off.map(image => stepBlurWidth(image, far));
    if (nearPx.some(v => v === null) || farPx.some(v => v === null) || nearOff.some(v => v === null) || farOff.some(v => v === null)) {
      failures.push({ verdict: 'no picture', note: 'a depth-of-field test edge could not be measured' });
    } else {
      const nearWidths = nearPx as number[], farWidths = farPx as number[];
      post.dof = { nearPx: nearWidths, farPx: farWidths, focus: sharp.distances };
      const hasBlur = (i: number): boolean => nearWidths[i] - nearOff[i]! >= EDGE_LIMIT && farWidths[i] - farOff[i]! >= EDGE_LIMIT;
      const matches = (i: number, j: number): boolean =>
        Math.abs(nearWidths[i] - nearWidths[j]) <= EDGE_LIMIT && Math.abs(farWidths[i] - farWidths[j]) <= EDGE_LIMIT;
      if (sharp.verdict !== 'agrees') failures.push({ verdict: sharp.verdict, note: `in-focus crop: ${sharp.note || sharp.verdict}` });
      if (!hasBlur(1) || !hasBlur(2) || !matches(1, 2)) {
        failures.push({ verdict: 'reference disagreement', note: 'depth-of-field reference blur widths differ by more than 1 px or an edge stayed sharp' });
      } else if (!hasBlur(0) || !matches(0, 1) || !matches(0, 2)) {
        failures.push({ verdict: 'differs', note: 'depth-of-field blur differs by more than 1 px or an edge stayed sharp' });
      }
    }
  }
  const verdict = (['no picture', 'reference disagreement', 'differs'] as const).find(v => failures.some(f => f.verdict === v)) ?? 'agrees';
  return { ...base, verdict, note: failures.map(f => f.note).join('. ') || base.note, post };
}
