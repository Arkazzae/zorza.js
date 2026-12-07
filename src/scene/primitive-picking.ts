// Point and line picking (plan 0.6.0, vertex streams and 3D primitives): which point or segment of a set of point
// and line draws lies under a cursor in one view. The tolerance is what the draw covers on screen: a point of size s
// output pixels, or a line s output pixels wide, is hit within s / 2 of its centre or centre line, plus an optional
// slop. Distances are in output pixels of the view's rectangle, so the internal render scale never changes a pick;
// zoom, the device pixel ratio and the rectangle do, as they change what is drawn.
//
// The view is the camera as drawn without temporal jitter (its view and projection), and its rectangle in output
// pixels from the top left of the destination. A segment is clipped to the camera's view volume in depth (the near
// plane, and an orthographic camera's far plane) in view space, then to the rectangle on screen: only what is drawn
// in the view can be hit. A point is drawn, and hit, only while its centre is in the volume and the rectangle.
//
// Of everything within tolerance the nearest in view depth wins, then the lower instance handle, then the lower
// primitive ordinal: the same answer whatever order the sets are given in. A segment's hit is the point under the
// cursor's projection onto it, interpolated in depth as the rasteriser does (perspective-correct), so its world
// position and depth are where the line is drawn at that pixel.
//
// Allocation-free per pick: scratch lives in this module, results go to a caller-owned PrimitiveHit. Numbers pass
// between its functions through that scratch: a double given to or returned from a call V8 does not inline is boxed.

import { fail } from '../core/assert.ts';
import type { Camera } from './camera.ts';

/** 'points': each vertex of the range; 'segments': pairs of them; 'strip': each vertex joined to the next. */
export type PrimitiveKind = 'points' | 'segments' | 'strip';

/** One draw of points or lines a pick can hit. */
export interface PickPrimitiveSet {
  /** The instance's handle: a tie in depth goes to the lower one. */
  readonly handle: number;
  readonly kind: PrimitiveKind;
  /** x, y, z per vertex, in the set's model space. */
  readonly positions: ArrayLike<number>;
  /** Vertex indices of the draw, or null for vertices in order. */
  readonly indices: ArrayLike<number> | null;
  /** The draw range: its first entry of `indices` (or first vertex) and how many. */
  readonly first: number;
  readonly count: number;
  /** Model to world, a column-major 4 × 4 matrix: 16 numbers of `world` from `worldOffset`, so it can be a view of a table. */
  readonly world: ArrayLike<number>;
  /** Where the matrix starts in `world` (default 0). */
  readonly worldOffset?: number;
  /** Point size or line width in output pixels. */
  readonly size: number;
  /** Points: drawn round (default), hit within a circle; or square, hit within the square they cover. */
  readonly round?: boolean;
}

/** The fields of a set of points or lines as the renderer draws it (src/render/lines.ts LinesDesc) that picking reads. */
export interface PickLinesSource {
  readonly kind: PrimitiveKind;
  readonly positions: ArrayLike<number>;
  readonly indices?: ArrayLike<number> | null;
  readonly first?: number;
  readonly count?: number;
  readonly size?: number;
  readonly round?: boolean;
}

/**
 * The pick set of a drawn set of points or lines (LinesDesc), with the drawing's defaults (the whole range, size 1, round
 * points), placed by `world` at `worldOffset` and answering to `handle`. Load-time: it makes an object.
 */
export function pickSetOfLines(desc: PickLinesSource, handle: number, world: ArrayLike<number>, worldOffset = 0): PickPrimitiveSet {
  const indices = desc.indices ?? null;
  const entries = indices === null ? Math.floor(desc.positions.length / 3) : indices.length;
  const first = desc.first ?? 0;
  return {
    handle, kind: desc.kind, positions: desc.positions, indices, first, count: desc.count ?? entries - first, world, worldOffset,
    size: desc.size ?? 1, round: desc.round ?? true,
  };
}

/** The view a pick is made in: its rectangle in output pixels, from the top left of the destination. */
export interface PickViewport {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What a pick found (createPrimitiveHit). */
export interface PrimitiveHit {
  /** Index of the set hit in the list given, −1 when nothing was hit. */
  set: number;
  handle: number;
  /** 'point' or 'segment'; null when nothing was hit. */
  kind: 'point' | 'segment' | null;
  /** The point's or segment's ordinal in its draw range: vertex k, or segment k (pair k, or vertices k and k + 1 of a strip). */
  ordinal: number;
  /** Distance in front of the camera along its view direction, world units; Infinity when nothing was hit. */
  depth: number;
  /** From the cursor to the point's centre or the segment's centre line, output pixels. */
  distance: number;
  /** World position of the hit. */
  readonly point: Float32Array;
}

export function createPrimitiveHit(): PrimitiveHit {
  return { set: -1, handle: 0, kind: null, ordinal: -1, depth: Infinity, distance: Infinity, point: new Float32Array(3) };
}

export function resetPrimitiveHit(h: PrimitiveHit): PrimitiveHit {
  h.set = -1; h.handle = 0; h.kind = null; h.ordinal = -1; h.depth = Infinity; h.distance = Infinity;
  return h;
}

// Scratch, per pick: the camera's view and projection, two endpoints, the pick's constants, a projected point and a
// candidate hit.
const V = new Float64Array(16);
const P = new Float64Array(16);
/** Endpoints a and b: view xyz, world xyz. */
const A = new Float64Array(6);
const B = new Float64Array(6);
/** The pick's constants: viewport x, y, width, height, cursor x, y, near, far, the set's tolerance. */
const Q = new Float64Array(9);
const QX = 0, QY = 1, QW = 2, QH = 3, QCX = 4, QCY = 5, QNEAR = 6, QFAR = 7, QTOL = 8;
/** A point projected to output pixels (toScreen). */
const R = new Float64Array(2);
/** A candidate: depth, distance, world xyz. */
const C = new Float64Array(5);

/**
 * The nearest point or segment of `sets[0 … count)` within tolerance of the cursor (`cx`, `cy`, output pixels) in
 * `viewport`, seen by `camera` as last updated (updateCamera, with the viewport's aspect); `slop` widens every
 * tolerance by as many output pixels. Writes it to `hit` and returns true, or resets `hit` and returns false (a
 * cursor outside the viewport hits nothing). Throws EngineError for a set whose range or indices leave its vertices.
 */
export function pickPrimitives(
  camera: Camera, viewport: PickViewport, cx: number, cy: number, sets: readonly PickPrimitiveSet[], count: number, hit: PrimitiveHit, slop = 0,
): boolean {
  resetPrimitiveHit(hit);
  const vx = viewport.x, vy = viewport.y, vw = viewport.width, vh = viewport.height;
  if (!(vw > 0 && vh > 0)) fail(`pickPrimitives: viewport ${vw} × ${vh} has no area`);
  if (!(cx >= vx && cx <= vx + vw && cy >= vy && cy <= vy + vh)) return false;
  for (let k = 0; k < 16; k++) { V[k] = camera.view[k]; P[k] = camera.proj[k]; }
  const persp = camera.projection !== 'orthographic';
  Q[QX] = vx; Q[QY] = vy; Q[QW] = vw; Q[QH] = vh; Q[QCX] = cx; Q[QCY] = cy;
  Q[QNEAR] = camera.near; Q[QFAR] = persp ? Infinity : camera.far;
  for (let s = 0; s < count; s++) {
    const set = sets[s];
    const pos = set.positions, idx = set.indices, w = set.world, wo = set.worldOffset ?? 0, n = (pos.length / 3) | 0;
    const first = set.first, len = set.count, end = first + len;
    if (!(Number.isInteger(first) && Number.isInteger(len) && first >= 0 && len >= 0 && end <= (idx === null ? n : idx.length))) {
      fail(`pickPrimitives: set ${s} draws ${first} to ${end - 1}, past its ${idx === null ? `${n} vertices` : `${idx.length} indices`}`);
    }
    Q[QTOL] = set.size * 0.5 + slop;
    const handle = set.handle, kind = set.kind;
    if (kind === 'points') {
      const round = set.round !== false;
      for (let i = first; i < end; i++) {
        load(A, pos, idx, i, n, w, wo, s);
        if (pointCandidate(persp, round)) consider(hit, s, handle, 0, i - first);
      }
    } else {
      const step = kind === 'segments' ? 2 : 1;
      for (let i = first, ordinal = 0; i < end - 1; i += step, ordinal++) {
        load(A, pos, idx, i, n, w, wo, s);
        load(B, pos, idx, i + 1, n, w, wo, s);
        if (segmentCandidate(persp)) consider(hit, s, handle, 1, ordinal);
      }
    }
  }
  return hit.set >= 0;
}

/** Vertex `i` of the range into `out`: view xyz (from the world position), world xyz. */
function load(out: Float64Array, pos: ArrayLike<number>, idx: ArrayLike<number> | null, i: number, n: number, w: ArrayLike<number>, o: number, s: number): void {
  const v = idx === null ? i : idx[i];
  if (!(v >= 0 && v < n)) fail(`pickPrimitives: set ${s} index ${i} is ${v}, not one of its ${n} vertices`);
  const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
  const wx = w[o] * x + w[o + 4] * y + w[o + 8] * z + w[o + 12];
  const wy = w[o + 1] * x + w[o + 5] * y + w[o + 9] * z + w[o + 13];
  const wz = w[o + 2] * x + w[o + 6] * y + w[o + 10] * z + w[o + 14];
  out[0] = V[0] * wx + V[4] * wy + V[8] * wz + V[12];
  out[1] = V[1] * wx + V[5] * wy + V[9] * wz + V[13];
  out[2] = V[2] * wx + V[6] * wy + V[10] * wz + V[14];
  out[3] = wx; out[4] = wy; out[5] = wz;
}

/** Projects view-space point `p` to output pixels in R: clip over w (w is 1 under an orthographic projection). */
function toScreen(p: Float64Array, persp: boolean): void {
  const w = persp ? -p[2] : 1;
  R[0] = Q[QX] + ((P[0] * p[0] + P[4] * p[1] + P[8] * p[2] + P[12]) / w * 0.5 + 0.5) * Q[QW];
  R[1] = Q[QY] + (0.5 - (P[1] * p[0] + P[5] * p[1] + P[9] * p[2] + P[13]) / w * 0.5) * Q[QH];
}

/** The point at A as a candidate in C, if it is drawn and within tolerance (a circle, or for a square point a square). */
function pointCandidate(persp: boolean, round: boolean): boolean {
  const d = -A[2];
  if (d < Q[QNEAR] || d > Q[QFAR]) return false;
  toScreen(A, persp);
  const x = R[0], y = R[1];
  if (x < Q[QX] || x > Q[QX] + Q[QW] || y < Q[QY] || y > Q[QY] + Q[QH]) return false;
  const dx = x - Q[QCX], dy = y - Q[QCY], dist = round ? Math.sqrt(dx * dx + dy * dy) : Math.max(Math.abs(dx), Math.abs(dy));
  if (dist > Q[QTOL]) return false;
  C[0] = d; C[1] = dist; C[2] = A[3]; C[3] = A[4]; C[4] = A[5];
  return true;
}

/** Moves endpoint `p` toward `q` to the parameter t (all six entries). */
function lerpTo(p: Float64Array, q: Float64Array, t: number): void {
  for (let k = 0; k < 6; k++) p[k] += (q[k] - p[k]) * t;
}

/** The segment A–B as a candidate in C, if part of it is drawn and within tolerance. */
function segmentCandidate(persp: boolean): boolean {
  // Clip in depth (view space: depth = −z), where interpolation is linear for both projections.
  const near = Q[QNEAR], far = Q[QFAR];
  let da = -A[2], db = -B[2];
  if ((da < near && db < near) || (da > far && db > far)) return false;
  if (da < near) { lerpTo(A, B, (near - da) / (db - da)); da = near; }
  else if (db < near) { lerpTo(B, A, (near - db) / (da - db)); db = near; }
  if (da > far) { lerpTo(A, B, (da - far) / (da - db)); da = far; }
  else if (db > far) { lerpTo(B, A, (db - far) / (db - da)); db = far; }
  toScreen(A, persp);
  const ax = R[0], ay = R[1];
  toScreen(B, persp);
  const ex = R[0] - ax, ey = R[1] - ay;
  // Clip to the rectangle on screen (Liang–Barsky): the parameters [u0, u1] of the part inside.
  const vx = Q[QX], vy = Q[QY], vw = Q[QW], vh = Q[QH];
  let u0 = 0, u1 = 1;
  for (let k = 0; k < 4; k++) {
    const pk = k === 0 ? -ex : k === 1 ? ex : k === 2 ? -ey : ey;
    const qk = k === 0 ? ax - vx : k === 1 ? vx + vw - ax : k === 2 ? ay - vy : vy + vh - ay;
    if (pk === 0) {
      if (qk < 0) return false;
    } else {
      const r = qk / pk;
      if (pk < 0) { if (r > u1) return false; if (r > u0) u0 = r; }
      else { if (r < u0) return false; if (r < u1) u1 = r; }
    }
  }
  // The cursor's projection onto the visible part, in screen parameters.
  const len2 = ex * ex + ey * ey;
  let u = len2 > 0 ? ((Q[QCX] - ax) * ex + (Q[QCY] - ay) * ey) / len2 : u0;
  if (u < u0) u = u0;
  if (u > u1) u = u1;
  const px = ax + ex * u - Q[QCX], py = ay + ey * u - Q[QCY];
  const dist = Math.sqrt(px * px + py * py);
  if (dist > Q[QTOL]) return false;
  // Perspective-correct: screen parameter u is linear in 1 / w along the segment; w is the depth (1 orthographic).
  const wa = persp ? da : 1, wb = persp ? db : 1;
  const t = u === 0 ? 0 : u === 1 ? 1 : (u / wb) / ((1 - u) / wa + u / wb);
  C[0] = da + (db - da) * t; C[1] = dist;
  C[2] = A[3] + (B[3] - A[3]) * t; C[3] = A[4] + (B[4] - A[4]) * t; C[4] = A[5] + (B[5] - A[5]) * t;
  return true;
}

/**
 * Keeps the candidate in C (kind 0 a point, 1 a segment) if it beats the hit kept: nearer, then the lower handle, then
 * the lower ordinal.
 */
function consider(hit: PrimitiveHit, s: number, handle: number, kind: number, ordinal: number): void {
  const d = C[0];
  if (hit.set >= 0) {
    if (d > hit.depth) return;
    if (d === hit.depth && (handle > hit.handle || (handle === hit.handle && ordinal >= hit.ordinal))) return;
  }
  hit.set = s; hit.handle = handle; hit.kind = kind === 0 ? 'point' : 'segment'; hit.ordinal = ordinal;
  hit.depth = d; hit.distance = C[1];
  hit.point[0] = C[2]; hit.point[1] = C[3]; hit.point[2] = C[4];
}
