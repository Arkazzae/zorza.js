// S16 `sway` look parity (bench/render.md, "Portable hooks (S16 sway)"): whether the deformation moves the shadows the
// way the references move them. The shadow judge's per-pixel mask agreement (98%, shadows.ts) cannot qualify this
// scene: three.js and Babylon.js agree with each other on 92.7–96.7% of the thin cards' shadow pixels, and larger,
// solid cards still leave them at 95.8–97.6%. Each engine filters the cards' thin shadow edges its own way. What every
// engine must share is the change the deformation makes, so per engine
//
//   shadow(sway), shadow(hook=0)  the shadow judge's half-luminance masks, each against its own shadows=0 control;
//   change                        the pixels lit in both of that engine's controls whose shadow state differs
//                                 between the two.
//
// Two engines' changes agree when, over the pixels both engines compare,
//
//   tolerant Dice ≥ CHANGE_DICE_MIN  a change pixel of one engine counts as matched when the other engine changed a
//                                    pixel within CHANGE_TOLERANCE_PX in x and in y (a (2r + 1)² square, the Chebyshev
//                                    distance, separable), and the score is (matched A + matched B) / (|A| + |B|): the
//                                    tolerance absorbs edge filtering (exact Dice between the references is 58–63%);
//   tile correlation ≥ CHANGE_TILE_MIN  Pearson correlation of the share of changed pixels per TILE-pixel tile, over
//                                    tiles more than a quarter compared: the change is where the other engine's is, at
//                                    the scale of the frame, which a shifted or unrelated deformation is not.
//
// A change of fewer than CHANGE_MIN_SHARE of the compared pixels is no motion and scores 0 on both, so a shadow that
// does not move fails, as does a frame that compares too few tiles. The references must agree with each other first,
// then the candidate with each. The color check is the shadow judge's render tolerance outside the tiles that touch a
// shadow edge of the swaying frames, and the sway:shadows=0 and sway:hook=0&shadows=0 controls must pass the ordinary
// render judge. The shadow-mask agreement is still measured and reported, not gated.
//
// Thresholds: S16 at 1920×1080, frames 60 / 180 / 420, Apple M5, Chrome 158.0.8127.36, measured 2026-12-07 with
// swayparity-tools/change-masks.ts: three.js ↔ Babylon.js 91.4–93.7% tolerant Dice and 0.879–0.893 tile correlation;
// Zorza ↔ three.js 85.9–90.4% and 0.847–0.915; Zorza ↔ Babylon.js 85.8–86.2% and 0.829–0.858; an unrelated
// deformation (three.js at frame 60 against Babylon.js at 180) 39.8% and 0.201.

import { judgeRenderFrame, type RenderFrameJudgement, type RenderPictures } from './look-parity.ts';
import { pictureStats, TILE } from './metrics.ts';
import { compareShadowMasks, shadowMask, withinShadowColors, type ShadowComparison } from './shadows.ts';

/** Chebyshev distance within which a change pixel finds a match in the other engine's change. */
export const CHANGE_TOLERANCE_PX = 4;
/** Tolerant Dice at least this, against each reference and between them. */
export const CHANGE_DICE_MIN = 0.8;
/** Correlation of per-tile change shares at least this. */
export const CHANGE_TILE_MIN = 0.75;
/** A change smaller than this share of the compared pixels is no motion. */
export const CHANGE_MIN_SHARE = 0.001;
/** Fewest tiles the correlation is taken over. */
export const CHANGE_MIN_TILES = 16;

/** One engine's change: 1 where the shadow state differs between sway and hook=0, and where it was compared. */
export interface ChangeMask {
  readonly width: number;
  readonly height: number;
  readonly changed: Uint8Array;
  readonly valid: Uint8Array;
}

export interface ChangeAgreement {
  /** Exact Dice over the pixels both compare. */
  dice: number;
  /** Dice with CHANGE_TOLERANCE_PX; 0 when either change is no motion. */
  tolerantDice: number;
  /** Pearson correlation of per-tile change shares; 0 when either change is no motion or too few tiles compare. */
  tileCorrelation: number;
  /** Changed pixels of each side within the pixels both compare, and how many they compare. */
  changed: [number, number];
  compared: number;
  tiles: number;
}

export interface SwayJudgement extends RenderFrameJudgement {
  /** The sway:shadows=0 control and the sway:hook=0&shadows=0 control, each through the ordinary render judge. */
  control: RenderFrameJudgement;
  hookOffControl: RenderFrameJudgement;
  /** Shadow masks of the swaying frames: agreement (reported) and the color distance outside their edges (gated). */
  shadow?: { three: ShadowComparison; babylon: ShadowComparison; references: ShadowComparison };
  change?: { three: ChangeAgreement; babylon: ChangeAgreement; references: ChangeAgreement };
}

/** The change between an engine's sway and hook=0 shadow masks (shadows.ts shadowMask), where both are lit. */
export function changeMask(sway: Uint8Array, still: Uint8Array, width: number, height: number): ChangeMask {
  if (sway.length !== width * height || still.length !== width * height) throw new Error('change mask sizes differ');
  const changed = new Uint8Array(sway.length), valid = new Uint8Array(sway.length);
  for (let i = 0; i < sway.length; i++) {
    if (sway[i] !== 0 && still[i] !== 0) { valid[i] = 1; if (sway[i] !== still[i]) changed[i] = 1; }
  }
  return { width, height, changed, valid };
}

/** `m` grown by r pixels in x and y: a separable max over a (2r + 1)² square. */
export function dilate(m: Uint8Array, width: number, height: number, r: number): Uint8Array {
  const rows = new Uint8Array(m.length), out = new Uint8Array(m.length);
  for (let y = 0; y < height; y++) {
    const o = y * width;
    // A running count of set pixels in the window [x − r, x + r].
    let count = 0;
    for (let x = 0; x < Math.min(r, width); x++) count += m[o + x];
    for (let x = 0; x < width; x++) {
      if (x + r < width) count += m[o + x + r];
      if (x - r - 1 >= 0) count -= m[o + x - r - 1];
      rows[o + x] = count > 0 ? 1 : 0;
    }
  }
  for (let x = 0; x < width; x++) {
    let count = 0;
    for (let y = 0; y < Math.min(r, height); y++) count += rows[y * width + x];
    for (let y = 0; y < height; y++) {
      if (y + r < height) count += rows[(y + r) * width + x];
      if (y - r - 1 >= 0) count -= rows[(y - r - 1) * width + x];
      out[y * width + x] = count > 0 ? 1 : 0;
    }
  }
  return out;
}

/** How two engines' changes agree (the header's definitions). */
export function compareChanges(a: ChangeMask, b: ChangeMask): ChangeAgreement {
  if (a.width !== b.width || a.height !== b.height) throw new Error('change masks differ in size');
  const { width, height } = a, n = width * height;
  let compared = 0, na = 0, nb = 0, both = 0;
  for (let i = 0; i < n; i++) {
    if (!a.valid[i] || !b.valid[i]) continue;
    compared++;
    na += a.changed[i]; nb += b.changed[i];
    if (a.changed[i] && b.changed[i]) both++;
  }
  const dice = na + nb > 0 ? 2 * both / (na + nb) : 0;
  const still = compared === 0 || na < CHANGE_MIN_SHARE * compared || nb < CHANGE_MIN_SHARE * compared;
  const out: ChangeAgreement = { dice, tolerantDice: 0, tileCorrelation: 0, changed: [na, nb], compared, tiles: 0 };
  if (still) return out;
  const da = dilate(a.changed, width, height, CHANGE_TOLERANCE_PX), db = dilate(b.changed, width, height, CHANGE_TOLERANCE_PX);
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) {
    if (!a.valid[i] || !b.valid[i]) continue;
    if (a.changed[i] && db[i]) ma++;
    if (b.changed[i] && da[i]) mb++;
  }
  out.tolerantDice = (ma + mb) / (na + nb);
  const fa: number[] = [], fb: number[] = [];
  for (let ty = 0; ty * TILE < height; ty++) for (let tx = 0; tx * TILE < width; tx++) {
    let k = 0, ca = 0, cb = 0;
    for (let y = ty * TILE; y < Math.min(height, (ty + 1) * TILE); y++) for (let x = tx * TILE; x < Math.min(width, (tx + 1) * TILE); x++) {
      const i = y * width + x;
      if (a.valid[i] && b.valid[i]) { k++; ca += a.changed[i]; cb += b.changed[i]; }
    }
    if (k > TILE * TILE / 4) { fa.push(ca / k); fb.push(cb / k); }
  }
  out.tiles = fa.length;
  if (fa.length < CHANGE_MIN_TILES) return out;
  const mean = (v: number[]): number => v.reduce((s, x) => s + x, 0) / v.length;
  const mA = mean(fa), mB = mean(fb);
  let sab = 0, saa = 0, sbb = 0;
  for (let k = 0; k < fa.length; k++) { sab += (fa[k] - mA) * (fb[k] - mB); saa += (fa[k] - mA) ** 2; sbb += (fb[k] - mB) ** 2; }
  out.tileCorrelation = saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
  return out;
}

/** Whether two changes agree by the gate. */
export function changesAgree(c: ChangeAgreement): boolean {
  return c.tolerantDice >= CHANGE_DICE_MIN && c.tileCorrelation >= CHANGE_TILE_MIN;
}

/**
 * Judges one sway frame: `on` the swaying frames [candidate, three.js, Babylon.js], `off` the same with the shadow maps
 * off, `still` and `stillOff` the hook=0 frames with and without shadows.
 */
export function judgeSwayFrame(on: RenderPictures, off: RenderPictures, still: RenderPictures, stillOff: RenderPictures): SwayJudgement {
  const control = judgeRenderFrame(...off), hookOffControl = judgeRenderFrame(...stillOff);
  if (control.verdict !== 'agrees') return { ...control, note: `Unshadowed control failed. ${control.note}`, control, hookOffControl };
  if (hookOffControl.verdict !== 'agrees') {
    return { ...hookOffControl, note: `Undeformed unshadowed control failed. ${hookOffControl.note}`, control, hookOffControl };
  }
  const all = [...on, ...off, ...still, ...stillOff];
  if (all.some(p => p === null) || on.some(p => pictureStats(p!).litFraction < 0.002)) return { ...judgeRenderFrame(...on), control, hookOffControl };
  const [candidate, three, babylon] = on as [NonNullable<RenderPictures[0]>, NonNullable<RenderPictures[1]>, NonNullable<RenderPictures[2]>];
  const masks = [0, 1, 2].map(k => shadowMask(on[k]!, off[k]!));
  const changes = [0, 1, 2].map(k => changeMask(masks[k], shadowMask(still[k]!, stillOff[k]!), candidate.width, candidate.height));
  const shadow = {
    three: compareShadowMasks(candidate, three, masks[0], masks[1]), babylon: compareShadowMasks(candidate, babylon, masks[0], masks[2]),
    references: compareShadowMasks(three, babylon, masks[1], masks[2]),
  };
  const change = {
    three: compareChanges(changes[0], changes[1]), babylon: compareChanges(changes[0], changes[2]), references: compareChanges(changes[1], changes[2]),
  };
  const distances = { three: shadow.three.outsideEdges, babylon: shadow.babylon.outsideEdges, references: shadow.references.outsideEdges };
  const base = { distances, shadow, change, control, hookOffControl };
  if (!changesAgree(change.references)) return { ...base, verdict: 'reference disagreement', note: 'The references move their shadows differently' };
  if (!withinShadowColors(shadow.references)) return { ...base, verdict: 'reference disagreement', note: 'The reference colors exceed the shadow tolerance' };
  if (!changesAgree(change.three) || !changesAgree(change.babylon)) {
    return { ...base, verdict: 'differs', note: 'The candidate moves its shadows differently from a reference' };
  }
  if (!withinShadowColors(shadow.three) || !withinShadowColors(shadow.babylon)) {
    return { ...base, verdict: 'differs', note: 'The candidate colors exceed the shadow tolerance' };
  }
  return { ...base, verdict: 'agrees', note: 'The shadows move as the references move them, and the colors agree' };
}
