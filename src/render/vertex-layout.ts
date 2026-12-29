// The two vertex layouts of ARCHITECTURE §5, as GPU descriptors plus a pure
// encoder/decoder. The static merge re-encodes merged geometry with
// encodeVertices (render does not import asset); packs and meshes built in
// code are encoded by src/asset/vertex-streams.ts, which agrees with it
// except where a value falls exactly on a rounding tie. Tests and tools
// decode with decodeVertices.
//
// static  (24 B): position unorm16x4 · normalTangent snorm16x4 · uv unorm16x4
// skinned (32 B): static · joints uint8x4 · weights unorm8x4
//
// position.xyz is quantised to the mesh AABB, position.w is the bitangent
// sign (0 → −1, 1 → +1). normalTangent holds octahedral normal and tangent.
// uv.xy is uv0 quantised to the mesh UV range, uv.zw is the lightmap UV.

import { encodeSnorm16, decode as octDecode, fromSnorm16 } from '../core/math/octahedral.ts';
import type { MeshDesc, VertexLayoutName } from '../scene-contract/content-types.ts';
import { roundStep } from '../core/math/round-step.ts';

export const STATIC_STRIDE = 24;
export const SKINNED_STRIDE = 32;

/** The code only meshes on a shared grid need (position-grid-scene.ts): undefined until one is loaded. */
export let positionGrid: typeof import('./position-grid-scene.ts') | undefined;
/**
 * Before a backend's build reads the boxes of its meshes. An editable scene takes the code at once: an edit may add
 * the first mesh with a position step, a streamed pack's among them.
 */
export async function loadPositionGrid(meshes: readonly MeshDesc[], editable?: boolean): Promise<void> {
  if (editable || meshes.some((m) => m.positionStep)) positionGrid = await import('./position-grid-scene.ts');
}
/** The mesh as culling reads it: aabbMin to aabbMax is the box that holds it, which on a shared grid the decode box is not. */
export const culled = (m: MeshDesc): MeshDesc => positionGrid?.culled(m) ?? m;

export function strideOf(layout: VertexLayoutName): number {
  return layout === 'skinned' ? SKINNED_STRIDE : STATIC_STRIDE;
}

const STATIC_ATTRIBUTES: GPUVertexAttribute[] = [
  { shaderLocation: 0, offset: 0, format: 'unorm16x4' },
  { shaderLocation: 1, offset: 8, format: 'snorm16x4' },
  { shaderLocation: 2, offset: 16, format: 'unorm16x4' },
];

const SKINNED_ATTRIBUTES: GPUVertexAttribute[] = [
  ...STATIC_ATTRIBUTES,
  { shaderLocation: 3, offset: 24, format: 'uint8x4' },
  { shaderLocation: 4, offset: 28, format: 'unorm8x4' },
];

export function vertexBufferLayout(layout: VertexLayoutName): GPUVertexBufferLayout {
  return layout === 'skinned'
    ? { arrayStride: SKINNED_STRIDE, stepMode: 'vertex', attributes: SKINNED_ATTRIBUTES }
    : { arrayStride: STATIC_STRIDE, stepMode: 'vertex', attributes: STATIC_ATTRIBUTES };
}

export const SECONDARY_UV_STRIDE = 8;
export const SECONDARY_UV_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: SECONDARY_UV_STRIDE, stepMode: 'vertex', attributes: [{ shaderLocation: 5, offset: 0, format: 'float32x2' }],
};

/** Float vertex streams, the input to encodeVertices and output of decodeVertices. */
export interface VertexStreams {
  count: number;
  /** xyz per vertex. */
  positions: Float32Array;
  /** Unit xyz per vertex. */
  normals: Float32Array;
  /** Unit xyz + w = bitangent sign (±1), bitangent = w · cross(normal, tangent). */
  tangents: Float32Array;
  /** uv0 per vertex (any range). */
  uv0: Float32Array;
  /** Lightmap UV in [0, 1]; zero when absent. */
  uv1?: Float32Array;
  /** Skinned only: four joint indices per vertex. */
  joints?: Uint8Array;
  /** Skinned only: four weights per vertex (renormalised to sum 1 on encode). */
  weights?: Float32Array;
}

export interface EncodedVertices {
  bytes: Uint8Array;
  aabbMin: number[];
  aabbMax: number[];
  /** Set by encodeSteps with a box. */
  grid?: { positionStep: number; boundsMin: number[]; boundsMax: number[] };
  uvMin: number[];
  uvMax: number[];
}

const q16 = (v: number): number => Math.round(Math.max(0, Math.min(1, v)) * 65535);
/** q16 for positions: rounding noise at a half step rounds as the half step does (roundStep), so seams stay closed. */
const q16p = (v: number): number => roundStep(Math.max(0, Math.min(1, v)) * 65535);

/** encodeSteps stops after every 2,048th vertex (a mask of its index): a few ms of work at most. */
const ENCODE_STEP = 2047;

/** Runs work that can be done in steps to its end at once. */
export function drain<T>(steps: Generator<void, T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export function encodeVertices(layout: VertexLayoutName, s: VertexStreams): EncodedVertices {
  return drain(encodeSteps(layout, s));
}

/**
 * encodeVertices in steps of 2,048 vertices, for a scene edit's merge, which frames run between. `box` may widen the
 * box the positions are quantised over and name the fields such a mesh has (positionGrid.mergedBox).
 */
export function* encodeSteps(layout: VertexLayoutName, s: VertexStreams, box?: (lo: number[], hi: number[], round: typeof roundStep) => EncodedVertices['grid']): Generator<void, EncodedVertices> {
  const n = s.count;
  const stride = strideOf(layout);
  const bytes = new Uint8Array(n * stride);
  const u16 = new Uint16Array(bytes.buffer);
  const i16 = new Int16Array(bytes.buffer);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const uvLo = [Infinity, Infinity], uvHi = [-Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    if ((i & ENCODE_STEP) === ENCODE_STEP) yield;
    for (let k = 0; k < 3; k++) {
      const v = s.positions[i * 3 + k];
      if (v < lo[k]) lo[k] = v;
      if (v > hi[k]) hi[k] = v;
    }
    for (let k = 0; k < 2; k++) {
      const v = s.uv0[i * 2 + k];
      if (v < uvLo[k]) uvLo[k] = v;
      if (v > uvHi[k]) uvHi[k] = v;
    }
  }
  if (n === 0) { lo.fill(0); hi.fill(0); uvLo.fill(0); uvHi.fill(0); }
  const grid = box?.(lo, hi, roundStep);
  const inv = [0, 0, 0], uvInv = [0, 0];
  for (let k = 0; k < 3; k++) inv[k] = hi[k] > lo[k] ? 1 / (hi[k] - lo[k]) : 0;
  for (let k = 0; k < 2; k++) uvInv[k] = uvHi[k] > uvLo[k] ? 1 / (uvHi[k] - uvLo[k]) : 0;
  const halfStride = stride >> 1;
  for (let i = 0; i < n; i++) {
    if ((i & ENCODE_STEP) === ENCODE_STEP) yield;
    const h = i * halfStride;
    u16[h] = q16p((s.positions[i * 3] - lo[0]) * inv[0]);
    u16[h + 1] = q16p((s.positions[i * 3 + 1] - lo[1]) * inv[1]);
    u16[h + 2] = q16p((s.positions[i * 3 + 2] - lo[2]) * inv[2]);
    u16[h + 3] = s.tangents[i * 4 + 3] < 0 ? 0 : 65535;
    encodeSnorm16(i16, h + 4, s.normals[i * 3], s.normals[i * 3 + 1], s.normals[i * 3 + 2]);
    encodeSnorm16(i16, h + 6, s.tangents[i * 4], s.tangents[i * 4 + 1], s.tangents[i * 4 + 2]);
    u16[h + 8] = q16((s.uv0[i * 2] - uvLo[0]) * uvInv[0]);
    u16[h + 9] = q16((s.uv0[i * 2 + 1] - uvLo[1]) * uvInv[1]);
    u16[h + 10] = s.uv1 ? q16(s.uv1[i * 2]) : 0;
    u16[h + 11] = s.uv1 ? q16(s.uv1[i * 2 + 1]) : 0;
    if (layout === 'skinned') {
      const b = i * stride;
      const j = s.joints, w = s.weights;
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += w ? Math.max(0, w[i * 4 + k]) : (k === 0 ? 1 : 0);
      const ws = sum > 0 ? 255 / sum : 0;
      let total = 0, largest = 0;
      for (let k = 0; k < 4; k++) {
        bytes[b + 24 + k] = j ? j[i * 4 + k] : 0;
        const qw = Math.round((w ? Math.max(0, w[i * 4 + k]) : (k === 0 ? 1 : 0)) * ws);
        bytes[b + 28 + k] = qw;
        total += qw;
        if (qw > bytes[b + 28 + largest]) largest = k;
      }
      // Weights must sum to exactly 255 so unorm8 decoding sums to 1.
      if (sum > 0) bytes[b + 28 + largest] += 255 - total;
    }
  }
  return { bytes, aabbMin: lo, aabbMax: hi, uvMin: uvLo, uvMax: uvHi, grid };
}

/** Inverse of encodeVertices (up to quantisation). Load/tool time only. */
export function decodeVertices(
  layout: VertexLayoutName, bytes: Uint8Array, count: number,
  aabbMin: ArrayLike<number>, aabbMax: ArrayLike<number>,
  uvMin: ArrayLike<number>, uvMax: ArrayLike<number>,
): VertexStreams {
  const stride = strideOf(layout);
  const copy = bytes.byteOffset % 2 === 0 ? bytes : bytes.slice();
  const u16 = new Uint16Array(copy.buffer, copy.byteOffset, (count * stride) >> 1);
  const i16 = new Int16Array(copy.buffer, copy.byteOffset, (count * stride) >> 1);
  const s: VertexStreams = {
    count,
    positions: new Float32Array(count * 3),
    normals: new Float32Array(count * 3),
    tangents: new Float32Array(count * 4),
    uv0: new Float32Array(count * 2),
    uv1: new Float32Array(count * 2),
  };
  if (layout === 'skinned') { s.joints = new Uint8Array(count * 4); s.weights = new Float32Array(count * 4); }
  const t = [0, 0, 0];
  const halfStride = stride >> 1;
  for (let i = 0; i < count; i++) {
    const h = i * halfStride;
    for (let k = 0; k < 3; k++) s.positions[i * 3 + k] = aabbMin[k] + (u16[h + k] / 65535) * (aabbMax[k] - aabbMin[k]);
    octDecode(t, fromSnorm16(i16[h + 4]), fromSnorm16(i16[h + 5]));
    s.normals[i * 3] = t[0]; s.normals[i * 3 + 1] = t[1]; s.normals[i * 3 + 2] = t[2];
    octDecode(t, fromSnorm16(i16[h + 6]), fromSnorm16(i16[h + 7]));
    s.tangents[i * 4] = t[0]; s.tangents[i * 4 + 1] = t[1]; s.tangents[i * 4 + 2] = t[2];
    s.tangents[i * 4 + 3] = u16[h + 3] > 32767 ? 1 : -1;
    for (let k = 0; k < 2; k++) s.uv0[i * 2 + k] = uvMin[k] + (u16[h + 8 + k] / 65535) * (uvMax[k] - uvMin[k]);
    s.uv1![i * 2] = u16[h + 10] / 65535;
    s.uv1![i * 2 + 1] = u16[h + 11] / 65535;
    if (layout === 'skinned') {
      for (let k = 0; k < 4; k++) {
        s.joints![i * 4 + k] = copy[i * stride + 24 + k];
        s.weights![i * 4 + k] = copy[i * stride + 28 + k] / 255;
      }
    }
  }
  return s;
}
