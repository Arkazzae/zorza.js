// Decision C7, switch side: the thresholds of src/scene/lod.ts for a list of fixed-error cuts (cuts.ts).
//
// lod.ts chooses a level from one number, the height in output pixels of the object's sphere,
// h = H / tan(fov/2) · r / sqrt(d² − r²), which depends on the distance d from the camera to the sphere's centre
// and not on the view direction, so turning the camera never changes a level. What a cut of error e can do on
// screen at that distance: a displacement e of a point at view-space p = (x, y, z) moves its image by at most
// e · P · |p| / z² output pixels (P = H / (2 tan(fov/2))), the largest singular value of the projection's Jacobian
// (P / z) · [[1, 0, −x/z], [0, 1, −y/z]]. With θ the angle from the view axis that is e · P / (|p| cos²θ). Every
// visible point has 1 / cos²θ at most K = 1 + tan²(fov/2) · (1 + aspect²), the corner's (2.24 for 16:9 at 1 rad),
// and every point of the object's sphere is at least c = d − r from the eye, so no visible point moves more than
// K · e · P / c, near field included. Two conversions, named by what they promise:
//
//   wholeView   (the default) D_k = r + max(K e_k P / τ, near): no visible point of the drawn cut moves more than τ
//               output pixels, anywhere in the view;
//   viewCentre  D_k where accepts() (selector.ts; projectsWithin in scene.ts) on the view axis takes cut k:
//               e / c · P · sqrt(1 + (r / c)²) = τ. τ at the centre of the view, at most K · τ elsewhere; cheaper.
//
//   up[k]       lod.ts's height at D_{k+1}: cut k + 1 is drawn up to this height, so never nearer than D_{k+1};
//   down[k]     up[k] / HYSTERESIS: a finer cut is kept until the height falls 10% below, so a camera resting on a
//               switch distance does not flip levels every frame.
import type { Camera } from './scene.ts';
import { projectsWithin } from './scene.ts';

/** A finer cut is kept until the sphere's height falls this factor below the height that admitted it. */
export const HYSTERESIS = 1.1;

/** Relative step between switch distances that would coincide at the near plane. */
const NUDGE = 1e-6;

/** Output pixels per world unit at depth 1 for an output `height` pixels tall: C4's P. */
export const pixelsAtDepthOne = (height: number, fovY: number) => height / (2 * Math.tan(fovY / 2));

/** The view a conversion is for: output size in pixels, vertical fov, near plane. */
export interface SwitchView { readonly width: number; readonly height: number; readonly fovY: number; readonly near: number }

/** What a conversion promises: τ at every visible point ('wholeView'), or τ at the view's centre ('viewCentre'). */
export type SwitchPromise = 'wholeView' | 'viewCentre';

/** K: the largest 1 / cos²θ over a view of vertical fov `fovY` and width over height `aspect`, at its corners. */
export const cornerFactor = (fovY: number, aspect: number) => 1 + Math.tan(fovY / 2) ** 2 * (1 + aspect * aspect);

/** The most a displacement `error` of the point at view-space p (z along the view axis) moves its image, in pixels. */
export function visibleDisplacement(error: number, p: readonly number[], pixels: number): number {
  return error * pixels * Math.hypot(p[0], p[1], p[2]) / (p[2] * p[2]);
}

/** lod.ts's projectedHeight for a sphere of radius r whose centre is d away, written out (Infinity inside it). */
export function sphereHeight(d: number, r: number, height: number, fovY: number): number {
  const d2 = d * d, r2 = r * r;
  return d2 <= r2 ? Infinity : height / Math.tan(fovY / 2) * r / Math.sqrt(d2 - r2);
}

/** The centre distance at which a sphere of radius r has lod.ts height h. */
export const distanceAtHeight = (h: number, r: number, height: number, fovY: number) =>
  Math.sqrt(r * r + (height / Math.tan(fovY / 2) * r / h) ** 2);

/** accepts()'s projected error for a sphere whose centre lies on the view axis, d away. */
export function onAxisError(error: number, r: number, d: number, pixels: number, near: number): number {
  if (error === 0) return 0;
  const closest = d - r;
  if (!(closest > near)) return Infinity;
  const radial = r / closest;
  return error / closest * pixels * Math.sqrt(1 + radial * radial);
}

/**
 * 'viewCentre': the centre distance at which onAxisError equals τ. With c = d − r, τ c² = e P sqrt(c² + r²) is a
 * quadratic in c²: τ² c⁴ − e²P² c² − e²P² r² = 0, whose positive root is taken. A distance where closest would not
 * pass the near plane is moved out to it, where accepts() starts to accept at all.
 */
export function viewCentreSwitchDistance(error: number, r: number, pixels: number, near: number, tau: number): number {
  if (!(error > 0 && tau > 0)) throw new RangeError('Cluster LOD switch: the error and τ must be positive');
  const a = error * pixels, c2 = (a * a + Math.sqrt(a ** 4 + 4 * tau * tau * a * a * r * r)) / (2 * tau * tau);
  return r + Math.max(Math.sqrt(c2), near);
}

/**
 * 'wholeView': the centre distance from which no visible point of a cut of this error moves more than τ: the
 * sphere's nearest distance c = K e P / τ, moved out to the near plane when nearer.
 */
export function wholeViewSwitchDistance(error: number, r: number, pixels: number, near: number, tau: number, corner: number): number {
  if (!(error > 0 && tau > 0)) throw new RangeError('Cluster LOD switch: the error and τ must be positive');
  return r + Math.max(corner * error * pixels / tau, near);
}

export interface CutSwitches {
  /** D_k for k = 1 … L − 1: the centre distance from which cut k keeps the promise. distances[0] is 0. */
  readonly distances: Float64Array;
  /** lod.ts thresholds, one pair per transition. */
  readonly switchUp: Float64Array;
  readonly switchDown: Float64Array;
}

/**
 * The lod.ts thresholds for cuts of object-space `errors` (finest first, errors[0] = 0, strictly increasing) on a
 * sphere of radius r, for `view` and τ pixels, under `promise`.
 */
export function cutSwitches(errors: ArrayLike<number>, r: number, view: SwitchView, tau: number, promise: SwitchPromise = 'wholeView'): CutSwitches {
  const n = errors.length;
  if (n < 2) throw new RangeError('Cluster LOD switch: at least two cuts are needed for a transition');
  if (errors[0] !== 0) throw new RangeError('Cluster LOD switch: the finest cut must have error 0');
  for (let k = 1; k < n; k++) if (!(errors[k] > errors[k - 1])) throw new RangeError(`Cluster LOD switch: error ${k} does not increase`);
  if (promise !== 'wholeView' && promise !== 'viewCentre') throw new RangeError(`Cluster LOD switch: unknown promise ${promise}`);
  const pixels = pixelsAtDepthOne(view.height, view.fovY), corner = cornerFactor(view.fovY, view.width / view.height);
  const distances = new Float64Array(n);
  for (let k = 1; k < n; k++) {
    const d = promise === 'wholeView'
      ? wholeViewSwitchDistance(errors[k], r, pixels, view.near, tau, corner)
      : viewCentreSwitchDistance(errors[k], r, pixels, view.near, tau);
    // Cuts that all reach the near plane share its distance; lod.ts needs strictly descending heights, so each
    // switches a hair (one part in a million) beyond the last. Later is the safe side of either promise.
    distances[k] = k > 1 ? Math.max(d, distances[k - 1] * (1 + NUDGE)) : d;
  }
  return switchesAt(distances, r, view);
}

/** lod.ts's thresholds for switch distances (distances[0] unused): its own heights there, and the hysteresis. */
export function switchesAt(distances: Float64Array, r: number, view: SwitchView): CutSwitches {
  const n = distances.length, switchUp = new Float64Array(n - 1), switchDown = new Float64Array(n - 1);
  for (let k = 1; k < n; k++) {
    switchUp[k - 1] = sphereHeight(distances[k], r, view.height, view.fovY);
    switchDown[k - 1] = switchUp[k - 1] / HYSTERESIS;
  }
  return { distances, switchUp, switchDown };
}

/** Relative slack for comparing a projected error with τ at a switch distance, where both are equal up to rounding. */
const SLACK = 1e-9;

/** The coarsest cut whose error, on the axis at centre distance d, projects to at most τ. */
export function onAxisLevel(errors: ArrayLike<number>, r: number, d: number, pixels: number, near: number, tau: number): number {
  let k = errors.length - 1;
  while (k > 0 && !(onAxisError(errors[k], r, d, pixels, near) <= tau * (1 + SLACK))) k--;
  return k;
}

/**
 * The most a cut of `error` can move a point of the sphere at centre distance d, by the measure `promise` bounds:
 * over every visible point ('wholeView', K e P / (d − r)) or accepts() on the view axis ('viewCentre'). Infinity
 * where the sphere reaches the near plane.
 */
export function promisedError(error: number, r: number, d: number, view: SwitchView, promise: SwitchPromise): number {
  const pixels = pixelsAtDepthOne(view.height, view.fovY);
  if (promise === 'viewCentre') return onAxisError(error, r, d, pixels, view.near);
  if (error === 0) return 0;
  const closest = d - r;
  return closest > view.near ? cornerFactor(view.fovY, view.width / view.height) * error * pixels / closest : Infinity;
}

/** The coarsest cut whose promisedError at centre distance d is at most τ. */
export function promisedLevel(errors: ArrayLike<number>, r: number, d: number, view: SwitchView, tau: number, promise: SwitchPromise): number {
  let k = errors.length - 1;
  while (k > 0 && !(promisedError(errors[k], r, d, view, promise) <= tau * (1 + SLACK))) k--;
  return k;
}

/**
 * Whether lod.ts's `level` at sphere height h is one the conversion promises: no coarser than the promised level at
 * h, and no finer than the promised level at HYSTERESIS · h (the hysteresis band). Both bounds come from the
 * errors, not from the thresholds, so thresholds that ignore the errors fail it.
 */
export function levelWithinSwitch(level: number, h: number, errors: ArrayLike<number>, r: number, view: SwitchView, tau: number,
  promise: SwitchPromise = 'wholeView'): { coarsest: number; finest: number; ok: boolean } {
  const at = (hh: number) => !Number.isFinite(hh) ? 0 : promisedLevel(errors, r, distanceAtHeight(hh, r, view.height, view.fovY), view, tau, promise);
  const coarsest = at(h), finest = at(h * HYSTERESIS * (1 + SLACK));
  return { coarsest, finest, ok: level >= finest && level <= coarsest };
}

/** accepts()'s level for a sphere seen by `camera`: the coarsest cut whose error projects to at most τ. */
export function acceptsLevel(errors: ArrayLike<number>, camera: Camera, centre: readonly number[], r: number, tau: number): number {
  let k = errors.length - 1;
  while (k > 0 && !projectsWithin(camera, centre, r, errors[k], tau)) k--;
  return k;
}

/** accepts()'s projected error in pixels of `error` over a sphere seen by `camera` (Infinity past the near plane). */
export function projectedError(camera: Camera, centre: readonly number[], r: number, error: number): number {
  if (error === 0) return 0;
  const f = [camera.target[0] - camera.eye[0], camera.target[1] - camera.eye[1], camera.target[2] - camera.eye[2]];
  const l = Math.hypot(f[0], f[1], f[2]), dir = [f[0] / l, f[1] / l, f[2] / l];
  const d = [centre[0] - camera.eye[0], centre[1] - camera.eye[1], centre[2] - camera.eye[2]];
  const depth = d[0] * dir[0] + d[1] * dir[1] + d[2] * dir[2], closest = depth - r;
  if (!(closest > camera.near)) return Infinity;
  const radial = (Math.hypot(d[0] - depth * dir[0], d[1] - depth * dir[1], d[2] - depth * dir[2]) + r) / closest;
  return error / closest * pixelsAtDepthOne(camera.height, camera.fovY) * Math.sqrt(1 + radial * radial);
}

/**
 * Deliberate fault `switch`: thresholds that ignore the cuts' errors, halving the height per level from the full
 * output height, as a hand-tuned policy would.
 */
export function errorBlindSwitches(levels: number, height: number): { switchUp: Float64Array; switchDown: Float64Array } {
  const switchUp = Float64Array.from({ length: levels - 1 }, (_, k) => height / 2 ** (k + 1));
  return { switchUp, switchDown: switchUp.map(h => h / HYSTERESIS) };
}
