import {
  colorsOutsideSpread, judgeRenderFrame, LOOK_PARITY_TOLERANCE, SPREAD_LABEL, spreadNumbers,
  type RenderFrameJudgement, type RenderPictures, type SpreadColors, type SpreadMeasure,
} from './look-parity.ts';
import { comparePictures, LIT_LUMA, pictureStats, regionDistance, TILE, type Picture, type RegionDistance } from './metrics.ts';
import { within } from './verdict.ts';

const MASK_AGREEMENT = 0.98;
const SHADOW_RATIO = 0.5;
export const VISIBLE = 1, SHADOW = 2;

export interface ShadowComparison {
  agreement: number;
  pixels: number;
  shadowed: [number, number];
  outsideEdges: RegionDistance;
  edgeTiles: number;
}

export interface ShadowJudgement extends RenderFrameJudgement {
  control: RenderFrameJudgement;
  shadow?: { three: ShadowComparison; babylon: ShadowComparison; references: ShadowComparison };
}

function luminance(picture: Picture, offset: number): number {
  const rgb = picture.rgb;
  return rgb[offset] * 0.2126 + rgb[offset + 1] * 0.7152 + rgb[offset + 2] * 0.0722;
}

/** Per pixel: 0 unlit in the control, VISIBLE, or SHADOW (below half the control's luminance). */
export function shadowMask(on: Picture, off: Picture): Uint8Array {
  if (on.width !== off.width || on.height !== off.height) throw new Error('shadow and control image dimensions differ');
  const labels = new Uint8Array(on.width * on.height);
  for (let i = 0; i < labels.length; i++) {
    const base = luminance(off, i * 3);
    if (base > LIT_LUMA) labels[i] = luminance(on, i * 3) < SHADOW_RATIO * base ? SHADOW : VISIBLE;
  }
  return labels;
}

function edge(mask: Uint8Array, a: number, b: number): boolean {
  return mask[a] !== 0 && mask[b] !== 0 && mask[a] !== mask[b];
}

/** A comparison with the tiles its colour distance was read from: those that touch no mask edge. */
interface ShadowPair {
  comparison: ShadowComparison;
  colors: SpreadColors;
}

function compareShadowPair(a: Picture, b: Picture, aMask: Uint8Array, bMask: Uint8Array): ShadowPair {
  const difference = comparePictures(a, b);
  const { width, height, columns } = difference.tiles;
  const excluded = new Set<number>();
  const shadowed: [number, number] = [0, 0];
  let matches = 0, pixels = 0;
  for (let y = 0; y < height; y++) {
    const tileRow = Math.floor(y / TILE) * columns;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const am = aMask[i], bm = bMask[i];
      if (am !== 0 && bm !== 0) {
        pixels++;
        if (am === bm) matches++;
        if (am === SHADOW) shadowed[0]++;
        if (bm === SHADOW) shadowed[1]++;
      }
      const col = Math.floor(x / TILE);
      if (x + 1 < width && (edge(aMask, i, i + 1) || edge(bMask, i, i + 1))) {
        excluded.add(tileRow + col);
        excluded.add(tileRow + Math.floor((x + 1) / TILE));
      }
      if (y + 1 < height && (edge(aMask, i, i + width) || edge(bMask, i, i + width))) {
        excluded.add(tileRow + col);
        excluded.add(Math.floor((y + 1) / TILE) * columns + col);
      }
    }
  }
  const outside = (index: number): boolean => !excluded.has(index);
  const outsideEdges = regionDistance(difference, outside);
  return {
    comparison: { agreement: pixels ? matches / pixels : 0, pixels, shadowed, outsideEdges, edgeTiles: excluded.size },
    colors: { distance: outsideEdges, tiles: difference.tiles, judged: outside },
  };
}

/** Mask agreement over pixels lit in both controls, and the color distance outside tiles that touch a mask edge. */
export function compareShadowMasks(a: Picture, b: Picture, aMask: Uint8Array, bMask: Uint8Array): ShadowComparison {
  return compareShadowPair(a, b, aMask, bMask).comparison;
}

/** Both frames shadow something, and some of the picture lies outside the mask-edge tiles: there is something to compare. */
function shadowsDrawn(r: ShadowComparison): boolean {
  return r.shadowed.every(n => n > 0) && r.outsideEdges.covered > 0;
}

/** Both frames shadow something, and their colors outside the mask-edge tiles are within the render tolerance. */
export function withinShadowColors(r: ShadowComparison): boolean {
  return shadowsDrawn(r) && within(r.outsideEdges, LOOK_PARITY_TOLERANCE);
}

function withinShadowLimits(r: ShadowComparison): boolean {
  return r.agreement >= MASK_AGREEMENT && withinShadowColors(r);
}

const percent = (share: number): string => `${(100 * share).toFixed(2)}%`;

/**
 * Match the effects after the unshadowed scene has passed the ordinary color check. Where the references miss a
 * shadow limit against each other, the frame is judged by their spread (bench/render.md, Look parity): Zorza's mask
 * must agree with each reference's at least as well as theirs agree with each other, its colours outside the mask
 * edges may differ from each by what the references differ by (colorsOutsideSpread), and what the references meet
 * keeps its fixed limit. The control is never judged that way, and references of which one draws no shadow leave
 * the frame unjudged.
 */
export function judgeShadowFrame(on: RenderPictures, off: RenderPictures): ShadowJudgement {
  const control = judgeRenderFrame(...off);
  if (control.verdict !== 'agrees') return { ...control, note: `Unshadowed control failed. ${control.note}`, control };
  const [candidate, three, babylon] = on;
  const [aBase, bBase, cBase] = off;
  if (!candidate || !three || !babylon || !aBase || !bBase || !cBase) return { ...judgeRenderFrame(...on), control };
  if ([candidate, three, babylon].some(picture => pictureStats(picture).litFraction < 0.002)) {
    return { ...judgeRenderFrame(...on), control };
  }
  const a = shadowMask(candidate, aBase), b = shadowMask(three, bBase), c = shadowMask(babylon, cBase);
  const pairs = {
    three: compareShadowPair(candidate, three, a, b), babylon: compareShadowPair(candidate, babylon, a, c),
    references: compareShadowPair(three, babylon, b, c),
  };
  const shadow = { three: pairs.three.comparison, babylon: pairs.babylon.comparison, references: pairs.references.comparison };
  const distances = { three: shadow.three.outsideEdges, babylon: shadow.babylon.outsideEdges, references: shadow.references.outsideEdges };
  if (withinShadowLimits(shadow.references)) {
    if (!withinShadowLimits(shadow.three) || !withinShadowLimits(shadow.babylon)) return {
      verdict: 'differs', note: 'The candidate mask or colors exceed the shadow tolerance', distances, shadow, control,
    };
    return { verdict: 'agrees', note: 'The shadow masks and colors agree', distances, shadow, control };
  }
  if (!shadowsDrawn(shadow.references)) return {
    verdict: 'reference disagreement', note: 'A reference draws no shadow, or nothing lies outside the mask edges to compare', distances, shadow, control,
  };

  // The references drew shadows and miss a limit against each other: their spread judges what they miss.
  const references = shadow.references, t = LOOK_PARITY_TOLERANCE;
  const spread: SpreadMeasure[] = [];
  if (references.agreement < MASK_AGREEMENT) spread.push('mask');
  if (references.outsideEdges.mean > t.mean) spread.push('mean');
  if (references.outsideEdges.local > t.local) spread.push('local');
  const misses: string[] = [];
  for (const [name, pair] of [['three.js', pairs.three], ['Babylon.js', pairs.babylon]] as const) {
    const r = pair.comparison;
    if (!shadowsDrawn(r)) { misses.push(`against ${name} nothing is shadowed in one of the frames, or nothing lies outside the mask edges`); continue; }
    if (r.agreement < Math.min(MASK_AGREEMENT, references.agreement)) {
      misses.push(`the mask agrees with ${name}'s on ${percent(r.agreement)}, below ` +
        (references.agreement < MASK_AGREEMENT ? `the references' ${percent(references.agreement)}` : `the limit ${percent(MASK_AGREEMENT)}`));
    }
    misses.push(...colorsOutsideSpread(name, pair.colors, pairs.references.colors, t));
  }
  const numbers = `the masks agree on ${percent(references.agreement)} between three.js and Babylon.js, ` +
    `${percent(shadow.three.agreement)} between the candidate and three.js and ${percent(shadow.babylon.agreement)} between the candidate and Babylon.js; ` +
    `outside the mask edges ${spreadNumbers(distances)}`;
  return misses.length === 0
    ? { verdict: 'agrees', note: `${SPREAD_LABEL} (${spread.join(', ')}): ${numbers}`, distances, shadow, control, spread }
    : { verdict: 'differs', note: `outside the references' spread (${spread.join(', ')}): ${misses.join('; ')}; ${numbers}`, distances, shadow, control, spread };
}
