// Pure shadow maths, tested in Node: the reverse-Z orthographic projection,
// spot and point-face view-projections, the atlas transform baked into the
// sampling matrices, practical cascade splits, the depths of a box in an
// orthographic view, stable cascade fitting with coarse texel-aligned
// snapping, and the shadow atlas allocator.
//
// Conventions (ARCHITECTURE §2): reverse-Z, so the light-side end of every
// shadow projection maps to depth 1 and the far end to 0; a receiver is lit
// when its depth is ≥ the stored occluder depth. Spot and point shadows use
// mat4.perspectiveReverseZ (infinite far plane) like the camera.
//
// Everything writes into caller-owned arrays and allocates nothing.

import * as mat4 from '../core/math/mat4.ts';
import type { Camera } from '../scene-contract/camera.ts';

/**
 * Extra texels on each side of a perspective shadow tile, so a PCF kernel
 * centred anywhere inside the light's cone (or a cube face's 90° square)
 * still reads texels of its own tile.
 */
export const SHADOW_KERNEL_MARGIN = 3;
/** Cascades re-fit only when their centre crosses a 1/SNAP_CELLS-width grid cell (texel aligned). */
export const SNAP_CELLS = 8;
/** Smallest atlas tile side in texels. */
export const MIN_TILE = 64;
/** Widest spot cone a shadow projection covers (half-angle of the projection, radians). */
const MAX_SPOT_HALF_FOV = (80 * Math.PI) / 180;

const eye = new Float32Array(3);
const target = new Float32Array(3);
const up = new Float32Array(3);
const proj = new Float32Array(16);
const view = new Float32Array(16);
const tmp = new Float32Array(16);

const orthoBounds = new Float64Array(6);

/**
 * Reverse-Z orthographic projection for a view looking down −Z (WebGPU clip
 * space): view depth `near` (view z = −near) maps to 1, `far` to 0. `near`
 * may be negative (the box may extend behind the view origin).
 */
export function orthoReverseZ(out: Float32Array, left: number, right: number, bottom: number, top: number, near: number, far: number): Float32Array {
  const bounds = orthoBounds;
  bounds[0] = left; bounds[1] = right; bounds[2] = bottom; bounds[3] = top; bounds[4] = near; bounds[5] = far;
  return orthoReverseZAt(out, bounds);
}

function orthoReverseZAt(out: Float32Array, bounds: Float64Array): Float32Array {
  const left = bounds[0], right = bounds[1], bottom = bounds[2], top = bounds[3], near = bounds[4], far = bounds[5];
  out.fill(0);
  out[0] = 2 / (right - left);
  out[5] = 2 / (top - bottom);
  // z_ndc = (far + z_view) / (far − near)
  out[10] = 1 / (far - near);
  out[12] = -(right + left) / (right - left);
  out[13] = -(top + bottom) / (top - bottom);
  out[14] = far / (far - near);
  out[15] = 1;
  return out;
}

/** World-to-view rotation looking along unit direction (dx, dy, dz) from the origin, with a fixed up hint. */
export function lightRotation(out: Float32Array, dx: number, dy: number, dz: number): Float32Array {
  // back = −dir; right = normalize(cross(upHint, back)); up = cross(back, right)
  const bx = -dx, by = -dy, bz = -dz;
  let hx = 0, hy = 1, hz = 0;
  if (by > 0.999 || by < -0.999) { hx = 0; hy = 0; hz = 1; }
  let rx = hy * bz - hz * by, ry = hz * bx - hx * bz, rz = hx * by - hy * bx;
  const rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
  rx /= rl; ry /= rl; rz /= rl;
  const ux = by * rz - bz * ry, uy = bz * rx - bx * rz, uz = bx * ry - by * rx;
  out[0] = rx; out[1] = ux; out[2] = bx; out[3] = 0;
  out[4] = ry; out[5] = uy; out[6] = by; out[7] = 0;
  out[8] = rz; out[9] = uz; out[10] = bz; out[11] = 0;
  out[12] = 0; out[13] = 0; out[14] = 0; out[15] = 1;
  return out;
}

function lookFrom(out: Float32Array, px: number, py: number, pz: number, dx: number, dy: number, dz: number, ux: number, uy: number, uz: number): void {
  eye[0] = px; eye[1] = py; eye[2] = pz;
  target[0] = px + dx; target[1] = py + dy; target[2] = pz + dz;
  up[0] = ux; up[1] = uy; up[2] = uz;
  mat4.lookAt(out, eye, target, up);
}

/**
 * Spot light shadow view-projection: the cone (outer half-angle) plus
 * SHADOW_KERNEL_MARGIN texels on each side, reverse-Z with an infinite far
 * plane. Returns the world size of one texel at one metre along the axis.
 */
export function spotShadowMatrix(
  out: Float32Array, px: number, py: number, pz: number, dx: number, dy: number, dz: number,
  outerAngle: number, near: number, res: number,
): number {
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  dx /= l; dy /= l; dz /= l;
  const parallel = dy > 0.999 || dy < -0.999;
  lookFrom(view, px, py, pz, dx, dy, dz, parallel ? 0 : 0, parallel ? 0 : 1, parallel ? 1 : 0);
  const t = Math.min(Math.tan(Math.min(outerAngle, MAX_SPOT_HALF_FOV)) * (1 + (2 * SHADOW_KERNEL_MARGIN) / res), Math.tan(MAX_SPOT_HALF_FOV));
  mat4.perspectiveReverseZ(proj, 2 * Math.atan(t), 1, near);
  mat4.mul(out, proj, view);
  return (2 * t) / res;
}

/** Cube faces in the order +X −X +Y −Y +Z −Z: view direction and up. */
const FACE_DIR = [1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1];
const FACE_UP = [0, 1, 0, 0, 1, 0, 0, 0, -1, 0, 0, 1, 0, 1, 0, 0, 1, 0];

/**
 * View-projection of cube face `face` (+X −X +Y −Y +Z −Z) of a point light:
 * slightly wider than 90° so a PCF kernel at the face edge stays inside the
 * tile. Returns the world size of one texel at one metre along the face axis.
 */
export function pointFaceMatrix(out: Float32Array, px: number, py: number, pz: number, face: number, near: number, res: number): number {
  const o = face * 3;
  lookFrom(view, px, py, pz, FACE_DIR[o], FACE_DIR[o + 1], FACE_DIR[o + 2], FACE_UP[o], FACE_UP[o + 1], FACE_UP[o + 2]);
  const t = 1 + (2 * SHADOW_KERNEL_MARGIN) / res;
  mat4.perspectiveReverseZ(proj, 2 * Math.atan(t), 1, near);
  mat4.mul(out, proj, view);
  return (2 * t) / res;
}

/** The cube face a direction from the light falls on (major axis), same order as pointFaceMatrix. */
export function cubeFace(x: number, y: number, z: number): number {
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (ax >= ay && ax >= az) return x >= 0 ? 0 : 1;
  if (ay >= az) return y >= 0 ? 2 : 3;
  return z >= 0 ? 4 : 5;
}

/**
 * Bakes the atlas placement into a view-projection: the result maps world
 * positions to homogeneous (u, v, depth, w) of the atlas page, where (u, v)
 * is the page's texture coordinate (origin top-left) of the tile at texel
 * (x, y) with side `size`, on a page of side `page`.
 */
export function atlasTransform(out: Float32Array, viewProj: Float32Array, x: number, y: number, size: number, page: number): Float32Array {
  const s = size / page;
  tmp.fill(0);
  tmp[0] = 0.5 * s;
  tmp[5] = -0.5 * s;
  tmp[10] = 1;
  tmp[12] = 0.5 * s + x / page;
  tmp[13] = 0.5 * s + y / page;
  tmp[15] = 1;
  return mat4.mul(out, tmp, viewProj);
}

/**
 * Practical split scheme (Zhang et al.): far distance of each cascade,
 * blending logarithmic (lambda = 1) and uniform (lambda = 0) splits between
 * `near` and `far`. Writes `count` values to out.
 */
export function cascadeSplits(out: Float32Array, near: number, far: number, count: number, lambda: number): Float32Array {
  const n = Math.max(near, 1e-3);
  for (let i = 1; i <= count; i++) {
    const f = i / count;
    const log = n * Math.pow(far / n, f);
    const uni = n + (far - n) * f;
    out[i - 1] = lambda * log + (1 - lambda) * uni;
  }
  out[count - 1] = far;
  return out;
}

/**
 * View depths at which an orthographic view meets an axis-aligned box `b` (min xyz, max xyz): where the view axis
 * (from p along unit forward f) enters and leaves the box widened on each world axis by the view's half extents
 * there (halfW along unit right r, halfH along unit up u). A point of the box at view depth d inside the view lies
 * within those extents of the axis point at d, so every such d is in the range; the range can be wider. Writes
 * [enter, leave] to out; enter > leave when the axis misses the widened box.
 */
export function orthoBoxDepths(out: Float64Array, b: ArrayLike<number>, input: Float64Array): Float64Array {
  const halfW = input[12], halfH = input[13];
  out[0] = -Infinity; out[1] = Infinity;
  // Keep the slab arithmetic in this loop so doubles do not cross a call per axis.
  for (let i = 0; i < 3; i++) {
    const p = input[i], d = input[3 + i];
    const e = halfW * Math.abs(input[6 + i]) + halfH * Math.abs(input[9 + i]);
    const lo = b[i] - e, hi = b[3 + i] + e;
    if (d === 0) {
      if (p < lo || p > hi) { out[0] = Infinity; out[1] = -Infinity; }
      continue;
    }
    let t0 = (lo - p) / d, t1 = (hi - p) / d;
    if (t0 > t1) { const t = t0; t0 = t1; t1 = t; }
    if (t0 > out[0]) out[0] = t0;
    if (t1 < out[1]) out[1] = t1;
  }
  return out;
}

/** Result of fitCascade (preallocate one per cascade). */
export interface CascadeFit {
  /** World → clip of the cascade (reverse-Z orthographic). */
  readonly viewProj: Float32Array;
  /** Snapped centre (light space x, y, depth), depth range start and width: equal keys mean an identical matrix. */
  readonly key: Float64Array;
  /** Side of the cascade box in metres and of one texel. */
  width: number;
  texel: number;
  /** Radius of the camera slice's bounding sphere. */
  radius: number;
}

export function createCascadeFit(): CascadeFit {
  return { viewProj: new Float32Array(16), key: new Float64Array(5), width: 0, texel: 0, radius: 0 };
}

const cascadeView = new Float32Array(16);
const cascadeDirection = new Float64Array(3).fill(NaN);

/**
 * Fits one cascade to the camera slice [d0, d1] (view depths) for a
 * directional light travelling along unit (lx, ly, lz).
 *
 * Stability: the slice's bounding sphere depends only on d0, d1, the field
 * of view and the aspect ratio, so its radius is the same every frame and
 * rotating the camera does not resize the box. The box centre is snapped in
 * light space to a grid of width/SNAP_CELLS, which is a whole number of
 * texels, so the texel grid never moves by a fraction of a texel (no
 * crawling) and the matrix stays bit-identical until the centre crosses a
 * grid line (so cached static depth stays valid while the camera moves a
 * little). The box is widened so the sphere fits wherever the snapped centre
 * lands. The depth range starts at the nearer of the slice and the scene's
 * static bounds along the light (`sceneNear`, the minimum of dot(p, l) over
 * the scene bounds), so casters between the light and the slice are inside
 * the box and survive near-plane culling.
 */
export function fitCascade(
  fit: CascadeFit, input: Float64Array, res: number, snap: boolean, camera?: Camera, fixedSphere?: Float64Array,
): void {
  const lx = input[10], ly = input[11], lz = input[12], sceneNear = input[13], orthoHalfHeight = input[14];
  // Keep the sphere and light coordinates local. Passing the doubles to a second fit function
  // can box them on every cascade when the engine does not inline that call.
  let wx: number, wy: number, wz: number, r: number;
  if (fixedSphere) {
    wx = fixedSphere[0]; wy = fixedSphere[1]; wz = fixedSphere[2]; r = fixedSphere[3];
    snap = false;
  } else {
    const cx = input[0], cy = input[1], cz = input[2];
    const fx = input[3], fy = input[4], fz = input[5];
    const tanHalfFovY = input[6], aspect = input[7], d0 = input[8], d1 = input[9];
    // Minimal sphere through the slice's near and far corner rings (centre on the view axis). Under the
    // orthographic projection (orthoHalfHeight > 0, tanHalfFovY unused) both rings have the same radius.
    let c: number;
    if (orthoHalfHeight > 0) {
      c = (d0 + d1) * 0.5;
      r = Math.sqrt((d1 - c) * (d1 - c) + orthoHalfHeight * orthoHalfHeight * (1 + aspect * aspect));
    } else {
      const t2 = tanHalfFovY * tanHalfFovY * (1 + aspect * aspect);
      c = Math.min((d0 + d1) * (1 + t2) * 0.5, d1);
      r = Math.sqrt((d1 - c) * (d1 - c) + d1 * d1 * t2);
    }
    wx = cx + fx * c; wy = cy + fy * c; wz = cz + fz * c;
    if (camera !== undefined) {
      const p = camera.proj, v = camera.view;
      const ortho = orthoHalfHeight > 0;
      const sx = ortho ? -p[12] / p[0] : p[8] / p[0];
      const sy = ortho ? -p[13] / p[5] : p[9] / p[5];
      const x = ortho ? sx : sx * c, y = ortho ? sy : sy * c;
      wx += v[0] * x + v[1] * y;
      wy += v[4] * x + v[5] * y;
      wz += v[8] * x + v[9] * y;
      // The perspective slice's near and far rectangles shift by different
      // amounts. Bound the farthest corner of each from the shifted sphere centre.
      if (!ortho) {
        const w = tanHalfFovY * aspect, h = tanHalfFovY;
        const nearX = w * d0 + Math.abs(sx * (d0 - c)), nearY = h * d0 + Math.abs(sy * (d0 - c));
        const farX = w * d1 + Math.abs(sx * (d1 - c)), farY = h * d1 + Math.abs(sy * (d1 - c));
        r = Math.sqrt(Math.max(nearX ** 2 + nearY ** 2 + (d0 - c) ** 2, farX ** 2 + farY ** 2 + (d1 - c) ** 2));
      }
    }
  }
  const last = cascadeDirection, rotation = cascadeView;
  if (lx !== last[0] || ly !== last[1] || lz !== last[2]) {
    lightRotation(rotation, lx, ly, lz);
    last[0] = lx; last[1] = ly; last[2] = lz;
  }
  // Light-space coordinates: x = dot(p, right), y = dot(p, up), depth = dot(p, l).
  const sx0 = rotation[0] * wx + rotation[4] * wy + rotation[8] * wz;
  const sy0 = rotation[1] * wx + rotation[5] * wy + rotation[9] * wz;
  const sd0 = lx * wx + ly * wy + lz * wz;
  // A fixed room or an unsnapped debug view uses the exact sphere diameter.
  const width = snap ? (2 * r * SNAP_CELLS) / (SNAP_CELLS - 1) : 2 * r;
  const g = width / SNAP_CELLS;
  const sx = snap ? Math.round(sx0 / g) * g : sx0, sy = snap ? Math.round(sy0 / g) * g : sy0, sd = snap ? Math.round(sd0 / g) * g : sd0;
  const half = width * 0.5;
  const near = Math.floor(Math.min(sd - half, sceneNear) / g) * g;
  const far = sd + half;
  const bounds = orthoBounds;
  bounds[0] = sx - half; bounds[1] = sx + half; bounds[2] = sy - half; bounds[3] = sy + half;
  bounds[4] = near; bounds[5] = far;
  orthoReverseZAt(proj, bounds);
  mat4.mul(fit.viewProj, proj, rotation);
  fit.key[0] = sx; fit.key[1] = sy; fit.key[2] = sd; fit.key[3] = near; fit.key[4] = width;
  fit.width = width;
  fit.texel = width / res;
  fit.radius = r;
}

/** Placement of every requested tile: page index and texel origin. */
export interface AtlasLayout {
  readonly pages: number;
  readonly page: Int32Array;
  readonly x: Int32Array;
  readonly y: Int32Array;
  /** Tile side actually allocated (power of two, MIN_TILE…pageSize). */
  readonly size: Int32Array;
}

/** Largest power of two ≤ n, clamped to [MIN_TILE, pageSize]. */
export function tileSide(n: number, pageSize: number): number {
  let s = MIN_TILE;
  while (s * 2 <= n && s * 2 <= pageSize) s *= 2;
  return Math.min(s, pageSize);
}

/**
 * Packs square power-of-two tiles into pages of side `pageSize`. Tiles are
 * placed largest first, each page filled in Morton order: with power-of-two
 * sizes in descending order every tile starts on a multiple of its own size,
 * so the packing is gap-free and a page is only opened when the previous one
 * is full. Load time; deterministic for a given request list.
 */
export function allocateAtlas(requests: ArrayLike<number>, pageSize: number): AtlasLayout {
  const n = requests.length;
  const size = new Int32Array(n), page = new Int32Array(n), x = new Int32Array(n), y = new Int32Array(n);
  for (let i = 0; i < n; i++) size[i] = tileSide(requests[i], pageSize);
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => size[b] - size[a] || a - b);
  let pages = 0, used = 0; // used: texels² of the current page
  const area = pageSize * pageSize;
  for (const i of order) {
    const s = size[i], a = s * s;
    if (pages === 0 || used + a > area) { pages++; used = 0; }
    // Morton index of this tile among tiles of side s.
    let m = used / a, tx = 0, ty = 0;
    for (let bit = 0; m > 0; bit++, m = Math.floor(m / 4)) {
      tx |= (m & 1) << bit;
      ty |= ((m >> 1) & 1) << bit;
    }
    page[i] = pages - 1;
    x[i] = tx * s;
    y[i] = ty * s;
    used += a;
  }
  return { pages, page, x, y, size };
}
