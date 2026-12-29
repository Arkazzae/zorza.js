// Picking a mesh where skinning and morph targets put its vertices (MeshDesc.pick: 'posed'). The picker keeps, per such
// mesh, its rest positions, joints, weights and position deltas. A pick that may meet an instance poses them as the
// vertex stage does (shaders/common.wgsl.ts skinRows, shaders/morph.wgsl.ts): morph targets first, then the blend of
// the joint matrices. Before that it refits bounds from the joints' boxes and the weights, and a ray that misses them
// poses nothing. The cost of one posed instance is linear in vertices × (active targets + 4) and in triangles.
//
// Loaded with the picker (mesh-picking.ts). A pick allocates nothing.

import { fail } from '../core/assert.ts';

/** The morph targets of a mesh (MorphDesc), as far as positions go. */
export interface PosedMorphSource {
  readonly targetCount: number;
  readonly attributes: number;
  readonly deltas: Uint8Array;
  readonly scales: ArrayLike<number>;
  readonly weights?: ArrayLike<number>;
}

export interface PosedMesh {
  /** xyz per vertex before posing. */
  readonly rest: Float32Array;
  /** Four joints and four weights (of 255) per vertex, or null for a mesh without skinning. */
  readonly joints: Uint8Array | null;
  readonly weights: Uint8Array | null;
  /** xyz per vertex and target as stored (snorm16), target after target. */
  readonly deltas: Int16Array;
  /** Model units per target: what a delta of 1 is, and the largest |delta| on x, y, z. */
  readonly scales: Float32Array;
  readonly reach: Float32Array;
  readonly defaults: Float32Array;
  /** The joints vertices follow, and each one's box (min, max) over those vertices at rest. */
  readonly used: Uint16Array;
  readonly boxes: Float32Array;
  /** The box of the whole mesh at rest. */
  readonly restBox: Float32Array;
  /** The smallest and largest sum of a vertex's weights, which quantisation may leave off 1. */
  readonly sums: Float32Array;
  /** The bounds of the pose in test: min xyz, max xyz. The mesh's one BVH node. */
  readonly box: Float32Array;
}

const WORDS = [0, 2, 3, 5];

/**
 * What posing needs of one mesh. `vertices`: the 32-byte skinned vertices, or null. Load and edit time: it pauses after
 * about `step` vertices, yielding how many it handled (mesh-picking.ts).
 */
export function* createPosedSteps(
  positions: Float32Array, vertices: Uint8Array | null, morph: PosedMorphSource | undefined, where: string, step: number,
): Generator<number, PosedMesh, void> {
  const count = positions.length / 3, rest = positions.slice();
  const targets = morph?.targetCount ?? 0;
  const deltas = new Int16Array(targets * count * 3), scales = new Float32Array(targets), reach = new Float32Array(targets * 3);
  const defaults = new Float32Array(targets);
  if (morph !== undefined) {
    const words = WORDS[morph.attributes];
    if (!words || morph.deltas.byteLength !== targets * count * words * 4) fail(`${where}: ${morph.deltas.byteLength} bytes of morph deltas`);
    const bytes = new DataView(morph.deltas.buffer, morph.deltas.byteOffset, morph.deltas.byteLength);
    for (let t = 0; t < targets; t++) {
      scales[t] = morph.scales[t * 3];
      defaults[t] = morph.weights?.[t] ?? 0;
      for (let v = 0; v < count; v++) {
        if (v % step === step - 1) yield step;
        const from = (t * count + v) * words * 4, to = (t * count + v) * 3;
        for (let k = 0; k < 3; k++) {
          const d = bytes.getInt16(from + k * 2, true);
          deltas[to + k] = d;
          reach[t * 3 + k] = Math.max(reach[t * 3 + k], Math.abs(scales[t]) * Math.min(1, Math.abs(d) / 32767));
        }
      }
      yield count % step;
    }
  }
  const joints = vertices === null ? null : new Uint8Array(count * 4), weights = vertices === null ? null : new Uint8Array(count * 4);
  const restBox = emptyBox(new Float32Array(6), 0);
  const perJoint = emptyBoxes(256), seen = new Uint8Array(256), sums = Float32Array.of(1, 1);
  for (let v = 0; v < count; v++) {
    if (v % step === step - 1) yield step;
    grow(restBox, 0, rest, v * 3);
    if (vertices === null) continue;
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      const j = joints![v * 4 + k] = vertices[v * 32 + 24 + k], w = weights![v * 4 + k] = vertices[v * 32 + 28 + k];
      sum += w;
      if (w !== 0) { seen[j] = 1; grow(perJoint, j * 6, rest, v * 3); }
    }
    sums[0] = Math.min(sums[0], sum / 255);
    sums[1] = Math.max(sums[1], sum / 255);
  }
  const used = Uint16Array.from([...seen.keys()].filter((j) => seen[j] !== 0));
  const boxes = new Float32Array(used.length * 6);
  used.forEach((j, i) => boxes.set(perJoint.subarray(j * 6, j * 6 + 6), i * 6));
  return { rest, joints, weights, deltas, scales, reach, defaults, used, boxes, restBox, sums, box: new Float32Array(6) };
}

export function posedBytes(m: PosedMesh): number {
  return m.rest.byteLength + (m.joints?.byteLength ?? 0) + (m.weights?.byteLength ?? 0) + m.deltas.byteLength + m.scales.byteLength
    + m.reach.byteLength + m.defaults.byteLength + m.used.byteLength + m.boxes.byteLength + 56;
}

function emptyBox(box: Float32Array, at: number): Float32Array {
  for (let k = 0; k < 3; k++) { box[at + k] = Infinity; box[at + 3 + k] = -Infinity; }
  return box;
}

function emptyBoxes(n: number): Float32Array {
  const boxes = new Float32Array(n * 6);
  for (let i = 0; i < n; i++) emptyBox(boxes, i * 6);
  return boxes;
}

function grow(box: Float32Array, at: number, p: Float32Array, v: number): void {
  for (let k = 0; k < 3; k++) {
    const x = p[v + k];
    if (x < box[at + k]) box[at + k] = x;
    if (x > box[at + 3 + k]) box[at + 3 + k] = x;
  }
}

/** How far the active targets can move a vertex on each axis. */
const moved = new Float64Array(3);

/**
 * Writes to m.box bounds that hold every vertex of the pose of morph weights weights[from …] and the joint matrices at
 * `joint` of the palette (absent: the rest pose): the union of each joint's box under its matrix.
 */
export function posedBounds(m: PosedMesh, weights: ArrayLike<number>, from: number, joints: Float32Array | undefined, joint: number): void {
  const box = m.box, reach = m.reach;
  moved.fill(0);
  for (let t = 0; t < m.scales.length; t++) {
    const w = Math.abs(weights[from + t]);
    for (let k = 0; k < 3; k++) moved[k] += w * reach[t * 3 + k];
  }
  if (m.joints === null || joints === undefined) {
    for (let k = 0; k < 3; k++) { box[k] = m.restBox[k] - moved[k]; box[3 + k] = m.restBox[3 + k] + moved[k]; }
    return;
  }
  emptyBox(box, 0);
  const boxes = m.boxes;
  for (let i = 0; i < m.used.length; i++) {
    const b = i * 6, o = (joint + m.used[i]) * 12;
    for (let row = 0; row < 3; row++) {
      let c = joints[o + row * 4 + 3], e = 0;
      for (let k = 0; k < 3; k++) {
        const a = joints[o + row * 4 + k];
        c += a * (boxes[b + k] + boxes[b + 3 + k]) * 0.5;
        e += Math.abs(a) * ((boxes[b + 3 + k] - boxes[b + k]) * 0.5 + moved[k]);
      }
      if (c - e < box[row]) box[row] = c - e;
      if (c + e > box[3 + row]) box[3 + row] = c + e;
    }
  }
  // A blend whose weights sum to s lies in s × the hull.
  const lo = m.sums[0], hi = m.sums[1];
  for (let k = 0; k < 3; k++) {
    const a = box[k], c = box[3 + k];
    box[k] = Math.min(a * lo, a * hi);
    box[3 + k] = Math.max(c * lo, c * hi);
  }
}

/** Writes the posed xyz of every vertex to `out`, and their bounds to m.box. */
export function poseMesh(m: PosedMesh, out: Float32Array, weights: ArrayLike<number>, from: number, joints: Float32Array | undefined, joint: number): void {
  out.set(m.rest);
  const n = out.length, deltas = m.deltas;
  for (let t = 0; t < m.scales.length; t++) {
    const w = weights[from + t];
    if (!(w > 0 || w < 0)) continue;
    const s = w * m.scales[t], base = t * n;
    for (let i = 0; i < n; i++) out[i] += s * Math.max(-1, deltas[base + i] / 32767);
  }
  const ids = m.joints, ws = m.weights;
  if (ids !== null && joints !== undefined) {
    for (let v = 0, p = 0; p < n; v += 4, p += 3) {
      const x = out[p], y = out[p + 1], z = out[p + 2];
      let px = 0, py = 0, pz = 0;
      for (let k = 0; k < 4; k++) {
        const w = ws![v + k] / 255;
        if (w === 0) continue;
        const o = (joint + ids[v + k]) * 12;
        px += w * (joints[o] * x + joints[o + 1] * y + joints[o + 2] * z + joints[o + 3]);
        py += w * (joints[o + 4] * x + joints[o + 5] * y + joints[o + 6] * z + joints[o + 7]);
        pz += w * (joints[o + 8] * x + joints[o + 9] * y + joints[o + 10] * z + joints[o + 11]);
      }
      out[p] = px; out[p + 1] = py; out[p + 2] = pz;
    }
  }
  const box = emptyBox(m.box, 0);
  for (let p = 0; p < n; p += 3) grow(box, 0, out, p);
}
