// CameraView.clip: a view into a texture whose near plane is tilted onto a world plane, so that it draws only what
// lies beyond the plane: a mirror without what stands behind it. Only the projection's third row changes. So vertex
// shaders, pipelines, winding and the frustum's other planes stay, and the culling's near plane becomes the clip
// plane. View depth then no longer follows from z, which the shaders read from proj[2][2] < 0 (view.wgsl.ts
// fragDepth). Loaded with the first list that names a clip.

import { fail } from '../core/assert.ts';
import type { Camera } from '../scene-contract/camera.ts';

/** A view's clip as a backend draws it: enter before the view's frame, leave after it, whatever it did. */
export interface ViewClip {
  enter(): void;
  leave(): void;
}

/** What a scene draws beyond its content, as far as this module changes it: soft particles of both backends. */
interface Effects {
  encode?(pass: unknown, targets: unknown, depth: boolean): void;
  draw?(vertices: unknown, depth: unknown): void;
}

/**
 * Makes `proj` (column-major, reverse-Z, perspective) clip what lies at n·p + d ≤ 0 of the world plane `plane`
 * [nx, ny, nz, d], in place of its near plane. False, and `proj` as it was, when the eye is on the kept side
 * (n·eye + d ≥ 0) or a number of the plane is not one: a near plane cannot stand behind the eye.
 *
 * The near plane is where z = w, so the third row is row 3 − a·C, with C the plane in view space, kept positive. `a`
 * is the largest that leaves z ≥ 0 everywhere between the side planes, short of it by one part in a thousand, so that
 * proj[2][2] stays negative.
 */
export function clipProjection(proj: Float32Array, view: Float32Array, plane: ArrayLike<number>): boolean {
  const nx = plane[0], ny = plane[1], nz = plane[2];
  const x = view[0] * nx + view[4] * ny + view[8] * nz;
  const y = view[1] * nx + view[5] * ny + view[9] * nz;
  const z = view[2] * nx + view[6] * ny + view[10] * nz;
  const w = plane[3] - (x * view[12] + y * view[13] + z * view[14]);
  if (!(w < 0)) return false;
  // The largest C · (rx, ry, −1) of the rays through the four corners, and of the axis.
  const reach = Math.max(
    Math.abs(x / proj[0]) + x * proj[8] / proj[0] + Math.abs(y / proj[5]) + y * proj[9] / proj[5] - z, -z);
  const a = reach > 0 ? 0.999 / reach : 1;
  proj[2] = -a * x;
  proj[6] = -a * y;
  proj[10] = -1 - a * z;
  proj[14] = -a * w;
  return true;
}

/**
 * The clip of view `index`, which reads `plane` every frame. Fails, naming the view, where a clipped view cannot be
 * drawn right: onto the canvas, with a temporal resolve, with a pass chain that reads depth, or through anything but
 * a perspective camera.
 */
export function createViewClip(
  scene: { readonly chain?: { readonly plan: { readonly textureDepth: boolean } } | null; readonly effects: unknown },
  camera: Camera, plane: ArrayLike<number>, index: number, intoCanvas: boolean, temporal: boolean,
): ViewClip {
  const what = `view ${index}: clip`;
  if (plane === null || typeof plane !== 'object' || plane.length !== 4 || !Array.prototype.every.call(plane, Number.isFinite)
    || !(plane[0] !== 0 || plane[1] !== 0 || plane[2] !== 0)) {
    fail(`${what} needs a finite plane [nx, ny, nz, d] with a nonzero normal`);
  }
  if (intoCanvas) fail(`${what} needs a view target as destination: a view into the canvas is not clipped`);
  if (temporal) fail(`${what} has no temporal resolve: give the view no temporalScale`);
  if (scene.chain?.plan.textureDepth) fail(`${what} cannot be drawn with a screen pass that reads depth in views into textures`);
  const perspective = (): void => {
    if (camera.projection !== 'perspective') fail(`${what} needs a perspective camera, not an ${camera.projection} one`);
  };
  perspective();
  let chained: Camera['lens'];
  const lens = (proj: Float32Array): void => {
    chained?.(proj);
    const clipped = clipProjection(proj, camera.view, plane);
    // development only {
    if (!clipped && !warned) {
      warned = true;
      console.warn(`[zorza] ${what}: the camera is on the side that is kept, so the view is drawn unclipped (a mirror camera stands on the other side)`);
    }
    // } development only
  };
  // development only {
  let warned = false;
  // } development only
  // Soft particles read the scene's depth, which no longer says how far a thing is: they are drawn hard.
  let effects: Effects | null = null, encode: Effects['encode'], draw: Effects['draw'];
  const hardEncode = (pass: unknown, targets: unknown): void => { encode!.call(effects, pass, targets, false); };
  const hardDraw = (vertices: unknown): void => { draw!.call(effects, vertices, null); };
  return {
    enter() {
      perspective();
      chained = camera.lens;
      camera.lens = lens;
      effects = scene.effects as Effects | null;
      if (effects === null) return;
      ({ encode, draw } = effects);
      if (encode !== undefined) effects.encode = hardEncode;
      if (draw !== undefined) effects.draw = hardDraw;
    },
    leave() {
      // Also called when enter refused the camera, which left everything as it was.
      if (camera.lens === lens) camera.lens = chained;
      if (effects === null) return;
      if (encode !== undefined) effects.encode = encode;
      if (draw !== undefined) effects.draw = draw;
      effects = null;
    },
  };
}
