// Screen-space level of detail: which level an object draws at, from the height its bounding sphere projects to in
// output pixels of a view. Callers give the thresholds, a pair per transition: below `switchDown[k]` pixels level k
// gives way to the coarser k + 1, above `switchUp[k]` level k + 1 gives way back to k. Between the two (the
// hysteresis band) the level stays what it was, so each object keeps its previous level per view (LodState).
//
// The height is the output viewport's, in pixels, not the internal render size: dynamic resolution and the render
// scale leave the choice alone. Under perspective it depends on the distance from the camera to the sphere's centre,
// not on the view direction, so turning the camera never changes a level. Under orthographic projection it depends on
// the view height alone, so moving along the view axis never does either; zooming does.
//
// Allocation-free per frame; createLodPolicy and createLodState allocate once.

import { fail } from '../core/assert.ts';
import type { Camera } from '../scene-contract/camera.ts';

export interface LodThresholds {
  /** Heights in output pixels, one per transition, strictly descending: below switchDown[k], level k becomes k + 1. */
  readonly switchDown: ArrayLike<number>;
  /** Heights in output pixels, one per transition, strictly descending, each above its switchDown: above switchUp[k], level k + 1 becomes k. */
  readonly switchUp: ArrayLike<number>;
}

export interface LodPolicy {
  /** Levels: transitions + 1. */
  readonly levels: number;
  readonly down: Float64Array;
  readonly up: Float64Array;
}

/** Levels per object of one view (255: not chosen yet). Keep one per view: the hysteresis is the view's. */
export interface LodState {
  readonly level: Uint8Array;
}

/** No level chosen yet: the first choice is made as if coming from the finest level. */
export const LOD_UNSET = 255;

export function createLodPolicy(t: LodThresholds): LodPolicy {
  if (t === null || typeof t !== 'object') fail('createLodPolicy: expected { switchDown, switchUp }');
  const n = t.switchDown?.length;
  if (typeof n !== 'number' || n < 1 || n > 254) fail('createLodPolicy: switchDown needs one height per transition (1 to 254 of them)');
  if (t.switchUp?.length !== n) fail(`createLodPolicy: switchUp has ${t.switchUp?.length ?? 'no'} heights for ${n} transitions in switchDown`);
  const down = Float64Array.from(t.switchDown), up = Float64Array.from(t.switchUp);
  for (let k = 0; k < n; k++) {
    if (!(Number.isFinite(down[k]) && down[k] > 0)) fail(`createLodPolicy: switchDown[${k}] is ${t.switchDown[k]}, not a positive number of pixels`);
    if (!(Number.isFinite(up[k]) && up[k] > down[k])) fail(`createLodPolicy: switchUp[${k}] is ${t.switchUp[k]}, not above switchDown[${k}] (${down[k]})`);
    if (k > 0 && !(down[k] < down[k - 1])) fail(`createLodPolicy: switchDown[${k}] (${down[k]}) is not below switchDown[${k - 1}] (${down[k - 1]})`);
    if (k > 0 && !(up[k] < up[k - 1])) fail(`createLodPolicy: switchUp[${k}] (${up[k]}) is not below switchUp[${k - 1}] (${up[k - 1]})`);
  }
  return { levels: n + 1, down, up };
}

export function createLodState(capacity: number): LodState {
  if (!(Number.isInteger(capacity) && capacity >= 0)) fail(`createLodState: capacity ${capacity} is not a count`);
  return { level: new Uint8Array(capacity).fill(LOD_UNSET) };
}

/**
 * The height in output pixels of a sphere (centre x, y, z, radius r) seen by `camera` in a viewport `viewportHeight`
 * output pixels tall. Perspective: the sphere's projected diameter on the view axis at its distance, Infinity when
 * the camera is inside it. Orthographic: 2r over the view height.
 */
export function projectedHeight(camera: Camera, viewportHeight: number, x: number, y: number, z: number, r: number): number {
  // The same operations, in the same order, as selectLevels.
  if (camera.projection === 'orthographic') return viewportHeight * 2 / camera.height * r;
  const p = camera.position, dx = x - p[0], dy = y - p[1], dz = z - p[2];
  const d2 = dx * dx + dy * dy + dz * dz, r2 = r * r;
  if (d2 <= r2) return Infinity;
  return viewportHeight / Math.tan(camera.fovY * 0.5) * r / Math.sqrt(d2 - r2);
}

/** The level at `height` pixels for an object that was at `previous` (LOD_UNSET: none yet). */
export function selectLevel(policy: LodPolicy, previous: number, height: number): number {
  let level = previous === LOD_UNSET || previous >= policy.levels ? 0 : previous;
  const fresh = previous === LOD_UNSET;
  const { down, up } = policy, last = policy.levels - 1;
  if (level < last && height < down[level]) {
    while (level < last && height < down[level]) level++;
    return level;
  }
  // A first choice never goes finer than level 0 anyway; a later one goes finer only past the up thresholds.
  if (!fresh) while (level > 0 && height > up[level - 1]) level--;
  return level;
}

/**
 * Chooses the level of `count` objects, sphere i at centres[3i..3i+2] with radius radii[i], for one view, keeping
 * each one's level in state.level[i]. Writes the indices whose level changed to `changed` and returns how many.
 */
export function selectLevels(
  policy: LodPolicy, camera: Camera, viewportHeight: number, centres: Float32Array, radii: Float32Array, count: number, state: LodState, changed: Int32Array,
): number {
  // projectedHeight and selectLevel written out: a double returned from or passed to a call V8 does not inline is
  // boxed, 16 bytes an object.
  const level = state.level, down = policy.down, up = policy.up, last = policy.levels - 1;
  const ortho = camera.projection === 'orthographic', p = camera.position, px = p[0], py = p[1], pz = p[2];
  const scale = ortho ? viewportHeight * 2 / camera.height : viewportHeight / Math.tan(camera.fovY * 0.5);
  let n = 0;
  for (let i = 0; i < count; i++) {
    const r = radii[i];
    let h = scale * r;
    if (!ortho) {
      const dx = centres[i * 3] - px, dy = centres[i * 3 + 1] - py, dz = centres[i * 3 + 2] - pz;
      const d2 = dx * dx + dy * dy + dz * dz, r2 = r * r;
      // Number.POSITIVE_INFINITY, not the global Infinity: with that, V8 boxes the height while no object holds the
      // camera (16 bytes an object).
      h = d2 <= r2 ? Number.POSITIVE_INFINITY : h / Math.sqrt(d2 - r2);
    }
    const was = level[i];
    let now = was === LOD_UNSET ? 0 : was > last ? last : was;
    if (now < last && h < down[now]) {
      do now++; while (now < last && h < down[now]);
    } else if (was !== LOD_UNSET) {
      while (now > 0 && h > up[now - 1]) now--;
    }
    if (now !== was) {
      level[i] = now;
      changed[n++] = i;
    }
  }
  return n;
}
