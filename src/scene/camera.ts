// Camera with a reverse-Z projection: perspective with an infinite far plane (the default) or orthographic
// between near and far. All matrices are preallocated; updateCamera rewrites them in place.

import { EngineError } from '../core/assert.ts';
import * as mat4 from '../core/math/mat4.ts';

/** How updateCamera projects the view: perspective (fovY, near) or orthographic (height, near, far). */
export type CameraProjection = 'perspective' | 'orthographic';

export interface Camera {
  readonly position: Float32Array;
  readonly target: Float32Array;
  readonly up: Float32Array;
  /** 'perspective' (default) or 'orthographic'. It may change between frames: updateCamera reads it. */
  projection: CameraProjection;
  /** Vertical field of view in radians (perspective). */
  fovY: number;
  /** Orthographic: height of the view volume in world units; its width is height × aspect. */
  height: number;
  /** Distance from the position to the near plane. Orthographic: positive. */
  near: number;
  /** Orthographic: distance from the position to the far plane, finite and beyond near. Perspective has none and ignores it. */
  far: number;
  aspect: number;
  readonly view: Float32Array;
  readonly proj: Float32Array;
  readonly viewProj: Float32Array;
  readonly invViewProj: Float32Array;
  /** Frustum planes from viewProj: left, right, bottom, top, near, far (degenerate under perspective). */
  readonly planes: Float32Array;
}

export interface CameraOptions {
  position?: readonly [number, number, number];
  target?: readonly [number, number, number];
  /** 'perspective' (default) or 'orthographic'. */
  projection?: CameraProjection;
  /** Vertical field of view in radians (perspective; default 50°). */
  fovY?: number;
  /** Orthographic view height in world units (default 10). */
  height?: number;
  near?: number;
  /** Orthographic far plane distance (default 1000). */
  far?: number;
}

export function createCamera(optionsOrFov: CameraOptions | number = {}, near = 0.05): Camera {
  const options = typeof optionsOrFov === 'number' ? undefined : optionsOrFov;
  const up = new Float32Array(3);
  up[1] = 1;
  const cam: Camera = {
    position: new Float32Array(options?.position ?? [0, 1.5, 4]),
    target: new Float32Array(options?.target ?? [0, 0, 0]), up,
    projection: options?.projection ?? 'perspective',
    fovY: typeof optionsOrFov === 'number' ? optionsOrFov : optionsOrFov.fovY ?? (50 * Math.PI) / 180,
    height: options?.height ?? 10,
    near: options?.near ?? near, far: options?.far ?? 1000, aspect: 1,
    view: mat4.create(), proj: mat4.create(), viewProj: mat4.create(), invViewProj: mat4.create(),
    planes: new Float32Array(24),
  };
  checkProjection(cam);
  return cam;
}

export function lookAt(cam: Camera, ex: number, ey: number, ez: number, tx: number, ty: number, tz: number): void {
  cam.position[0] = ex; cam.position[1] = ey; cam.position[2] = ez;
  cam.target[0] = tx; cam.target[1] = ty; cam.target[2] = tz;
}

export function updateCamera(cam: Camera, aspect: number): void {
  cam.aspect = aspect;
  mat4.lookAt(cam.view, cam.position, cam.target, cam.up);
  if (cam.projection === 'perspective') mat4.perspectiveReverseZ(cam.proj, cam.fovY, aspect, cam.near);
  else {
    checkProjection(cam);
    const h = cam.height * 0.5, w = h * aspect;
    mat4.orthographicReverseZ(cam.proj, -w, w, -h, h, cam.near, cam.far);
  }
  mat4.mul(cam.viewProj, cam.proj, cam.view);
  mat4.invert(cam.invViewProj, cam.viewProj);
  mat4.frustumPlanes(cam.planes, cam.viewProj);
}

/** Throws EngineError for an unknown projection or orthographic values that give no view volume. */
function checkProjection(cam: Camera): void {
  if (cam.projection === 'perspective') return;
  if (cam.projection !== 'orthographic') throw new EngineError(`camera.projection must be 'perspective' or 'orthographic', not ${String(cam.projection)}`);
  if (!(cam.height > 0 && cam.height < Infinity)) throw new EngineError(`orthographic camera.height must be positive and finite, not ${cam.height}`);
  if (!(cam.near > 0)) throw new EngineError(`orthographic camera.near must be positive, not ${cam.near}`);
  if (!(cam.far > cam.near && cam.far < Infinity)) throw new EngineError(`orthographic camera.far must be finite and beyond near (${cam.near}), not ${cam.far}`);
}
