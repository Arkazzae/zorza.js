// Extracts glTF primitives into float vertex streams in their final space:
// static geometry is baked into model space, skinned geometry stays in the
// mesh (bind) space as glTF requires. Also: triangle-list conversion, flat
// normals when NORMAL is missing, top-4 skin influences renormalised to 255.

import { GlbError, accessorFormat, readFloatAccessor, readUintAccessor } from './glb.ts';
import type { Glb } from './glb.ts';
import { mat4Det3, normalMatrix, normalize3, transform3, transformPoint, transformVector } from './math.ts';
import type { Mat4 } from './math.ts';

export interface VertexStreams {
  count: number;
  position: Float32Array;
  normal: Float32Array;
  /** xyz unit tangent, w = bitangent sign ±1. */
  tangent: Float32Array | null;
  uv0: Float32Array | null;
  uv1: Float32Array | null;
  /** COLOR_0 as linear RGBA floats, 4 per vertex (A = 1 for a VEC3 accessor); null without COLOR_0. */
  color: Float32Array | null;
  /** 4 joint indices per vertex, already remapped to the packed skeleton order. */
  joints: Uint8Array | null;
  /** 4 weights per vertex summing to exactly 255. */
  weights: Uint8Array | null;
  /** Morph target deltas (glTF primitive targets) in the same space as the other streams; absent without targets. */
  morph?: MorphStreams | null;
}

/** Floats per vertex and target in MorphStreams.data: position, normal and tangent deltas, xyz each. */
export const MORPH_FLOATS = 9;

export interface MorphStreams {
  targets: number;
  /** What the deltas hold: 1 position; 2 position and normal; 3 position, normal and tangent (the rest is 0). */
  attributes: number;
  /** count × targets × MORPH_FLOATS, vertex-major: vertex v, target t at (v · targets + t) · 9. */
  data: Float32Array;
}

export type TangentSource = 'source' | 'generated' | 'arbitrary';

export interface SourcePrimitive {
  /** Node name (or mesh name) plus primitive index when the mesh has several. */
  name: string;
  /** glTF material index, −1 for the default material. */
  material: number;
  streams: VertexStreams;
  /** Triangle list, counter-clockwise front faces. */
  indices: Uint32Array;
  srcVertexCount: number;
  srcTriangleCount: number;
  flatNormals: boolean;
  fixedNormals: number;
  unweightedVertices: number;
  droppedInfluences: number;
}

export interface ExtractOptions {
  /** Model-space transform for static geometry; null keeps mesh space (skinned). */
  world: Mat4 | null;
  /** Packed skeleton index for each glTF skin joint slot; required for skinned primitives. */
  jointRemap: Int32Array | null;
  warn: (message: string) => void;
}

function fail(glb: Glb, msg: string): never {
  throw new GlbError(`${glb.file}: ${msg}`);
}

function triangleList(glb: Glb, mode: number, idx: Uint32Array, where: string): Uint32Array {
  if (mode === 4) {
    if (idx.length % 3 !== 0) fail(glb, `${where}: triangle index count ${idx.length} is not a multiple of 3`);
    return idx;
  }
  const n = idx.length;
  if (n < 3) return new Uint32Array(0);
  const out = new Uint32Array((n - 2) * 3);
  for (let i = 0; i < n - 2; i++) {
    if (mode === 5) {
      // Strip: keep counter-clockwise order by swapping every odd triangle.
      const even = (i & 1) === 0;
      out[i * 3] = idx[i];
      out[i * 3 + 1] = even ? idx[i + 1] : idx[i + 2];
      out[i * 3 + 2] = even ? idx[i + 2] : idx[i + 1];
    } else {
      out[i * 3] = idx[0];
      out[i * 3 + 1] = idx[i + 1];
      out[i * 3 + 2] = idx[i + 2];
    }
  }
  return out;
}

/** Top-4 influences by weight, renormalised to sum to exactly 255 by largest remainder. */
export function packInfluences(
  joints: ArrayLike<number>,
  weights: ArrayLike<number>,
  outJoints: Uint8Array,
  outWeights: Uint8Array,
  o: number,
): { unweighted: boolean; dropped: number } {
  // Merge repeated joints first, so a joint split over two slots counts once.
  const js: number[] = [];
  const ws: number[] = [];
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i];
    if (!(w > 0)) continue;
    const k = js.indexOf(joints[i]);
    if (k >= 0) ws[k] += w;
    else {
      js.push(joints[i]);
      ws.push(w);
    }
  }
  const order: number[] = [];
  for (let i = 0; i < js.length; i++) order.push(i);
  // Stable sort by descending weight.
  order.sort((a, b) => ws[b] - ws[a] || a - b);
  const keep = order.slice(0, 4);
  const dropped = Math.max(0, order.length - 4);
  let sum = 0;
  for (const i of keep) sum += ws[i];
  for (let s = 0; s < 4; s++) {
    outJoints[o + s] = 0;
    outWeights[o + s] = 0;
  }
  if (!(sum > 0)) {
    outWeights[o] = 255;
    return { unweighted: true, dropped };
  }
  const floors = [0, 0, 0, 0];
  const fracs = [0, 0, 0, 0];
  let total = 0;
  for (let s = 0; s < keep.length; s++) {
    const exact = (ws[keep[s]] / sum) * 255;
    floors[s] = Math.floor(exact);
    fracs[s] = exact - floors[s];
    total += floors[s];
  }
  let remainder = 255 - total;
  const bySlot = [0, 1, 2, 3].slice(0, keep.length).sort((a, b) => fracs[b] - fracs[a] || a - b);
  for (let k = 0; remainder > 0; k = (k + 1) % bySlot.length, remainder--) floors[bySlot[k]]++;
  for (let s = 0; s < keep.length; s++) {
    outWeights[o + s] = floors[s];
    outJoints[o + s] = floors[s] > 0 ? js[keep[s]] : 0;
  }
  return { unweighted: false, dropped };
}

export function extractPrimitive(
  glb: Glb,
  meshIndex: number,
  primIndex: number,
  name: string,
  opts: ExtractOptions,
): SourcePrimitive | null {
  const mesh = glb.json.meshes[meshIndex];
  const prim = mesh.primitives[primIndex];
  const where = `meshes[${meshIndex}].primitives[${primIndex}] ('${name}')`;
  if (typeof prim !== 'object' || prim === null) fail(glb, `${where} is not an object`);
  if (prim.extensions?.KHR_draco_mesh_compression) {
    fail(glb, `${where} uses Draco mesh compression, which the packer does not support`);
  }
  const mode = prim.mode ?? 4;
  if (mode !== 4 && mode !== 5 && mode !== 6) {
    opts.warn(`${glb.file}: ${where} has non-triangle mode ${mode}; skipped`);
    return null;
  }
  const attrs = prim.attributes;
  if (typeof attrs !== 'object' || attrs === null || attrs.POSITION === undefined) {
    opts.warn(`${glb.file}: ${where} has no POSITION; skipped`);
    return null;
  }
  for (const key of Object.keys(attrs)) {
    if (/^(POSITION|NORMAL|TANGENT|TEXCOORD_[01]|COLOR_0|JOINTS_\d+|WEIGHTS_\d+)$/.test(key)) continue;
    opts.warn(`${glb.file}: ${where} attribute ${key} is ignored`);
  }

  const pos = readFloatAccessor(glb, attrs.POSITION, `${where} POSITION`, ['VEC3']);
  const count = pos.count;
  const position = pos.data;
  for (let i = 0; i < position.length; i++) {
    if (!Number.isFinite(position[i])) fail(glb, `${where} POSITION has a non-finite value at vertex ${Math.floor(i / 3)}`);
  }
  const sameCount = (key: string, c: number): void => {
    if (c !== count) fail(glb, `${where} ${key} has ${c} elements but POSITION has ${count}`);
  };

  let indices: Uint32Array;
  if (prim.indices !== undefined) {
    indices = readUintAccessor(glb, prim.indices, `${where} indices`, ['SCALAR']).data;
    for (let i = 0; i < indices.length; i++) {
      if (indices[i] >= count) fail(glb, `${where} index ${indices[i]} at ${i} is out of range (${count} vertices)`);
    }
  } else {
    indices = new Uint32Array(count);
    for (let i = 0; i < count; i++) indices[i] = i;
  }
  indices = triangleList(glb, mode, indices, where);
  const srcTriangleCount = indices.length / 3;

  let normal: Float32Array | null = null;
  if (attrs.NORMAL !== undefined) {
    const a = readFloatAccessor(glb, attrs.NORMAL, `${where} NORMAL`, ['VEC3']);
    sameCount('NORMAL', a.count);
    normal = a.data;
  }
  let tangent: Float32Array | null = null;
  if (attrs.TANGENT !== undefined) {
    const a = readFloatAccessor(glb, attrs.TANGENT, `${where} TANGENT`, ['VEC4']);
    sameCount('TANGENT', a.count);
    tangent = a.data;
  }
  let uv0: Float32Array | null = null;
  if (attrs.TEXCOORD_0 !== undefined) {
    const a = readFloatAccessor(glb, attrs.TEXCOORD_0, `${where} TEXCOORD_0`, ['VEC2']);
    sameCount('TEXCOORD_0', a.count);
    uv0 = a.data;
  }
  let uv1: Float32Array | null = null;
  if (attrs.TEXCOORD_1 !== undefined) {
    const a = readFloatAccessor(glb, attrs.TEXCOORD_1, `${where} TEXCOORD_1`, ['VEC2']);
    sameCount('TEXCOORD_1', a.count);
    uv1 = a.data;
  }
  // COLOR_0: float, or unsigned byte or short normalised, VEC3 or VEC4 (glTF 2.0 §3.7.2.1); linear values.
  let color: Float32Array | null = null;
  if (attrs.COLOR_0 !== undefined) {
    const acc = glb.json.accessors?.[attrs.COLOR_0];
    const a = readFloatAccessor(glb, attrs.COLOR_0, `${where} COLOR_0`, ['VEC3', 'VEC4']);
    const ct = acc.componentType;
    if (!(ct === 5126 || ((ct === 5121 || ct === 5123) && acc.normalized === true))) {
      fail(glb, `${where} COLOR_0 has componentType ${ct}${acc.normalized ? ' normalized' : ''}; glTF allows float or normalized unsigned byte or short`);
    }
    sameCount('COLOR_0', a.count);
    color = new Float32Array(count * 4);
    for (let v = 0; v < count; v++) {
      for (let c = 0; c < a.components; c++) color[v * 4 + c] = a.data[v * a.components + c];
      if (a.components === 3) color[v * 4 + 3] = 1;
    }
  }
  for (const [key, data] of [['NORMAL', normal], ['TANGENT', tangent], ['TEXCOORD_0', uv0], ['TEXCOORD_1', uv1], ['COLOR_0', color]] as const) {
    if (!data) continue;
    for (let i = 0; i < data.length; i++) {
      if (!Number.isFinite(data[i])) fail(glb, `${where} ${key} has a non-finite value`);
    }
  }

  let joints: Uint8Array | null = null;
  let weights: Uint8Array | null = null;
  let unweightedVertices = 0;
  let droppedInfluences = 0;
  if (opts.jointRemap) {
    const remap = opts.jointRemap;
    const sets: { j: Uint32Array; w: Float32Array }[] = [];
    for (let s = 0; attrs[`JOINTS_${s}`] !== undefined || attrs[`WEIGHTS_${s}`] !== undefined; s++) {
      if (attrs[`JOINTS_${s}`] === undefined || attrs[`WEIGHTS_${s}`] === undefined) {
        fail(glb, `${where} has JOINTS_${s} or WEIGHTS_${s} without its partner`);
      }
      const j = readUintAccessor(glb, attrs[`JOINTS_${s}`], `${where} JOINTS_${s}`, ['VEC4']);
      const w = readFloatAccessor(glb, attrs[`WEIGHTS_${s}`], `${where} WEIGHTS_${s}`, ['VEC4']);
      sameCount(`JOINTS_${s}`, j.count);
      sameCount(`WEIGHTS_${s}`, w.count);
      sets.push({ j: j.data, w: w.data });
    }
    if (sets.length === 0) fail(glb, `${where} is on a skinned node but has no JOINTS_0/WEIGHTS_0`);
    joints = new Uint8Array(count * 4);
    weights = new Uint8Array(count * 4);
    const jv = new Array<number>(sets.length * 4);
    const wv = new Array<number>(sets.length * 4);
    for (let v = 0; v < count; v++) {
      for (let s = 0; s < sets.length; s++) {
        for (let c = 0; c < 4; c++) {
          const w = sets[s].w[v * 4 + c];
          const jIndex = sets[s].j[v * 4 + c];
          if (!(w >= 0) || !Number.isFinite(w)) fail(glb, `${where} WEIGHTS_${s} has an invalid weight ${w} at vertex ${v}`);
          if (w > 0 && jIndex >= remap.length) {
            fail(glb, `${where} JOINTS_${s} references joint ${jIndex} at vertex ${v}, but the skin has ${remap.length} joints`);
          }
          jv[s * 4 + c] = w > 0 ? remap[jIndex] : 0;
          wv[s * 4 + c] = w;
        }
      }
      const r = packInfluences(jv, wv, joints, weights, v * 4);
      if (r.unweighted) unweightedVertices++;
      droppedInfluences += r.dropped;
    }
    if (unweightedVertices > 0) {
      opts.warn(`${glb.file}: ${where} has ${unweightedVertices} vertices with no skin weight; bound to the root joint`);
    }
  }

  const morph = Array.isArray(prim.targets) && prim.targets.length > 0
    ? readTargets(glb, prim.targets, count, where, normal !== null, tangent !== null, opts.warn)
    : null;

  let streams: VertexStreams = { count, position, normal: normal ?? new Float32Array(0), tangent, uv0, uv1, color, joints, weights, ...(morph ? { morph } : {}) };
  let flatNormals = false;
  if (!normal) {
    // glTF: without NORMAL the client must use flat normals, which needs unshared vertices.
    streams = unweld(streams, indices);
    indices = sequential(streams.count);
    streams.normal = flatNormalsFor(streams.position, indices);
    flatNormals = true;
  }

  if (opts.world) {
    const flipped = bakeTransform(streams, opts.world);
    if (flipped) {
      for (let t = 0; t < indices.length; t += 3) {
        const a = indices[t + 1];
        indices[t + 1] = indices[t + 2];
        indices[t + 2] = a;
      }
    }
  }
  const fixedNormals = fixNormals(streams, indices);

  return {
    name,
    material: prim.material ?? -1,
    streams,
    indices,
    srcVertexCount: count,
    srcTriangleCount,
    flatNormals,
    fixedNormals,
    unweightedVertices,
    droppedInfluences,
  };
}

/**
 * Morph targets of one primitive as deltas in the file's space (the caller bakes them with the rest).
 * POSITION may be float or (KHR_mesh_quantization) byte or short, normalised or not; NORMAL and TANGENT
 * float or normalised byte or short; TANGENT targets are VEC3 (no handedness). Any of them may be sparse
 * or left out (zeros). Normal deltas need the primitive's NORMAL and tangent deltas its TANGENT: without
 * NORMAL the normals are flat, computed from the rest pose, and without TANGENT the tangents are generated
 * from it, so neither has a delta that could follow the shape; those deltas are dropped with a warning.
 */
function readTargets(
  glb: Glb, targets: unknown[], count: number, where: string, hasNormal: boolean, hasTangent: boolean, warn: (m: string) => void,
): MorphStreams {
  const T = targets.length;
  const data = new Float32Array(count * T * MORPH_FLOATS);
  let normals = false, tangents = false;
  const ignored = new Set<string>();
  const allowed: Record<string, (ct: number, normalized: boolean) => boolean> = {
    POSITION: (ct) => ct === 5126 || ct === 5120 || ct === 5122,
    NORMAL: (ct, n) => ct === 5126 || ((ct === 5120 || ct === 5122) && n),
    TANGENT: (ct, n) => ct === 5126 || ((ct === 5120 || ct === 5122) && n),
  };
  for (let t = 0; t < T; t++) {
    const target = targets[t] as Record<string, unknown>;
    if (typeof target !== 'object' || target === null) fail(glb, `${where} targets[${t}] is not an object`);
    for (const key of Object.keys(target)) {
      if (!(key in allowed)) { ignored.add(key); continue; }
      if (key === 'NORMAL' && !hasNormal) continue;
      if (key === 'TANGENT' && !hasTangent) continue;
      const what = `${where} targets[${t}].${key}`;
      const acc = readFloatAccessor(glb, target[key], what, ['VEC3'], { implicitZeros: true });
      const f = accessorFormat(glb, target[key] as number);
      if (!allowed[key](f.componentType, f.normalized)) {
        fail(glb, `${what} has componentType ${f.componentType}${f.normalized ? ' normalized' : ''}, which glTF does not allow for a morph target ${key}`);
      }
      if (acc.count !== count) fail(glb, `${what} has ${acc.count} elements but POSITION has ${count}`);
      const at = key === 'POSITION' ? 0 : key === 'NORMAL' ? 3 : 6;
      for (let v = 0; v < count; v++) {
        for (let c = 0; c < 3; c++) {
          const value = acc.data[v * 3 + c];
          if (!Number.isFinite(value)) fail(glb, `${what} has a non-finite value at vertex ${v}`);
          data[(v * T + t) * MORPH_FLOATS + at + c] = value;
        }
      }
      if (key === 'NORMAL') normals = true;
      if (key === 'TANGENT') tangents = true;
    }
  }
  const has = (key: string): boolean => targets.some((x) => typeof x === 'object' && x !== null && key in x);
  if (!hasNormal && has('NORMAL')) {
    warn(`${glb.file}: ${where} has morph target NORMAL deltas but no NORMAL; they are dropped (its normals are flat, from the rest pose)`);
  }
  if (!hasTangent && has('TANGENT')) {
    warn(`${glb.file}: ${where} has morph target TANGENT deltas but no TANGENT; they are dropped (its tangents are generated from the rest pose)`);
  }
  if (ignored.size > 0) warn(`${glb.file}: ${where} morph target attributes ${[...ignored].join(', ')} are ignored (only POSITION, NORMAL and TANGENT morph)`);
  return { targets: T, attributes: tangents ? 3 : normals ? 2 : 1, data };
}

function sequential(n: number): Uint32Array {
  const out = new Uint32Array(n);
  for (let i = 0; i < n; i++) out[i] = i;
  return out;
}

/** Copies the vertices at `sourceIndex` (one per output vertex) into new streams. */
export function gatherStreams(s: VertexStreams, sourceIndex: ArrayLike<number>): VertexStreams {
  const n = sourceIndex.length;
  const pick = <T extends Float32Array | Uint8Array>(src: T | null, k: number, make: (len: number) => T): T | null => {
    if (!src) return null;
    const out = make(n * k);
    for (let i = 0; i < n; i++) {
      const from = sourceIndex[i] * k;
      for (let c = 0; c < k; c++) out[i * k + c] = src[from + c];
    }
    return out;
  };
  const f32 = (len: number) => new Float32Array(len);
  const u8 = (len: number) => new Uint8Array(len);
  const m = s.morph;
  return {
    count: n,
    position: pick(s.position, 3, f32) as Float32Array,
    normal: s.normal.length ? (pick(s.normal, 3, f32) as Float32Array) : new Float32Array(0),
    tangent: pick(s.tangent, 4, f32),
    uv0: pick(s.uv0, 2, f32),
    uv1: pick(s.uv1, 2, f32),
    color: pick(s.color, 4, f32),
    joints: pick(s.joints, 4, u8),
    weights: pick(s.weights, 4, u8),
    ...(m ? { morph: { targets: m.targets, attributes: m.attributes, data: pick(m.data, m.targets * MORPH_FLOATS, f32) as Float32Array } } : {}),
  };
}

function unweld(s: VertexStreams, indices: Uint32Array): VertexStreams {
  return gatherStreams(s, indices);
}

function flatNormalsFor(p: Float32Array, idx: Uint32Array): Float32Array {
  const out = new Float32Array(p.length);
  const n = [0, 0, 0];
  for (let t = 0; t < idx.length; t += 3) {
    faceNormal(p, idx[t], idx[t + 1], idx[t + 2], n);
    normalize3(n);
    for (let k = 0; k < 3; k++) {
      const v = idx[t + k];
      out[v * 3] = n[0];
      out[v * 3 + 1] = n[1];
      out[v * 3 + 2] = n[2];
    }
  }
  return out;
}

function faceNormal(p: Float32Array, a: number, b: number, c: number, out: number[]): void {
  const ax = p[b * 3] - p[a * 3], ay = p[b * 3 + 1] - p[a * 3 + 1], az = p[b * 3 + 2] - p[a * 3 + 2];
  const bx = p[c * 3] - p[a * 3], by = p[c * 3 + 1] - p[a * 3 + 1], bz = p[c * 3 + 2] - p[a * 3 + 2];
  out[0] = ay * bz - az * by;
  out[1] = az * bx - ax * bz;
  out[2] = ax * by - ay * bx;
}

/**
 * Bakes a model-space transform into the streams. Normals use the inverse
 * transpose; tangent handedness is recomputed from the transformed bitangent.
 * Returns true when the transform mirrors (winding must be flipped).
 */
function bakeTransform(s: VertexStreams, m: Mat4): boolean {
  const nm = normalMatrix(m);
  const det = mat4Det3(m);
  const p = [0, 0, 0];
  const n = [0, 0, 0];
  const t = [0, 0, 0];
  const b = [0, 0, 0];
  for (let i = 0; i < s.count; i++) {
    transformPoint(m, s.position[i * 3], s.position[i * 3 + 1], s.position[i * 3 + 2], p);
    s.position[i * 3] = p[0];
    s.position[i * 3 + 1] = p[1];
    s.position[i * 3 + 2] = p[2];
  }
  if (s.morph) bakeMorph(s, m, nm);
  if (!nm) return det < 0; // singular transform: normals are fixed up from faces afterwards
  for (let i = 0; i < s.count; i++) {
    const nx = s.normal[i * 3], ny = s.normal[i * 3 + 1], nz = s.normal[i * 3 + 2];
    transform3(nm, nx, ny, nz, n);
    normalize3(n);
    if (s.tangent) {
      const tx = s.tangent[i * 4], ty = s.tangent[i * 4 + 1], tz = s.tangent[i * 4 + 2];
      const sign = s.tangent[i * 4 + 3] < 0 ? -1 : 1;
      // Original bitangent = sign · cross(n, t).
      const bx = sign * (ny * tz - nz * ty), by = sign * (nz * tx - nx * tz), bz = sign * (nx * ty - ny * tx);
      transformVector(m, tx, ty, tz, t);
      transformVector(m, bx, by, bz, b);
      normalize3(t);
      const cx = n[1] * t[2] - n[2] * t[1], cy = n[2] * t[0] - n[0] * t[2], cz = n[0] * t[1] - n[1] * t[0];
      s.tangent[i * 4] = t[0];
      s.tangent[i * 4 + 1] = t[1];
      s.tangent[i * 4 + 2] = t[2];
      s.tangent[i * 4 + 3] = cx * b[0] + cy * b[1] + cz * b[2] < 0 ? -1 : 1;
    }
    s.normal[i * 3] = n[0];
    s.normal[i * 3 + 1] = n[1];
    s.normal[i * 3 + 2] = n[2];
  }
  return det < 0;
}

/**
 * Bakes the transform into the morph deltas, before the streams' own normals and tangents are baked (it
 * reads them as the file gives them). A position delta is a vector: the linear part. The shader adds a
 * normal delta to the stored unit normal and normalises the sum, while the file means normalize(n + w·dn)
 * under the transform: the normal matrix N maps that to normalize(N·n + w·N·dn), and dividing both terms
 * by |N·n| turns its first term into the stored unit normal without changing the direction. So the baked
 * delta is N·dn / |N·n|, per vertex, and likewise M·dt / |M·t| for a tangent. A singular transform has no
 * normal matrix: normals are rebuilt from faces then, and their deltas are dropped.
 */
function bakeMorph(s: VertexStreams, m: Mat4, nm: Float64Array | null): void {
  const morph = s.morph as MorphStreams;
  const T = morph.targets, d = morph.data;
  const v3 = [0, 0, 0], base = [0, 0, 0];
  for (let i = 0; i < s.count; i++) {
    let nl = 0, tl = 0;
    if (nm && s.normal.length) {
      transform3(nm, s.normal[i * 3], s.normal[i * 3 + 1], s.normal[i * 3 + 2], base);
      nl = Math.hypot(base[0], base[1], base[2]);
    }
    if (s.tangent) {
      transformVector(m, s.tangent[i * 4], s.tangent[i * 4 + 1], s.tangent[i * 4 + 2], base);
      tl = Math.hypot(base[0], base[1], base[2]);
    }
    for (let k = 0; k < T; k++) {
      const o = (i * T + k) * MORPH_FLOATS;
      transformVector(m, d[o], d[o + 1], d[o + 2], v3);
      d[o] = v3[0]; d[o + 1] = v3[1]; d[o + 2] = v3[2];
      if (nm && nl > 1e-30) {
        transform3(nm, d[o + 3], d[o + 4], d[o + 5], v3);
        d[o + 3] = v3[0] / nl; d[o + 4] = v3[1] / nl; d[o + 5] = v3[2] / nl;
      } else {
        d[o + 3] = d[o + 4] = d[o + 5] = 0;
      }
      if (tl > 1e-30) {
        transformVector(m, d[o + 6], d[o + 7], d[o + 8], v3);
        d[o + 6] = v3[0] / tl; d[o + 7] = v3[1] / tl; d[o + 8] = v3[2] / tl;
      } else {
        d[o + 6] = d[o + 7] = d[o + 8] = 0;
      }
    }
  }
}

/**
 * Normalises normals; zero-length ones get the area-weighted normal of their
 * faces (or +Y if they have none). Returns the number of fixed vertices.
 */
function fixNormals(s: VertexStreams, indices: Uint32Array): number {
  const bad: number[] = [];
  for (let i = 0; i < s.count; i++) {
    const x = s.normal[i * 3], y = s.normal[i * 3 + 1], z = s.normal[i * 3 + 2];
    const l = Math.hypot(x, y, z);
    if (l > 1e-12) {
      s.normal[i * 3] = x / l;
      s.normal[i * 3 + 1] = y / l;
      s.normal[i * 3 + 2] = z / l;
    } else {
      bad.push(i);
    }
  }
  if (bad.length === 0) return 0;
  const acc = new Float64Array(s.count * 3);
  const n = [0, 0, 0];
  for (let t = 0; t < indices.length; t += 3) {
    faceNormal(s.position, indices[t], indices[t + 1], indices[t + 2], n);
    for (let k = 0; k < 3; k++) {
      const v = indices[t + k];
      acc[v * 3] += n[0];
      acc[v * 3 + 1] += n[1];
      acc[v * 3 + 2] += n[2];
    }
  }
  for (const i of bad) {
    n[0] = acc[i * 3];
    n[1] = acc[i * 3 + 1];
    n[2] = acc[i * 3 + 2];
    if (!(normalize3(n) > 0)) {
      n[0] = 0;
      n[1] = 1;
      n[2] = 0;
    }
    s.normal[i * 3] = n[0];
    s.normal[i * 3 + 1] = n[1];
    s.normal[i * 3 + 2] = n[2];
  }
  return bad.length;
}
