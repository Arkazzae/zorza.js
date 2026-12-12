// Conforming midpoint subdivision before the mesh builder quantises coordinates or generates tangents.
// A split is decided by an edge alone. Opposite traversals, material boundaries and coincident charts
// therefore make the same decision. No GPU extension or extra draw is needed.
import { fail } from '../core/assert.ts';
import { readMeshStreams, type MeshInput, type SubmeshInput } from './mesh-builder.ts';
import { fixNormals, type VertexStreams } from './vertex-streams.ts';
import type { VertexAttributeInput } from './vertex-attributes.ts';

export interface HeightDisplacement {
  readonly width: number;
  readonly height: number;
  /** One linear height per texel, top row first. Bytes represent 0–1, floats are read directly. */
  readonly data: Uint8Array | Uint8ClampedArray | Float32Array;
  /** Mesh units per unit height. Negative values invert relief. */
  readonly scale: number;
  /** Height that leaves a vertex stationary. Default 0.5. */
  readonly reference?: number;
  /** Bilinear addressing, default repeat. */
  readonly address?: 'repeat' | 'clamp';
  /** Average offset vectors at exact duplicate positions, retaining separate UVs and hard edges. Default true. */
  readonly stitch?: boolean;
}

export interface TessellationOptions {
  /** Maximum subdivision rounds, 0 to 8. Default 1. */
  readonly levels?: number;
  /** Only bisect longer edges, measured in the original mesh's units before displacement. */
  readonly maxEdgeLength?: number;
  /** Optional local box [minX, minY, minZ, maxX, maxY, maxZ]. Only edges whose bounds overlap it can split. */
  readonly region?: readonly [number, number, number, number, number, number];
  /** Abort before emitting a level over this triangle count. Default 1,048,576. */
  readonly maxTriangles?: number;
  readonly displacement?: HeightDisplacement;
}

function lengthSquared(p: Float32Array, a: number, b: number): number {
  const x = p[3 * a] - p[3 * b], y = p[3 * a + 1] - p[3 * b + 1], z = p[3 * a + 2] - p[3 * b + 2];
  return x * x + y * y + z * z;
}

function outside(p: Float32Array, a: number, b: number, region: NonNullable<TessellationOptions['region']>): boolean {
  for (let k = 0; k < 3; k++) {
    const x = p[3 * a + k], y = p[3 * b + k];
    if (Math.max(x, y) < region[k] || Math.min(x, y) > region[k + 3]) return true;
  }
  return false;
}

function splitLevel(
  s: VertexStreams, indices: Uint32Array, groups: SubmeshInput[], limit: number, budget: number, region: TessellationOptions['region'],
): Uint32Array {
  const n = s.count;
  // A pair of indices below 2^26 packs exactly into the integer part of a JS number.
  if (n >= 2 ** 26) fail('tessellate: too many input vertices');
  const ids = new Map<number, number>();
  const ends: number[] = [];
  const mid = new Uint32Array(indices.length);
  const offsets = new Uint32Array(indices.length / 3 + 1);
  let triangles = indices.length / 3;
  for (let i = 0; i < indices.length; i += 3) {
    offsets[i / 3] = i + 3 * triangles - indices.length;
    for (let k = 0; k < 3; k++) {
      const a = indices[i + k], b = indices[i + (k + 1) % 3];
      if ((region && outside(s.position, a, b, region)) || lengthSquared(s.position, a, b) <= limit) continue;
      if (++triangles > budget) fail(`tessellate: subdivision exceeds maxTriangles (${budget})`);
      const key = Math.min(a, b) * n + Math.max(a, b);
      let id = ids.get(key);
      if (id === undefined) {
        id = n + ids.size;
        ids.set(key, id);
        ends.push(a, b);
      }
      mid[i + k] = id;
    }
  }
  if (ids.size === 0) return indices;
  offsets[indices.length / 3] = 3 * triangles;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i], firstIndex = offsets[g.firstIndex / 3];
    groups[i] = { firstIndex, indexCount: offsets[(g.firstIndex + g.indexCount) / 3] - firstIndex, material: g.material };
  }
  s.count += ids.size;
  function extend(src: Float32Array, width: number): Float32Array {
    const out = new Float32Array(s.count * width);
    out.set(src);
    let at = src.length;
    for (let i = 0; i < ends.length; i += 2) {
      const a = ends[i] * width, b = ends[i + 1] * width;
      for (let c = 0; c < width; c++) out[at++] = (src[a + c] + src[b + c]) * 0.5;
    }
    return out;
  }
  s.position = extend(s.position, 3);
  s.normal = extend(s.normal, 3);
  if (s.uv0) s.uv0 = extend(s.uv0, 2);
  if (s.uv1) s.uv1 = extend(s.uv1, 2);
  if (s.color) s.color = extend(s.color, 4);
  if (s.custom) for (const stream of s.custom) stream.values = extend(stream.values, stream.size);

  const out = new Uint32Array(3 * triangles);
  let at = 0;
  const emit = (a: number, b: number, c: number): void => { out[at++] = a; out[at++] = b; out[at++] = c; };
  for (let i = 0; i < indices.length; i += 3) {
    const x = mid[i], y = mid[i + 1], z = mid[i + 2];
    const splits = Number(x > 0) + Number(y > 0) + Number(z > 0);
    if (!splits) { emit(indices[i], indices[i + 1], indices[i + 2]); continue; }
    if (splits === 3) {
      emit(indices[i], x, z); emit(x, indices[i + 1], y); emit(z, y, indices[i + 2]); emit(x, y, z);
      continue;
    }
    // Rotate, preserving winding, so the split edges are AB and (optionally) BC.
    const k = splits === 1 ? (x ? 0 : y ? 1 : 2) : (!z ? 0 : !x ? 1 : 2);
    const j = (k + 1) % 3;
    const a = indices[i + k], b = indices[i + j], c = indices[i + (k + 2) % 3];
    const ab = mid[i + k], bc = mid[i + j];
    if (!bc) { emit(a, ab, c); emit(ab, b, c); continue; }
    emit(ab, b, bc);
    if (lengthSquared(s.position, ab, c) < lengthSquared(s.position, a, bc)) {
      emit(a, ab, c); emit(ab, bc, c);
    } else {
      emit(a, ab, bc); emit(a, bc, c);
    }
  }
  fixNormals(s, out);
  return out;
}

function displace(s: VertexStreams, indices: Uint32Array, map: HeightDisplacement): void {
  const { data, width: w, height: h, scale, reference = 0.5, address = 'repeat', stitch = true } = map;
  if (!s.uv0) fail('tessellate: height displacement needs primary UVs');
  if (!(Number.isSafeInteger(w) && w > 0 && Number.isSafeInteger(h) && h > 0
    && (data instanceof Uint8Array || data instanceof Uint8ClampedArray || data instanceof Float32Array) && data.length === w * h)) {
    fail('tessellate: expected one height per texel and positive integer dimensions');
  }
  if (!Number.isFinite(scale) || !Number.isFinite(reference) || (address !== 'repeat' && address !== 'clamp') || typeof stitch !== 'boolean') {
    fail('tessellate: invalid height scale, reference, addressing or stitch option');
  }
  if (scale === 0) return;
  const factor = data instanceof Float32Array ? 1 : 1 / 255;
  const wrap = (i: number, n: number): number => address === 'clamp' ? Math.min(n - 1, Math.max(0, i)) : (i % n + n) % n;
  const sample = (u: number, v: number): number => {
    const x = u * w - 0.5, y = v * h - 0.5, i = Math.floor(x), j = Math.floor(y);
    const a = wrap(i, w), b = wrap(i + 1, w), c = wrap(j, h) * w, d = wrap(j + 1, h) * w;
    const tx = x - i, ty = y - j;
    return ((1 - ty) * ((1 - tx) * data[c + a] + tx * data[c + b])
      + ty * ((1 - tx) * data[d + a] + tx * data[d + b])) * factor;
  };
  const p = s.position;
  if (!stitch) {
    for (let i = 0; i < s.count; i++) {
      const delta = (sample(s.uv0[2 * i], s.uv0[2 * i + 1]) - reference) * scale;
      for (let c = 0; c < 3; c++) {
        p[3 * i + c] += delta * s.normal[3 * i + c];
        if (!Number.isFinite(p[3 * i + c])) fail(`tessellate: non-finite displaced position at vertex ${i}`);
      }
    }
    s.normal.fill(0);
    fixNormals(s, indices);
    return;
  }
  const copies = new Map<string, number>();
  const owners = new Uint32Array(s.count);
  const sums = new Float64Array(4 * s.count);
  for (let i = 0; i < s.count; i++) {
    const key = `${p[3 * i]},${p[3 * i + 1]},${p[3 * i + 2]}`;
    const owner = copies.get(key) ?? i;
    if (owner === i) copies.set(key, i);
    owners[i] = owner;
    const delta = (sample(s.uv0[2 * i], s.uv0[2 * i + 1]) - reference) * scale;
    sums[4 * owner + 3]++;
    for (let c = 0; c < 3; c++) sums[4 * owner + c] += delta * s.normal[3 * i + c];
  }
  for (let i = 0; i < s.count; i++) {
    const base = 4 * owners[i];
    for (let c = 0; c < 3; c++) {
      p[3 * i + c] += sums[base + c] / sums[base + 3];
      if (!Number.isFinite(p[3 * i + c])) fail(`tessellate: non-finite displaced position at vertex ${i}`);
    }
  }
  s.normal.fill(0);
  fixNormals(s, indices);
}

/**
 * Subdivide a static triangle mesh at load time. Returns fresh arrays suitable for buildMesh or buildMeshes.
 * The builder generates tangents and bounds from the new geometry. Use separate calls for independent surfaces
 * whose coincident vertices ought to move independently, or opt out of stitching.
 */
export function tessellate(input: MeshInput, options: TessellationOptions = {}): MeshInput {
  const { levels = 1, maxEdgeLength, maxTriangles = 1_048_576, displacement, region } = options;
  if (!Number.isInteger(levels) || levels < 0 || levels > 8) fail('tessellate: levels must be an integer from 0 to 8');
  if (maxEdgeLength !== undefined && !(Number.isFinite(maxEdgeLength) && maxEdgeLength > 0)) fail('tessellate: maxEdgeLength must be positive and finite');
  if (!Number.isSafeInteger(maxTriangles) || maxTriangles < 1 || maxTriangles > 16_777_216) fail('tessellate: invalid maxTriangles');
  if (input?.indices?.length > maxTriangles * 3) fail('tessellate: mesh already exceeds maxTriangles');
  if (input?.weights || input?.joints) fail('tessellate: skinned meshes are unsupported');
  if (region !== undefined && (region.length !== 6 || !region.every(Number.isFinite)
    || region[0] > region[3] || region[1] > region[4] || region[2] > region[5])) {
    fail('tessellate: region must give three finite minima followed by three maxima');
  }
  const prepared = readMeshStreams(input, 'tessellate');
  const s = prepared.streams;
  const groups = prepared.submeshes.slice();
  let indices = prepared.indices;
  const limit = (maxEdgeLength ?? 0) ** 2;
  for (let level = 0; level < levels; level++) {
    const next = splitLevel(s, indices, groups, limit, maxTriangles, region);
    if (next === indices) break;
    indices = next;
  }
  if (displacement) displace(s, indices, displacement);
  return {
    name: input.name, positions: s.position, normals: s.normal, indices,
    ...(input.submeshes ? { submeshes: groups } : { material: input.material ?? 0 }),
    ...(s.uv0 ? { uvs: s.uv0 } : {}), ...(s.uv1 ? { lightmapUvs: s.uv1 } : {}), ...(s.color ? { colors: s.color } : {}),
    ...(s.custom ? { attributes: s.custom as VertexAttributeInput[] } : {}),
    wideIndices: input.wideIndices, mutable: input.mutable, ranges: input.ranges,
  };
}
