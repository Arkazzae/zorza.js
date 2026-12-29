// Visual guides (grid, axes, bounds, camera frusta, light shapes, skeletons, vertex normals), made of line sets
// (Scene.createLines) and so drawn by both backends. Loaded by the first Scene.createGuides. Guides are line sets that
// are not pickable, cast no shadow and take no fog; a mask keeps them to some camera views, `onTop` shows them through
// surfaces. The segment builders below are pure (arrays in, vertices out) so that other tools (a transform gizmo, a
// frame inspector) can draw the same shapes. A builder writes 3 floats a vertex from float `o` of `out`, two vertices a
// segment, and returns the number of vertices it wrote. A guide's update() allocates nothing: it rewrites its arrays.
//
// The frustum corners come from the camera's matrices as last updated (updateCamera, or a frame that drew it), so a
// safe area is taken into account. A perspective camera has no far plane (reverse-Z, infinite), so its frustum ends at
// a chosen length.

import { fail } from '../core/assert.ts';
import { checkVisibilityBits } from '../scene-contract/views.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { Scene } from '../engine.ts';
import type { AnimInstance } from '../anim/world.ts';
import type { LineSet, LineSetOptions } from '../render/line-pass.ts';
import type { LinesDesc } from '../render/lines.ts';
import type { MeshPicker, PickMeshSource } from './mesh-picking.ts';
import type { Instance, readWorldPose } from './instance.ts';
import type { Light } from './light-object.ts';

/** RGBA in linear colour. */
export type GuideColor = ArrayLike<number>;

/** Options of every guide. */
export interface GuideStyle {
  /** Linear RGBA; alpha below 1 blends. Each guide has its own default. */
  readonly color?: GuideColor;
  /** Line width in output pixels (default 1). */
  readonly width?: number;
}

export interface GridOptions extends GuideStyle {
  /** Metres between lines (default 1). */
  readonly spacing?: number;
  /** Half the side of the square, metres (default 10). */
  readonly extent?: number;
  /** Every `major`-th line from the centre is drawn in `majorColor` (default 10). */
  readonly major?: number;
  readonly majorColor?: GuideColor;
  /** Centre of the grid in the XZ plane (default the origin). Read at each update(). */
  readonly position?: ArrayLike<number>;
}

export interface AxesOptions {
  /** Length of each axis, metres (default 1). */
  readonly size?: number;
  readonly width?: number;
  /** Follow this object's position and rotation; else `position` and `quaternion`, read at each update(). */
  readonly object?: Instance;
  readonly position?: ArrayLike<number>;
  readonly quaternion?: ArrayLike<number>;
}

export interface BoundsOptions extends GuideStyle {
  /** The box follows the object's rotation (default false: the world axis-aligned box of that box). */
  readonly oriented?: boolean;
}

export interface FrustumOptions extends GuideStyle {
  /** View depth of the far rectangle, metres (default 10). An orthographic camera stops at its own far plane. */
  readonly length?: number;
}

export interface LightGuideOptions extends GuideStyle {
  /** Directional light only: where the arrow starts (default the origin). Read at each update(). */
  readonly position?: ArrayLike<number>;
  /** Directional light only: length of the arrow, metres (default 1). */
  readonly length?: number;
}

export interface NormalsOptions extends GuideStyle {
  /** Length of each normal, metres (default 0.1). */
  readonly length?: number;
  /**
   * The mesh description the object was made from, to draw its stored normals (static layout). Without it the guide
   * computes area-weighted normals from the triangles, which are not the authored ones across hard edges.
   */
  readonly mesh?: PickMeshSource;
}

/** One helper. update() reads its source again; a guide of a removed object or light throws from update(). */
export interface Guide {
  update(): void;
  visible: boolean;
  /** Frees its line sets. A second call does nothing. */
  remove(): void;
  /** False after remove() or scene destruction. */
  readonly alive: boolean;
}

export interface GuidesOptions {
  /** Visibility bits of every guide: drawn only in camera views whose mask overlaps them (default every view). */
  readonly mask?: number;
  /** Draw the guides over everything (default false). */
  readonly onTop?: boolean;
}

/** The guides of one scene (Scene.createGuides). */
export interface Guides {
  /** The visibility bits of every guide, or undefined for every view. Write it to move them to another view. */
  mask: number | undefined;
  grid(options?: GridOptions): Guide;
  axes(options?: AxesOptions): Guide;
  /** The box of the object's mesh (rest shape for skinned and morphed meshes); every part of a model instance. */
  bounds(object: Instance, options?: BoundsOptions): Guide;
  /** `camera` must be updated (updateCamera, or a frame that drew it) before this and each update(). */
  frustum(camera: Camera, options?: FrustumOptions): Guide;
  /** A spot light's cones, a point light's range, a directional light's direction; follows the light's kind. */
  light(light: Light, options?: LightGuideOptions): Guide;
  /** The joints and bones of a model instance with a skeleton, in the pose of the last animation update. */
  skeleton(model: Instance, options?: GuideStyle): Guide;
  /** The vertex normals of an object whose mesh says `pick: true`, at its pose (not its skinned or morphed shape). */
  normals(object: Instance, options?: NormalsOptions): Guide;
  /** Removes every guide. A second call does nothing. */
  remove(): void;
}

/** A pose as readWorldPose writes it: position, uniform scale, quaternion, per-axis ratios. */
const POSE_FLOATS = 11;
/** Segments a circle is drawn with. */
export const CIRCLE_SEGMENTS = 32;
/** The most vertices spotSegments, pointSegments and directionalSegments write. */
export const SPOT_VERTICES = CIRCLE_SEGMENTS * 4 + 8;
export const POINT_LIGHT_VERTICES = CIRCLE_SEGMENTS * 6;
export const DIRECTIONAL_VERTICES = CIRCLE_SEGMENTS * 2 + 10;

// ---- pure builders -------------------------------------------------------------------------------------------------

function vertex(out: Float32Array, o: number, x: number, y: number, z: number): void {
  out[o] = x; out[o + 1] = y; out[o + 2] = z;
}

/** Writes the world position of local point (x, y, z) under `pose` (position, scale, quaternion, ratios). */
export function posePoint(out: Float32Array | Float64Array, o: number, pose: ArrayLike<number>, x: number, y: number, z: number): void {
  const sx = x * pose[3] * pose[8], sy = y * pose[3] * pose[9], sz = z * pose[3] * pose[10];
  const qx = pose[4], qy = pose[5], qz = pose[6], qw = pose[7];
  const tx = 2 * (qy * sz - qz * sy), ty = 2 * (qz * sx - qx * sz), tz = 2 * (qx * sy - qy * sx);
  out[o] = pose[0] + sx + qw * tx + qy * tz - qz * ty;
  out[o + 1] = pose[1] + sy + qw * ty + qz * tx - qx * tz;
  out[o + 2] = pose[2] + sz + qw * tz + qx * ty - qy * tx;
}

/** Writes `p` seen in the local frame of `pose` (the inverse of posePoint; a zero scale gives 0 on that axis). */
function localPoint(out: Float64Array, pose: ArrayLike<number>, x: number, y: number, z: number): void {
  const dx = x - pose[0], dy = y - pose[1], dz = z - pose[2];
  const qx = -pose[4], qy = -pose[5], qz = -pose[6], qw = pose[7];
  const tx = 2 * (qy * dz - qz * dy), ty = 2 * (qz * dx - qx * dz), tz = 2 * (qx * dy - qy * dx);
  const sx = pose[3] * pose[8], sy = pose[3] * pose[9], sz = pose[3] * pose[10];
  out[0] = sx === 0 ? 0 : (dx + qw * tx + qy * tz - qz * ty) / sx;
  out[1] = sy === 0 ? 0 : (dy + qw * ty + qz * tx - qx * tz) / sy;
  out[2] = sz === 0 ? 0 : (dz + qw * tz + qx * ty - qy * tx) / sz;
}

/** The number of vertices gridSegments writes. */
export function gridVertexCount(spacing: number, extent: number): number {
  return (2 * Math.floor(extent / spacing + 1e-9) + 1) * 4;
}

/**
 * A grid in the XZ plane around `center`: lines every `spacing` metres each way, `extent` metres from the centre, and
 * their colours in `colors` (4 floats a vertex), every `major`-th line from the centre in `majorColor`.
 */
export function gridSegments(
  out: Float32Array, colors: Float32Array, center: ArrayLike<number>, spacing: number, extent: number, major: number,
  color: ArrayLike<number>, majorColor: ArrayLike<number>,
): number {
  const n = Math.floor(extent / spacing + 1e-9), cx = center[0], cy = center[1], cz = center[2];
  let v = 0;
  for (let k = -n; k <= n; k++) {
    const d = k * spacing, c = k % major === 0 ? majorColor : color;
    vertex(out, v * 3, cx + d, cy, cz - extent);
    vertex(out, v * 3 + 3, cx + d, cy, cz + extent);
    vertex(out, v * 3 + 6, cx - extent, cy, cz + d);
    vertex(out, v * 3 + 9, cx + extent, cy, cz + d);
    for (let i = 0; i < 16; i++) colors[v * 4 + i] = c[i % 4];
    v += 4;
  }
  return v;
}

/** The three axes of `pose`, `size` metres long: X, Y, Z, two vertices each. */
export function axisSegments(out: Float32Array, o: number, pose: ArrayLike<number>, size: number): number {
  for (let a = 0; a < 3; a++) {
    posePoint(out, o + a * 6, pose, 0, 0, 0);
    posePoint(out, o + a * 6 + 3, pose, a === 0 ? size : 0, a === 1 ? size : 0, a === 2 ? size : 0);
  }
  return 6;
}

/**
 * The 8 corners of the box `min` to `max` under `pose`: corner i takes max x for bit 0, max y for bit 1, max z for
 * bit 2 (the order boxSegments takes).
 */
export function boxCorners(out: Float32Array | Float64Array, pose: ArrayLike<number>, min: ArrayLike<number>, max: ArrayLike<number>): void {
  for (let i = 0; i < 8; i++) posePoint(out, i * 3, pose, i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]);
}

/** The 12 edges of the box or frustum whose corners are in boxCorners' order. */
export function boxSegments(out: Float32Array, o: number, corners: ArrayLike<number>): number {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    for (let bit = 1; bit < 8; bit <<= 1) {
      if (i & bit) continue;
      const j = i | bit;
      vertex(out, o + v * 3, corners[i * 3], corners[i * 3 + 1], corners[i * 3 + 2]);
      vertex(out, o + v * 3 + 3, corners[j * 3], corners[j * 3 + 1], corners[j * 3 + 2]);
      v += 2;
    }
  }
  return v;
}

/**
 * The corners of the frustum of `invViewProj` between NDC depths zNear and zFar (reverse-Z), in boxCorners' order
 * (bit 0: right, bit 1: top, bit 2: far).
 */
export function frustumCorners(out: Float32Array | Float64Array, invViewProj: ArrayLike<number>, zNear: number, zFar: number): void {
  const m = invViewProj;
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? 1 : -1, y = i & 2 ? 1 : -1, z = i & 4 ? zFar : zNear;
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    out[i * 3] = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
    out[i * 3 + 1] = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
    out[i * 3 + 2] = (m[2] * x + m[6] * y + m[10] * z + m[14]) / w;
  }
}

/** A circle of `radius` around (cx, cy, cz) in the plane of the unit axes `basis` [u, v] (six numbers). */
function circle(out: Float32Array, o: number, cx: number, cy: number, cz: number, basis: ArrayLike<number>, radius: number): number {
  for (let i = 0; i < CIRCLE_SEGMENTS * 2; i++) {
    const a = (((i + 1) >> 1) % CIRCLE_SEGMENTS) * (2 * Math.PI / CIRCLE_SEGMENTS);
    const c = Math.cos(a) * radius, s = Math.sin(a) * radius;
    vertex(out, o + i * 3, cx + basis[0] * c + basis[3] * s, cy + basis[1] * c + basis[4] * s, cz + basis[2] * c + basis[5] * s);
  }
  return CIRCLE_SEGMENTS * 2;
}

/** Two unit axes [u, v] perpendicular to the unit axis d and to each other. */
function planeBasis(out: Float64Array, dx: number, dy: number, dz: number): void {
  // u = d × up, with x as `up` near the poles.
  const pole = Math.abs(dy) > 0.99;
  let ux = pole ? 0 : -dz, uy = pole ? dz : 0, uz = pole ? -dy : dx;
  const n = Math.hypot(ux, uy, uz);
  ux /= n; uy /= n; uz /= n;
  out[0] = ux; out[1] = uy; out[2] = uz;
  out[3] = dy * uz - dz * uy; out[4] = dz * ux - dx * uz; out[5] = dx * uy - dy * ux;
}

const basis = new Float64Array(6);
const AXIS_PLANES = [new Float64Array([1, 0, 0, 0, 1, 0]), new Float64Array([0, 1, 0, 0, 0, 1]), new Float64Array([0, 0, 1, 1, 0, 0])];

/**
 * A spot light: the outer cone as a rim circle at distance `range` from `position` (the circle where the cone meets
 * the range sphere), four lines to it, and the inner rim when `inner` is above 0. `direction` need not be a unit
 * vector. `cone` is [range, inner, outer], the angles half-angles in radians (an array, so a moving light's numbers
 * are not boxed on the way).
 */
export function spotSegments(out: Float32Array, position: ArrayLike<number>, direction: ArrayLike<number>, cone: ArrayLike<number>): number {
  const range = cone[0], inner = cone[1], outer = cone[2];
  const n = Math.hypot(direction[0], direction[1], direction[2]);
  const dx = direction[0] / n, dy = direction[1] / n, dz = direction[2] / n;
  const px = position[0], py = position[1], pz = position[2];
  planeBasis(basis, dx, dy, dz);
  const h = range * Math.cos(outer), r = range * Math.sin(outer);
  let v = circle(out, 0, px + dx * h, py + dy * h, pz + dz * h, basis, r);
  for (let i = 0; i < 4; i++) {
    const c = i === 0 ? r : i === 2 ? -r : 0, s = i === 1 ? r : i === 3 ? -r : 0;
    vertex(out, v * 3, px, py, pz);
    vertex(out, v * 3 + 3, px + dx * h + basis[0] * c + basis[3] * s, py + dy * h + basis[1] * c + basis[4] * s, pz + dz * h + basis[2] * c + basis[5] * s);
    v += 2;
  }
  if (inner > 0) {
    const hi = range * Math.cos(inner);
    v += circle(out, v * 3, px + dx * hi, py + dy * hi, pz + dz * hi, basis, range * Math.sin(inner));
  }
  return v;
}

/** A point light's range, cone[0]: a circle of that radius in each axis plane. */
export function pointSegments(out: Float32Array, position: ArrayLike<number>, cone: ArrayLike<number>): number {
  const range = cone[0];
  let v = 0;
  for (let i = 0; i < 3; i++) v += circle(out, v * 3, position[0], position[1], position[2], AXIS_PLANES[i], range);
  return v;
}

/** A directional light: an arrow of `length` from `position` along `direction`, and a disc outline at its start. */
export function directionalSegments(out: Float32Array, position: ArrayLike<number>, direction: ArrayLike<number>, length: number): number {
  const n = Math.hypot(direction[0], direction[1], direction[2]);
  const dx = direction[0] / n, dy = direction[1] / n, dz = direction[2] / n;
  const px = position[0], py = position[1], pz = position[2];
  const tx = px + dx * length, ty = py + dy * length, tz = pz + dz * length;
  planeBasis(basis, dx, dy, dz);
  vertex(out, 0, px, py, pz);
  vertex(out, 3, tx, ty, tz);
  let v = 2;
  const head = length * 0.15, bx = tx - dx * head, by = ty - dy * head, bz = tz - dz * head;
  for (let i = 0; i < 4; i++) {
    const c = (i === 0 ? head : i === 2 ? -head : 0) * 0.5, s = (i === 1 ? head : i === 3 ? -head : 0) * 0.5;
    vertex(out, v * 3, tx, ty, tz);
    vertex(out, v * 3 + 3, bx + basis[0] * c + basis[3] * s, by + basis[1] * c + basis[4] * s, bz + basis[2] * c + basis[5] * s);
    v += 2;
  }
  return v + circle(out, v * 3, px, py, pz, basis, length * 0.25);
}

/**
 * Bones and joints of a posed skeleton: each joint's world position into `joints` (3 floats each), a segment from each
 * joint's parent to it into `out`. `model` holds the joints' model-space 3×4 rows (AnimInstance.model), `pose` the
 * object's. Returns the segment vertices.
 */
export function skeletonSegments(
  out: Float32Array, joints: Float32Array, model: ArrayLike<number>, parents: ArrayLike<number>, pose: ArrayLike<number>,
): number {
  const n = parents.length;
  for (let j = 0; j < n; j++) posePoint(joints, j * 3, pose, model[j * 12 + 3], model[j * 12 + 7], model[j * 12 + 11]);
  let v = 0;
  for (let j = 0; j < n; j++) {
    const p = parents[j];
    if (p < 0) continue;
    vertex(out, v * 3, joints[p * 3], joints[p * 3 + 1], joints[p * 3 + 2]);
    vertex(out, v * 3 + 3, joints[j * 3], joints[j * 3 + 1], joints[j * 3 + 2]);
    v += 2;
  }
  return v;
}

/** Area-weighted unit normals per vertex from a triangle list (3 indices a triangle). Allocates. */
export function vertexNormals(positions: ArrayLike<number>, indices: ArrayLike<number>): Float32Array {
  const out = new Float32Array(positions.length);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (let k = 0; k < 3; k++) {
      const i = indices[t + k] * 3;
      out[i] += nx; out[i + 1] += ny; out[i + 2] += nz;
    }
  }
  for (let i = 0; i < out.length; i += 3) {
    const n = Math.hypot(out[i], out[i + 1], out[i + 2]);
    if (n > 0) { out[i] /= n; out[i + 1] /= n; out[i + 2] /= n; }
  }
  return out;
}

/**
 * One segment per vertex, `length` metres along its normal, under `pose`. Normals transform by the inverse scale, so a
 * stretched or mirrored object keeps them perpendicular to its surface.
 */
export function normalSegments(out: Float32Array, positions: ArrayLike<number>, normals: ArrayLike<number>, pose: ArrayLike<number>, length: number): number {
  const sx = pose[3] * pose[8], sy = pose[3] * pose[9], sz = pose[3] * pose[10];
  const qx = pose[4], qy = pose[5], qz = pose[6], qw = pose[7];
  let v = 0;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    posePoint(out, v * 3, pose, positions[i], positions[i + 1], positions[i + 2]);
    const nx = sx === 0 ? 0 : normals[i] / sx, ny = sy === 0 ? 0 : normals[i + 1] / sy, nz = sz === 0 ? 0 : normals[i + 2] / sz;
    const tx = 2 * (qy * nz - qz * ny), ty = 2 * (qz * nx - qx * nz), tz = 2 * (qx * ny - qy * nx);
    const rx = nx + qw * tx + qy * tz - qz * ty, ry = ny + qw * ty + qz * tx - qx * tz, rz = nz + qw * tz + qx * ty - qy * tx;
    const n = Math.hypot(rx, ry, rz), k = n > 0 ? length / n : 0;
    vertex(out, v * 3 + 3, out[v * 3] + rx * k, out[v * 3 + 1] + ry * k, out[v * 3 + 2] + rz * k);
    v += 2;
  }
  return v;
}

/** The stored normals of a static-layout mesh (octahedral snorm16 at byte 8 of 24; ARCHITECTURE §5). */
function storedNormals(mesh: PickMeshSource, where: string): Float32Array {
  if (mesh.layout !== 'static' || mesh.vertices.byteLength !== mesh.vertexCount * 24) fail(`${where}: mesh ${mesh.name} is not in the static vertex layout`);
  const view = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
  const out = new Float32Array(mesh.vertexCount * 3);
  for (let i = 0; i < mesh.vertexCount; i++) {
    let x = Math.max(view.getInt16(i * 24 + 8, true) / 32767, -1), y = Math.max(view.getInt16(i * 24 + 10, true) / 32767, -1);
    const z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) {
      const ox = x;
      x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1);
      y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1);
    }
    const n = Math.hypot(x, y, z);
    out[i * 3] = x / n; out[i * 3 + 1] = y / n; out[i * 3 + 2] = z / n;
  }
  return out;
}

// ---- the guides ----------------------------------------------------------------------------------------------------

/** What Scene.createGuides hands this module (src/engine-scene.ts). */
export interface GuideHost {
  readonly scene: Scene;
  /** The scene's picker, for vertex normals; null in a scene where no mesh says `pick: true`. */
  readonly picker: MeshPicker | null;
  readonly readWorldPose: typeof readWorldPose;
}

/** A model instance's parts and animated instance (src/engine-models.ts); plain objects have neither. */
type ModelObject = Instance & { readonly _modelParts?: readonly Instance[]; readonly _anim?: AnimInstance | null };

/** A description the guide rewrites and hands to update() again. */
interface Desc {
  kind: 'segments' | 'points';
  positions: Float32Array;
  colors?: Float32Array;
  color?: ArrayLike<number>;
  size: number;
  count: number;
}

const YELLOW = [1, 0.7, 0.1, 1], GREY = [0.18, 0.18, 0.18, 1], LIGHT_GREY = [0.45, 0.45, 0.45, 1];
const WHITE = [0.8, 0.8, 0.8, 1], AMBER = [1, 0.55, 0.15, 1], CYAN = [0.1, 0.8, 1, 1], MAGENTA = [1, 0.15, 0.7, 1];

function positive(v: number, what: string): number {
  return typeof v === 'number' && v > 0 && v < Infinity ? v : fail(`guides: ${what} must be a positive finite number, not ${String(v)}`);
}

const desc = (vertices: number, style: GuideStyle, fallback: ArrayLike<number>, kind: Desc['kind'] = 'segments'): Desc => ({
  kind, positions: new Float32Array(vertices * 3), color: style.color ?? fallback, size: style.width ?? 1, count: 0,
});

const AXIS_COLORS = new Float32Array([
  1, 0.05, 0.05, 1, 1, 0.05, 0.05, 1,
  0.1, 0.8, 0.1, 1, 0.1, 0.8, 0.1, 1,
  0.1, 0.3, 1, 1, 0.1, 0.3, 1, 1,
]);

export function createGuides(host: GuideHost, options: GuidesOptions = {}): Guides {
  // instance.ts's, handed over with the scene: an import of it from this module would add a file to every 3D start.
  const { scene, readWorldPose } = host;
  if (options.mask !== undefined) checkVisibilityBits(options.mask, 'createGuides');
  const onTop = options.onTop === true;
  let mask = options.mask;
  const live = new Map<Guide, readonly LineSet[]>();
  let serial = 0;

  const setOptions = (name: string): LineSetOptions => ({ label: `guide.${name}.${serial++}`, fog: false, onTop, mask });

  /** A guide over `descs`: `fill` rewrites them (positions and count); update() then hands them to the sets. */
  function guide(name: string, descs: readonly Desc[], fill: () => void): Guide {
    fill();
    const sets: LineSet[] = [];
    try {
      for (let i = 0; i < descs.length; i++) sets.push(scene.createLines(descs[i] as LinesDesc, setOptions(name)));
    } catch (error) {
      for (const s of sets) s.remove();
      throw error;
    }
    let visible = true;
    const g: Guide = {
      get alive() { return sets[0].alive; },
      get visible() { return visible; },
      set visible(v) {
        visible = v;
        for (let i = 0; i < sets.length; i++) sets[i].visible = v;
      },
      update() {
        if (!sets[0].alive) fail(`guides.${name}.update: the guide was removed`);
        fill();
        for (let i = 0; i < sets.length; i++) sets[i].update(descs[i] as LinesDesc);
      },
      remove() {
        for (const s of sets) s.remove();
        live.delete(g);
      },
    };
    live.set(g, sets);
    return g;
  }

  const slotOf = (object: Instance, what: string): number => {
    if (!object?.alive) fail(`guides.${what}: expected a live object of the scene`);
    return object.slot;
  };

  return {
    get mask() { return mask; },
    set mask(bits) {
      if (bits !== undefined) checkVisibilityBits(bits, 'guides.mask');
      mask = bits;
      for (const sets of live.values()) for (const s of sets) s.mask = bits ?? 0xffffffff;
    },

    grid(o = {}) {
      const spacing = positive(o.spacing ?? 1, 'grid spacing'), extent = positive(o.extent ?? 10, 'grid extent');
      const major = o.major ?? 10;
      if (!(Number.isInteger(major) && major >= 1)) fail(`guides: grid major must be a whole number of 1 or more, not ${String(major)}`);
      if (!(extent / spacing <= 10000)) fail(`guides: a grid of ${extent} m every ${spacing} m has too many lines`);
      const vertices = gridVertexCount(spacing, extent);
      const d: Desc = { kind: 'segments', positions: new Float32Array(vertices * 3), colors: new Float32Array(vertices * 4), size: o.width ?? 1, count: vertices };
      const origin = [0, 0, 0];
      return guide('grid', [d], () => {
        gridSegments(d.positions, d.colors!, o.position ?? origin, spacing, extent, major, o.color ?? GREY, o.majorColor ?? LIGHT_GREY);
      });
    },

    axes(o = {}) {
      const size = positive(o.size ?? 1, 'axes size');
      const d: Desc = { kind: 'segments', positions: new Float32Array(18), colors: AXIS_COLORS, size: o.width ?? 2, count: 6 };
      const pose = new Float64Array(POSE_FLOATS);
      return guide('axes', [d], () => {
        if (o.object !== undefined) {
          readWorldPose(o.object, pose);
          pose[3] = 1; pose[8] = 1; pose[9] = 1; pose[10] = 1;
        } else {
          const p = o.position, q = o.quaternion;
          for (let k = 0; k < 3; k++) pose[k] = p ? p[k] : 0;
          for (let k = 0; k < 4; k++) pose[4 + k] = q ? q[k] : k === 3 ? 1 : 0;
          pose[3] = 1; pose[8] = 1; pose[9] = 1; pose[10] = 1;
        }
        axisSegments(d.positions, 0, pose, size);
      });
    },

    bounds(object, o = {}) {
      slotOf(object, 'bounds');
      const oriented = o.oriented === true;
      const d = desc(24, o, YELLOW);
      d.count = 24;
      const pose = new Float64Array(POSE_FLOATS), first = new Float64Array(POSE_FLOATS);
      const min = new Float64Array(3), max = new Float64Array(3), corners = new Float64Array(24), local = new Float64Array(3);
      const lo = new Float64Array(3), hi = new Float64Array(3);
      return guide('bounds', [d], () => {
        const parts = (object as ModelObject)._modelParts;
        const count = parts === undefined ? 1 : parts.length;
        const internal = scene.internal;
        readWorldPose(object, first);
        min.fill(Infinity);
        max.fill(-Infinity);
        for (let i = 0; i < count; i++) {
          const part = parts === undefined ? object : parts[i];
          const slot = slotOf(part, 'bounds'), mesh = internal.dynamic.mesh[slot] * 6, boxes = internal.arena.aabbs;
          for (let k = 0; k < 3; k++) { lo[k] = boxes[mesh + k]; hi[k] = boxes[mesh + 3 + k]; }
          readWorldPose(part, pose);
          boxCorners(corners, pose, lo, hi);
          for (let c = 0; c < 8; c++) {
            // Oriented: the box of every part in the first part's frame; else in the world.
            if (oriented) localPoint(local, first, corners[c * 3], corners[c * 3 + 1], corners[c * 3 + 2]);
            else { local[0] = corners[c * 3]; local[1] = corners[c * 3 + 1]; local[2] = corners[c * 3 + 2]; }
            for (let k = 0; k < 3; k++) {
              if (local[k] < min[k]) min[k] = local[k];
              if (local[k] > max[k]) max[k] = local[k];
            }
          }
        }
        if (oriented) boxCorners(corners, first, min, max);
        else for (let c = 0; c < 8; c++) {
          corners[c * 3] = c & 1 ? max[0] : min[0]; corners[c * 3 + 1] = c & 2 ? max[1] : min[1]; corners[c * 3 + 2] = c & 4 ? max[2] : min[2];
        }
        boxSegments(d.positions, 0, corners);
      });
    },

    frustum(camera, o = {}) {
      const length = positive(o.length ?? 10, 'frustum length');
      const d = desc(24, o, WHITE);
      d.count = 24;
      const corners = new Float64Array(24);
      return guide('frustum', [d], () => {
        const ortho = camera.projection === 'orthographic';
        if (!(length > camera.near)) fail(`guides: frustum length ${length} must be beyond the camera's near plane ${camera.near}`);
        // Reverse-Z: the near plane is 1; a perspective depth d is near / d, an orthographic one linear to 0 at far.
        const far = ortho ? (camera.far - Math.min(length, camera.far)) / (camera.far - camera.near) : camera.near / length;
        frustumCorners(corners, camera.invViewProj, 1, far);
        boxSegments(d.positions, 0, corners);
      });
    },

    light(light, o = {}) {
      if (!light?.alive) fail('guides.light: expected a live light of the scene');
      const length = positive(o.length ?? 1, 'light arrow length');
      const d = desc(Math.max(SPOT_VERTICES, POINT_LIGHT_VERTICES, DIRECTIONAL_VERTICES), o, AMBER);
      const origin = [0, 0, 0], cone = new Float64Array(3);
      return guide('light', [d], () => {
        const kind = light.kind;
        if (kind !== 'directional') cone[0] = light.range;
        if (kind === 'spot') { cone[1] = light.innerAngle; cone[2] = light.outerAngle; }
        d.count = kind === 'spot' ? spotSegments(d.positions, light.position, light.direction, cone)
          : kind === 'point' ? pointSegments(d.positions, light.position, cone)
            : directionalSegments(d.positions, o.position ?? origin, light.direction, length);
      });
    },

    skeleton(model, o = {}) {
      slotOf(model, 'skeleton');
      const source = (model as ModelObject)._anim;
      if (source === null || source === undefined) fail('guides.skeleton: the object is not a model instance with a skeleton');
      const parents = source.skeleton.parents, n = parents.length;
      const bones = desc(n * 2, o, CYAN), joints = desc(n, o, CYAN, 'points');
      joints.size = (o.width ?? 1) * 5;
      joints.count = n;
      const pose = new Float64Array(POSE_FLOATS);
      return guide('skeleton', [bones, joints], () => {
        readWorldPose(model, pose);
        if (!source.alive) fail('guides.skeleton: the model was removed');
        bones.count = skeletonSegments(bones.positions, joints.positions, source.model, parents, pose);
      });
    },

    normals(object, o = {}) {
      const slot = slotOf(object, 'normals');
      const length = positive(o.length ?? 0.1, 'normal length');
      // The picking copies go by arena index, as the slots name their meshes.
      const mesh = host.picker?.meshes[scene.internal.dynamic.mesh[slot]];
      if (!mesh) fail('guides.normals: the mesh of the object keeps no vertex data; give it `pick: true`');
      if (o.mesh !== undefined && o.mesh.vertexCount * 3 !== mesh.positions.length) {
        fail(`guides.normals: mesh ${o.mesh.name} has ${o.mesh.vertexCount} vertices, the object's has ${mesh.positions.length / 3}`);
      }
      // A posed mesh's copy is its latest pose as floats, read live; any other holds the stored 16-bit values
      // (mesh-picking.ts).
      const positions = mesh.posed !== null ? mesh.positions as Float32Array
        : Float32Array.from(mesh.positions, (v, i) => mesh.lo[i % 3] + (v / 65535) * mesh.extent[i % 3]);
      const normals = o.mesh === undefined ? vertexNormals(positions, mesh.indices) : storedNormals(o.mesh, 'guides.normals');
      const d = desc(positions.length / 3 * 2, o, MAGENTA);
      const pose = new Float64Array(POSE_FLOATS);
      return guide('normals', [d], () => {
        readWorldPose(object, pose);
        d.count = normalSegments(d.positions, positions, normals, pose, length);
      });
    },

    remove() {
      for (const g of [...live.keys()]) g.remove();
    },
  };
}
