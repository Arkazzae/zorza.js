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
// The rules (src/render/view-plan.ts planViews, which a scene's first view list loads, throws an EngineError naming the view
// otherwise):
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
  /** Optional independent TAA, at a fixed raster scale for texture destinations. */
  readonly temporalScale?: number;
  /** False keeps zorzajs/upscale off a canvas view. */
  readonly upscale?: boolean;
  /** CANVAS or a texture target's index. */
  readonly destination: number;
  /** Where in the destination the view draws (default: all of it). */
  readonly rect?: ViewRect | null;
  /** The camera's visibility mask, 32 bits, signed or not as JavaScript's bit operators give it (default ALL_VISIBILITY). */
  readonly mask?: number;
}

/** A texture target's size in output pixels. */
// Small CPU snapshot retained for events, independent of the renderer's view targets.
export interface PointerViews {
  readonly views: readonly (ViewDesc & { readonly pointerMatrix: Float32Array | undefined })[];
  plan: ViewPlan;
  width: number;
  height: number;
}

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
 * The canvas view under output pixel (x, y): the last canvas view whose rectangle holds it, as later views draw over
 * earlier ones, or −1. Pick through it with its rectangle as the viewport (rayFromCss with x − rect.x and y − rect.y
 * over the rectangle's size, or pickPrimitives with the rectangle) and the placements its mask admits.
 */
export function viewAt(views: readonly { readonly destination?: number }[], plan: Pick<ViewPlan, 'rects'>, x: number, y: number): number {
  for (let i = views.length - 1; i >= 0; i--) {
    // A texture target's index is 0 or more; CANVAS, or a destination left out, draws into the canvas.
    if (views[i].destination! >= 0) continue;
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
