// Camera with a reverse-Z projection: perspective with an infinite far plane (the default) or orthographic
// between near and far. All matrices are preallocated; updateCamera rewrites them in place.

import { EngineError } from '../core/assert.ts';
import * as mat4 from '../core/math/mat4.ts';

/** How updateCamera projects the view: perspective (fovY, near) or orthographic (height, near, far). */
export type CameraProjection = 'perspective' | 'orthographic';

/** Output pixels from the top left of this camera's view. */
export interface CameraSafeArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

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
  /** Optional rectangle that receives the optical centre of the view. */
  safeArea?: CameraSafeArea;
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
  safeArea?: CameraSafeArea;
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
    near: options?.near ?? near, far: options?.far ?? 1000, safeArea: options?.safeArea, aspect: 1,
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

export function updateCamera(cam: Camera, aspect: number): void;
export function updateCamera(cam: Camera, width: number, height: number): void;
export function updateCamera(cam: Camera, widthOrAspect: number, height?: number): void {
  if (height !== undefined) updateCameraSize(cam, widthOrAspect, height);
  else {
    cam.aspect = widthOrAspect;
    refreshCamera(cam, 0, 0);
  }
}

/**
 * updateCamera for a `width` × `height` output (the renderers' form): integers cross the call and the aspect is made
 * here, so a frame boxes no double to pass it.
 */
export function updateCameraSize(cam: Camera, width: number, height: number): void {
  cam.aspect = width / height;
  refreshCamera(cam, width, height);
}

/** View, projection, their product and inverse, and the frustum planes, from the camera's fields (cam.aspect set). */
function refreshCamera(cam: Camera, width: number, height: number): void {
  const area = cam.safeArea;
  if (area !== undefined) checkSafeArea(area, width, height);
  mat4.lookAt(cam.view, cam.position, cam.target, cam.up);
  if (cam.projection !== 'perspective') checkProjection(cam);
  project(cam);
  if (area !== undefined) {
    const dx = (2 * area.x + area.width) / width - 1;
    const dy = 1 - (2 * area.y + area.height) / height;
    const proj = cam.proj;
    if (cam.projection === 'perspective') {
      proj[8] = dx === 0 ? 0 : -dx;
      proj[9] = dy === 0 ? 0 : -dy;
    } else {
      proj[12] = dx;
      proj[13] = dy;
    }
  }
  mat4.mul(cam.viewProj, cam.proj, cam.view);
  mat4.invert(cam.invViewProj, cam.viewProj);
  mat4.frustumPlanes(cam.planes, cam.viewProj);
}

export function checkSafeArea(area: CameraSafeArea, width: number, height: number): void {
  if (!(area.x >= 0 && area.y >= 0 && area.width > 0 && area.height > 0
    && area.x + area.width <= width && area.y + area.height <= height
    && Number.isFinite(width) && Number.isFinite(height))) {
    throw new EngineError('camera.safeArea must be a positive rectangle inside the output view');
  }
}

/**
 * cam.proj from the camera's own fields, as mat4.perspectiveReverseZ and mat4.orthographicReverseZ write it. It
 * takes no numbers: the orthographic bounds computed here and passed to mat4.orthographicReverseZ were boxed, 80 B a
 * frame, whenever V8 left that call in place, which depends on what else updateCamera's caller inlined.
 */
function project(cam: Camera): void {
  const out = cam.proj, aspect = cam.aspect;
  out.fill(0);
  if (cam.projection === 'perspective') {
    const f = 1 / Math.tan(cam.fovY * 0.5);
    out[0] = f / aspect;
    out[5] = f;
    out[11] = -1;
    out[14] = cam.near;
    return;
  }
  const h = cam.height * 0.5, w = h * aspect, left = -w, right = w, bottom = -h, top = h, near = cam.near, far = cam.far;
  out[0] = 2 / (right - left);
  out[5] = 2 / (top - bottom);
  out[10] = 1 / (far - near);
  out[12] = -(right + left) / (right - left);
  out[13] = -(top + bottom) / (top - bottom);
  out[14] = far / (far - near);
  out[15] = 1;
}

/** Throws EngineError for an unknown projection or orthographic values that give no view volume. */
export function checkProjection(cam: Camera): void {
  if (cam.projection === 'perspective') return;
  if (cam.projection !== 'orthographic') throw new EngineError(`camera.projection must be 'perspective' or 'orthographic', not ${String(cam.projection)}`);
  if (!(cam.height > 0 && cam.height < Infinity)) throw new EngineError(`orthographic camera.height must be positive and finite, not ${cam.height}`);
  if (!(cam.near > 0)) throw new EngineError(`orthographic camera.near must be positive, not ${cam.near}`);
  if (!(cam.far > cam.near && cam.far < Infinity)) throw new EngineError(`orthographic camera.far must be finite and beyond near (${cam.near}), not ${cam.far}`);
}
