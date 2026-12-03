import { judgeRenderFrame, LOOK_PARITY_TOLERANCE, type RenderFrameJudgement, type RenderPictures } from './look-parity.ts';
import { comparePictures, LIT_LUMA, pictureStats, regionDistance, TILE, type Picture, type RegionDistance } from './metrics.ts';
import { within } from './verdict.ts';

const MASK_AGREEMENT = 0.98;
const SHADOW_RATIO = 0.5;
const VISIBLE = 1, SHADOW = 2;

interface ShadowComparison {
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

function mask(on: Picture, off: Picture): Uint8Array {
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

function compareMasks(a: Picture, b: Picture, aMask: Uint8Array, bMask: Uint8Array): ShadowComparison {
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
  return {
    agreement: pixels ? matches / pixels : 0, pixels, shadowed,
    outsideEdges: regionDistance(difference, index => !excluded.has(index)),
    edgeTiles: excluded.size,
  };
}

function withinShadowLimits(r: ShadowComparison): boolean {
  return r.shadowed.every(n => n > 0) && r.agreement >= MASK_AGREEMENT && r.outsideEdges.covered > 0
    && within(r.outsideEdges, LOOK_PARITY_TOLERANCE);
}

/** Match the effects after the unshadowed scene has passed the ordinary color check. */
export function judgeShadowFrame(on: RenderPictures, off: RenderPictures): ShadowJudgement {
  const control = judgeRenderFrame(...off);
  if (control.verdict !== 'agrees') return { ...control, note: `Unshadowed control failed. ${control.note}`, control };
  const [candidate, three, babylon] = on;
  const [aBase, bBase, cBase] = off;
  if (!candidate || !three || !babylon || !aBase || !bBase || !cBase) return { ...judgeRenderFrame(...on), control };
  if ([candidate, three, babylon].some(picture => pictureStats(picture).litFraction < 0.002)) {
    return { ...judgeRenderFrame(...on), control };
  }
  const a = mask(candidate, aBase), b = mask(three, bBase), c = mask(babylon, cBase);
  const shadow = {
    three: compareMasks(candidate, three, a, b), babylon: compareMasks(candidate, babylon, a, c),
    references: compareMasks(three, babylon, b, c),
  };
  const distances = { three: shadow.three.outsideEdges, babylon: shadow.babylon.outsideEdges, references: shadow.references.outsideEdges };
  if (!withinShadowLimits(shadow.references)) return {
    verdict: 'reference disagreement', note: 'The reference masks or colors exceed the shadow tolerance', distances, shadow, control,
  };
  if (!withinShadowLimits(shadow.three) || !withinShadowLimits(shadow.babylon)) return {
    verdict: 'differs', note: 'The candidate mask or colors exceed the shadow tolerance', distances, shadow, control,
  };
  return { verdict: 'agrees', note: 'The shadow masks and colors agree', distances, shadow, control };
}
