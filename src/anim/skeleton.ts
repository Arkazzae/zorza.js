// Skeletons: the static, shared part of a rig. Every instance of the same
// skeleton reads these arrays; nothing here changes after load.
//
// Joints are ordered parents first (parents[j] < j), so one forward loop
// computes the hierarchy. Matrices are 3×4 rows (the joint layout the
// renderer reads, see src/core/math/mat34.ts): [m00 m01 m02 tx | m10 … | m20 …].

import { fail } from '../core/assert.ts';

/** What a skeleton is built from; the pack reader's SkeletonData has this shape. */
export interface SkeletonInput {
  readonly name?: string;
  readonly names: readonly string[];
  readonly parents: ArrayLike<number>;
  /** Column-major 4×4 transform of the roots' non-joint ancestors (identity when absent). */
  readonly rootMatrix?: ArrayLike<number>;
  /** Column-major 4×4 per joint; computed from the rest pose when absent (rest = bind). */
  readonly inverseBind?: ArrayLike<number>;
  readonly restTranslation: ArrayLike<number>;
  readonly restRotation: ArrayLike<number>;
  readonly restScale: ArrayLike<number>;
  /** Rest value of each morph weight the skeleton's clips animate (absent: none). */
  readonly morphWeights?: ArrayLike<number>;
}

export interface Skeleton {
  readonly name: string;
  readonly jointCount: number;
  readonly names: readonly string[];
  /** Parent joint, −1 for roots; parents[j] < j. */
  readonly parents: Int16Array;
  /** Tree depth of every joint (roots 0). */
  readonly depth: Uint8Array;
  /** rootMatrix as 3×4 rows. */
  readonly root: Float64Array;
  /** Inverse bind matrices as 3×4 rows, 12 floats per joint. */
  readonly inverseBind: Float64Array;
  /** Rest pose: 3 / 4 (xyzw, normalised) / 3 floats per joint. */
  readonly restT: Float32Array;
  readonly restR: Float32Array;
  readonly restS: Float32Array;
  /** Model-space rest matrices (3×4 rows), and the model-space rest rotation of every joint. */
  readonly restModel: Float64Array;
  readonly restModelR: Float32Array;
  /** Rest-pose length from each joint to its farthest descendant (0 for leaves). */
  readonly reach: Float32Array;
  readonly index: ReadonlyMap<string, number>;
  /**
   * Morph weights its clips animate besides the joints (pose.ts Pose.w), and their rest values: 0 and empty for
   * a skeleton without them, whose poses then carry no weights and whose pose functions loop over none.
   */
  readonly weightCount: number;
  readonly restW: Float32Array;
}

/** Writes the 3×4 rows of a column-major 4×4. */
function rowsFromColumnMajor(out: Float64Array, o: number, m: ArrayLike<number>, mo: number): void {
  out[o] = m[mo]; out[o + 1] = m[mo + 4]; out[o + 2] = m[mo + 8]; out[o + 3] = m[mo + 12];
  out[o + 4] = m[mo + 1]; out[o + 5] = m[mo + 5]; out[o + 6] = m[mo + 9]; out[o + 7] = m[mo + 13];
  out[o + 8] = m[mo + 2]; out[o + 9] = m[mo + 6]; out[o + 10] = m[mo + 10]; out[o + 11] = m[mo + 14];
}

/** Local 3×4 from translation, rotation (unit xyzw) and per-axis scale: T · R · S. */
export function trsToRows(
  out: Float64Array, o: number,
  t: ArrayLike<number>, ti: number, r: ArrayLike<number>, ri: number, s: ArrayLike<number>, si: number,
): void {
  const qx = r[ri], qy = r[ri + 1], qz = r[ri + 2], qw = r[ri + 3];
  const sx = s[si], sy = s[si + 1], sz = s[si + 2];
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  out[o] = (1 - (yy + zz)) * sx; out[o + 1] = (xy - wz) * sy; out[o + 2] = (xz + wy) * sz; out[o + 3] = t[ti];
  out[o + 4] = (xy + wz) * sx; out[o + 5] = (1 - (xx + zz)) * sy; out[o + 6] = (yz - wx) * sz; out[o + 7] = t[ti + 1];
  out[o + 8] = (xz - wy) * sx; out[o + 9] = (yz + wx) * sy; out[o + 10] = (1 - (xx + yy)) * sz; out[o + 11] = t[ti + 2];
}

/** out[o] = a[ao] · b[bo] for 3×4 affine rows; out must not alias a or b at the same offset. */
export function mulRows(out: Float64Array, o: number, a: Float64Array, ao: number, b: Float64Array, bo: number): void {
  const a00 = a[ao], a01 = a[ao + 1], a02 = a[ao + 2], a03 = a[ao + 3];
  const a10 = a[ao + 4], a11 = a[ao + 5], a12 = a[ao + 6], a13 = a[ao + 7];
  const a20 = a[ao + 8], a21 = a[ao + 9], a22 = a[ao + 10], a23 = a[ao + 11];
  const b00 = b[bo], b01 = b[bo + 1], b02 = b[bo + 2], b03 = b[bo + 3];
  const b10 = b[bo + 4], b11 = b[bo + 5], b12 = b[bo + 6], b13 = b[bo + 7];
  const b20 = b[bo + 8], b21 = b[bo + 9], b22 = b[bo + 10], b23 = b[bo + 11];
  out[o] = a00 * b00 + a01 * b10 + a02 * b20;
  out[o + 1] = a00 * b01 + a01 * b11 + a02 * b21;
  out[o + 2] = a00 * b02 + a01 * b12 + a02 * b22;
  out[o + 3] = a00 * b03 + a01 * b13 + a02 * b23 + a03;
  out[o + 4] = a10 * b00 + a11 * b10 + a12 * b20;
  out[o + 5] = a10 * b01 + a11 * b11 + a12 * b21;
  out[o + 6] = a10 * b02 + a11 * b12 + a12 * b22;
  out[o + 7] = a10 * b03 + a11 * b13 + a12 * b23 + a13;
  out[o + 8] = a20 * b00 + a21 * b10 + a22 * b20;
  out[o + 9] = a20 * b01 + a21 * b11 + a22 * b21;
  out[o + 10] = a20 * b02 + a21 * b12 + a22 * b22;
  out[o + 11] = a20 * b03 + a21 * b13 + a22 * b23 + a23;
}

/** Inverse of an affine 3×4 (rows); returns false when singular. */
export function invertRows(out: Float64Array, o: number, m: Float64Array, mo: number): boolean {
  const a = m[mo], b = m[mo + 1], c = m[mo + 2], tx = m[mo + 3];
  const d = m[mo + 4], e = m[mo + 5], f = m[mo + 6], ty = m[mo + 7];
  const g = m[mo + 8], h = m[mo + 9], i = m[mo + 10], tz = m[mo + 11];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!(Math.abs(det) > 1e-30)) return false;
  const id = 1 / det;
  const r00 = A * id, r01 = -(b * i - c * h) * id, r02 = (b * f - c * e) * id;
  const r10 = B * id, r11 = (a * i - c * g) * id, r12 = -(a * f - c * d) * id;
  const r20 = C * id, r21 = -(a * h - b * g) * id, r22 = (a * e - b * d) * id;
  out[o] = r00; out[o + 1] = r01; out[o + 2] = r02; out[o + 3] = -(r00 * tx + r01 * ty + r02 * tz);
  out[o + 4] = r10; out[o + 5] = r11; out[o + 6] = r12; out[o + 7] = -(r10 * tx + r11 * ty + r12 * tz);
  out[o + 8] = r20; out[o + 9] = r21; out[o + 10] = r22; out[o + 11] = -(r20 * tx + r21 * ty + r22 * tz);
  return true;
}

/** The offset that joint `j`'s rest matrix turns into the model-space vector `v`. */
export function restLocal(m: Float64Array, j: number, v: ArrayLike<number>, out: Float64Array, o: number): void {
  const inv = new Float64Array(12);
  if (!invertRows(inv, 0, m, j * 12)) inv.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  for (let a = 0; a < 3; a++) out[o + a] = inv[a * 4] * v[0] + inv[a * 4 + 1] * v[1] + inv[a * 4 + 2] * v[2];
}

/** Whether the 3×4 turns space inside out (negative determinant). */
export function mirrors(m: Float64Array, o: number): boolean {
  return m[o] * (m[o + 5] * m[o + 10] - m[o + 6] * m[o + 9]) - m[o + 1] * (m[o + 4] * m[o + 10] - m[o + 6] * m[o + 8])
    + m[o + 2] * (m[o + 4] * m[o + 9] - m[o + 5] * m[o + 8]) < 0;
}

/**
 * Unit quaternion of the rotation part of a 3×4 (columns normalised, so a
 * uniform or per-axis scale without shear is removed). For a mirroring matrix,
 * that of its negative.
 */
export function rowsToQuat(out: Float32Array | Float64Array, oo: number, m: Float64Array, o: number): void {
  let sx = Math.sqrt(m[o] * m[o] + m[o + 4] * m[o + 4] + m[o + 8] * m[o + 8]);
  let sy = Math.sqrt(m[o + 1] * m[o + 1] + m[o + 5] * m[o + 5] + m[o + 9] * m[o + 9]);
  let sz = Math.sqrt(m[o + 2] * m[o + 2] + m[o + 6] * m[o + 6] + m[o + 10] * m[o + 10]);
  sx = sx > 0 ? 1 / sx : 0; sy = sy > 0 ? 1 / sy : 0; sz = sz > 0 ? 1 / sz : 0;
  // A mirroring matrix has no quaternion: take that of its negative, a rotation. −1 commutes with every rotation.
  if (mirrors(m, o)) { sx = -sx; sy = -sy; sz = -sz; }
  const m00 = m[o] * sx, m01 = m[o + 1] * sy, m02 = m[o + 2] * sz;
  const m10 = m[o + 4] * sx, m11 = m[o + 5] * sy, m12 = m[o + 6] * sz;
  const m20 = m[o + 8] * sx, m21 = m[o + 9] * sy, m22 = m[o + 10] * sz;
  const trace = m00 + m11 + m22;
  let x: number, y: number, z: number, w: number;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s; x = (m21 - m12) * s; y = (m02 - m20) * s; z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s;
  }
  const l = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
  out[oo] = x * l; out[oo + 1] = y * l; out[oo + 2] = z * l; out[oo + 3] = w * l;
}

export function createSkeleton(input: SkeletonInput): Skeleton {
  const n = input.names.length;
  if (n === 0) fail('skeleton has no joints');
  if (input.parents.length !== n) fail('skeleton: parents length differs from names');
  if (input.restTranslation.length < 3 * n || input.restRotation.length < 4 * n || input.restScale.length < 3 * n) {
    fail('skeleton: rest pose arrays are too short');
  }
  const parents = new Int16Array(n);
  const depth = new Uint8Array(n);
  for (let j = 0; j < n; j++) {
    const p = input.parents[j];
    if (!(Number.isInteger(p) && p >= -1 && p < j)) fail(`skeleton: joint ${j} has parent ${p}; joints must be ordered parents first`);
    parents[j] = p;
    depth[j] = p < 0 ? 0 : Math.min(255, depth[p] + 1);
  }
  const restT = Float32Array.from({ length: 3 * n }, (_, i) => input.restTranslation[i]);
  const restS = Float32Array.from({ length: 3 * n }, (_, i) => input.restScale[i]);
  const restR = new Float32Array(4 * n);
  for (let j = 0; j < n; j++) {
    const o = j * 4;
    const x = input.restRotation[o], y = input.restRotation[o + 1], z = input.restRotation[o + 2], w = input.restRotation[o + 3];
    const l = Math.sqrt(x * x + y * y + z * z + w * w);
    if (!(l > 0)) fail(`skeleton: joint ${j} has a zero rest rotation`);
    restR[o] = x / l; restR[o + 1] = y / l; restR[o + 2] = z / l; restR[o + 3] = w / l;
  }
  const root = new Float64Array(12);
  if (input.rootMatrix) rowsFromColumnMajor(root, 0, input.rootMatrix, 0);
  else { root[0] = 1; root[5] = 1; root[10] = 1; }

  const restModel = new Float64Array(12 * n);
  const local = new Float64Array(12);
  for (let j = 0; j < n; j++) {
    trsToRows(local, 0, restT, j * 3, restR, j * 4, restS, j * 3);
    const p = parents[j];
    if (p < 0) mulRows(restModel, j * 12, root, 0, local, 0);
    else mulRows(restModel, j * 12, restModel, p * 12, local, 0);
  }
  const restModelR = new Float32Array(4 * n);
  for (let j = 0; j < n; j++) rowsToQuat(restModelR, j * 4, restModel, j * 12);

  const inverseBind = new Float64Array(12 * n);
  if (input.inverseBind) {
    if (input.inverseBind.length < 16 * n) fail('skeleton: inverse bind array is too short');
    for (let j = 0; j < n; j++) rowsFromColumnMajor(inverseBind, j * 12, input.inverseBind, j * 16);
  } else {
    for (let j = 0; j < n; j++) if (!invertRows(inverseBind, j * 12, restModel, j * 12)) fail(`skeleton: joint ${j} rest transform is singular`);
  }

  // Farthest descendant distance: how far a rotation of this joint moves anything below it.
  const reach = new Float32Array(n);
  for (let j = n - 1; j >= 0; j--) {
    for (let a = parents[j]; a >= 0; a = parents[a]) {
      const dx = restModel[j * 12 + 3] - restModel[a * 12 + 3];
      const dy = restModel[j * 12 + 7] - restModel[a * 12 + 7];
      const dz = restModel[j * 12 + 11] - restModel[a * 12 + 11];
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > reach[a]) reach[a] = d;
    }
  }

  const index = new Map<string, number>();
  input.names.forEach((name, j) => { if (!index.has(name)) index.set(name, j); });
  const restW = Float32Array.from(input.morphWeights ?? []);
  for (let i = 0; i < restW.length; i++) if (!Number.isFinite(restW[i])) fail(`skeleton: morph weight ${i} is ${restW[i]}`);
  return {
    name: input.name ?? 'skeleton', jointCount: n, names: input.names.slice(), parents, depth, root, inverseBind,
    restT, restR, restS, restModel, restModelR, reach, index, weightCount: restW.length, restW,
  };
}

/** Joint index by name, or −1. */
export function findJoint(skel: Skeleton, name: string): number {
  return skel.index.get(name) ?? -1;
}

/** Joint index by name; fails (at load) when the skeleton has no such joint. */
export function jointIndex(skel: Skeleton, name: string | number): number {
  if (typeof name === 'number') {
    if (!(Number.isInteger(name) && name >= 0 && name < skel.jointCount)) fail(`skeleton '${skel.name}': no joint ${name}`);
    return name;
  }
  const j = skel.index.get(name);
  if (j === undefined) fail(`skeleton '${skel.name}': no joint named '${name}'`);
  return j;
}

/** True when `a` is `j` or one of its ancestors. */
export function isAncestorOrSelf(skel: Skeleton, a: number, j: number): boolean {
  for (let k = j; k >= 0; k = skel.parents[k]) if (k === a) return true;
  return false;
}

export interface MaskEntry {
  /** Joint name; the weight applies to it and, unless `subtree` is false, to every descendant. */
  joint: string;
  weight?: number;
  subtree?: boolean;
}

/**
 * Per-joint weights in [0, 1] for layers. Entries apply in order, so a later
 * entry overrides an earlier one on its joints: `[{ joint: 'Spine' }, { joint:
 * 'Clavicle.L', weight: 0 }]` is the upper body without the left arm. A plain
 * string means `{ joint, weight: 1, subtree: true }`. A skeleton with morph
 * weights has one entry per weight after the joints, set to `base`: entries
 * name joints only, so a mask of joints leaves the weights to the layers below.
 */
export function createMask(skel: Skeleton, entries: readonly (string | MaskEntry)[], base = 0): Float32Array {
  const mask = new Float32Array(skel.jointCount + skel.weightCount).fill(base);
  for (const e of entries) {
    const entry: MaskEntry = typeof e === 'string' ? { joint: e } : e;
    const root = jointIndex(skel, entry.joint);
    const w = entry.weight ?? 1;
    if (!(w >= 0 && w <= 1)) fail(`mask weight for '${entry.joint}' must be in [0, 1]`);
    if (entry.subtree === false) { mask[root] = w; continue; }
    for (let j = root; j < skel.jointCount; j++) if (isAncestorOrSelf(skel, root, j)) mask[j] = w;
  }
  return mask;
}
