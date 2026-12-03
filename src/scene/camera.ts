// Perspective camera with reverse-Z infinite projection. All matrices are
// preallocated; updateCamera rewrites them in place.

import * as mat4 from '../core/math/mat4.ts';

export interface Camera {
  readonly position: Float32Array;
  readonly target: Float32Array;
  readonly up: Float32Array;
  /** Vertical field of view in radians. */
  fovY: number;
  near: number;
  aspect: number;
  readonly view: Float32Array;
  readonly proj: Float32Array;
  readonly viewProj: Float32Array;
  readonly invViewProj: Float32Array;
  /** Frustum planes from viewProj: left, right, bottom, top, near, far (degenerate). */
  readonly planes: Float32Array;
}

export interface CameraOptions {
  position?: readonly [number, number, number];
  target?: readonly [number, number, number];
  /** Vertical field of view in radians. */
  fovY?: number;
  near?: number;
}

export function createCamera(optionsOrFov: CameraOptions | number = {}, near = 0.05): Camera {
  const options = typeof optionsOrFov === 'number' ? undefined : optionsOrFov;
  const up = new Float32Array(3);
  up[1] = 1;
  return {
    position: new Float32Array(options?.position ?? [0, 1.5, 4]),
    target: new Float32Array(options?.target ?? [0, 0, 0]), up,
    fovY: typeof optionsOrFov === 'number' ? optionsOrFov : optionsOrFov.fovY ?? (50 * Math.PI) / 180,
    near: options?.near ?? near, aspect: 1,
    view: mat4.create(), proj: mat4.create(), viewProj: mat4.create(), invViewProj: mat4.create(),
    planes: new Float32Array(24),
  };
}

export function lookAt(cam: Camera, ex: number, ey: number, ez: number, tx: number, ty: number, tz: number): void {
  cam.position[0] = ex; cam.position[1] = ey; cam.position[2] = ez;
  cam.target[0] = tx; cam.target[1] = ty; cam.target[2] = tz;
}

export function updateCamera(cam: Camera, aspect: number): void {
  cam.aspect = aspect;
  mat4.lookAt(cam.view, cam.position, cam.target, cam.up);
  mat4.perspectiveReverseZ(cam.proj, cam.fovY, aspect, cam.near);
  mat4.mul(cam.viewProj, cam.proj, cam.view);
  mat4.invert(cam.invViewProj, cam.viewProj);
  mat4.frustumPlanes(cam.planes, cam.viewProj);
}
