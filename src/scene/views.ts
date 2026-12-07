// Ordered camera views (plan 0.6.0, camera views and destinations), the part decided on the CPU: whether a view list
// is valid, which texture targets each view samples, what must be resolved before each view draws, and which view a
// pointer is over. The renderer draws the views in order; this module holds no GPU objects.
//
// A view draws one camera into a destination, the canvas or a texture target, inside a rectangle of output pixels
// from the destination's top left (the whole destination by default). A placement is drawn by a view, and picked
// through it, when its visibility bits overlap the camera's mask (admits). A view samples a target when a placement it
// admits has a material that samples the target. So the targets a view samples follow from one number per target:
// the union of the visibility bits of the placements whose materials sample it (`samplers`), as (∪ b) & mask ≠ 0
// exactly when some b & mask ≠ 0.
//
// The rules (planViews throws an EngineError naming the view otherwise):
//   - a view never samples the target it draws into (a monitor camera leaves its own screen out of its mask);
//   - a view samples a target only after the views that draw it this frame: one drawn later is a wrong order, and
//     views that sample each other's targets are a cycle, reported as one;
//   - a target that no view draws keeps what it last held.
// A game that changes a mask or the list plans the new configuration first and keeps the last valid one when that
// throws, so a feedback loop never reaches a frame.

import { fail } from '../core/assert.ts';

/** A view's destination: the canvas, or a texture target's index (0, 1, …). */
export const CANVAS = -1;
/** The visibility bits of content that names none. */
export const DEFAULT_VISIBILITY = 1;
/** A camera's mask unless it names one: every bit. */
export const ALL_VISIBILITY = 0xffffffff;

/** Checks a placement's visibility bits: a 32-bit integer other than 0 (a placement no view could draw). */
export function checkVisibilityBits(bits: number, where: string): void {
  if (!(Number.isInteger(bits) && bits >= -0x80000000 && bits <= ALL_VISIBILITY) || (bits >>> 0) === 0) {
    fail(`${where}: visibility ${String(bits)} is not a non-zero 32-bit integer`);
  }
}

/** Whether a placement with visibility `bits` is drawn and picked through a camera with `mask`. */
export function admits(mask: number, bits: number): boolean {
  return ((mask & bits) >>> 0) !== 0;
}

/** Output pixels from the top left of the destination. */
export interface ViewRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ViewDesc {
  /** CANVAS or a texture target's index. */
  readonly destination: number;
  /** Where in the destination the view draws (default: all of it). */
  readonly rect?: ViewRect | null;
  /** The camera's visibility mask, 32 bits, signed or not as JavaScript's bit operators give it (default ALL_VISIBILITY). */
  readonly mask?: number;
}

/** A texture target's size in output pixels. */
export interface ViewTargetSize {
  readonly width: number;
  readonly height: number;
}

export interface ViewPlan {
  /** Each view's rectangle, the whole destination where it names none. Its aspect is the camera's. */
  readonly rects: readonly ViewRect[];
  /** The targets each view samples, ascending. */
  readonly samples: readonly (readonly number[])[];
  /** The targets to resolve just before each view draws: those it samples that were drawn since last resolved. */
  readonly resolves: readonly (readonly number[])[];
}

/**
 * Checks the ordered views against the canvas and the targets, and plans them. `samplers[t]`: the union of the
 * visibility bits of the placements whose materials sample target t (0 or absent: none does).
 */
export function planViews(views: readonly ViewDesc[], canvas: ViewTargetSize, targets: readonly ViewTargetSize[], samplers: ArrayLike<number>): ViewPlan {
  if (!Array.isArray(views) || views.length === 0) fail('views: give at least one view');
  checkSize(canvas, 'views: the canvas');
  targets.forEach((t, i) => checkSize(t, `views: target ${i}`));
  const rects: ViewRect[] = [], masks: number[] = [];
  views.forEach((v, i) => {
    if (v === null || typeof v !== 'object') fail(`view ${i}: not a view description`);
    const d = v.destination;
    if (d !== CANVAS && !(Number.isInteger(d) && d >= 0 && d < targets.length)) {
      fail(`view ${i}: destination ${String(d)} is neither CANVAS (−1) nor one of the ${targets.length} targets`);
    }
    const size = d === CANVAS ? canvas : targets[d];
    const mask = v.mask ?? ALL_VISIBILITY;
    if (!(Number.isInteger(mask) && mask >= -0x80000000 && mask <= ALL_VISIBILITY)) fail(`view ${i}: mask ${String(mask)} is not a 32-bit integer`);
    masks.push(mask >>> 0);
    rects.push(rectOf(v.rect ?? null, size, i, d));
  });
  // Who draws each target, in order.
  const drawers: number[][] = targets.map(() => []);
  views.forEach((v, i) => { if (v.destination !== CANVAS) drawers[v.destination].push(i); });
  const samples: number[][] = masks.map((mask) => {
    const out: number[] = [];
    for (let t = 0; t < targets.length; t++) if (admits(mask, samplers[t] ?? 0)) out.push(t);
    return out;
  });
  views.forEach((v, i) => {
    for (const t of samples[i]) {
      if (t === v.destination) {
        fail(`view ${i} samples target ${t}, which it draws into: leave the placements showing target ${t} out of its camera's mask`);
      }
    }
  });
  const cycle = findCycle(views, samples, drawers);
  if (cycle !== null) {
    fail(`views ${cycle.join(' → ')} sample each other's targets in the same frame (a cycle); break it with the views' masks`);
  }
  views.forEach((_, i) => {
    for (const t of samples[i]) {
      const later = drawers[t].find((j) => j > i);
      if (later !== undefined) fail(`view ${i} samples target ${t}, which view ${later} draws later in the frame; put view ${later} before view ${i}`);
    }
  });
  const dirty = new Set<number>(), resolves: number[][] = [];
  views.forEach((v, i) => {
    const now: number[] = [];
    for (const t of samples[i]) if (dirty.delete(t)) now.push(t);
    resolves.push(now);
    if (v.destination !== CANVAS) dirty.add(v.destination);
  });
  return { rects, samples, resolves };
}

/**
 * The canvas view under output pixel (x, y): the last canvas view whose rectangle holds it, as later views draw over
 * earlier ones, or −1. Pick through it with its rectangle as the viewport (rayFromCss with x − rect.x and y − rect.y
 * over the rectangle's size, or pickPrimitives with the rectangle) and the placements its mask admits.
 */
export function viewAt(views: readonly ViewDesc[], plan: ViewPlan, x: number, y: number): number {
  for (let i = views.length - 1; i >= 0; i--) {
    if (views[i].destination !== CANVAS) continue;
    const r = plan.rects[i];
    if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) return i;
  }
  return -1;
}

/**
 * A point in CSS pixels of the canvas element (`cssWidth` × `cssHeight` on the page) in output pixels of its
 * `canvasWidth` × `canvasHeight` drawing buffer, written to `out` [x, y]. It reads the two sizes rather than a device
 * pixel ratio, so it stays right across a DPR change and a buffer the engine sized itself.
 */
export function toOutputPixels(out: Float64Array | number[], cssX: number, cssY: number, cssWidth: number, cssHeight: number, canvasWidth: number, canvasHeight: number): void {
  out[0] = cssWidth > 0 ? (cssX * canvasWidth) / cssWidth : 0;
  out[1] = cssHeight > 0 ? (cssY * canvasHeight) / cssHeight : 0;
}

function checkSize(s: ViewTargetSize, where: string): void {
  if (s === null || typeof s !== 'object' || !(Number.isInteger(s.width) && s.width > 0 && Number.isInteger(s.height) && s.height > 0)) {
    fail(`${where}: size ${s?.width} × ${s?.height} is not a positive whole number of pixels`);
  }
}

function rectOf(r: ViewRect | null, size: ViewTargetSize, i: number, d: number): ViewRect {
  if (r === null) return { x: 0, y: 0, width: size.width, height: size.height };
  const where = `view ${i}: rectangle`;
  if (typeof r !== 'object') fail(`${where}: expected { x, y, width, height }`);
  for (const key of ['x', 'y', 'width', 'height'] as const) if (!Number.isInteger(r[key])) fail(`${where}: ${key} ${String(r[key])} is not a whole number of pixels`);
  const dest = d === CANVAS ? 'the canvas' : `target ${d}`;
  if (r.width < 1 || r.height < 1) fail(`${where} ${r.width} × ${r.height} has no area`);
  if (r.x < 0 || r.y < 0 || r.x + r.width > size.width || r.y + r.height > size.height) {
    fail(`${where} ${r.width} × ${r.height} at (${r.x}, ${r.y}) does not lie inside ${dest}, ${size.width} × ${size.height}`);
  }
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

/** A cycle of views each sampling a target the next draws (view i → view j: i samples what j draws), or null. */
function findCycle(views: readonly ViewDesc[], samples: readonly (readonly number[])[], drawers: readonly (readonly number[])[]): number[] | null {
  const state = new Uint8Array(views.length), stack: number[] = [];
  const visit = (i: number): number[] | null => {
    state[i] = 1;
    stack.push(i);
    for (const t of samples[i]) {
      for (const j of drawers[t]) {
        if (state[j] === 1) return [...stack.slice(stack.indexOf(j)), j];
        if (state[j] === 0) {
          const c = visit(j);
          if (c !== null) return c;
        }
      }
    }
    stack.pop();
    state[i] = 2;
    return null;
  };
  for (let i = 0; i < views.length; i++) {
    if (state[i] !== 0) continue;
    const c = visit(i);
    if (c !== null) return c;
  }
  return null;
}
