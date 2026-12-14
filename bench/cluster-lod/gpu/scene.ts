// The pilot's scene: a square field of instances of one archive, a camera path across it, the Frame uniform of
// draw.wgsl.ts, and the CPU work of the comparison modes: frustum culling and, for discrete levels, the level
// each instance takes under the same projection as the C4 rule.
import { seeded } from './cameras.ts';
import { FRAME_BYTES } from './draw.wgsl.ts';
import type { PoolView } from './pool.ts';

export interface Camera {
  readonly eye: readonly number[];
  readonly target: readonly number[];
  readonly fovY: number;
  readonly near: number;
  readonly width: number;
  readonly height: number;
}

export interface FieldInstance {
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly tilt: number;
  /** Moving instances turn about their own up axis and draw from the moving bucket. */
  readonly moving: boolean;
}

const normalize = (v: number[]) => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
const cross = (a: readonly number[], b: readonly number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function basis(camera: Camera): { forward: number[]; right: number[]; up: number[] } {
  const forward = normalize([camera.target[0] - camera.eye[0], camera.target[1] - camera.eye[1], camera.target[2] - camera.eye[2]]);
  const right = normalize(cross(forward, [0, 1, 0])), up = cross(right, forward);
  return { forward, right, up };
}

/** Column-major view-projection with reverse-Z and an infinite far plane: depth = near / view depth. */
export function viewProjection(camera: Camera): Float64Array {
  const { forward: f, right: r, up: u } = basis(camera), e = camera.eye;
  const s = 1 / Math.tan(camera.fovY / 2), a = camera.width / camera.height, n = camera.near;
  const view = [r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, -dot(r, e), -dot(u, e), dot(f, e), 1];
  const proj = [s / a, 0, 0, 0, 0, s, 0, 0, 0, 0, 0, -1, 0, 0, n, 0];
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) sum += proj[4 * k + row] * view[4 * c + k];
    out[4 * c + row] = sum;
  }
  return out;
}

/** Inward planes (normal, offset): right, left, top, bottom and near. */
export function frustumPlanes(camera: Camera): Float64Array {
  const { forward: f, right: r, up: u } = basis(camera), e = camera.eye;
  const ty = Math.tan(camera.fovY / 2), tx = ty * camera.width / camera.height;
  const out = new Float64Array(20);
  const sides = [[tx, -1, 0], [tx, 1, 0], [ty, 0, -1], [ty, 0, 1]];
  sides.forEach(([t, kr, ku], i) => {
    const n = normalize([t * f[0] + kr * r[0] + ku * u[0], t * f[1] + kr * r[1] + ku * u[1], t * f[2] + kr * r[2] + ku * u[2]]);
    out.set([n[0], n[1], n[2], -dot(n, e)], 4 * i);
  });
  out.set([f[0], f[1], f[2], -(dot(f, e) + camera.near)], 16);
  return out;
}

export function sphereVisible(planes: Float64Array, c: readonly number[], r: number): boolean {
  for (let k = 0; k < 5; k++) if (planes[4 * k] * c[0] + planes[4 * k + 1] * c[1] + planes[4 * k + 2] * c[2] + planes[4 * k + 3] < -r) return false;
  return true;
}

/** Output pixels per world unit at depth 1, as prepareView() computes it for a perspective view. */
export const pixelsPerUnit = (camera: Camera) => camera.height / (2 * Math.tan(camera.fovY / 2));

export const SPACING = 3.2;

/** A square field: rows of instances SPACING apart, each turned and tilted at random; every tenth moves. */
export function fieldInstances(count: number, seed = 0x5eed): FieldInstance[] {
  const random = seeded(seed), side = Math.ceil(Math.sqrt(count)), list: FieldInstance[] = [];
  for (let k = 0; k < count; k++) {
    list.push({ x: (k % side) * SPACING, z: Math.floor(k / side) * SPACING, yaw: 2 * Math.PI * random(), tilt: 0.6 * (random() - 0.5), moving: k % 10 === 5 });
  }
  return list;
}

/** Column-major object-to-world matrix at frame t: translate · yaw · tilt about x. Rigid, so its scale bound is 1. */
export function instanceMatrix(inst: FieldInstance, t: number): number[] {
  const yaw = inst.yaw + (inst.moving ? 0.01 * t : 0), cy = Math.cos(yaw), sy = Math.sin(yaw), ct = Math.cos(inst.tilt), st = Math.sin(inst.tilt);
  // R = Ry(yaw) · Rx(tilt)
  return [cy, 0, -sy, 0, sy * st, ct, cy * st, 0, sy * ct, -st, cy * ct, 0, inst.x, 0, inst.z, 1];
}

/** The operator-norm bound of prepareView() in selector.ts, on the float32 columns the GPU sees. */
export function scaleBound(m: ArrayLike<number>): number {
  const ab = Math.abs(m[0] * m[4] + m[1] * m[5] + m[2] * m[6]), ac = Math.abs(m[0] * m[8] + m[1] * m[9] + m[2] * m[10]);
  const bc = Math.abs(m[4] * m[8] + m[5] * m[9] + m[6] * m[10]);
  return Math.sqrt(Math.max(m[0] * m[0] + m[1] * m[1] + m[2] * m[2] + ab + ac, m[4] * m[4] + m[5] * m[5] + m[6] * m[6] + ab + bc,
    m[8] * m[8] + m[9] * m[9] + m[10] * m[10] + ac + bc));
}

/** The matrix as the GPU holds it: every element rounded to float32. */
export const gpuMatrix = (inst: FieldInstance, t: number) => instanceMatrix(inst, t).map(Math.fround);

/** Writes LodInstance records (64 bytes): columns, the scale bound in c0.w and the bucket in c1.w. */
export function packInstances(list: readonly FieldInstance[], t: number, out: ArrayBuffer): void {
  const f = new Float32Array(out), u = new Uint32Array(out);
  list.forEach((inst, i) => {
    const m = gpuMatrix(inst, t);
    f.set([m[0], m[1], m[2], scaleBound(m), m[4], m[5], m[6], 0, m[8], m[9], m[10], 0, m[12], m[13], m[14], 0], 16 * i);
    u[16 * i + 7] = inst.moving ? 1 : 0;
  });
}

/** The timing path: from the near corner of the field toward its far side, drifting slowly. */
export function pathCamera(t: number, count: number, width: number, height: number): Camera {
  const length = (Math.ceil(Math.sqrt(count)) - 1) * SPACING;
  return {
    eye: [-2.4 + 0.6 * Math.sin(t * 0.011), 1.7 + 0.2 * Math.sin(t * 0.017), -2.4 + 0.6 * Math.cos(t * 0.009)],
    target: [0.5 * length, 0, 0.62 * length], fovY: 1.0, near: 0.02, width, height,
  };
}

export interface FrameFlags {
  readonly clusterCull: boolean;
  readonly instanceCull: boolean;
  readonly capacity: number;
  readonly buckets: number;
}

/** Writes the Frame uniform (draw.wgsl.ts). `lod` overrides the view's LOD data, for parity cases. */
export function packFrame(camera: Camera, tau: number, pool: PoolView, flags: FrameFlags, out: ArrayBuffer,
  lod?: { eye: readonly number[]; dir: readonly number[]; near: number; pixels: number; perspective: boolean }): void {
  if (out.byteLength !== FRAME_BYTES) throw new RangeError('Frame uniform size');
  const f = new Float32Array(out), u = new Uint32Array(out);
  f.set(viewProjection(camera), 0);
  const { forward } = basis(camera);
  const view = lod ?? { eye: camera.eye, dir: forward, near: camera.near, pixels: pixelsPerUnit(camera), perspective: true };
  f.set([view.eye[0], view.eye[1], view.eye[2], view.near, view.dir[0], view.dir[1], view.dir[2], view.pixels, tau], 16);
  u.set([view.perspective ? 1 : 0, 0, 0], 25);
  f.set(frustumPlanes(camera), 28);
  const light = normalize([0.35, 0.8, 0.25]);
  f.set([light[0], light[1], light[2], 0], 48);
  f.set([...pool.grid.origin, 0, ...pool.grid.step, 0, ...pool.grid.uvOrigin, ...pool.grid.uvStep], 52);
  u.set([flags.clusterCull ? 1 : 0, flags.capacity, flags.buckets, flags.instanceCull ? 1 : 0], 64);
}

/**
 * Whether an object-space error, over a sphere, projects to at most τ: the arithmetic of accepts() in
 * selector.ts, for discrete levels chosen on the CPU.
 */
export function projectsWithin(camera: Camera, centre: readonly number[], radius: number, error: number, tau: number): boolean {
  if (error === 0) return true;
  const { forward: dir } = basis(camera);
  const d = [centre[0] - camera.eye[0], centre[1] - camera.eye[1], centre[2] - camera.eye[2]];
  const depth = dot(d, dir), closest = depth - radius;
  if (!(closest > camera.near)) return false;
  const radial = (Math.hypot(d[0] - depth * dir[0], d[1] - depth * dir[1], d[2] - depth * dir[2]) + radius) / closest;
  return (error / closest) * pixelsPerUnit(camera) * Math.sqrt(1 + radial * radial) <= tau;
}

/** The world sphere of an instance's archive sphere. */
export function instanceSphere(pool: PoolView, m: readonly number[]): { centre: number[]; radius: number } {
  const c = pool.sphere.center;
  return { centre: [0, 1, 2].map(a => m[a] * c[0] + m[4 + a] * c[1] + m[8 + a] * c[2] + m[12 + a]), radius: pool.sphere.radius };
}
