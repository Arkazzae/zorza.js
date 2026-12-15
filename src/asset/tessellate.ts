// Conforming midpoint subdivision before the mesh builder quantises coordinates or generates tangents.
// A split is decided by an edge alone. Opposite traversals, material boundaries and coincident charts
// therefore make the same decision. No GPU extension or extra draw is needed.
import { assertFiniteArray, fail } from '../core/assert.ts';
import { invert } from '../core/math/mat4.ts';
import { pinRanges, readMeshStreams, type MeshInput, type MeshRanges, type SubmeshInput } from './mesh-builder.ts';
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
  /** Average offsets at duplicate positions and share geometric normals only where input normals also match. Default true. */
  readonly stitch?: boolean;
}

export interface TessellationOptions {
  /** Maximum subdivision rounds, 0 to 8. Default 1. */
  readonly levels?: number;
  /** Only bisect longer edges, measured in the original mesh's units before displacement. */
  readonly maxEdgeLength?: number;
  /** Optional local box [minX, minY, minZ, maxX, maxY, maxZ]. Only edges whose bounds overlap it can split. */
  readonly region?: readonly [number, number, number, number, number, number];
  /** Optional projected edge limit. Applies together with the local length and region tests. */
  readonly projection?: TessellationProjection;
  /**
   * Default 1,048,576. A projected round that would exceed it splits only its longest edges that fit and is
   * the last. Static builds throw.
   */
  readonly maxTriangles?: number;
  readonly displacement?: HeightDisplacement;
}

/** Camera projection used for the length test on the undisplaced surface. */
export interface TessellationProjection {
  /** Column-major viewProj × localToWorld. Depth must lie in [0, w] after clipping. */
  readonly clipFromLocal: ArrayLike<number>;
  /** Viewport extent in physical pixels. */
  readonly width: number;
  readonly height: number;
  /** Split edges longer than this many projected pixels. */
  readonly maxEdgePixels: number;
}

// Validation runs synchronously, so one scratch inverse serves every caller.
const inverse = new Float32Array(16);

function checkProjection(p: TessellationProjection): void {
  if (!p || !Number.isSafeInteger(p.width) || p.width < 1 || !Number.isSafeInteger(p.height) || p.height < 1
    || !(p.maxEdgePixels > 0) || !Number.isFinite(p.maxEdgePixels)) {
    fail('tessellate: expected positive integer viewport dimensions and positive finite maxEdgePixels');
  }
  const m = p.clipFromLocal;
  assertFiniteArray(m, 16, 'tessellate: clipFromLocal');
  if (m.length !== 16 || !invert(inverse, m)) {
    fail('tessellate: clipFromLocal must be a finite invertible 4x4 matrix');
  }
}

// Clip to both depth planes *before* projecting. For reverse Z, w-z is the near
// plane. A sorted pair gives identical arithmetic on either side of a UV seam.
// What remains of an edge that crosses the near plane can still project to many viewport widths,
// so every length is clamped to the viewport diagonal: no edge outranks one across the whole view.
// The result goes to `measured[0]`: a double returned from a call that is not inlined is boxed, 16 B per edge.
const measured = new Float64Array(1);
function pixelLengthSquared(p: Float32Array, a: number, b: number, view: TessellationProjection): void {
  let i = a * 3, j = b * 3;
  if (p[i] > p[j] || (p[i] === p[j] && (p[i + 1] > p[j + 1]
    || (p[i + 1] === p[j + 1] && p[i + 2] > p[j + 2])))) {
    const t = i; i = j; j = t;
  }
  const m = view.clipFromLocal;
  const x = p[i], y = p[i + 1], z = p[i + 2], u = p[j], v = p[j + 1], s = p[j + 2];
  const az = m[2] * x + m[6] * y + m[10] * z + m[14], bz = m[2] * u + m[6] * v + m[10] * s + m[14];
  const aw = m[3] * x + m[7] * y + m[11] * z + m[15], bw = m[3] * u + m[7] * v + m[11] * s + m[15];
  const an = aw - az, bn = bw - bz;
  if ((az < 0 && bz < 0) || (an < 0 && bn < 0)) { measured[0] = 0; return; }
  let lo = 0, hi = 1;
  if (az < 0) lo = az / (az - bz);
  if (bz < 0) hi = az / (az - bz);
  if (an < 0) lo = Math.max(lo, an / (an - bn));
  if (bn < 0) hi = Math.min(hi, an / (an - bn));
  if (lo >= hi) { measured[0] = 0; return; }
  const diagonal = view.width * view.width + view.height * view.height;
  const w0 = (1 - lo) * aw + lo * bw, w1 = (1 - hi) * aw + hi * bw;
  if (w0 <= 0 || w1 <= 0) { measured[0] = diagonal; return; }
  const ax = m[0] * x + m[4] * y + m[8] * z + m[12], bx = m[0] * u + m[4] * v + m[8] * s + m[12];
  const ay = m[1] * x + m[5] * y + m[9] * z + m[13], by = m[1] * u + m[5] * v + m[9] * s + m[13];
  const dx = (((1 - hi) * ax + hi * bx) / w1 - ((1 - lo) * ax + lo * bx) / w0) * view.width * 0.5;
  const dy = (((1 - hi) * ay + hi * by) / w1 - ((1 - lo) * ay + lo * by) / w0) * view.height * 0.5;
  const length = dx * dx + dy * dy;
  measured[0] = length < diagonal ? length : diagonal;
}

/** One subdivision round. A controller keeps it to check later views against its decisions. */
interface Level {
  /** Triangles entering the round. */
  readonly indices: Uint32Array;
  /** The new vertex on each split half-edge, 0 where the edge stays whole. */
  readonly mid: Uint32Array;
  /** The endpoints of each new vertex, in vertex order. */
  readonly ends: Uint32Array;
  /** Triangles leaving the round, `indices` itself when nothing split. */
  readonly out: Uint32Array;
  /** Vertex count after the round. */
  readonly count: number;
  /** maxTriangles cut the round short. It split its longest candidates and was the last round. */
  readonly capped: boolean;
}

/** Every split for one view. Positions are the only attribute interpolated so far. */
interface Plan {
  readonly view: TessellationProjection | undefined;
  readonly levels: readonly Level[];
  /** Undisplaced positions. Each round appends its vertices, so an earlier round's are a prefix. */
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  readonly groups: readonly SubmeshInput[];
  /** A controller's band check for the plan. */
  check?: Check;
}

/** The corner a half-edge runs to. */
function endCorner(i: number): number {
  return i % 3 === 2 ? i - 2 : i + 1;
}

function equal3(values: Float32Array, a: number, b: number): boolean {
  return values[a] === values[b] && values[a + 1] === values[b + 1] && values[a + 2] === values[b + 2];
}

/** Lexicographic order of two vertices by position, the order pixelLengthSquared sorts a pair into. */
function comparePoints(p: Float32Array, a: number, b: number): number {
  return p[3 * a] - p[3 * b] || p[3 * a + 1] - p[3 * b + 1] || p[3 * a + 2] - p[3 * b + 2];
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

// Consider candidates longest first, skipping whole groups that cost more triangles than are left.
// Copies of one edge, its two traversals and coincident charts, split together. Other ties go by position.
function keepLongest(
  p: Float32Array, indices: Uint32Array, want: Uint8Array, lengths: Float64Array, candidates: number, room: number,
): void {
  const order = new Uint32Array(candidates);
  for (let i = 0, k = 0; i < want.length; i++) if (want[i]) order[k++] = i;
  const near = (i: number): number => {
    const a = indices[i], b = indices[endCorner(i)];
    return comparePoints(p, a, b) <= 0 ? a : b;
  };
  const far = (i: number): number => {
    const a = indices[i], b = indices[endCorner(i)];
    return comparePoints(p, a, b) <= 0 ? b : a;
  };
  const compare = (x: number, y: number): number =>
    lengths[y] - lengths[x] || comparePoints(p, near(x), near(y)) || comparePoints(p, far(x), far(y));
  order.sort(compare);
  want.fill(0);
  for (let first = 0; first < candidates && room > 0;) {
    let end = first + 1;
    while (end < candidates && compare(order[first], order[end]) === 0) end++;
    const cost = end - first;
    if (cost <= room) {
      for (let k = first; k < end; k++) want[order[k]] = 1;
      room -= cost;
    }
    first = end;
  }
}

/** Midpoints appended for `ends`, `width` floats per vertex. */
function extend(src: Float32Array, width: number, ends: Uint32Array, count: number, position = false): Float32Array {
  const out = new Float32Array(count * width);
  out.set(src);
  let at = src.length;
  for (let i = 0; i < ends.length; i += 2) {
    const a = ends[i] * width, b = ends[i + 1] * width;
    for (let c = 0; c < width; c++) out[at++] = (src[a + c] + src[b + c]) * 0.5;
    // Do not turn a nonzero edge into a zero-length edge at large coordinate offsets.
    if (position && (equal3(out, at - 3, a) || equal3(out, at - 3, b))) {
      fail('tessellate: float32 precision would collapse a split edge. Recenter the mesh or reduce levels');
    }
  }
  return out;
}

function splitLevel(
  p: Float32Array, n: number, indices: Uint32Array, groups: SubmeshInput[], config: Config,
  projection: TessellationProjection | undefined, threshold: number,
): { level: Level; positions: Float32Array; lengths: Float64Array | null } {
  // A pair of indices below 2^26 packs exactly into the integer part of a JS number.
  if (n >= 2 ** 26) fail('tessellate: too many input vertices');
  const { limit, region, maxTriangles } = config;
  const triangles = indices.length / 3, room = maxTriangles - triangles;
  const want = new Uint8Array(indices.length);
  const lengths = projection ? new Float64Array(indices.length) : null;
  let candidates = 0;
  for (let i = 0; i < indices.length; i++) {
    const a = indices[i], b = indices[endCorner(i)];
    if ((region && outside(p, a, b, region)) || lengthSquared(p, a, b) <= limit) {
      if (lengths) lengths[i] = -1;
      continue;
    }
    if (lengths) {
      pixelLengthSquared(p, a, b, projection!);
      const length = measured[0];
      lengths[i] = length;
      if (length <= threshold) continue;
    }
    want[i] = 1;
    candidates++;
  }
  const capped = candidates > room;
  if (capped) {
    if (!lengths) fail(`tessellate: subdivision exceeds maxTriangles (${maxTriangles})`);
    keepLongest(p, indices, want, lengths, candidates, room);
  }
  const ids = new Map<number, number>();
  const ends: number[] = [];
  const mid = new Uint32Array(indices.length);
  const offsets = new Uint32Array(triangles + 1);
  let emitted = 0;
  for (let t = 0; t < triangles; t++) {
    offsets[t] = 3 * emitted++;
    for (let i = 3 * t; i < 3 * t + 3; i++) {
      if (!want[i]) continue;
      const a = indices[i], b = indices[endCorner(i)];
      const key = Math.min(a, b) * n + Math.max(a, b);
      let id = ids.get(key);
      if (id === undefined) {
        id = n + ids.size;
        ids.set(key, id);
        ends.push(a, b);
      }
      mid[i] = id;
      emitted++;
    }
  }
  if (ids.size === 0) return { level: { indices, mid, ends: new Uint32Array(0), out: indices, count: n, capped }, positions: p, lengths };
  offsets[triangles] = 3 * emitted;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i], firstIndex = offsets[g.firstIndex / 3];
    groups[i] = { firstIndex, indexCount: offsets[(g.firstIndex + g.indexCount) / 3] - firstIndex, material: g.material };
  }
  const count = n + ids.size, pairs = Uint32Array.from(ends);
  const positions = extend(p, 3, pairs, count, true);
  const out = new Uint32Array(3 * emitted);
  let at = 0, nx = 0, ny = 0, nz = 0;
  const emit = (a: number, b: number, c: number): void => {
    if (nx !== 0 || ny !== 0 || nz !== 0) {
      const u = 3 * a, v = 3 * b, w = 3 * c;
      const bx = positions[v] - positions[u], by = positions[v + 1] - positions[u + 1], bz = positions[v + 2] - positions[u + 2];
      const cx = positions[w] - positions[u], cy = positions[w + 1] - positions[u + 1], cz = positions[w + 2] - positions[u + 2];
      if (nx * (by * cz - bz * cy) + ny * (bz * cx - bx * cz) + nz * (bx * cy - by * cx) <= 0) {
        fail('tessellate: float32 precision would collapse or reverse a child triangle. Recenter the mesh or reduce levels');
      }
    }
    out[at++] = a; out[at++] = b; out[at++] = c;
  };
  for (let i = 0; i < indices.length; i += 3) {
    const x = mid[i], y = mid[i + 1], z = mid[i + 2];
    const splits = Number(x > 0) + Number(y > 0) + Number(z > 0);
    if (!splits) {
      out[at++] = indices[i]; out[at++] = indices[i + 1]; out[at++] = indices[i + 2];
      continue;
    }
    // A midpoint can remain distinct from both ends but round onto a neighbouring edge of a sliver.
    const u = 3 * indices[i], v = 3 * indices[i + 1], w = 3 * indices[i + 2];
    const bx = p[v] - p[u], by = p[v + 1] - p[u + 1], bz = p[v + 2] - p[u + 2];
    const cx = p[w] - p[u], cy = p[w + 1] - p[u + 1], cz = p[w + 2] - p[u + 2];
    nx = by * cz - bz * cy; ny = bz * cx - bx * cz; nz = bx * cy - by * cx;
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
    if (lengthSquared(positions, ab, c) < lengthSquared(positions, a, bc)) {
      emit(a, ab, c); emit(ab, bc, c);
    } else {
      emit(a, ab, bc); emit(a, bc, c);
    }
  }
  return { level: { indices, mid, ends: pairs, out, count, capped }, positions, lengths };
}

/** Decide every split for a view, interpolating positions only. `lengths` receives each round's measured lengths. */
function plan(
  src: Source, config: Config, projection?: TessellationProjection, lengths?: Float64Array[], pixels = projection?.maxEdgePixels ?? 0,
): Plan {
  let positions = src.streams.position, count = src.streams.count, indices = src.indices;
  const groups = src.submeshes.map(g => ({ ...g }));
  const levels: Level[] = [];
  for (let round = 0; round < config.levels; round++) {
    const step = splitLevel(positions, count, indices, groups, config, projection, pixels * pixels);
    levels.push(step.level);
    if (lengths && step.lengths) lengths.push(step.lengths);
    if (step.level.out === indices) break;
    positions = step.positions;
    count = step.level.count;
    indices = step.level.out;
    if (step.level.capped) break;
  }
  return { view: projection, levels, positions, indices, groups };
}

function checkHeight(s: VertexStreams, map: HeightDisplacement): void {
  if (!map || typeof map !== 'object') fail('tessellate: displacement must be a height map');
  const { data, width: w, height: h, scale, reference = 0.5, address = 'repeat', stitch = true } = map;
  if (!s.uv0) fail('tessellate: height displacement needs primary UVs');
  if (!(Number.isSafeInteger(w) && w > 0 && Number.isSafeInteger(h) && h > 0
    && (data instanceof Uint8Array || data instanceof Uint8ClampedArray || data instanceof Float32Array) && data.length === w * h)) {
    fail('tessellate: expected one height per texel and positive integer dimensions');
  }
  if (!Number.isFinite(scale) || !Number.isFinite(reference) || (address !== 'repeat' && address !== 'clamp') || typeof stitch !== 'boolean') {
    fail('tessellate: invalid height scale, reference, addressing or stitch option');
  }
  if (data instanceof Float32Array) {
    for (let i = 0; i < data.length; i++) if (!Number.isFinite(data[i])) fail(`tessellate: non-finite height at texel ${i}`);
  }
}

// Find coincident vertices before moving any. Hash float bits into an open-addressed table,
// then compare all coordinates exactly. Signed zeros share a key. Most meshes need no sums.
function stitchOwners(p: Float32Array, normal?: Float32Array): Uint32Array | null {
  const count = p.length / 3;
  let capacity = 1;
  while (capacity < count * 1.5) capacity *= 2;
  const mask = capacity - 1, table = new Uint32Array(capacity);
  const bits = new Uint32Array(p.buffer, p.byteOffset, p.length);
  const normals = normal ? new Uint32Array(normal.buffer, normal.byteOffset, normal.length) : null;
  const word = (v: number): number => v === 0x80000000 ? 0 : v ^ (v >>> 16);
  const hash3 = (a: Uint32Array, k: number): number =>
    Math.imul(word(a[k]), 73856093) ^ Math.imul(word(a[k + 1]), 19349663) ^ Math.imul(word(a[k + 2]), 83492791);
  const owners = new Uint32Array(count);
  let shared = false;
  for (let i = 0; i < count; i++) {
    const k = 3 * i;
    let hash = hash3(bits, k);
    if (normals) hash = Math.imul(hash, 31) ^ hash3(normals, k);
    hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
    let slot = (hash ^ (hash >>> 15)) & mask;
    while (table[slot]) {
      const j = 3 * (table[slot] - 1);
      if (equal3(p, k, j) && (!normal || equal3(normal, k, j))) break;
      slot = (slot + 1) & mask;
    }
    if (table[slot]) shared = true;
    else table[slot] = i + 1;
    owners[i] = table[slot] - 1;
  }
  return shared ? owners : null;
}

function displace(s: VertexStreams, indices: Uint32Array, map: HeightDisplacement): void {
  const { data, width: w, height: h, scale, reference = 0.5, address = 'repeat', stitch = true } = map;
  const uv = s.uv0!;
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
  const owners = stitch ? stitchOwners(p) : null;
  if (!owners) {
    for (let i = 0; i < s.count; i++) {
      const delta = (sample(uv[2 * i], uv[2 * i + 1]) - reference) * scale;
      for (let c = 0; c < 3; c++) {
        p[3 * i + c] += delta * s.normal[3 * i + c];
        if (!Number.isFinite(p[3 * i + c])) fail(`tessellate: non-finite displaced position at vertex ${i}`);
      }
    }
    s.normal.fill(0);
    fixNormals(s, indices);
    return;
  }
  // Two charts can share positions but carry intentionally different normals. Only join
  // the smooth copies for the area-weighted face sums. The returned indices stay split.
  const smooth = stitchOwners(p, s.normal);
  const sums = new Float64Array(4 * s.count);
  for (let i = 0; i < s.count; i++) {
    const owner = owners[i];
    const delta = (sample(uv[2 * i], uv[2 * i + 1]) - reference) * scale;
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
  fixNormals(s, smooth ? indices.map(i => smooth[i]) : indices);
  if (smooth) {
    for (let i = 0; i < s.count; i++) {
      if (smooth[i] !== i) for (let c = 0; c < 3; c++) s.normal[3 * i + c] = s.normal[3 * smooth[i] + c];
    }
  }
}


/**
 * Subdivide a static triangle mesh at load time. Returns fresh arrays suitable for buildMesh or buildMeshes.
 * The builder generates tangents and bounds from the new geometry. Use separate calls for independent surfaces
 * whose coincident vertices ought to move independently, or opt out of stitching.
 */
export function tessellate(input: MeshInput, options: TessellationOptions = {}): MeshInput {
  if (!options || typeof options !== 'object') fail('tessellate: options must be an object');
  const { projection } = options;
  if (projection !== undefined) checkProjection(projection);
  const config = readOptions(options);
  const src = readSource(input, config);
  return build(src, plan(src, config, projection), config, false);
}

interface Config {
  readonly levels: number;
  /** Squared maxEdgeLength, 0 without one. */
  readonly limit: number;
  readonly maxTriangles: number;
  readonly region: TessellationOptions['region'];
  readonly displacement: HeightDisplacement | undefined;
}

/** A validated source mesh. Nothing writes to its streams. */
interface Source {
  readonly name: string;
  readonly streams: VertexStreams;
  readonly indices: Uint32Array;
  readonly submeshes: readonly SubmeshInput[];
  readonly hasSubmeshes: boolean;
  readonly material: number;
  readonly wideIndices: boolean | undefined;
  readonly mutable: boolean | undefined;
  readonly ranges: MeshRanges | undefined;
}

function readOptions(options: Omit<TessellationOptions, 'projection'>): Config {
  if (!options || typeof options !== 'object') fail('tessellate: options must be an object');
  const { levels = 1, maxEdgeLength, maxTriangles = 1_048_576, displacement, region } = options;
  if (!Number.isInteger(levels) || levels < 0 || levels > 8) fail('tessellate: levels must be an integer from 0 to 8');
  if (maxEdgeLength !== undefined && !(Number.isFinite(maxEdgeLength) && maxEdgeLength > 0)) fail('tessellate: maxEdgeLength must be positive and finite');
  if (!Number.isSafeInteger(maxTriangles) || maxTriangles < 1 || maxTriangles > 16_777_216) fail('tessellate: invalid maxTriangles');
  let box: TessellationOptions['region'];
  if (region !== undefined) {
    const message = 'tessellate: region must give three finite minima followed by three maxima';
    if (!region || region.length !== 6) fail(message);
    for (let i = 0; i < 3; i++) {
      if (!Number.isFinite(region[i]) || !Number.isFinite(region[i + 3]) || region[i] > region[i + 3]) fail(message);
    }
    box = [region[0], region[1], region[2], region[3], region[4], region[5]];
  }
  return { levels, limit: (maxEdgeLength ?? 0) ** 2, maxTriangles, region: box, displacement };
}

function readSource(input: MeshInput, config: Config): Source {
  if (input?.indices?.length > config.maxTriangles * 3) fail('tessellate: mesh already exceeds maxTriangles');
  if (input?.positions?.length >= 3 * 2 ** 26) fail('tessellate: too many input vertices');
  if (input?.weights !== undefined || input?.joints !== undefined) fail('tessellate: skinned meshes are unsupported');
  const { streams, indices, submeshes } = readMeshStreams(input, 'tessellate');
  if (config.displacement !== undefined) checkHeight(streams, config.displacement);
  return {
    name: input.name, streams, indices, submeshes, hasSubmeshes: !!input.submeshes, material: input.material ?? 0,
    wideIndices: input.wideIndices, mutable: input.mutable, ranges: input.ranges,
  };
}

/**
 * Interpolate every attribute along a plan's splits, then displace. `retained` leaves the source and the
 * plan intact for later builds and hands the caller arrays of its own.
 */
function build(src: Source, plan: Plan, config: Config, retained: boolean): MeshInput {
  const base = src.streams;
  const s: VertexStreams = {
    ...base, position: retained ? plan.positions.slice() : plan.positions,
    custom: base.custom && base.custom.map(c => ({ name: c.name, size: c.size, values: c.values })),
  };
  for (const level of plan.levels) {
    if (level.out === level.indices) continue;
    const { ends, count } = level;
    s.count = count;
    s.normal = extend(s.normal, 3, ends, count);
    if (s.uv0) s.uv0 = extend(s.uv0, 2, ends, count);
    if (s.uv1) s.uv1 = extend(s.uv1, 2, ends, count);
    if (s.color) s.color = extend(s.color, 4, ends, count);
    if (s.custom) for (const stream of s.custom) stream.values = extend(stream.values, stream.size, ends, count);
    fixNormals(s, level.out);
  }
  if (retained) {
    // Arrays that no round replaced still belong to the source. Displacement writes positions and normals.
    if (s.normal === base.normal) s.normal = s.normal.slice();
    if (s.uv0 && s.uv0 === base.uv0) s.uv0 = s.uv0.slice();
    if (s.uv1 && s.uv1 === base.uv1) s.uv1 = s.uv1.slice();
    if (s.color && s.color === base.color) s.color = s.color.slice();
    if (s.custom) {
      for (let k = 0; k < s.custom.length; k++) {
        if (s.custom[k].values === base.custom![k].values) s.custom[k].values = s.custom[k].values.slice();
      }
    }
  }
  const indices = retained ? plan.indices.slice() : plan.indices;
  const groups = retained ? plan.groups.map(g => ({ ...g })) : plan.groups;
  if (config.displacement) displace(s, indices, config.displacement);
  const pinned = src.ranges === undefined ? null : pinRanges(`tessellate: mesh '${src.name}'`, src.ranges, s);
  return {
    name: src.name, positions: s.position, normals: s.normal, indices,
    ...(src.hasSubmeshes ? { submeshes: groups } : { material: src.material }),
    ...(s.uv0 ? { uvs: s.uv0 } : {}), ...(s.uv1 ? { lightmapUvs: s.uv1 } : {}), ...(s.color ? { colors: s.color } : {}),
    ...(s.custom ? { attributes: s.custom as VertexAttributeInput[] } : {}),
    wideIndices: src.wideIndices, mutable: src.mutable,
    ranges: pinned ? {
      aabbMin: pinned.aabbMin, aabbMax: pinned.aabbMax,
      ...(pinned.uvMin && pinned.uvMax ? { uvMin: pinned.uvMin, uvMax: pinned.uvMax } : {}),
    } : undefined,
  };
}

/**
 * Half-edges the band check measures at most per update() call, about 1 ms on one desktop core. A plan whose
 * check needs more is decided over several calls and keeps its surface meanwhile. The budget counts half-edges,
 * never time, so a replay of the same calls publishes the same plans.
 */
const walkBudget = 16_384;

const Band = { Fits: 0, Incomplete: 1, Finer: 2, Coarser: 3, Different: 4 } as const;
type Band = typeof Band[keyof typeof Band];

type View = { clipFromLocal: Float64Array; width: number; height: number; maxEdgePixels: number };

interface CappedCheck {
  readonly level: Level;
  readonly view: View;
  next: number;
  shortest: number;
  longest: number;
  over: number;
  band: Band;
}

/**
 * The band check of a controller's plan. Each round the cap did not cut is cut into chunks of consecutive
 * half-edges, which lie close together on the surface. A chunk keeps the view its edges were last measured at and
 * its least slack there: how far, in pixels per local unit of edge length, any of its edges may still change its
 * projected length before leaving the band. A later view changes every projected length of the chunk by at most
 * a bound per unit length (boundChange). While that bound stays below the slack, the chunk is not measured again.
 */
interface Check {
  readonly capped: CappedCheck | undefined;
  /** Round of each chunk. */
  readonly round: Uint8Array;
  /** Chunk c measures half-edges order[first[c]] to order[first[c + 1] - 1]: its eligible ones, least slack first. */
  readonly first: Uint32Array;
  readonly order: Uint32Array;
  /** Local box of each chunk's edges, min xyz then max xyz. */
  readonly box: Float64Array;
  /** Least slack per unit length at the chunk's reference view, -1 once the viewport or threshold changed. */
  readonly slack: Float64Array;
  /** The reference view of each chunk: its matrix, 16 numbers. */
  readonly matrix: Float64Array;
  /** Bound over slack for the view being decided. At 1 or more the chunk must be measured. */
  readonly risk: Float64Array;
  /** Viewport and threshold the slacks belong to. */
  width: number;
  height: number;
  maxEdgePixels: number;
}

/** Pixels a measured length may be off by, kept out of every slack. */
function roundingPixels(width: number, height: number): number {
  return 1e-7 * (width + height);
}

// Clip x, y, z and w of the 8 corners of a box under two views, filled by boundChange.
const corners = new Float64Array(64);

/**
 * Write to out[at] a bound, in pixels per local unit of edge length, on how much the projected length of any edge
 * inside the box box[b] to box[b + 5] (min xyz, max xyz) can differ between the views `from` (16 numbers at
 * from[f]) and `to`, for a viewport of `width` × `height`. Infinity where a depth plane of either view meets the
 * box. Exported for its test.
 *
 * With neither view clipping the box, an edge from a to b = a + d projects to s(b) - s(a), s = (W/2 x/w, H/2 y/w).
 * Its change is (W/2 (g(b) - g(a)), H/2 (h(b) - h(a))), with g and h the changes of x/w and y/w. Along the edge
 * that is at most |d| times the sup over the box of (W/2 |∇g|, H/2 |∇h|), and the diagonal clamp only shrinks a
 * change. With μ and ε the linear parts of a row of `from` and of its change, e the change of a clip coordinate at
 * a point, ξ = x/w and primes for `to`,
 *   ∇g = -(μx - ξ μw) ew / (w w') + (εx - ξ' εw) / w' - (ex - ξ ew) μw / w'².
 * Each factor is bounded at the box corners, where affine and linear-fractional functions take their extremes.
 */
export function boundChange(
  out: Float64Array, at: number, from: ArrayLike<number>, f: number, to: ArrayLike<number>, width: number, height: number,
  box: ArrayLike<number>, b: number,
): void {
  for (let k = 0; k < 8; k++) {
    const x = k & 1 ? box[b + 3] : box[b], y = k & 2 ? box[b + 4] : box[b + 1], z = k & 4 ? box[b + 5] : box[b + 2];
    for (let view = 0; view < 2; view++) {
      const m = view ? to : from, o = view ? 0 : f, c = 32 * view + 4 * k;
      const cz = m[o + 2] * x + m[o + 6] * y + m[o + 10] * z + m[o + 14];
      const cw = m[o + 3] * x + m[o + 7] * y + m[o + 11] * z + m[o + 15];
      // Strictly between both depth planes, with room for rounding. Where all 8 corners are, the whole box is,
      // since z and w are affine, and no edge in it is clipped.
      const tz = 1e-9 * (Math.abs(m[o + 2] * x) + Math.abs(m[o + 6] * y) + Math.abs(m[o + 10] * z) + Math.abs(m[o + 14]));
      const tw = 1e-9 * (Math.abs(m[o + 3] * x) + Math.abs(m[o + 7] * y) + Math.abs(m[o + 11] * z) + Math.abs(m[o + 15]));
      if (!(cz > tz && cw - cz > tz + tw)) {
        out[at] = Infinity;
        return;
      }
      corners[c] = m[o] * x + m[o + 4] * y + m[o + 8] * z + m[o + 12];
      corners[c + 1] = m[o + 1] * x + m[o + 5] * y + m[o + 9] * z + m[o + 13];
      corners[c + 2] = cz;
      corners[c + 3] = cw;
    }
  }
  let w0 = Infinity, w1 = Infinity, x0 = 0, y0 = 0, x1 = 0, y1 = 0, ex = 0, ey = 0, ew = 0;
  for (let k = 0; k < 8; k++) {
    const c = 4 * k, d = 32 + c;
    w0 = Math.min(w0, corners[c + 3]);
    w1 = Math.min(w1, corners[d + 3]);
    x0 = Math.max(x0, Math.abs(corners[c] / corners[c + 3]));
    y0 = Math.max(y0, Math.abs(corners[c + 1] / corners[c + 3]));
    x1 = Math.max(x1, Math.abs(corners[d] / corners[d + 3]));
    y1 = Math.max(y1, Math.abs(corners[d + 1] / corners[d + 3]));
    ex = Math.max(ex, Math.abs(corners[d] - corners[c]));
    ey = Math.max(ey, Math.abs(corners[d + 1] - corners[c + 1]));
    ew = Math.max(ew, Math.abs(corners[d + 3] - corners[c + 3]));
  }
  const muX = Math.sqrt(from[f] * from[f] + from[f + 4] * from[f + 4] + from[f + 8] * from[f + 8]);
  const muY = Math.sqrt(from[f + 1] * from[f + 1] + from[f + 5] * from[f + 5] + from[f + 9] * from[f + 9]);
  const muW = Math.sqrt(from[f + 3] * from[f + 3] + from[f + 7] * from[f + 7] + from[f + 11] * from[f + 11]);
  const ax = to[0] - from[f], bx = to[4] - from[f + 4], cx = to[8] - from[f + 8];
  const ay = to[1] - from[f + 1], by = to[5] - from[f + 5], cy = to[9] - from[f + 9];
  const aw = to[3] - from[f + 3], bw = to[7] - from[f + 7], cw = to[11] - from[f + 11];
  const epsX = Math.sqrt(ax * ax + bx * bx + cx * cx), epsY = Math.sqrt(ay * ay + by * by + cy * cy);
  const epsW = Math.sqrt(aw * aw + bw * bw + cw * cw);
  const gx = (muX + x0 * muW) * ew / (w0 * w1) + (epsX + x1 * epsW) / w1 + (ex + x0 * ew) * muW / (w1 * w1);
  const gy = (muY + y0 * muW) * ew / (w0 * w1) + (epsY + y1 * epsW) / w1 + (ey + y0 * ew) * muW / (w1 * w1);
  const px = 0.5 * width * gx, py = 0.5 * height * gy;
  const bound = Math.sqrt(px * px + py * py);
  out[at] = Number.isFinite(bound) ? bound * (1 + 1e-9) : Infinity;
}

/**
 * Measure chunk c under `view`. If all its edges are still in the band, use the measured slack as the new reference.
 */
function measureChunk(plan: Plan, check: Check, c: number, view: TessellationProjection, hysteresis: number): Band {
  const { indices, mid } = plan.levels[check.round[c]], p = plan.positions, order = check.order;
  const lower = view.maxEdgePixels * (1 - hysteresis), upper = view.maxEdgePixels * (1 + hysteresis);
  const low = lower * lower, high = upper * upper, rounding = roundingPixels(view.width, view.height);
  let least = Infinity;
  for (let k = check.first[c]; k < check.first[c + 1]; k++) {
    const i = order[k], a = indices[i], b = indices[endCorner(i)];
    pixelLengthSquared(p, a, b, view);
    const length = measured[0];
    if (mid[i] && length <= low) return Band.Coarser;
    if (!mid[i] && length > high) return Band.Finer;
    const x = p[3 * a] - p[3 * b], y = p[3 * a + 1] - p[3 * b + 1], z = p[3 * a + 2] - p[3 * b + 2];
    const pixels = Math.sqrt(length);
    const slack = ((mid[i] ? pixels - lower : upper - pixels) - rounding) / Math.sqrt(x * x + y * y + z * z);
    if (slack < least) least = slack;
  }
  for (let i = 0; i < 16; i++) check.matrix[16 * c + i] = view.clipFromLocal[i];
  check.slack[c] = least;
  return Band.Fits;
}

// A double's high word, for a rank of its magnitude without a logarithm.
const bits = new Float64Array(1), high = new Uint32Array(bits.buffer), highWord = new Uint8Array(Uint16Array.of(1).buffer)[0];

/**
 * The check of a plan just made for its own view, from the squared lengths its rounds measured (-1 where an edge
 * is not eligible). Each chunk measures its edges in order of their slack there, least first, so the edge a move
 * pushes out of the band first is among the first measured.
 */
function makeCheck(plan: Plan, lengths: readonly Float64Array[], hysteresis: number): Check {
  const view = plan.view!, { levels, positions: p } = plan;
  let total = 0;
  for (const level of levels) if (!level.capped) total += level.indices.length;
  // At most about 256 chunks, so judging every chunk stays cheap, each of whole triangles and within one call's
  // budget. A chunk's box then holds both ends of each of its half-edges.
  const size = 3 * Math.min(Math.floor(walkBudget / 3), Math.max(342, Math.ceil(total / 768)));
  const lower = view.maxEdgePixels * (1 - hysteresis), upper = view.maxEdgePixels * (1 + hysteresis);
  const rounding = roundingPixels(view.width, view.height);
  const rounds: number[] = [], starts: number[] = [0], boxes: number[] = [], least: number[] = [];
  const order = new Uint32Array(total);
  // Each chunk's half-edges go in order of slack, least first, by a counting sort on an eighth of an octave.
  const rank = new Uint8Array(size), counts = new Uint32Array(257);
  let at = 0;
  for (let l = 0; l < levels.length; l++) {
    const { indices, mid, capped } = levels[l], measuredLengths = lengths[l];
    if (capped) continue;
    for (let start = 0; start < indices.length; start += size) {
      const end = Math.min(indices.length, start + size);
      let smallest = Infinity, x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      counts.fill(0);
      for (let i = start; i < end; i++) {
        const a = indices[i], x = p[3 * a], y = p[3 * a + 1], z = p[3 * a + 2];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (z < z0) z0 = z;
        if (z > z1) z1 = z;
        const length = measuredLengths[i];
        if (length < 0) continue;
        const b = indices[endCorner(i)], pixels = Math.sqrt(length);
        const dx = x - p[3 * b], dy = y - p[3 * b + 1], dz = z - p[3 * b + 2];
        const slack = ((mid[i] ? pixels - lower : upper - pixels) - rounding) / Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (slack < smallest) smallest = slack;
        // Exponent and top three mantissa bits: an eighth of an octave, from 2^-16 to 2^16.
        bits[0] = slack;
        const r = slack > 0 ? Math.min(255, Math.max(1, (high[highWord] >>> 17) - 8056)) : 0;
        rank[i - start] = r;
        counts[r + 1]++;
      }
      const before = at;
      for (let r = 1; r < 257; r++) counts[r] += counts[r - 1];
      for (let i = start; i < end; i++) if (measuredLengths[i] >= 0) order[at + counts[rank[i - start]]++] = i;
      at += counts[256];
      if (at === before) continue;
      rounds.push(l);
      starts.push(at);
      boxes.push(x0, y0, z0, x1, y1, z1);
      least.push(smallest);
    }
  }
  const chunks = rounds.length;
  const last = levels.at(-1);
  const capped: CappedCheck | undefined = last?.capped ? {
    level: last, view: { clipFromLocal: new Float64Array(16), width: 0, height: 0, maxEdgePixels: 0 },
    next: 0, shortest: Infinity, longest: 0, over: 0, band: Band.Incomplete,
  } : undefined;
  const check: Check = {
    capped, round: Uint8Array.from(rounds), first: Uint32Array.from(starts), order: order.subarray(0, at), box: Float64Array.from(boxes),
    slack: new Float64Array(chunks), matrix: new Float64Array(16 * chunks), risk: new Float64Array(chunks),
    width: view.width, height: view.height, maxEdgePixels: view.maxEdgePixels,
  };
  for (let c = 0; c < chunks; c++) {
    for (let i = 0; i < 16; i++) check.matrix[16 * c + i] = view.clipFromLocal[i];
    check.slack[c] = least[c];
  }
  return check;
}

function copyView(to: View, from: TessellationProjection): void {
  for (let i = 0; i < 16; i++) to.clipFromLocal[i] = from.clipFromLocal[i];
  to.width = from.width;
  to.height = from.height;
  to.maxEdgePixels = from.maxEdgePixels;
}

function sameView(p: TessellationProjection, v: TessellationProjection): boolean {
  if (!p || p.width !== v.width || p.height !== v.height || p.maxEdgePixels !== v.maxEdgePixels) return false;
  const a = p.clipFromLocal, b = v.clipFromLocal;
  if (!a || a.length !== 16) return false;
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A small reversal towards the preceding view. Compare normalized matrix elements so translations and rotations
 * both contribute, including when clipFromLocal contains an object's transform. */
function reverses(previous: View, current: View, next: TessellationProjection, hysteresis: number): boolean {
  if (previous.width !== next.width || previous.height !== next.height || previous.maxEdgePixels !== next.maxEdgePixels
    || current.width !== next.width || current.height !== next.height || current.maxEdgePixels !== next.maxEdgePixels) return false;
  let step = 0, back = 0;
  for (let i = 0; i < 16; i++) {
    const a = previous.clipFromLocal[i], b = current.clipFromLocal[i], c = next.clipFromLocal[i];
    const scale = Math.max(1, Math.abs(a), Math.abs(b), Math.abs(c));
    step = Math.max(step, Math.abs(b - a) / scale);
    back = Math.max(back, Math.abs(c - a) / scale);
  }
  return step <= 2 * hysteresis && back < step * 0.25;
}

/** Plans with the same splits make the same geometry. */
function sameSplits(a: Plan, b: Plan): boolean {
  if (a.positions.length !== b.positions.length || a.indices.length !== b.indices.length) return false;
  const x = a.levels.filter(l => l.out !== l.indices), y = b.levels.filter(l => l.out !== l.indices);
  if (x.length !== y.length) return false;
  for (let k = 0; k < x.length; k++) {
    const m = x[k].mid, n = y[k].mid;
    if (m.length !== n.length) return false;
    for (let i = 0; i < m.length; i++) if (m[i] !== n[i]) return false;
  }
  return true;
}

export interface TessellationControllerOptions<T> extends Omit<TessellationOptions, 'projection'> {
  /** Relative dead band for a complete mesh rebuild, in [0, 1). Default 0.1. */
  readonly hysteresis?: number;
  /**
   * Prepare a fresh resource before publication. At most one call is in flight. Its signal aborts on
   * destroy, and aborted work may still resolve.
   */
  readonly prepare: (mesh: MeshInput, signal: AbortSignal) => T | Promise<T>;
  /** Release replaced, stale or destroyed resources. */
  readonly release?: (resource: T) => void;
}

export interface TessellationController<T> {
  /** The last successfully prepared resource. Undefined until first publication or after destroy. */
  readonly current: T | undefined;
  readonly triangles: number;
  /**
   * Call outside rendering. Resolves true when a surface that fits this view is published, false on reuse, on a
   * newer view taking its place in the queue, or on destroy. An unchanged view allocates nothing and returns the
   * same settled promise while nothing is in flight.
   */
  update(projection: TessellationProjection): Promise<boolean>;
  destroy(): void;
}

/**
 * Track one immutable source mesh. The mesh and options are validated here, once. Subdivision runs
 * synchronously, before optional asynchronous resource preparation, and only while no preparation is in
 * flight. The renderer never sees half a rebuild.
 */
export function createTessellationController<T>(
  input: MeshInput, options: TessellationControllerOptions<T>,
): TessellationController<T> {
  if (!options || typeof options !== 'object') fail('tessellate: options must be an object');
  const { hysteresis = 0.1, prepare, release } = options;
  if (!Number.isFinite(hysteresis) || hysteresis < 0 || hysteresis >= 1) fail('tessellate: hysteresis must be in [0, 1)');
  if (typeof prepare !== 'function' || (release !== undefined && typeof release !== 'function')) {
    fail('tessellate: expected prepare and optional release callbacks');
  }
  const config = readOptions(options);
  const source = readSource(input, config);
  // Check the shape of pinned ranges now. Whether they enclose the displaced surface depends on each build.
  if (source.ranges !== undefined) {
    pinRanges(`tessellate: mesh '${source.name}'`, source.ranges, { ...source.streams, position: new Float32Array(0), uv0: null });
  }
  type Pending = { plan: Plan; stop: AbortController; result: Promise<boolean>; direction: Band };
  let active: { plan: Plan; resource: T; triangles: number; direction: Band } | undefined;
  // The one preparation in flight, and the newest view that fits neither it nor the surface on screen.
  let pending: Pending | undefined;
  let queued: { result: Promise<boolean>; settle: (value: boolean | Promise<boolean>) => void } | undefined;
  let destroyed = false;
  const idle = Promise.resolve(false);
  // The last validated view, and the answer given for it. Any change of state advances the epoch.
  // A queued request always belongs to this view: every later view either replaces or drops it.
  const last: View = { clipFromLocal: new Float64Array(16), width: 0, height: 0, maxEdgePixels: 0 };
  const previousView: View = { clipFromLocal: new Float64Array(16), width: 0, height: 0, maxEdgePixels: 0 };
  let reversal = false;
  let seen = false, answer = idle, answered = -1, epoch = 0;
  // Half-edges the band check may still measure in this call.
  let budget = 0;
  const destroyedError = async (): Promise<never> => fail('tessellate: controller is destroyed');
  // How far a shorter edge may overtake the shortest one a capped round split: the whole band, squared.
  const overtake = ((1 + hysteresis) / (1 - hysteresis)) ** 2;

  function checkCapped(check: CappedCheck, positions: Float32Array, view: View): Band {
    if (!sameView(check.view, view)) {
      copyView(check.view, view);
      check.band = Band.Incomplete;
      check.next = check.over = check.longest = 0;
      check.shortest = Infinity;
    }
    if (check.band !== Band.Incomplete) return check.band;
    const low = (view.maxEdgePixels * (1 - hysteresis)) ** 2;
    const { indices, mid } = check.level;
    const end = Math.min(indices.length, check.next + budget);
    budget -= end - check.next;
    for (let i = check.next; i < end; i++) {
      const a = indices[i], b = indices[endCorner(i)];
      if ((config.region && outside(positions, a, b, config.region)) || lengthSquared(positions, a, b) <= config.limit) continue;
      pixelLengthSquared(positions, a, b, view);
      const length = measured[0];
      if (mid[i] && length <= low) return check.band = Band.Coarser;
      if (length > low) check.over++;
      if (mid[i]) check.shortest = Math.min(check.shortest, length);
      else check.longest = Math.max(check.longest, length);
    }
    check.next = end;
    if (end < indices.length) return Band.Incomplete;
    if (check.over <= config.maxTriangles - indices.length / 3) return check.band = Band.Coarser;
    return check.band = check.longest > check.shortest * overtake ? Band.Different : Band.Fits;
  }

  function fits(plan: Plan, view: View): Band {
    if (sameView(view, plan.view!)) return Band.Fits;
    const check = plan.check!;
    if (check.width !== view.width || check.height !== view.height || check.maxEdgePixels !== view.maxEdgePixels) {
      check.slack.fill(-1);
      check.width = view.width;
      check.height = view.height;
      check.maxEdgePixels = view.maxEdgePixels;
    }
    const chunks = check.risk.length;
    for (let c = 0; c < chunks; c++) {
      const slack = check.slack[c];
      if (slack > 0) {
        boundChange(check.risk, c, check.matrix, 16 * c, view.clipFromLocal, view.width, view.height, check.box, 6 * c);
        check.risk[c] /= slack;
      } else {
        check.risk[c] = Infinity;
      }
    }
    // Measure the chunks the bound cannot clear, the most uncertain first, while the budget lasts.
    for (;;) {
      let worst = 1, pick = -1;
      for (let c = 0; c < chunks; c++) {
        if (check.risk[c] >= worst) {
          worst = check.risk[c];
          pick = c;
        }
      }
      if (pick < 0) return check.capped ? checkCapped(check.capped, plan.positions, view) : Band.Fits;
      const size = check.first[pick + 1] - check.first[pick];
      if (size > budget) return Band.Incomplete;
      budget -= size;
      const band = measureChunk(plan, check, pick, view, hysteresis);
      if (band !== Band.Fits) return band;
      check.risk[pick] = 0;
    }
  }

  function drop(): void {
    const waiting = queued;
    if (!waiting) return;
    queued = undefined;
    epoch++;
    waiting.settle(false);
  }

  function enqueue(): Promise<boolean> {
    drop();
    let settle!: (value: boolean | Promise<boolean>) => void;
    const result = new Promise<boolean>(resolve => { settle = resolve; });
    queued = { result, settle };
    epoch++;
    return result;
  }

  // Plan for the last view and start its preparation. Only called with nothing in flight, so a
  // rebuild that throws rejects its own request and touches nothing else.
  function start(direction: Band): Promise<boolean> {
    let next: Plan, mesh: MeshInput;
    try {
      const lengths: Float64Array[] = [];
      let pixels = last.maxEdgePixels;
      // On a small reversal, carry the threshold to the side of the band we crossed. That keeps
      // borderline edges from undoing the preceding rebuild and crossing the opposite limit again.
      if (reversal && direction === Band.Finer && active?.direction === Band.Coarser) pixels *= 1 + hysteresis;
      if (reversal && direction === Band.Coarser && active?.direction === Band.Finer) pixels *= 1 - hysteresis;
      next = plan(source, config, { ...last, clipFromLocal: last.clipFromLocal.slice() }, lengths, pixels);
      next.check = makeCheck(next, lengths, hysteresis);
      // The same splits, for instance while a cap holds: keep the surface and recentre its band.
      if (active && sameSplits(next, active.plan)) {
        active.plan = next;
        active.direction = direction;
        epoch++;
        return idle;
      }
      mesh = build(source, next, config, true);
    } catch (error) {
      return Promise.reject(error);
    }
    const entry: Pending = { plan: next, stop: new AbortController(), result: idle, direction };
    pending = entry;
    epoch++;
    entry.result = run(entry, mesh);
    return entry.result;
  }

  async function run(entry: Pending, mesh: MeshInput): Promise<boolean> {
    let resource: T;
    try {
      resource = await prepare(mesh, entry.stop.signal);
    } catch (error) {
      // A synchronous throw and a rejected promise invalidate the cached answer at the same point.
      await null;
      if (pending !== entry) return false;
      pending = undefined;
      epoch++;
      budget = walkBudget;
      advance(false, active ? fits(active.plan, last) : Band.Different);
      throw error;
    }
    if (pending !== entry) {
      release?.(resource);
      return false;
    }
    pending = undefined;
    epoch++;
    budget = walkBudget;
    const previous = active;
    const nextBand = previous ? fits(entry.plan, last) : Band.Fits;
    const previousBand = previous && nextBand !== Band.Fits ? fits(previous.plan, last) : Band.Fits;
    const triangles = entry.plan.indices.length / 3;
    // A prepared surface outside the newest view's band can still move in the direction it needs.
    // For example, an old coarsening cannot take detail away when the newest view needs refinement.
    const publish = nextBand === Band.Fits || (previous !== undefined && nextBand === previousBand
      && ((nextBand === Band.Finer && triangles > previous.triangles)
        || (nextBand === Band.Coarser && triangles < previous.triangles)));
    if (publish) active = { plan: entry.plan, resource, triangles, direction: entry.direction };
    advance(publish, publish ? nextBand : previousBand);
    if (!publish) release?.(resource);
    else if (previous) release?.(previous.resource);
    return publish;
  }

  // Serve the waiting view once nothing is in flight.
  function advance(published: boolean, band: Band): void {
    const waiting = queued;
    if (!waiting) return;
    queued = undefined;
    waiting.settle(band === Band.Fits || band === Band.Incomplete ? published : start(band));
  }

  function decide(unchanged: boolean): Promise<boolean> {
    if (pending) {
      const waiting = fits(pending.plan, last);
      if (waiting === Band.Fits) { drop(); return pending.result; }
      const shown = active ? fits(active.plan, last) : Band.Different;
      if (shown === Band.Fits) { drop(); return idle; }
      if (shown === Band.Incomplete || waiting === Band.Incomplete) answered = -1;
      return (unchanged && queued?.result) || enqueue();
    }
    const band = active ? fits(active.plan, last) : Band.Different;
    if (band === Band.Incomplete) {
      answered = -1;
      return idle;
    }
    return band === Band.Fits ? idle : start(band);
  }

  function update(projection: TessellationProjection): Promise<boolean> {
    if (destroyed) return destroyedError();
    // Compare before validating: an unchanged view costs one pass over its numbers.
    const unchanged = seen && sameView(projection, last);
    if (unchanged && answered === epoch) return answer;
    if (!unchanged) {
      try {
        checkProjection(projection);
      } catch (error) {
        return Promise.reject(error);
      }
      reversal = reverses(previousView, last, projection, hysteresis);
      copyView(previousView, last);
      copyView(last, projection);
      seen = true;
    }
    budget = walkBudget;
    answered = epoch;
    answer = decide(unchanged);
    // A check that stopped short goes on at the next call, even for the same view.
    if (answered !== -1) answered = epoch;
    return answer;
  }

  return {
    get current() { return active?.resource; },
    get triangles() { return active?.triangles ?? 0; },
    update,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      epoch++;
      const inFlight = pending, waiting = queued, shown = active;
      pending = undefined;
      queued = undefined;
      active = undefined;
      inFlight?.stop.abort();
      waiting?.settle(false);
      if (shown) release?.(shown.resource);
    },
  };
}
