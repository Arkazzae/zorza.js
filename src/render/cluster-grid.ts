// Clustered light assignment on the CPU (pure, Node-tested). The view
// frustum is cut into a fixed grid of froxels: CLUSTER_X × CLUSTER_Y screen
// tiles (their pixel size follows the viewport) × CLUSTER_Z depth slices,
// logarithmic between zNear and zFar, with the last slice open-ended (the
// projection has no far plane). Dimensions are fixed at scene build because
// the GPU buffers are bound in group 0, which static bundles capture.
//
// Assignment is one tight pass over the lights in index order. Each light is
// a sphere: position and range for a point light, and for a spot light the
// smallest sphere around its cone (Wronski, "Cull that cone"), which still
// holds every point where the spot term is nonzero. For each light and each
// slice its depth range touches,
// the screen rectangle that bounds every point of the sphere inside that
// slice is found from the largest cross-section disc in the slice projected
// at the slice's two end depths (x/z is monotonic in z, so the extremes are
// at the ends): conservative and cheap. Every (cell, light) pair goes into a
// flat array; a counting sort by cell then builds the per-cell index lists.
// Lights stay in ascending index order inside each cell, so the clustered
// walk sums in the same order as the flat loop.
//
// Fragment side (shaders/forward.wgsl.ts): tile = fragCoord · dims / viewport,
// view depth = near / fragCoord.z (infinite reverse-Z), slice = clamp(
// floor(log2(depth) · scale + bias), 0, Z − 1). Slice and tile bounds are
// padded by EPS on the CPU so float differences at the boundaries never drop
// a light.

import type { Camera } from '../scene-contract/camera.ts';
import { LIGHT_DIRECTIONAL, LIGHT_FLOATS, LIGHT_SPOT, L_COLOR, L_DIR, L_INFO, L_POS } from './lights.ts';

export const CLUSTER_X = 16;
export const CLUSTER_Y = 9;
export const CLUSTER_Z = 24;
export const CLUSTER_CELLS = CLUSTER_X * CLUSTER_Y * CLUSTER_Z;
/** Depth of the first slice boundary's base, metres (everything nearer falls in slice 0). */
export const CLUSTER_Z_NEAR = 0.5;
const EPS = 1e-3;

export interface ClusterGrid {
  readonly dimX: number;
  readonly dimY: number;
  readonly dimZ: number;
  readonly cells: number;
  /** Maximum light-cell pairs; beyond it pairs are dropped and counted in `overflow`. */
  readonly capacity: number;
  readonly pairCell: Uint32Array;
  readonly pairLight: Uint32Array;
  readonly counts: Uint32Array;
  /** Depth boundaries shared by all lights in a dense build, including 0 and Infinity. */
  readonly boundaries: Float64Array;
  /** Per cell (first, count) into `list`. */
  grid: Uint32Array;
  list: Uint32Array;
  /** What the GPU holds (the previous upload), for changed-range uploads. */
  prevGrid: Uint32Array;
  prevList: Uint32Array;
  entries: number;
  prevEntries: number;
  overflow: number;
  /** Slice mapping: slice = floor(log2(depth) · scale + bias). */
  zNear: number;
  zFar: number;
  scale: number;
  bias: number;
}

export function createClusterGrid(capacity: number, dimX = CLUSTER_X, dimY = CLUSTER_Y, dimZ = CLUSTER_Z): ClusterGrid {
  const cells = dimX * dimY * dimZ;
  return {
    dimX, dimY, dimZ, cells, capacity,
    pairCell: new Uint32Array(capacity), pairLight: new Uint32Array(capacity), counts: new Uint32Array(cells),
    boundaries: new Float64Array(dimZ + 1),
    grid: new Uint32Array(cells * 2), list: new Uint32Array(capacity),
    prevGrid: new Uint32Array(cells * 2), prevList: new Uint32Array(capacity),
    entries: 0, prevEntries: 0, overflow: 0, zNear: CLUSTER_Z_NEAR, zFar: CLUSTER_Z_NEAR * 2, scale: 1, bias: 0,
  };
}

/** Slice of a view depth, as the fragment shader computes it. */
export function clusterSlice(g: ClusterGrid, depth: number): number {
  const s = Math.floor(Math.log2(Math.max(depth, 1e-6)) * g.scale + g.bias);
  return s < 0 ? 0 : s >= g.dimZ ? g.dimZ - 1 : s;
}

/** Near boundary (view depth) of slice s; slice 0 starts at 0. */
export function sliceStart(g: ClusterGrid, s: number): number {
  return s <= 0 ? 0 : Math.pow(2, (s - g.bias) / g.scale);
}

/** Far boundary of slice s; the last slice is open-ended. */
export function sliceEnd(g: ClusterGrid, s: number): number {
  return s >= g.dimZ - 1 ? Infinity : Math.pow(2, (s + 1 - g.bias) / g.scale);
}

/**
 * Bounding sphere of light i into sphere[0..3] (centre, radius); radius 0 for
 * lights that never reach a fragment of the local walk (directional).
 */
export function lightSphere(f32: Float32Array, u32: Uint32Array, i: number, sphere: Float64Array): void {
  const o = i * LIGHT_FLOATS;
  const r = f32[o + L_POS + 3];
  sphere[0] = f32[o + L_POS]; sphere[1] = f32[o + L_POS + 1]; sphere[2] = f32[o + L_POS + 2]; sphere[3] = r;
  if (r <= 0 || u32[o + L_INFO] === LIGHT_DIRECTIONAL) { sphere[3] = 0; return; }
  // The kind is info.x's low byte: a shaped light of zorzajs/lights keeps its data's place above it.
  if ((u32[o + L_INFO] & 255) !== LIGHT_SPOT) return;
  // spot = saturate(cos · scale + offset) is zero beyond cos = −offset / scale (the outer cone).
  const scale = f32[o + L_DIR + 3];
  const cosOuter = scale > 0 ? Math.max(-1, Math.min(1, -f32[o + L_COLOR + 3] / scale)) : -1;
  if (cosOuter <= 0) return; // a hemisphere or wider: the range sphere is as good
  const dx = f32[o + L_DIR], dy = f32[o + L_DIR + 1], dz = f32[o + L_DIR + 2];
  let along: number, radius: number;
  if (cosOuter < Math.SQRT1_2) {
    along = cosOuter * r; radius = Math.sqrt(1 - cosOuter * cosOuter) * r;
  } else {
    along = r / (2 * cosOuter); radius = along;
  }
  sphere[0] += dx * along; sphere[1] += dy * along; sphere[2] += dz * along; sphere[3] = radius;
}

const sphere = new Float64Array(4);
/** p00, p11, near and the projection's centre, for assign: a double passed to a function V8 does not inline is boxed. */
const lens = new Float64Array(5);

/**
 * Assigns local lights [0, count) of a light list (lights.ts layout) to
 * cells. `view` is the camera's world-to-view matrix; p00 and p11 are
 * proj[0] and proj[5]; `near` is the camera near plane; `ortho` is true under
 * the orthographic projection, where NDC x and y do not divide by depth.
 * shiftX and shiftY are the projection's centre in NDC.
 * Returns the number of pairs. Allocation-free.
 */
export function buildClusters(
  g: ClusterGrid, f32: Float32Array, u32: Uint32Array, count: number, view: Float32Array, p00: number, p11: number, near: number,
  ortho = false, shiftX = 0, shiftY = 0,
): number {
  lens[0] = p00; lens[1] = p11; lens[2] = near; lens[3] = shiftX; lens[4] = shiftY;
  return assign(g, f32, u32, count, view, ortho);
}

/** buildClusters for a camera, its numbers read here, so that a frame's build allocates nothing. */
export function buildCameraClusters(g: ClusterGrid, f32: Float32Array, u32: Uint32Array, count: number, camera: Camera): number {
  const proj = camera.proj, ortho = proj[15] !== 0;
  lens[0] = proj[0]; lens[1] = proj[5]; lens[2] = camera.near;
  lens[3] = ortho ? proj[12] : -proj[8]; lens[4] = ortho ? proj[13] : -proj[9];
  return assign(g, f32, u32, count, camera.view, ortho);
}

function assign(g: ClusterGrid, f32: Float32Array, u32: Uint32Array, count: number, view: Float32Array, ortho: boolean): number {
  const p00 = lens[0], p11 = lens[1], near = lens[2], shiftX = lens[3], shiftY = lens[4];
  const v0 = view[0], v1 = view[1], v2 = view[2], v4 = view[4], v5 = view[5], v6 = view[6];
  const v8 = view[8], v9 = view[9], v10 = view[10], v12 = view[12], v13 = view[13], v14 = view[14];
  // Depth range covered by the slices this frame: up to the farthest light extent.
  let zFar = g.zNear * 2;
  for (let i = 0; i < count; i++) {
    lightSphere(f32, u32, i, sphere);
    const r = sphere[3];
    if (r <= 0) continue;
    const d = -(v2 * sphere[0] + v6 * sphere[1] + v10 * sphere[2] + v14) + r;
    if (d > zFar) zFar = d;
  }
  g.zFar = zFar;
  g.scale = g.dimZ / Math.log2(zFar / g.zNear);
  g.bias = -Math.log2(g.zNear) * g.scale;
  // The farthest light sets the scale each frame. Share the powers of two
  // across lights, but avoid computing a whole table for a sparse grid.
  const bounds = count >= g.dimZ ? g.boundaries : null;
  if (bounds) {
    for (let s = 1; s < g.dimZ; s++) bounds[s] = sliceStart(g, s);
    bounds[g.dimZ] = Infinity;
  }
  const X = g.dimX, Y = g.dimY, cap = g.capacity, pc = g.pairCell, pl = g.pairLight;
  let n = 0, overflow = 0;
  for (let i = 0; i < count; i++) {
    lightSphere(f32, u32, i, sphere);
    const r = sphere[3];
    if (r <= 0) continue;
    const x = sphere[0], y = sphere[1], z = sphere[2];
    const cx = v0 * x + v4 * y + v8 * z + v12;
    const cy = v1 * x + v5 * y + v9 * z + v13;
    const d = -(v2 * x + v6 * y + v10 * z + v14);
    const zmax = (d + r) * (1 + EPS);
    if (zmax < near) continue;
    const zmin = Math.max((d - r) * (1 - EPS), near);
    const s0 = clusterSlice(g, zmin), s1 = clusterSlice(g, zmax);
    const r2 = r * r;
    for (let s = s0; s <= s1; s++) {
      const za = Math.max((bounds ? bounds[s] : sliceStart(g, s)) * (1 - EPS), zmin);
      const zb = Math.min((bounds ? bounds[s + 1] : sliceEnd(g, s)) * (1 + EPS), zmax);
      if (zb < za) continue;
      const dz = d < za ? za - d : d > zb ? d - zb : 0;
      const rho2 = r2 - dz * dz;
      if (rho2 <= 0) continue;
      const rho = Math.sqrt(rho2);
      const ia = ortho ? 1 : 1 / za, ib = ortho ? 1 : 1 / zb;
      // NDC bounds of the disc of radius rho centred on (cx, cy), seen at depths za and zb (at any depth under orthographic).
      const lx = p00 * (cx - rho), hx = p00 * (cx + rho), ly = p11 * (cy - rho), hy = p11 * (cy + rho);
      const minX = (lx * ia < lx * ib ? lx * ia : lx * ib) - EPS + shiftX, maxX = (hx * ia > hx * ib ? hx * ia : hx * ib) + EPS + shiftX;
      const minY = (ly * ia < ly * ib ? ly * ia : ly * ib) - EPS + shiftY, maxY = (hy * ia > hy * ib ? hy * ia : hy * ib) + EPS + shiftY;
      if (minX > 1 || maxX < -1 || minY > 1 || maxY < -1) continue;
      let x0 = Math.floor((minX * 0.5 + 0.5) * X), x1 = Math.floor((maxX * 0.5 + 0.5) * X);
      // Screen rows run top to bottom: row = (1 − y_ndc) / 2 · Y.
      let y0 = Math.floor((0.5 - maxY * 0.5) * Y), y1 = Math.floor((0.5 - minY * 0.5) * Y);
      if (x0 < 0) x0 = 0; if (x1 > X - 1) x1 = X - 1;
      if (y0 < 0) y0 = 0; if (y1 > Y - 1) y1 = Y - 1;
      for (let ty = y0; ty <= y1; ty++) {
        const row = (s * Y + ty) * X;
        for (let tx = x0; tx <= x1; tx++) {
          if (n < cap) { pc[n] = row + tx; pl[n] = i; n++; } else overflow++;
        }
      }
    }
  }
  // Counting sort by cell, stable: lights stay in index order inside a cell.
  const counts = g.counts, grid = g.grid, list = g.list, cells = g.cells;
  counts.fill(0);
  for (let k = 0; k < n; k++) counts[pc[k]]++;
  let first = 0;
  for (let c = 0; c < cells; c++) {
    grid[c * 2] = first;
    grid[c * 2 + 1] = 0;
    first += counts[c];
  }
  for (let k = 0; k < n; k++) {
    const c = pc[k];
    list[grid[c * 2] + grid[c * 2 + 1]++] = pl[k];
  }
  g.entries = n;
  g.overflow = overflow;
  return n;
}

/**
 * After buildClusters: the [first, end) u32 range of `cur` that differs from
 * `prev` (end ≤ first when equal), comparing `len` words. Writes into out[0..1].
 */
export function changedRange(cur: Uint32Array, prev: Uint32Array, len: number, out: Int32Array): void {
  let a = 0;
  while (a < len && cur[a] === prev[a]) a++;
  if (a === len) { out[0] = 0; out[1] = 0; return; }
  let b = len;
  while (b > a && cur[b - 1] === prev[b - 1]) b--;
  out[0] = a; out[1] = b;
}
