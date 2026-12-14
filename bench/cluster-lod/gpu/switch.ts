// Decision C7, switch side: the thresholds of src/scene/lod.ts for a list of fixed-error cuts (cuts.ts).
//
// lod.ts chooses a level from one number, the height in output pixels of the object's sphere,
// h = H / tan(fov/2) · r / sqrt(d² − r²), which depends on the distance d from the camera to the sphere's centre
// and not on the view direction. The C4 rule (accepts() in selector.ts, projectsWithin in scene.ts) also reads the
// direction: an error e projects to e / closest · P · sqrt(1 + radial²) pixels, closest = depth − r along the view
// axis, radial = (distance from the axis + r) / closest, P = H / (2 tan(fov/2)). The two agree only on the view
// axis, so the conversion makes them agree there:
//
//   D_k     the centre distance at which cut k's error, on the axis, projects to exactly τ (closed form below);
//   up[k]   lod.ts's height at D_{k+1}: cut k + 1 is drawn up to this height, so on the axis it never projects
//           above τ;
//   down[k] up[k] / HYSTERESIS: a finer cut is kept until the height falls 10% below, so a camera resting on a
//           switch distance does not flip levels every frame.
//
// On the axis lod.ts therefore never draws a cut coarser than accepts() allows, and at most the hysteresis band
// finer. Off the axis accepts() is stricter by up to 1 + tan²θ for a sphere at angle θ from the axis (2.24 at
// the corner of a 16:9 view with a vertical fov of 1 rad), so there lod.ts draws coarser cuts than accepts()
// would; the page measures by how much over its camera set.
import type { Camera } from './scene.ts';
import { projectsWithin } from './scene.ts';

/** A finer cut is kept until the sphere's height falls this factor below the height that admitted it. */
export const HYSTERESIS = 1.1;

/** Output pixels per world unit at depth 1 for an output `height` pixels tall: C4's P. */
export const pixelsAtDepthOne = (height: number, fovY: number) => height / (2 * Math.tan(fovY / 2));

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
 * The centre distance at which onAxisError equals τ. With c = d − r, τ c² = e P sqrt(c² + r²) is a quadratic in
 * c²: τ² c⁴ − e²P² c² − e²P² r² = 0, whose positive root is taken. A distance where closest would not pass the
 * near plane is moved out to it, where accepts() starts to accept at all.
 */
export function switchDistance(error: number, r: number, pixels: number, near: number, tau: number): number {
  if (!(error > 0 && tau > 0)) throw new RangeError('Cluster LOD switch: the error and τ must be positive');
  const a = error * pixels, c2 = (a * a + Math.sqrt(a ** 4 + 4 * tau * tau * a * a * r * r)) / (2 * tau * tau);
  return r + Math.max(Math.sqrt(c2), near);
}

export interface CutSwitches {
  /** D_k for k = 1 … L − 1: where cut k becomes allowed on the axis. distances[0] is 0. */
  readonly distances: Float64Array;
  /** lod.ts thresholds, one pair per transition. */
  readonly switchUp: Float64Array;
  readonly switchDown: Float64Array;
}

/**
 * The lod.ts thresholds for cuts of object-space `errors` (finest first, errors[0] = 0, strictly increasing) on a
 * sphere of radius r, for an output `height` pixels tall, vertical fov `fovY`, near plane `near` and τ pixels.
 */
export function cutSwitches(errors: ArrayLike<number>, r: number, height: number, fovY: number, near: number, tau: number): CutSwitches {
  const n = errors.length;
  if (n < 2) throw new RangeError('Cluster LOD switch: at least two cuts are needed for a transition');
  if (errors[0] !== 0) throw new RangeError('Cluster LOD switch: the finest cut must have error 0');
  for (let k = 1; k < n; k++) if (!(errors[k] > errors[k - 1])) throw new RangeError(`Cluster LOD switch: error ${k} does not increase`);
  const pixels = pixelsAtDepthOne(height, fovY), distances = new Float64Array(n);
  const switchUp = new Float64Array(n - 1), switchDown = new Float64Array(n - 1);
  for (let k = 1; k < n; k++) {
    distances[k] = switchDistance(errors[k], r, pixels, near, tau);
    switchUp[k - 1] = sphereHeight(distances[k], r, height, fovY);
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
 * Whether lod.ts's `level` at sphere height h is one the conversion promises: no coarser than the on-axis level at
 * h, and no finer than the on-axis level at HYSTERESIS · h (the hysteresis band). Both bounds come from the
 * errors, not from the thresholds, so thresholds that ignore the errors fail it.
 */
export function levelWithinSwitch(level: number, h: number, errors: ArrayLike<number>, r: number, height: number, fovY: number,
  near: number, tau: number): { coarsest: number; finest: number; ok: boolean } {
  const pixels = pixelsAtDepthOne(height, fovY);
  const at = (hh: number) => !Number.isFinite(hh) ? 0 : onAxisLevel(errors, r, distanceAtHeight(hh, r, height, fovY), pixels, near, tau);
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
