// Decision C5: the runtime records of one cluster LOD archive in a single array<u32> pool. The rasteriser
// (vertex pulling), the CPU fallback and ray-tracing hits all read these records, so every record is
// fixed-width and word-aligned instead of a bit stream. The file on disk is the pool itself, little-endian.
//
// Layout (offsets in 32-bit words; f32 means the word holds float bits):
//
// | Section  | Size          | Word | Contents                                                                       |
// | -------- | ------------- | ---- | ------------------------------------------------------------------------------ |
// | header   | 32 words      | 0    | magic 'ZCLP' (0x504c435a), version 1                                           |
// |          |               | 2-3  | group count, cluster count                                                     |
// |          |               | 4-7  | group table, cluster table, payload, total words                               |
// |          |               | 8-11 | root cluster list and count, root group list and count                         |
// |          |               | 12-17| position grid: origin xyz, step xyz (f32)                                      |
// |          |               | 18-21| UV grid: origin uv, step uv (f32)                                              |
// |          |               | 22-25| sphere enclosing every cluster: centre xyz, radius (f32)                       |
// |          |               | 26-31| material, largest cluster triangle count, source triangles, levels, 0, 0       |
// | group    | 8 words, 32 B | 0-3  | sphere enclosing its inputs' spheres: centre xyz, radius (f32)                 |
// |          |               | 4    | error in object units (f32): the largest of its own and every group below      |
// |          |               | 5-6  | first output cluster, output cluster count (contiguous: the clusters it made)  |
// |          |               | 7    | level of its input clusters                                                    |
// | cluster  | 12 words, 48 B| 0-3  | culling sphere of its own triangles: centre xyz, radius (f32)                  |
// |          |               | 4    | group that produced it, NONE for a source cluster (error 0)                    |
// |          |               | 5    | group it is an input of, NONE for a root cluster (error infinity)              |
// |          |               | 6-7  | first vertex word, first index word                                            |
// |          |               | 8    | vertex count (bits 0-15), triangle count (bits 16-31)                          |
// |          |               | 9-11 | position origin on the mesh grid, xyz (u32)                                    |
// | vertex   | 4 words, 16 B | 0    | position offset from the cluster origin: x (bits 0-15), y (bits 16-31)         |
// |          |               | 1    | z (bits 0-15); bits 16-31 are 0, reserved for a tangent sign                   |
// |          |               | 2    | octahedral normal, snorm16 x (bits 0-15), y (bits 16-31)                       |
// |          |               | 3    | UV on the mesh UV grid: u (bits 0-15), v (bits 16-31)                          |
// | index    | 3 bytes       |      | three u8 vertex numbers within the cluster per triangle; byte b of a word is   |
// |          |               |      | bits 8b to 8b+7; each cluster's index block is padded to a whole word          |
//
// One grid per mesh: a vertex's grid coordinate is origin + offset, an integer, and decodes as
// gridOrigin + gridStep * f32(origin + offset). A vertex that two clusters share therefore has the same
// integer and the same normal and UV words in both, and decodes to identical bits on any device. The grid
// step is the mesh extent / 65535 per axis, so every cluster, also the coarsest that spans the mesh, fits in
// u16 offsets, and the baseline draws of the GPU pilot can use the same 16-byte records with origin 0.
//
// Order, coarse to fine: groups by descending level, clusters by descending level and then by producing
// group (so each group's outputs are contiguous), source clusters last, ordered by the group they feed.
// Each cluster's vertices and indices follow one another in the payload in the same order, so a later
// release can page the payload (decision C8) without changing a record.
import type { ClusterLodDag } from '../../../src/cluster-lod/dag/types.ts';
import type { ClusterLodBounds } from '../types.ts';

export const POOL_MAGIC = 0x504c435a; // 'ZCLP'
export const POOL_VERSION = 1;
export const HEADER_WORDS = 32, GROUP_WORDS = 8, CLUSTER_WORDS = 12, VERTEX_WORDS = 4;
export const NONE = 0xffffffff;
/** Grid steps per axis that a cluster spans at most. */
export const GRID_STEPS = 65535;

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
const bits = (x: number) => { f32[0] = x; return u32[0]; };
const float = (w: number) => { u32[0] = w; return f32[0]; };

/** The smallest float32 at least x (x finite and not negative zero issues aside). */
export function roundUp32(x: number): number {
  const r = Math.fround(x);
  if (r >= x) return r;
  f32[0] = r;
  if (r === 0) { u32[0] = 1; return f32[0]; }
  u32[0] += r > 0 ? 1 : -1;
  return f32[0];
}

/** The largest float32 at most x. */
export function roundDown32(x: number): number {
  return -roundUp32(-x);
}

export interface PoolGrid {
  readonly origin: Float32Array;
  readonly step: Float32Array;
  readonly uvOrigin: Float32Array;
  readonly uvStep: Float32Array;
}

export interface WrittenPool {
  readonly words: Uint32Array;
  /** Pool cluster number → DAG cluster id, and the inverse. */
  readonly clusterOrder: Uint32Array;
  readonly clusterIndex: Uint32Array;
  /** Pool group number → DAG group id, and the inverse. */
  readonly groupOrder: Uint32Array;
  readonly groupIndex: Uint32Array;
  readonly grid: PoolGrid;
  /** Grid coordinate of every DAG vertex (3 per vertex), the integers the records decode to. */
  readonly gridOf: Uint32Array;
  /** The 16-byte record of every DAG vertex with origin 0, for indexed draws of whole meshes. */
  readonly records: Uint32Array;
}

/** Octahedral encoding of a unit vector into two snorm16 lanes packed in one word. */
export function encodeOctahedral(x: number, y: number, z: number): number {
  const l = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
  let u = x / l, v = y / l;
  if (z < 0) {
    const ou = u, ov = v;
    u = (1 - Math.abs(ov)) * (ou >= 0 ? 1 : -1);
    v = (1 - Math.abs(ou)) * (ov >= 0 ? 1 : -1);
  }
  const q = (a: number) => Math.round(Math.min(1, Math.max(-1, a)) * 32767) & 0xffff;
  return (q(u) | q(v) << 16) >>> 0;
}

/** The inverse of encodeOctahedral, normalised, as the shader computes it. */
export function decodeOctahedral(word: number): [number, number, number] {
  const s = (h: number) => Math.max(((h << 16) >> 16) / 32767, -1);
  let x = s(word & 0xffff), y = s(word >>> 16);
  const z = 1 - Math.abs(x) - Math.abs(y), t = Math.max(-z, 0);
  x += x >= 0 ? -t : t;
  y += y >= 0 ? -t : t;
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/** A float32 sphere that encloses the given one: the centre is rounded, the radius grows by the rounding. */
function sphere32(b: ClusterLodBounds, grow = 0): [number, number, number, number] {
  const c = [Math.fround(b.center[0]), Math.fround(b.center[1]), Math.fround(b.center[2])];
  const moved = Math.hypot(c[0] - b.center[0], c[1] - b.center[1], c[2] - b.center[2]);
  return [c[0], c[1], c[2], roundUp32(b.radius + moved + grow)];
}

function gridFor(lo: number, hi: number): [number, number] {
  const origin = roundDown32(lo), extent = hi - origin;
  return [origin, extent > 0 ? roundUp32(extent / GRID_STEPS) : 1];
}

/**
 * Writes the pool of a DAG. Reads vertices only from dag.positions, normals and uvs, which may hold more
 * vertices than the source mesh. Throws when the DAG fell back or a cluster exceeds the record limits.
 */
export function writeClusterLodPool(dag: ClusterLodDag): WrittenPool {
  if (dag.fallbackReason !== null) throw new Error(`Cluster LOD pool: the DAG fell back (${dag.fallbackReason})`);
  const { clusters, groups, indices, positions, normals, uvs } = dag;
  const vertexCount = positions.length / 3;

  // Grids from every vertex a cluster uses.
  const used = new Uint8Array(vertexCount);
  for (const c of clusters) for (let i = c.indexOffset; i < c.indexOffset + c.indexCount; i++) used[indices[i]] = 1;
  const lo = [Infinity, Infinity, Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity, -Infinity, -Infinity];
  for (let v = 0; v < vertexCount; v++) {
    if (!used[v]) continue;
    for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], positions[3 * v + a]); hi[a] = Math.max(hi[a], positions[3 * v + a]); }
    for (let a = 0; a < 2; a++) { lo[3 + a] = Math.min(lo[3 + a], uvs[2 * v + a]); hi[3 + a] = Math.max(hi[3 + a], uvs[2 * v + a]); }
  }
  const axes = [0, 1, 2, 3, 4].map(a => gridFor(lo[a], hi[a]));
  const grid: PoolGrid = {
    origin: Float32Array.from(axes.slice(0, 3), g => g[0]), step: Float32Array.from(axes.slice(0, 3), g => g[1]),
    uvOrigin: Float32Array.from(axes.slice(3), g => g[0]), uvStep: Float32Array.from(axes.slice(3), g => g[1]),
  };
  const quantise = (x: number, origin: number, step: number) => Math.min(GRID_STEPS, Math.max(0, Math.round((x - origin) / step)));
  const gridOf = new Uint32Array(vertexCount * 3), uvOf = new Uint32Array(vertexCount), normalOf = new Uint32Array(vertexCount);
  for (let v = 0; v < vertexCount; v++) {
    if (!used[v]) continue;
    for (let a = 0; a < 3; a++) gridOf[3 * v + a] = quantise(positions[3 * v + a], grid.origin[a], grid.step[a]);
    uvOf[v] = (quantise(uvs[2 * v], grid.uvOrigin[0], grid.uvStep[0]) | quantise(uvs[2 * v + 1], grid.uvOrigin[1], grid.uvStep[1]) << 16) >>> 0;
    normalOf[v] = encodeOctahedral(normals[3 * v], normals[3 * v + 1], normals[3 * v + 2]);
  }

  // Coarse to fine order.
  const groupOrder = Uint32Array.from(groups.keys()).sort((a, b) => groups[b].level - groups[a].level || a - b);
  const groupIndex = new Uint32Array(groups.length);
  groupOrder.forEach((g, i) => { groupIndex[g] = i; });
  const rank = (g: number) => g < 0 ? NONE : groupIndex[g];
  const clusterOrder = Uint32Array.from(clusters.keys()).sort((a, b) => {
    const ca = clusters[a], cb = clusters[b];
    if (ca.level !== cb.level) return cb.level - ca.level;
    if (ca.level > 0) return rank(ca.producedBy) - rank(cb.producedBy) || a - b;
    return rank(ca.belongsTo) - rank(cb.belongsTo) || a - b;
  });
  const clusterIndex = new Uint32Array(clusters.length);
  clusterOrder.forEach((c, i) => { clusterIndex[c] = i; });

  // Payload sizes and per-cluster local vertex numbering.
  const local = new Int32Array(vertexCount).fill(-1);
  const lists: Uint32Array[] = [];
  let payloadWords = 0, largest = 0;
  for (const id of clusterOrder) {
    const c = clusters[id], list: number[] = [];
    for (let i = c.indexOffset; i < c.indexOffset + c.indexCount; i++) {
      const v = indices[i];
      if (local[v] < 0) { local[v] = list.length; list.push(v); }
    }
    for (const v of list) local[v] = -1;
    const triangles = c.indexCount / 3;
    if (triangles > 0xffff || triangles < 1) throw new RangeError(`Cluster LOD pool: cluster ${id} has ${triangles} triangles`);
    if (list.length > 256) throw new RangeError(`Cluster LOD pool: cluster ${id} has ${list.length} vertices; u8 indices allow 256`);
    largest = Math.max(largest, triangles);
    lists.push(Uint32Array.from(list));
    payloadWords += VERTEX_WORDS * list.length + Math.ceil(c.indexCount / 4);
  }
  const roots = Array.from(clusterOrder).filter(id => clusters[id].belongsTo < 0);
  const rootGroups = [...new Set(roots.map(id => clusters[id].producedBy).filter(g => g >= 0))].map(g => groupIndex[g]).sort((a, b) => a - b);

  const groupWord = HEADER_WORDS, clusterWord = groupWord + GROUP_WORDS * groups.length;
  const rootWord = clusterWord + CLUSTER_WORDS * clusters.length, rootGroupWord = rootWord + roots.length;
  const dataWord = rootGroupWord + rootGroups.length, total = dataWord + payloadWords;
  const words = new Uint32Array(total), floats = new Float32Array(words.buffer);

  // Culling spheres also hold the decoded vertices, which may sit half a grid step from the source ones.
  const quantisation = Math.hypot(grid.step[0], grid.step[1], grid.step[2]) / 2 * (1 + 1e-6);

  // Header.
  const enclosing = enclose(clusters.map(c => c.bounds));
  words.set([POOL_MAGIC, POOL_VERSION, groups.length, clusters.length, groupWord, clusterWord, dataWord, total,
    rootWord, roots.length, rootGroupWord, rootGroups.length], 0);
  floats.set(grid.origin, 12); floats.set(grid.step, 15); floats.set(grid.uvOrigin, 18); floats.set(grid.uvStep, 20);
  floats.set(sphere32(enclosing, quantisation), 22);
  words.set([dag.material, largest, dag.levels[0]?.triangles ?? 0, dag.levels.length, 0, 0], 26);

  // Groups: outputs are contiguous because clusters are sorted by producing group.
  for (let i = 0; i < groups.length; i++) {
    const g = groups[groupOrder[i]], at = groupWord + GROUP_WORDS * i;
    const outputs = Array.from(g.outputs, c => clusterIndex[c]).sort((a, b) => a - b);
    if (outputs.length && outputs[outputs.length - 1] - outputs[0] + 1 !== outputs.length) throw new Error('Cluster LOD pool: group outputs are not contiguous');
    floats.set(sphere32(g.bounds), at);
    floats[at + 4] = roundUp32(g.error);
    words.set([outputs.length ? outputs[0] : 0, outputs.length, g.level], at + 5);
  }

  // Clusters and their payload.
  let data = dataWord;
  const bytes = new Uint8Array(words.buffer);
  for (let i = 0; i < clusterOrder.length; i++) {
    const id = clusterOrder[i], c = clusters[id], list = lists[i], at = clusterWord + CLUSTER_WORDS * i;
    const origin = [NONE, NONE, NONE];
    for (const v of list) for (let a = 0; a < 3; a++) origin[a] = Math.min(origin[a], gridOf[3 * v + a]);
    floats.set(sphere32(c.bounds, quantisation), at);
    const vertexWord = data, indexWord = data + VERTEX_WORDS * list.length, triangles = c.indexCount / 3;
    words.set([c.producedBy < 0 ? NONE : groupIndex[c.producedBy], c.belongsTo < 0 ? NONE : groupIndex[c.belongsTo],
      vertexWord, indexWord, (list.length | triangles << 16) >>> 0, origin[0], origin[1], origin[2]], at + 4);
    list.forEach((v, k) => {
      local[v] = k;
      const o = vertexWord + VERTEX_WORDS * k;
      const dx = gridOf[3 * v] - origin[0], dy = gridOf[3 * v + 1] - origin[1], dz = gridOf[3 * v + 2] - origin[2];
      words[o] = (dx | dy << 16) >>> 0;
      words[o + 1] = dz;
      words[o + 2] = normalOf[v];
      words[o + 3] = uvOf[v];
    });
    for (let k = 0; k < c.indexCount; k++) bytes[4 * indexWord + k] = local[indices[c.indexOffset + k]];
    for (const v of list) local[v] = -1;
    data = indexWord + Math.ceil(c.indexCount / 4);
  }
  words.set(roots.map(id => clusterIndex[id]), rootWord);
  words.set(rootGroups, rootGroupWord);
  const records = new Uint32Array(VERTEX_WORDS * vertexCount);
  for (let v = 0; v < vertexCount; v++) {
    records.set([(gridOf[3 * v] | gridOf[3 * v + 1] << 16) >>> 0, gridOf[3 * v + 2], normalOf[v], uvOf[v]], VERTEX_WORDS * v);
  }
  return { words, clusterOrder, clusterIndex, groupOrder, groupIndex, grid, gridOf, records };
}

function enclose(spheres: readonly ClusterLodBounds[]): ClusterLodBounds {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const { center, radius } of spheres) {
    for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], center[a] - radius); max[a] = Math.max(max[a], center[a] + radius); }
  }
  const center: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  let radius = 0;
  for (const s of spheres) radius = Math.max(radius, Math.hypot(s.center[0] - center[0], s.center[1] - center[1], s.center[2] - center[2]) + s.radius);
  return { center, radius: radius * (1 + 1e-6) };
}

export interface PoolGroup {
  readonly center: [number, number, number];
  readonly radius: number;
  readonly error: number;
  readonly firstCluster: number;
  readonly clusterCount: number;
  readonly level: number;
}

export interface PoolCluster {
  readonly center: [number, number, number];
  readonly radius: number;
  /** NONE for a source cluster. */
  readonly producedBy: number;
  /** NONE for a root cluster. */
  readonly belongsTo: number;
  readonly vertexWord: number;
  readonly indexWord: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly origin: [number, number, number];
}

export interface PoolView {
  readonly words: Uint32Array;
  readonly groupCount: number;
  readonly clusterCount: number;
  readonly groupWord: number;
  readonly clusterWord: number;
  readonly dataWord: number;
  readonly roots: Uint32Array;
  readonly rootGroups: Uint32Array;
  readonly grid: PoolGrid;
  readonly sphere: { readonly center: [number, number, number]; readonly radius: number };
  readonly material: number;
  readonly largestCluster: number;
  readonly sourceTriangles: number;
  readonly levels: number;
  group(i: number): PoolGroup;
  cluster(i: number): PoolCluster;
  /** Local vertex number of corner k of triangle t of cluster c. */
  corner(c: PoolCluster, t: number, k: number): number;
  /** Integer grid coordinate of local vertex v of cluster c. */
  gridCoordinate(c: PoolCluster, v: number): [number, number, number];
  /** Position decoded in float32 arithmetic from a grid coordinate. */
  position(g: readonly number[]): [number, number, number];
  normalWord(c: PoolCluster, v: number): number;
  uvWord(c: PoolCluster, v: number): number;
  uv(word: number): [number, number];
}

/** Validates a pool and returns accessors. Throws on a wrong magic, version, size or out-of-range record. */
export function readClusterLodPool(words: Uint32Array): PoolView {
  if (words.length < HEADER_WORDS) throw new RangeError('Cluster LOD pool: shorter than its header');
  if (words[0] !== POOL_MAGIC) throw new RangeError('Cluster LOD pool: wrong magic');
  if (words[1] !== POOL_VERSION) throw new RangeError(`Cluster LOD pool: version ${words[1]} is not ${POOL_VERSION}`);
  const [groupCount, clusterCount, groupWord, clusterWord, dataWord, total, rootWord, rootCount, rootGroupWord, rootGroupCount] = words.subarray(2, 12);
  if (total !== words.length) throw new RangeError(`Cluster LOD pool: header says ${total} words, the pool has ${words.length}`);
  if (groupWord !== HEADER_WORDS || clusterWord !== groupWord + GROUP_WORDS * groupCount || rootWord !== clusterWord + CLUSTER_WORDS * clusterCount
    || rootGroupWord !== rootWord + rootCount || dataWord !== rootGroupWord + rootGroupCount || dataWord > total) {
    throw new RangeError('Cluster LOD pool: section offsets do not follow the layout');
  }
  const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
  const grid: PoolGrid = {
    origin: floats.slice(12, 15), step: floats.slice(15, 18), uvOrigin: floats.slice(18, 20), uvStep: floats.slice(20, 22),
  };
  const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
  const roots = words.slice(rootWord, rootWord + rootCount), rootGroups = words.slice(rootGroupWord, rootGroupWord + rootGroupCount);
  if (roots.some(c => c >= clusterCount) || rootGroups.some(g => g >= groupCount)) throw new RangeError('Cluster LOD pool: root list out of range');
  const view: PoolView = {
    words, groupCount, clusterCount, groupWord, clusterWord, dataWord, roots, rootGroups, grid,
    sphere: { center: [floats[22], floats[23], floats[24]], radius: floats[25] },
    material: words[26], largestCluster: words[27], sourceTriangles: words[28], levels: words[29],
    group(i) {
      const at = groupWord + GROUP_WORDS * i;
      return { center: [floats[at], floats[at + 1], floats[at + 2]], radius: floats[at + 3], error: floats[at + 4],
        firstCluster: words[at + 5], clusterCount: words[at + 6], level: words[at + 7] };
    },
    cluster(i) {
      const at = clusterWord + CLUSTER_WORDS * i;
      return { center: [floats[at], floats[at + 1], floats[at + 2]], radius: floats[at + 3], producedBy: words[at + 4], belongsTo: words[at + 5],
        vertexWord: words[at + 6], indexWord: words[at + 7], vertexCount: words[at + 8] & 0xffff, triangleCount: words[at + 8] >>> 16,
        origin: [words[at + 9], words[at + 10], words[at + 11]] };
    },
    corner(c, t, k) { return bytes[4 * c.indexWord + 3 * t + k]; },
    gridCoordinate(c, v) {
      const o = c.vertexWord + VERTEX_WORDS * v;
      return [c.origin[0] + (words[o] & 0xffff), c.origin[1] + (words[o] >>> 16), c.origin[2] + (words[o + 1] & 0xffff)];
    },
    position(g) {
      const o = grid.origin, s = grid.step, r = Math.fround;
      return [r(o[0] + r(s[0] * r(g[0]))), r(o[1] + r(s[1] * r(g[1]))), r(o[2] + r(s[2] * r(g[2])))];
    },
    normalWord(c, v) { return words[c.vertexWord + VERTEX_WORDS * v + 2]; },
    uvWord(c, v) { return words[c.vertexWord + VERTEX_WORDS * v + 3]; },
    uv(word) {
      const r = Math.fround;
      return [r(grid.uvOrigin[0] + r(grid.uvStep[0] * (word & 0xffff))), r(grid.uvOrigin[1] + r(grid.uvStep[1] * (word >>> 16)))];
    },
  };
  for (let i = 0; i < clusterCount; i++) {
    const c = view.cluster(i);
    const end = c.indexWord + Math.ceil(3 * c.triangleCount / 4);
    if (c.vertexWord < dataWord || c.indexWord !== c.vertexWord + VERTEX_WORDS * c.vertexCount || end > total || c.triangleCount === 0
      || c.vertexCount === 0 || c.vertexCount > 256 || (c.producedBy !== NONE && c.producedBy >= groupCount) || (c.belongsTo !== NONE && c.belongsTo >= groupCount)) {
      throw new RangeError(`Cluster LOD pool: cluster ${i} is out of range`);
    }
    for (let k = 0; k < 3 * c.triangleCount; k++) if (bytes[4 * c.indexWord + k] >= c.vertexCount) throw new RangeError(`Cluster LOD pool: cluster ${i} indexes past its vertices`);
  }
  for (let i = 0; i < groupCount; i++) {
    const g = view.group(i);
    if (g.firstCluster + g.clusterCount > clusterCount) throw new RangeError(`Cluster LOD pool: group ${i} is out of range`);
  }
  return view;
}

/**
 * The DAG as the TypeScript selector of dag/select.ts sees it, rebuilt from a pool: group spheres and errors
 * and the two group references of every cluster, all as the pool stores them. Cluster i is pool cluster i.
 */
export function poolSelectionDag(pool: PoolView): ClusterLodDag {
  const group = (g: number) => g === NONE ? -1 : g;
  const clusters = Array.from({ length: pool.clusterCount }, (_, i) => {
    const c = pool.cluster(i);
    return { indexOffset: 0, indexCount: 3 * c.triangleCount, vertexCount: c.vertexCount, bounds: { center: c.center, radius: c.radius },
      level: 0, producedBy: group(c.producedBy), belongsTo: group(c.belongsTo) };
  });
  const groups = Array.from({ length: pool.groupCount }, (_, i) => {
    const g = pool.group(i), empty = new Uint32Array(0);
    return { level: g.level, bounds: { center: g.center, radius: g.radius }, error: g.error, simplifyError: g.error,
      simplifyLowerError: g.error, firstVertex: 0, addedVertices: 0, clusters: empty, outputs: empty, children: empty };
  });
  const none = new Float32Array(0);
  return { positions: none, normals: none, uvs: none, material: pool.material, indices: new Uint32Array(0), clusters, groups, levels: [],
    sourceVertices: 0, originalIndices: new Uint32Array(0), fallbackReason: null };
}

/** Source bytes for comparison: float32 positions, normals and UVs (32 B a vertex) and u32 indices (12 B a triangle). */
export function sourceBytes(vertices: number, triangles: number): number {
  return 32 * vertices + 12 * triangles;
}

export { bits as floatBits, float as wordFloat };
