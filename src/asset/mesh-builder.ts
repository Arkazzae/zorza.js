// Meshes built in code: plain arrays in, the renderer's MeshDesc out (ARCHITECTURE §5, §10). The vertices go
// through the packer's own preparation and quantisation (vertex-streams.ts and the pack format's quantisers),
// so the same arrays give the same vertex bytes as a packed glTF primitive would: positions and uv0 quantised
// to unorm16 over the mesh's range, normals and tangents as octahedral snorm16, skin weights as unorm8 summing
// to 255, vertex colours as unorm8 in uv.zw. Unlike the packer it keeps the caller's vertices and triangles as
// they are: no welding, no dropping of degenerate triangles, no reordering, so vertex i of the input is vertex
// i of the mesh. Load-time code: it allocates, and every input is validated here, failing with an EngineError
// that names the mesh and the field.

import { fail } from '../core/assert.ts';
import type { MeshDesc, SubmeshDesc, VertexAttributeDesc } from '../scene-contract/content-types.ts';
import { UINT16_MAX_VERTICES, vertexAttributeListProblem, vertexStrideOf } from './pack-format.ts';
import type { VertexAttributeInput } from './vertex-attributes.ts';
import {
  customBytes, emptyErrors, fixNormals, generateTangents, normalizeSourceTangents, packInfluences, quantRangesOf, quantizeStreams,
} from './vertex-streams.ts';
import type { CustomStream, QuantRanges, VertexStreams } from './vertex-streams.ts';

/** One draw range of MeshInput.indices, drawn with one material (the same fields as SubmeshDesc). */
export interface SubmeshInput {
  /** First index of the range in MeshInput.indices; a multiple of 3. */
  readonly firstIndex: number;
  /** Number of indices in the range; a multiple of 3. */
  readonly indexCount: number;
  /** Index into SceneContent.materials. */
  readonly material: number;
}

/**
 * A mesh as plain arrays, one entry (or 2, 3 or 4 numbers) per vertex. Number arrays and typed arrays are both
 * accepted; floats are rounded to float32 first, as a glTF file stores them.
 */
export interface MeshInput {
  /** Include the mesh in triangle picking. @default false */
  readonly pick?: boolean;
  /** Allow unequal or negative scale on instances. @default false */
  readonly stretch?: boolean;
  /** The mesh's name: error messages use it, and scene.spawn finds the mesh by it. */
  readonly name: string;
  /** x, y, z per vertex, in metres. */
  readonly positions: ArrayLike<number>;
  /** Triangle list, three vertex indices per triangle, counter-clockwise front faces. */
  readonly indices: ArrayLike<number>;
  /**
   * x, y, z per vertex, normalised here; a zero normal fails. Absent: smooth normals, each vertex the
   * area-weighted mean of the normals of the triangles that use it (+Y for a vertex no triangle uses).
   */
  readonly normals?: ArrayLike<number>;
  /** uv0, u and v per vertex, any range; glTF's convention (origin top-left). Absent: 0. */
  readonly uvs?: ArrayLike<number>;
  /**
   * x, y, z and the bitangent sign w per vertex, bitangent = sign(w) · cross(normal, tangent) (glTF, MikkTSpace).
   * Orthonormalised against the normal here; one that is zero or parallel to its normal fails. Absent: generated
   * from uv0 and the triangles as the packer generates them (close to, not identical with, MikkTSpace), and a
   * vertex whose triangles disagree on the handedness of uv0 (a mirrored UV seam) is split: its copy is
   * appended after the input's vertices.
   */
  readonly tangents?: ArrayLike<number>;
  /** Lightmap UV, u and v per vertex, in [0, 1]. Not with `colors`: both use uv.zw. */
  readonly lightmapUvs?: ArrayLike<number>;
  /**
   * Linear vertex colours, R, G, B, A per vertex: a Uint8Array or Uint8ClampedArray of 0–255, or floats in
   * [0, 1] rounded to 8 bits. They multiply the base colour and alpha (MeshDesc.vertexColors). Not with
   * `lightmapUvs`.
   */
  readonly colors?: ArrayLike<number>;
  /**
   * The mesh's own vertex attributes, in order: each `size` (1 to 4) finite numbers a vertex, stored as float32
   * untouched and given on the mesh as `attributes`, which shader hooks and materials read by name. At most 4 of them
   * and 16 floats a vertex; a name is 1 to 32 letters, digits and underscores starting with a letter, unique, and
   * none of the built-in inputs (position, normal, tangent, uv, uv0, uv1, color, joints, weights, secondaryUv, morph,
   * lightmapUv, instance) nor starting with gl_ or a_. A vertex copied at a mirrored UV seam (`tangents`) takes its
   * values along.
   */
  readonly attributes?: readonly VertexAttributeInput[];
  /** Skinned layout: four joint indices (integers 0–255) per vertex, with `weights`. */
  readonly joints?: ArrayLike<number>;
  /**
   * Four weights per vertex, with `joints`: finite, not negative, not all zero. Normalised to sum to 1 and stored
   * in 8 bits; a joint named twice counts once, and the slots are ordered by weight, as the packer orders them.
   */
  readonly weights?: ArrayLike<number>;
  /** Draw ranges over `indices`, one per material. Absent: one range over every index, drawn with `material`. */
  readonly submeshes?: readonly SubmeshInput[];
  /** The material of the one range when `submeshes` is absent (default 0). */
  readonly material?: number;
  /**
   * buildMesh only: allow more than 65 535 vertices in the one mesh, which then has uint32 indices (twice the
   * index bytes; ARCHITECTURE §5). Up to 65 535 vertices the indices stay uint16 either way. Without it such a
   * mesh fails, and `buildMeshes` splits it into meshes with uint16 indices instead.
   */
  readonly wideIndices?: boolean;
  /**
   * Pins the quantisation ranges: positions are quantised over the box [aabbMin, aabbMax] and uv0 over [uvMin, uvMax]
   * instead of the input's own box and range, and a value outside them fails. The mesh gets exactly these numbers as
   * its aabbMin, aabbMax, uvMin and uvMax, so a mesh can be passed back as `ranges` to build it again with other
   * values: built with the same ranges, triangles and vertex count, two meshes differ only in the bytes of vertices
   * whose values (or generated normals and tangents) differ. Absent: the input's own box and uv0 range.
   */
  readonly ranges?: MeshRanges;
  /**
   * Declares the mesh's vertices mutable: a scene edit can then update them in place with a mesh built again with the
   * same `ranges` (SceneEdit.updateMesh), uploading only the vertices that changed. Sets `mutable` on the mesh.
   */
  readonly mutable?: boolean;
}

/** Quantisation ranges as a MeshDesc gives them: a mesh can be passed as its own ranges. */
export interface MeshRanges {
  readonly aabbMin: ArrayLike<number>;
  readonly aabbMax: ArrayLike<number>;
  /** Default: the input's own uv0 range. */
  readonly uvMin?: ArrayLike<number>;
  readonly uvMax?: ArrayLike<number>;
}

/** What both entry points share: the streams, prepared and quantised once over the whole input. */
interface Prepared {
  readonly name: string;
  readonly layout: 'static' | 'skinned';
  readonly count: number;
  readonly vertices: Uint8Array;
  readonly indices: Uint32Array;
  readonly submeshes: readonly SubmeshInput[];
  readonly ranges: QuantRanges;
  readonly colors: boolean;
  /** Vertices appended by tangent generation at mirrored UV seams. */
  readonly split: number;
  /** The pinned ranges, given back as they were given (MeshInput.ranges); null for the input's own. */
  readonly pinned: { readonly aabbMin: number[]; readonly aabbMax: number[]; readonly uvMin: number[] | null; readonly uvMax: number[] | null } | null;
  readonly pick: boolean;
  readonly stretch: boolean;
  readonly mutable: boolean;
  /** MeshInput.attributes after the seam split, a value per output vertex. */
  readonly custom: readonly CustomStream[];
}

/**
 * Builds one MeshDesc from plain arrays: the vertex buffer in the static layout (24 bytes a vertex) or, with
 * `joints` and `weights`, the skinned one (32 bytes), uint16 indices, the dequantisation box and uv0 range, and
 * the submeshes. Vertex i of the input is vertex i of the mesh (generated tangents can append vertices; see
 * MeshInput.tangents). Fails, naming the mesh and the field, on invalid input, and on more than 65 535 vertices
 * unless `wideIndices` is set: `buildMeshes` splits such a mesh instead.
 */
export function buildMesh(input: Omit<MeshInput, 'material'> & { material: string }): import('../scene-contract/content-types.ts').NamedMesh;
export function buildMesh(input: MeshInput): MeshDesc;
export function buildMesh(input: Omit<MeshInput, 'material'> & { material?: number | string }): import('../scene-contract/content-types.ts').NamedMesh {
  if (typeof input?.material === 'string') {
    if (!input.material) fail('buildMesh: material must have a non-empty name');
    const mesh = buildMesh({ ...input, material: 0 });
    return { ...mesh, material: input.material };
  }
  const p = prepare(input as MeshInput, 'buildMesh');
  const submeshes = p.submeshes.map((s) => ({ ...s }));
  if (p.count <= UINT16_MAX_VERTICES) return meshOf(p, p.name, p.vertices, p.count, Uint16Array.from(p.indices), submeshes, null);
  if (input.wideIndices === true) return meshOf(p, p.name, p.vertices, p.count, p.indices, submeshes, null);
  const grew = p.split > 0 ? ` (${p.split} of them added by tangent generation at mirrored UV seams)` : '';
  return fail(
    `buildMesh: mesh '${p.name}' has ${p.count} vertices${grew}; with uint16 indices a mesh holds at most ${UINT16_MAX_VERTICES}. ` +
      'buildMeshes splits it into meshes that share one quantisation box; wideIndices: true keeps it one mesh with uint32 indices',
  );
}

/**
 * Builds the input as one MeshDesc when it has at most 65 535 vertices (the same mesh as `buildMesh`, in an
 * array), else as several, named `<name>/0`, `<name>/1`, …, as the packer splits a large mesh: the triangles in
 * submesh order, a new mesh started where the next triangle would take one past 65 535 vertices. Every part keeps
 * uint16 indices and the quantisation box and uv0 range of the whole input, so a vertex on a seam between two
 * parts has the same bytes in both and the seam is exact. A part's vertices are in the order its triangles first
 * use them. Each part is culled with the sphere around the whole input's box.
 */
export function buildMeshes(input: MeshInput): MeshDesc[] {
  if (input && input.wideIndices === true) fail(`buildMeshes: mesh '${input.name}': wideIndices is for buildMesh; buildMeshes keeps uint16 indices`);
  const p = prepare(input, 'buildMeshes');
  if (p.count <= UINT16_MAX_VERTICES) {
    return [meshOf(p, p.name, p.vertices, p.count, Uint16Array.from(p.indices), p.submeshes.map((s) => ({ ...s })), null)];
  }
  const stride = vertexStrideOf(p.layout);
  const out: MeshDesc[] = [];
  const stamp = new Int32Array(p.count).fill(-1);
  const local = new Uint32Array(p.count);
  let used: number[] = [];
  let indices: number[] = [];
  let submeshes: SubmeshDesc[] = [];
  const close = (): void => {
    const vertices = new Uint8Array(used.length * stride);
    for (let k = 0; k < used.length; k++) vertices.set(p.vertices.subarray(used[k] * stride, used[k] * stride + stride), k * stride);
    out.push(meshOf(p, `${p.name}/${out.length}`, vertices, used.length, Uint16Array.from(indices), submeshes, used));
    used = [];
    indices = [];
    submeshes = [];
  };
  for (const s of p.submeshes) {
    let open: { firstIndex: number; indexCount: number; material: number } | null = null;
    for (let t = s.firstIndex; t < s.firstIndex + s.indexCount; t += 3) {
      const a = p.indices[t], b = p.indices[t + 1], c = p.indices[t + 2];
      const chunk = out.length;
      let fresh = 0;
      if (stamp[a] !== chunk) fresh++;
      if (stamp[b] !== chunk && b !== a) fresh++;
      if (stamp[c] !== chunk && c !== a && c !== b) fresh++;
      if (used.length + fresh > UINT16_MAX_VERTICES) {
        close();
        open = null;
      }
      const now = out.length;
      if (!open) {
        open = { firstIndex: indices.length, indexCount: 0, material: s.material };
        submeshes.push(open);
      }
      for (const v of [a, b, c]) {
        if (stamp[v] !== now) {
          stamp[v] = now;
          local[v] = used.length;
          used.push(v);
        }
        indices.push(local[v]);
      }
      open.indexCount += 3;
    }
  }
  if (indices.length > 0) close();
  return out;
}

/** `used`: the prepared vertices of a part of the input, in its order; null for all of them. */
function meshOf(
  p: Prepared, name: string, vertices: Uint8Array, vertexCount: number, indices: Uint16Array | Uint32Array, submeshes: SubmeshDesc[],
  used: readonly number[] | null,
): MeshDesc {
  const r = p.ranges, pin = p.pinned;
  const attributes = p.custom.map((c): VertexAttributeDesc => {
    let values = c.values;
    if (used !== null) {
      values = new Float32Array(used.length * c.size);
      for (let k = 0; k < used.length; k++) values.set(c.values.subarray(used[k] * c.size, used[k] * c.size + c.size), k * c.size);
    }
    return { name: c.name, size: c.size as VertexAttributeDesc['size'], data: customBytes(values) };
  });
  return {
    name,
    layout: p.layout,
    vertexCount,
    vertices,
    indices: new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength),
    indexFormat: indices instanceof Uint16Array ? 'uint16' : 'uint32',
    // The ranges as the quantiser used them, given as the pack reader gives a packed mesh's: offset, offset + scale.
    // Pinned ones exactly as given, so that building again from this mesh's ranges gives the same numbers.
    aabbMin: pin ? [...pin.aabbMin] : [r.positionOffset[0], r.positionOffset[1], r.positionOffset[2]],
    aabbMax: pin ? [...pin.aabbMax] : [r.positionOffset[0] + r.positionScale[0], r.positionOffset[1] + r.positionScale[1], r.positionOffset[2] + r.positionScale[2]],
    uvMin: pin?.uvMin ? [...pin.uvMin] : [r.uv0Offset[0], r.uv0Offset[1]],
    uvMax: pin?.uvMax ? [...pin.uvMax] : [r.uv0Offset[0] + r.uv0Scale[0], r.uv0Offset[1] + r.uv0Scale[1]],
    ...(p.colors ? { vertexColors: true } : {}),
    ...(p.pick ? { pick: true } : {}),
    ...(p.stretch ? { stretch: true } : {}),
    ...(p.mutable ? { mutable: true } : {}),
    ...(attributes.length > 0 ? { attributes } : {}),
    submeshes,
    indicesChecked: true,
  };
}

/** Reads MeshInput.ranges: numbers of the right count, a box that is one, and every value inside it. */
export function pinRanges(where: string, given: MeshRanges, s: VertexStreams): Prepared['pinned'] & object {
  if (typeof given !== 'object' || given === null) fail(`${where}: ranges is not an object`);
  const numbers = (key: string, a: ArrayLike<number> | undefined, n: number): number[] => {
    if (!a || !Number.isSafeInteger(a.length) || a.length < n) fail(`${where}: ranges.${key} needs ${n} numbers`);
    const out: number[] = [];
    for (let k = 0; k < n; k++) {
      if (!Number.isFinite(a[k])) fail(`${where}: ranges.${key}[${k}] is ${a[k]}, not a finite number`);
      out.push(a[k]);
    }
    return out;
  };
  const aabbMin = numbers('aabbMin', given.aabbMin, 3), aabbMax = numbers('aabbMax', given.aabbMax, 3);
  if ((given.uvMin === undefined) !== (given.uvMax === undefined)) fail(`${where}: ranges.uvMin and ranges.uvMax come together`);
  const uvMin = given.uvMin === undefined ? null : numbers('uvMin', given.uvMin, 2), uvMax = given.uvMax === undefined ? null : numbers('uvMax', given.uvMax, 2);
  const inside = (key: string, values: Float32Array | null, lo: number[], hi: number[], n: number): void => {
    for (let c = 0; c < n; c++) {
      if (!(lo[c] <= hi[c])) fail(`${where}: ranges ${key} is not a range on axis ${c}: ${lo[c]} to ${hi[c]}`);
    }
    if (values === null) return;
    for (let i = 0; i < values.length; i++) {
      const c = i % n;
      if (values[i] < lo[c] || values[i] > hi[c]) {
        fail(`${where}: ${key}[${i}] (vertex ${Math.floor(i / n)}) is ${values[i]}, outside the pinned range ${lo[c]} to ${hi[c]} (ranges)`);
      }
    }
  };
  inside('positions', s.position, aabbMin, aabbMax, 3);
  if (uvMin !== null && uvMax !== null) inside('uvs', s.uv0, uvMin, uvMax, 2);
  return { aabbMin, aabbMax, uvMin, uvMax };
}

// ---------------------------------------------------------------------------
// Validation and preparation

const isInt = (v: number): boolean => Number.isInteger(v);

/** `values` as float32, its length `count` × `per`, every value finite. */
function floats(where: string, field: string, values: ArrayLike<number> | undefined, per: number, count: number): Float32Array | null {
  if (values === undefined) return null;
  if (values === null || typeof values !== 'object' || typeof values.length !== 'number') fail(`${where}: ${field} is not an array`);
  if (values.length !== count * per) {
    fail(`${where}: ${field} has ${values.length} numbers, expected ${count * per} (${per} for each of the ${count} vertices)`);
  }
  // MeshInput is array-like. Reading by index avoids implicit coercion and honours the checked length
  // even when an object's iterator yields a different sequence.
  const out = new Float32Array(count * per);
  for (let i = 0; i < out.length; i++) {
    const v = values[i];
    if (typeof v !== 'number' || !Number.isFinite(Math.fround(v))) {
      fail(`${where}: ${field}[${i}] (vertex ${Math.floor(i / per)}) is ${String(v)}, not a finite float32`);
    }
    out[i] = v;
  }
  return out;
}

/** Shared input validation and unquantised streams for mesh building and tessellation. */
export function readMeshStreams(input: MeshInput, fn: string): {
  streams: VertexStreams; indices: Uint32Array; submeshes: readonly SubmeshInput[];
} {
  if (!input || typeof input !== 'object') fail(`${fn}: the input is not an object`);
  const name = input.name;
  if (typeof name !== 'string' || name.length === 0) fail(`${fn}: the mesh needs a name (a non-empty string)`);
  const where = `${fn}: mesh '${name}'`;

  // Positions and indices.
  const pos = input.positions;
  if (!pos || typeof pos.length !== 'number') fail(`${where}: positions is not an array`);
  if (!Number.isSafeInteger(pos.length) || pos.length <= 0 || pos.length > 0xffffffff || pos.length % 3 !== 0) fail(`${where}: positions has ${pos.length} numbers, expected 3 per vertex and at least one vertex`);
  const count = pos.length / 3;
  const position = floats(where, 'positions', pos, 3, count) as Float32Array;
  const idx = input.indices;
  if (!idx || typeof idx.length !== 'number') fail(`${where}: indices is not an array`);
  if (!Number.isSafeInteger(idx.length) || idx.length <= 0 || idx.length > 0xffffffff || idx.length % 3 !== 0) fail(`${where}: indices has ${idx.length} entries, expected 3 per triangle and at least one triangle`);
  const indices = new Uint32Array(idx.length);
  for (let i = 0; i < idx.length; i++) {
    const v = idx[i];
    if (!(isInt(v) && v >= 0 && v < count)) fail(`${where}: indices[${i}] is ${v}, not a vertex (an integer from 0 to ${count - 1})`);
    indices[i] = v;
  }

  if (input.wideIndices !== undefined && typeof input.wideIndices !== 'boolean') fail(`${where}: wideIndices is ${input.wideIndices}, not a boolean`);
  if (input.mutable !== undefined && typeof input.mutable !== 'boolean') fail(`${where}: mutable is ${input.mutable}, not a boolean`);

  // Submeshes.
  if (input.submeshes !== undefined && input.material !== undefined) fail(`${where}: give submeshes or material, not both`);
  const material = input.material === undefined ? 0 : input.material;
  if (!(isInt(material) && material >= 0)) fail(`${where}: material is ${material}, not an index (an integer from 0)`);
  const submeshes: readonly SubmeshInput[] = input.submeshes === undefined ? [{ firstIndex: 0, indexCount: indices.length, material }] : input.submeshes;
  if (!Array.isArray(submeshes) || submeshes.length === 0) fail(`${where}: submeshes is empty`);
  for (let k = 0; k < submeshes.length; k++) {
    const s = submeshes[k];
    const first = s?.firstIndex, n = s?.indexCount, m = s?.material;
    if (!(isInt(first) && first >= 0 && first % 3 === 0)) fail(`${where}: submeshes[${k}].firstIndex is ${first}, not a multiple of 3 from 0`);
    if (!(isInt(n) && n >= 0 && n % 3 === 0)) fail(`${where}: submeshes[${k}].indexCount is ${n}, not a multiple of 3 from 0`);
    if (first + n > indices.length) fail(`${where}: submeshes[${k}] covers indices ${first} to ${first + n - 1}, past the ${indices.length} indices`);
    if (!(isInt(m) && m >= 0)) fail(`${where}: submeshes[${k}].material is ${m}, not an index (an integer from 0)`);
  }

  // Other attributes.
  const normalIn = floats(where, 'normals', input.normals, 3, count);
  const uv0 = floats(where, 'uvs', input.uvs, 2, count);
  const tangent = floats(where, 'tangents', input.tangents, 4, count);
  const uv1 = floats(where, 'lightmapUvs', input.lightmapUvs, 2, count);
  if (uv1) {
    for (let i = 0; i < uv1.length; i++) {
      if (uv1[i] < 0 || uv1[i] > 1) fail(`${where}: lightmapUvs[${i}] (vertex ${i >> 1}) is ${uv1[i]}, outside [0, 1]`);
    }
  }
  const colorIn = input.colors;
  let color: Float32Array | null = null;
  if (colorIn !== undefined) {
    if (uv1) fail(`${where}: colors and lightmapUvs both given; they share uv.zw, so a mesh has one or the other`);
    const bytes = colorIn instanceof Uint8Array || colorIn instanceof Uint8ClampedArray;
    color = floats(where, 'colors', colorIn, 4, count) as Float32Array;
    for (let i = 0; i < color.length; i++) {
      if (bytes) color[i] /= 255;
      else if (color[i] < 0 || color[i] > 1) {
        fail(`${where}: colors[${i}] (vertex ${i >> 2}) is ${color[i]}, outside [0, 1]; pass a Uint8Array for colours from 0 to 255`);
      }
    }
  }

  // Skin.
  let joints: Uint8Array | null = null;
  let weights: Uint8Array | null = null;
  if ((input.joints === undefined) !== (input.weights === undefined)) fail(`${where}: joints and weights come together, and only one of them was given`);
  if (input.joints !== undefined && input.weights !== undefined) {
    const jIn = input.joints, wIn = floats(where, 'weights', input.weights, 4, count) as Float32Array;
    if (jIn === null || typeof jIn !== 'object' || typeof jIn.length !== 'number') fail(`${where}: joints is not an array`);
    if (jIn.length !== count * 4) fail(`${where}: joints has ${jIn.length} numbers, expected ${count * 4} (4 for each of the ${count} vertices)`);
    joints = new Uint8Array(count * 4);
    weights = new Uint8Array(count * 4);
    const jv = [0, 0, 0, 0], wv = [0, 0, 0, 0];
    for (let v = 0; v < count; v++) {
      for (let c = 0; c < 4; c++) {
        const j = jIn[v * 4 + c], w = wIn[v * 4 + c];
        if (!(isInt(j) && j >= 0 && j <= 255)) fail(`${where}: joints[${v * 4 + c}] (vertex ${v}) is ${j}, not a joint index (an integer from 0 to 255)`);
        if (w < 0) fail(`${where}: weights[${v * 4 + c}] (vertex ${v}) is ${w}, negative`);
        jv[c] = w > 0 ? j : 0;
        wv[c] = w;
      }
      if (packInfluences(jv, wv, joints, weights, v * 4).unweighted) fail(`${where}: weights of vertex ${v} are all 0`);
    }
  }

  // Normals: the packer's normalisation (and, for absent normals, its repair of a zero normal at every vertex).
  if (normalIn) {
    for (let v = 0; v < count; v++) {
      if (!(Math.hypot(normalIn[v * 3], normalIn[v * 3 + 1], normalIn[v * 3 + 2]) > 1e-12)) fail(`${where}: normals of vertex ${v} has zero length`);
    }
  }
  const custom = customOf(where, input.attributes, count);
  const s: VertexStreams = {
    count, position, normal: normalIn ?? new Float32Array(count * 3), tangent, uv0, uv1, color, joints, weights,
    ...(custom.length > 0 ? { custom } : {}),
  };
  fixNormals(s, indices);
  if (tangent) {
    for (let v = 0; v < count; v++) {
      const nx = s.normal[v * 3], ny = s.normal[v * 3 + 1], nz = s.normal[v * 3 + 2];
      const x = tangent[v * 4], y = tangent[v * 4 + 1], z = tangent[v * 4 + 2];
      // A unit normal stored in float32 may no longer have length exactly one.
      if (!(Math.hypot(ny * z - nz * y, nz * x - nx * z, nx * y - ny * x) > 1e-9)) fail(`${where}: tangents of vertex ${v} is zero or parallel to its normal`);
    }
  }
  return { streams: s, indices, submeshes };
}

function prepare(input: MeshInput, fn: string): Prepared {
  const { streams, indices, submeshes } = readMeshStreams(input, fn);
  const name = input.name, where = `${fn}: mesh '${name}'`;
  const { tangent, joints, color } = streams;
  let s = streams;

  // Tangents: the file's are orthonormalised, missing ones generated (split at mirrored UV seams, as for a
  // normal-mapped material in the packer).
  let split = 0;
  let tris: Uint32Array = indices;
  if (tangent) {
    normalizeSourceTangents(s);
  } else {
    const r = generateTangents(s, indices, true);
    s = r.streams;
    tris = r.indices;
    split = r.split;
  }

  // The renderer keeps each range's size as a float32 (the instance record's dequantisation scale).
  const pinned = input.ranges === undefined ? null : pinRanges(where, input.ranges, s);
  const ranges = quantRangesOf([s]);
  if (pinned !== null) {
    for (let c = 0; c < 3; c++) { ranges.positionOffset[c] = pinned.aabbMin[c]; ranges.positionScale[c] = pinned.aabbMax[c] - pinned.aabbMin[c]; }
    if (pinned.uvMin !== null && pinned.uvMax !== null) {
      for (let c = 0; c < 2; c++) { ranges.uv0Offset[c] = pinned.uvMin[c]; ranges.uv0Scale[c] = pinned.uvMax[c] - pinned.uvMin[c]; }
    }
  }
  for (let c = 0; c < 3; c++) {
    if (!Number.isFinite(Math.fround(ranges.positionScale[c]))) fail(`${where}: positions span more than a float32 holds on axis ${'xyz'[c]}`);
  }
  for (let c = 0; c < 2; c++) {
    if (!Number.isFinite(Math.fround(ranges.uv0Scale[c]))) fail(`${where}: uvs span more than a float32 holds on axis ${'uv'[c]}`);
  }
  const layout = joints ? 'skinned' : 'static';
  const vertices = quantizeStreams(s, layout, ranges, emptyErrors(), color !== null);
  return {
    pick: input.pick === true, stretch: input.stretch === true,
    name, layout, count: s.count, vertices, indices: tris, submeshes, ranges, colors: color !== null, split, pinned, mutable: input.mutable === true,
    custom: s.custom ?? [],
  };
}

/** Reads MeshInput.attributes: the pack format's name rules, `size` finite numbers a vertex. */
function customOf(where: string, given: readonly VertexAttributeInput[] | undefined, count: number): CustomStream[] {
  if (given === undefined) return [];
  if (!Array.isArray(given)) fail(`${where}: attributes is not an array`);
  const list = [];
  for (let i = 0; i < given.length; i++) {
    const a = given[i];
    if (typeof a !== 'object' || a === null) fail(`${where}: attributes[${i}] is not an object`);
    list.push({ name: a.name, size: a.size });
  }
  const problem = vertexAttributeListProblem(list);
  if (problem !== null) fail(`${where}: attributes: ${problem}`);
  return given.map((a, i) => ({ name: a.name, size: a.size, values: floats(where, `attributes[${i}] ('${a.name}') values`, a.values ?? undefined, a.size, count) ?? fail(`${where}: attributes[${i}] ('${a.name}') has no values`) }));
}
