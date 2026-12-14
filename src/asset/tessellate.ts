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
  /** Default 1,048,576. Projected builds retain the last complete level on overflow. Static builds throw. */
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
function pixelLengthSquared(p: Float32Array, a: number, b: number, view: TessellationProjection): number {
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
  if ((az < 0 && bz < 0) || (an < 0 && bn < 0)) return 0;
  let lo = 0, hi = 1;
  if (az < 0) lo = az / (az - bz);
  if (bz < 0) hi = az / (az - bz);
  if (an < 0) lo = Math.max(lo, an / (an - bn));
  if (bn < 0) hi = Math.min(hi, an / (an - bn));
  if (lo >= hi) return 0;
  const w0 = (1 - lo) * aw + lo * bw, w1 = (1 - hi) * aw + hi * bw;
  if (w0 <= 0 || w1 <= 0) return Infinity;
  const ax = m[0] * x + m[4] * y + m[8] * z + m[12], bx = m[0] * u + m[4] * v + m[8] * s + m[12];
  const ay = m[1] * x + m[5] * y + m[9] * z + m[13], by = m[1] * u + m[5] * v + m[9] * s + m[13];
  const dx = (((1 - hi) * ax + hi * bx) / w1 - ((1 - lo) * ax + lo * bx) / w0) * view.width * 0.5;
  const dy = (((1 - hi) * ay + hi * by) / w1 - ((1 - lo) * ay + lo * by) / w0) * view.height * 0.5;
  return dx * dx + dy * dy;
}

interface Decisions {
  positions: Float32Array;
  levels: { indices: Uint32Array; mid: Uint32Array; tested: number }[];
}

function equal3(values: Float32Array, a: number, b: number): boolean {
  return values[a] === values[b] && values[a + 1] === values[b + 1] && values[a + 2] === values[b + 2];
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
  projection?: TessellationProjection, decisions?: Decisions,
): Uint32Array {
  const n = s.count;
  // A pair of indices below 2^26 packs exactly into the integer part of a JS number.
  if (n >= 2 ** 26) fail('tessellate: too many input vertices');
  const ids = new Map<number, number>();
  const ends: number[] = [];
  const mid = new Uint32Array(indices.length);
  const record = decisions && { indices, mid, tested: indices.length };
  if (record) decisions!.levels.push(record);
  const offsets = new Uint32Array(indices.length / 3 + 1);
  let triangles = indices.length / 3;
  for (let i = 0; i < indices.length; i += 3) {
    offsets[i / 3] = i + 3 * triangles - indices.length;
    for (let k = 0; k < 3; k++) {
      const a = indices[i + k], b = indices[i + (k + 1) % 3];
      if ((region && outside(s.position, a, b, region)) || lengthSquared(s.position, a, b) <= limit) continue;
      if (projection && pixelLengthSquared(s.position, a, b, projection) <= projection.maxEdgePixels ** 2) continue;
      if (++triangles > budget) {
        if (!projection) fail(`tessellate: subdivision exceeds maxTriangles (${budget})`);
        // No streams or material ranges have changed yet. The tested prefix alone
        // exceeded the budget, so it suffices for future hysteresis checks.
        if (record) { record.tested = i + k + 1; mid[i + k] = 1; }
        return indices;
      }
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
  function extend(src: Float32Array, width: number, position = false): Float32Array {
    const out = new Float32Array(s.count * width);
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
  s.position = extend(s.position, 3, true);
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
  return subdivide(readSource(input, config), config, false, projection);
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

/** `retained` keeps the source intact for later builds and hands the caller arrays of its own. */
function subdivide(
  src: Source, config: Config, retained: boolean, projection?: TessellationProjection, decisions?: Decisions,
): MeshInput {
  const base = src.streams;
  // Rounds replace the arrays they extend, but displacement and normal repair write in place.
  const s: VertexStreams = retained ? {
    ...base, position: base.position.slice(), normal: base.normal.slice(),
    uv0: base.uv0 && base.uv0.slice(), uv1: base.uv1 && base.uv1.slice(), color: base.color && base.color.slice(),
    custom: base.custom && base.custom.map(c => ({ name: c.name, size: c.size, values: c.values.slice() })),
  } : base;
  const groups = src.submeshes.map(g => ({ ...g }));
  const { levels, limit, maxTriangles, region, displacement } = config;
  let indices = src.indices;
  for (let level = 0; level < levels; level++) {
    const next = splitLevel(s, indices, groups, limit, maxTriangles, region, projection, decisions);
    if (next === indices) break;
    indices = next;
  }
  if (decisions) decisions.positions = s.position.slice();
  if (retained) indices = indices.slice();
  if (displacement) displace(s, indices, displacement);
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

function sameView(p: TessellationProjection, v: TessellationProjection): boolean {
  if (!p || p.width !== v.width || p.height !== v.height || p.maxEdgePixels !== v.maxEdgePixels) return false;
  const a = p.clipFromLocal, b = v.clipFromLocal;
  if (!a || a.length !== 16) return false;
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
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
  type View = { clipFromLocal: Float64Array; width: number; height: number; maxEdgePixels: number };
  type Plan = { decisions: Decisions; view: View };
  type Pending = { plan: Plan; stop: AbortController; result: Promise<boolean> };
  let active: { plan: Plan; resource: T; triangles: number } | undefined;
  // The one preparation in flight, and the newest view that fits neither it nor the surface on screen.
  let pending: Pending | undefined;
  let queued: { result: Promise<boolean>; settle: (value: boolean | Promise<boolean>) => void } | undefined;
  let destroyed = false;
  const idle = Promise.resolve(false);
  // The last validated view, and the answer given for it. Any change of state advances the epoch.
  // A queued request always belongs to this view: every later view either replaces or drops it.
  const last: View = { clipFromLocal: new Float64Array(16), width: 0, height: 0, maxEdgePixels: 0 };
  let seen = false, answer = idle, answered = -1, epoch = 0;
  const destroyedError = async (): Promise<never> => fail('tessellate: controller is destroyed');

  function fits(plan: Plan, view: View): boolean {
    if (sameView(view, plan.view)) return true;
    const low = (view.maxEdgePixels * (1 - hysteresis)) ** 2;
    const high = (view.maxEdgePixels * (1 + hysteresis)) ** 2;
    const { positions, levels } = plan.decisions;
    for (let l = 0; l < levels.length; l++) {
      const { indices, mid, tested } = levels[l];
      for (let i = 0; i < tested; i++) {
        const a = indices[i], b = indices[i % 3 === 2 ? i - 2 : i + 1];
        if ((config.region && outside(positions, a, b, config.region)) || lengthSquared(positions, a, b) <= config.limit) continue;
        const length = pixelLengthSquared(positions, a, b, view);
        if (mid[i] ? length <= low : length > high) return false;
      }
    }
    return true;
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

  // Subdivide for the last view and start its preparation. Only called with nothing in flight, so a
  // rebuild that throws rejects its own request and touches nothing else.
  function start(): Promise<boolean> {
    let view: View, decisions: Decisions, mesh: MeshInput;
    try {
      view = { ...last, clipFromLocal: last.clipFromLocal.slice() };
      decisions = { positions: new Float32Array(0), levels: [] };
      mesh = subdivide(source, config, true, view, decisions);
    } catch (error) {
      return Promise.reject(error);
    }
    const entry: Pending = { plan: { view, decisions }, stop: new AbortController(), result: idle };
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
      if (pending !== entry) return false;
      pending = undefined;
      epoch++;
      advance(false);
      throw error;
    }
    if (pending !== entry) {
      release?.(resource);
      return false;
    }
    pending = undefined;
    epoch++;
    // The newest view decides. The result is closer to it than the surface on screen unless the view
    // has returned to that surface.
    const previous = active;
    const publish = !previous || fits(entry.plan, last) || !fits(previous.plan, last);
    if (publish) active = { plan: entry.plan, resource, triangles: mesh.indices.length / 3 };
    advance(publish);
    if (!publish) release?.(resource);
    else if (previous) release?.(previous.resource);
    return publish;
  }

  // Serve the waiting view once nothing is in flight.
  function advance(published: boolean): void {
    const waiting = queued;
    if (!waiting) return;
    queued = undefined;
    waiting.settle(active && fits(active.plan, last) ? published : start());
  }

  function decide(): Promise<boolean> {
    if (pending) {
      if (fits(pending.plan, last)) { drop(); return pending.result; }
      if (active && fits(active.plan, last)) { drop(); return idle; }
      return enqueue();
    }
    if (active && fits(active.plan, last)) return idle;
    return start();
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
      const m = projection.clipFromLocal;
      for (let i = 0; i < 16; i++) last.clipFromLocal[i] = m[i];
      last.width = projection.width;
      last.height = projection.height;
      last.maxEdgePixels = projection.maxEdgePixels;
      seen = true;
    }
    answer = decide();
    answered = epoch;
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
