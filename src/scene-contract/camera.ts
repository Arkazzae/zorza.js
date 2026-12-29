// Camera with a reverse-Z projection: perspective with an infinite far plane (the default) or orthographic
// between near and far. All matrices are preallocated; updateCamera rewrites them in place.

import { EngineError, fail } from '../core/assert.ts';
import * as mat4 from '../core/math/mat4.ts';
import { ALL_VISIBILITY } from './views.ts';

/** How updateCamera projects the view: perspective (fovY, near) or orthographic (height, near, far). */
export type CameraProjection = 'perspective' | 'orthographic';

/**
 * Output pixels from the top left of this camera's view. createCamera checks that each field is finite and not
 * negative; each update clamps the rectangle into the view (clampSafeArea) and never throws for it.
 */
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
  /**
   * Rewrites the projection each time it is made, before the matrices that follow from it: an off-axis eye, or a
   * projection from outside (column-major, reverse-Z).
   */
  lens?: (proj: Float32Array) => void;
  /** The camera the shadow cascades are fitted to in place of this one; a stereo pair gives both eyes one. */
  shadowCamera?: Camera;
  /**
   * The visibility bits `Engine.frame` and `Engine.start` draw through this camera: what shares none with it is left
   * out, and keeps its shadow. A 32-bit integer, read every frame; in a view list the view's `mask` decides instead.
   * From 0.9.0.
   */
  mask: number;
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
  /** Initial up vector, in world space. Defaults to [0, 1, 0]. */
  up?: readonly [number, number, number];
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
  /** `Camera.mask` (default every bit). From 0.9.0. */
  mask?: number;
}

export function createCamera(optionsOrFov: CameraOptions | number = {}, near = 0.05): Camera {
  const options = typeof optionsOrFov === 'number' ? undefined : optionsOrFov;
  const up = new Float32Array(options?.up ?? [0, 1, 0]);
  const cam: Camera = {
    position: new Float32Array(options?.position ?? [0, 1.5, 4]),
    target: new Float32Array(options?.target ?? [0, 0, 0]), up,
    projection: options?.projection ?? 'perspective',
    fovY: typeof optionsOrFov === 'number' ? optionsOrFov : optionsOrFov.fovY ?? (50 * Math.PI) / 180,
    height: options?.height ?? 10,
    near: options?.near ?? near, far: options?.far ?? 1000, safeArea: options?.safeArea, mask: options?.mask ?? -1, aspect: 1,
    view: mat4.create(), proj: mat4.create(), viewProj: mat4.create(), invViewProj: mat4.create(),
    planes: new Float32Array(24),
  };
  if (cam.safeArea !== undefined) checkSafeArea(cam.safeArea);
  checkProjection(cam);
  // development only {
  checkCameraMask(cam.mask);
  // } development only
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

/** The safe area as the last update placed it (clampSafeArea): x, y, width, height. */
const placed = new Float64Array(4);

/**
 * View, projection, their product and inverse, and the frustum planes, from the camera's fields (cam.aspect set), for a
 * `width` × `height` output (0 × 0 from updateCamera's aspect form). The safe area moves the projection's centre to its
 * own, clamped into the output; without an output size it has nowhere to go and the view stays centred.
 */
function refreshCamera(cam: Camera, width: number, height: number): void {
  const area = cam.safeArea;
  mat4.lookAt(cam.view, cam.position, cam.target, cam.up);
  if (cam.projection !== 'perspective') checkProjection(cam);
  project(cam);
  if (area !== undefined && width >= 1 && height >= 1) {
    const r = placed;
    clampSafeArea(area, width, height, r);
    const dx = (2 * r[0] + r[2]) / width - 1;
    const dy = 1 - (2 * r[1] + r[3]) / height;
    const proj = cam.proj;
    if (cam.projection === 'perspective') {
      proj[8] = dx === 0 ? 0 : -dx;
      proj[9] = dy === 0 ? 0 : -dy;
    } else {
      proj[12] = dx;
      proj[13] = dy;
    }
  }
  cam.lens?.(cam.proj);
  mat4.mul(cam.viewProj, cam.proj, cam.view);
  mat4.invert(cam.invViewProj, cam.viewProj);
  mat4.frustumPlanes(cam.planes, cam.viewProj);
}

/**
 * Throws EngineError unless the area's x, y, width and height are finite and not negative: where the caller hands it
 * over (createCamera, frameBounds). Where it lies against the output is not checked: each update clamps it.
 */
export function checkSafeArea(area: CameraSafeArea): void {
  const { x, y, width, height } = area;
  if (!(x >= 0 && y >= 0 && width >= 0 && height >= 0 && x < Infinity && y < Infinity && width < Infinity && height < Infinity)) {
    fail(`camera.safeArea needs finite, non-negative x, y, width and height, not ${x}, ${y}, ${width} × ${height}`);
  }
}

/**
 * Writes into `out` (x, y, width, height) where a `width` × `height` output (at least 1 × 1) places `area`. An area
 * inside the output, at least a pixel wide and high, is written as it is. Otherwise each edge is clamped into the
 * output, and an area left narrower or lower than a pixel becomes a pixel at its near edge: the optical centre stays
 * inside the view and moves continuously, as when a safe area computed as CSS pixels × devicePixelRatio ends a
 * fraction past a rounded canvas size, or a panel that opens narrows it to nothing. A value that is not a number
 * (assigned after createCamera checked the area) counts as the output's near edge.
 */
export function clampSafeArea(area: CameraSafeArea, width: number, height: number, out: Float64Array): void {
  let x = area.x, w = area.width, y = area.y, h = area.height;
  if (!(x >= 0 && w >= 1 && x + w <= width)) {
    const left = x >= 0 ? (x <= width - 1 ? x : width - 1) : 0, right = x + w;
    w = (right >= left + 1 ? (right <= width ? right : width) : left + 1) - left;
    x = left;
  }
  if (!(y >= 0 && h >= 1 && y + h <= height)) {
    const top = y >= 0 ? (y <= height - 1 ? y : height - 1) : 0, bottom = y + h;
    h = (bottom >= top + 1 ? (bottom <= height ? bottom : height) : top + 1) - top;
    y = top;
  }
  out[0] = x; out[1] = y; out[2] = w; out[3] = h;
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

/** In the development copy, throws EngineError unless `mask` is a 32-bit integer, signed or not, as a view's mask. */
export function checkCameraMask(mask: number): void {
  if (!(Number.isInteger(mask) && mask >= -0x80000000 && mask <= ALL_VISIBILITY)) fail(`camera.mask ${String(mask)} is not a 32-bit integer`);
}

/** Throws EngineError for an unknown projection or orthographic values that give no view volume. */
export function checkProjection(cam: Camera): void {
  if (cam.projection === 'perspective') return;
  if (cam.projection !== 'orthographic') throw new EngineError(`camera.projection must be 'perspective' or 'orthographic', not ${String(cam.projection)}`);
  if (!(cam.height > 0 && cam.height < Infinity)) throw new EngineError(`orthographic camera.height must be positive and finite, not ${cam.height}`);
  if (!(cam.near > 0)) throw new EngineError(`orthographic camera.near must be positive, not ${cam.near}`);
  if (!(cam.far > cam.near && cam.far < Infinity)) throw new EngineError(`orthographic camera.far must be finite and beyond near (${cam.near}), not ${cam.far}`);
}
