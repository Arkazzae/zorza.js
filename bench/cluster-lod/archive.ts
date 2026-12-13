// Private to the pilot. Little-endian PRSM v1, with no external assets, loading policy or engine format changes.
import type { ClusterLodNode, ClusterLodTree } from './types.ts';
import { triangleNormal } from './geometry.ts';

export const CLUSTER_LOD_MAGIC = 0x4d535250; // "PRSM"
export const CLUSTER_LOD_VERSION = 1;
export const CLUSTER_LOD_HEADER_BYTES = 44;
export const CLUSTER_LOD_NODE_BYTES = 56;

function invalid(reason: string): never {
  throw new Error(`Cluster LOD archive: ${reason}`);
}

/** Checks the shared geometry, partition metadata, hierarchy and exact whole-mesh fallback. */
export function checkArchiveTree(tree: ClusterLodTree): void {
  const size = tree.positions.length / 3;
  const nodes = tree.nodes, originals = tree.originalIndices.length / 3;
  const index = (i: number, limit: number): boolean => Number.isInteger(i) && i >= 0 && i < limit;
  if (!Number.isInteger(size) || tree.normals.length !== size * 3 || tree.uvs.length !== size * 2
    || !Number.isInteger(originals) || tree.indices.length % 3 !== 0) invalid('invalid geometry buffer lengths');
  if (!(tree.positions instanceof Float32Array) || !(tree.normals instanceof Float32Array)
    || !(tree.uvs instanceof Float32Array) || !(tree.originalIndices instanceof Uint32Array)
    || !(tree.indices instanceof Uint32Array)) invalid('geometry buffers have the wrong type');
  if (!Number.isSafeInteger(tree.material) || tree.material < 0) invalid('invalid material index');
  for (const array of [tree.positions, tree.normals, tree.uvs]) {
    if (!array.every(Number.isFinite)) invalid('non-finite geometry attribute');
  }
  for (const array of [tree.indices, tree.originalIndices]) {
    if (!array.every(i => i < size)) invalid('index outside vertex buffers');
  }
  if (!Array.isArray(nodes) || !index(tree.root, nodes.length)) invalid('invalid root index');
  if (tree.fallbackReason !== null && (typeof tree.fallbackReason !== 'string' || tree.fallbackReason.length === 0 || nodes.length !== 1)) invalid('invalid fallback');
  if (tree.fallbackReason === null && originals === 0) invalid('an empty primitive must use fallback');
  if (tree.fallbackReason === null) {
    for (let i = 0; i < tree.originalIndices.length; i += 3) {
      const n = triangleNormal(tree.positions, tree.originalIndices[i], tree.originalIndices[i + 1], tree.originalIndices[i + 2]);
      if (n[0] === 0 && n[1] === 0 && n[2] === 0) invalid('degenerate original triangle without fallback');
    }
  }

  const parents = new Uint8Array(nodes.length), sourceMark = new Uint8Array(originals);
  const vertexMark = new Uint8Array(size);
  let offset = 0;
  for (const node of nodes) {
    const { bounds: { center, radius }, error, sourceTriangles, children, indexOffset, indexCount } = node;
    if (center.length !== 3 || !center.every(Number.isFinite) || !(Number.isFinite(radius) && radius >= 0)
      || !(Number.isFinite(error) && error >= 0)) invalid('invalid node bounds or error');
    if (!Number.isInteger(indexCount) || indexCount < 0 || indexCount % 3 !== 0 || indexOffset !== offset
      || offset + indexCount > tree.indices.length) invalid('invalid node index range');
    offset += indexCount;
    if (!(sourceTriangles instanceof Uint32Array) || !Array.isArray(children)) invalid('invalid node memberships');
    if (tree.fallbackReason === null && (sourceTriangles.length === 0 || indexCount === 0)) invalid('empty node');
    if (!children.length && (error !== 0 || indexCount !== sourceTriangles.length * 3)) invalid('invalid full-detail leaf');
    for (const child of children) {
      if (!index(child, nodes.length)) invalid('child outside node table');
      if (++parents[child] !== 1) invalid('node has multiple parents');
      if (nodes[child].error > error) invalid('child error exceeds parent error');
    }
    for (let j = 0; j < sourceTriangles.length; j++) {
      const id = sourceTriangles[j];
      if (!index(id, originals) || sourceMark[id]) invalid('invalid or duplicate source triangle');
      sourceMark[id] = 1;
      for (let k = 0; k < 3; k++) {
        const vertex = tree.originalIndices[3 * id + k];
        vertexMark[vertex] = 1;
        const v = 3 * vertex, p = tree.positions;
        if (Math.hypot(p[v] - center[0], p[v + 1] - center[1], p[v + 2] - center[2]) > radius) invalid('node bounds exclude source geometry');
        if (!children.length && tree.indices[indexOffset + 3 * j + k] !== vertex) invalid('leaf triangle differs from source geometry');
      }
    }
    for (let i = indexOffset; i < offset; i++) {
      if (!vertexMark[tree.indices[i]]) invalid('node index outside source geometry');
    }
    if (children.length) {
      for (let i = indexOffset; i < offset; i += 3) {
        const n = triangleNormal(tree.positions, tree.indices[i], tree.indices[i + 1], tree.indices[i + 2]);
        if (n[0] === 0 && n[1] === 0 && n[2] === 0) invalid('degenerate cut triangle');
      }
    }
    for (const id of sourceTriangles) {
      sourceMark[id] = 0;
      for (let k = 0; k < 3; k++) vertexMark[tree.originalIndices[3 * id + k]] = 0;
    }
  }
  if (parents[tree.root] !== 0) invalid('root has a parent or a cycle');
  if (offset !== tree.indices.length) invalid('unclaimed indices');
  if (nodes[tree.root].sourceTriangles.length !== originals) invalid('root does not cover the original geometry');

  const pending = [tree.root];
  for (let next = 0; next < pending.length; next++) {
    const node = nodes[pending[next]];
    const { children, sourceTriangles } = node;
    if (children.length === 0) continue;
    for (const id of sourceTriangles) sourceMark[id] = 1;
    let count = 0, childIndices = 0;
    for (const child of children) {
      pending.push(child);
      childIndices += nodes[child].indexCount;
      for (const id of nodes[child].sourceTriangles) {
        if (sourceMark[id] !== 1) invalid('children do not partition parent source triangles');
        sourceMark[id] = 0;
        count++;
      }
    }
    if (count !== sourceTriangles.length || node.indexCount > childIndices) invalid('invalid parent source coverage or triangle count');
  }
  // With unique parents and no parent of the root, a cycle can only be in a disconnected component.
  if (pending.length !== nodes.length) invalid('unreachable nodes or disconnected cycle');
  if (tree.fallbackReason !== null && !tree.indices.every((value, i) => value === tree.originalIndices[i])) {
    invalid('fallback does not retain original index order');
  }
}

/** Decodes a complete pilot hierarchy. It owns new typed arrays and needs only browser-standard APIs. */
export function decodeClusterLodArchive(bytes: Uint8Array): ClusterLodTree {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < CLUSTER_LOD_HEADER_BYTES) invalid('truncated or invalid header');
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.getUint32(0, true) !== CLUSTER_LOD_MAGIC) invalid('wrong magic');
  if (data.getUint32(4, true) !== CLUSTER_LOD_VERSION) invalid('unsupported version');
  if (data.getUint32(8, true) !== bytes.byteLength) invalid('byte length does not match header');
  const vertices = data.getUint32(12, true), originals = data.getUint32(16, true), cuts = data.getUint32(20, true);
  const nodeCount = data.getUint32(24, true), root = data.getUint32(28, true), material = data.getFloat64(32, true);
  const reasonBytes = data.getUint32(40, true);
  const payloadEnd = bytes.length - reasonBytes;
  if (CLUSTER_LOD_HEADER_BYTES + (8 * vertices + originals + cuts) * 4 + nodeCount * CLUSTER_LOD_NODE_BYTES > payloadEnd) invalid('declared geometry or node table exceeds file');
  let at = CLUSTER_LOD_HEADER_BYTES;
  function floats(count: number): Float32Array {
    const result = new Float32Array(count);
    for (let i = 0; i < count; i++, at += 4) result[i] = data.getFloat32(at, true);
    return result;
  }
  function words(count: number): Uint32Array {
    const result = new Uint32Array(count);
    for (let i = 0; i < count; i++, at += 4) result[i] = data.getUint32(at, true);
    return result;
  }
  const positions = floats(vertices * 3), normals = floats(vertices * 3), uvs = floats(vertices * 2);
  const originalIndices = words(originals), indices = words(cuts);
  const nodes: ClusterLodNode[] = [];
  for (let j = 0; j < nodeCount; j++) {
    if (at + CLUSTER_LOD_NODE_BYTES > payloadEnd) invalid('truncated node');
    const center = [data.getFloat64(at, true), data.getFloat64(at + 8, true), data.getFloat64(at + 16, true)] as const;
    const radius = data.getFloat64(at + 24, true), error = data.getFloat64(at + 32, true);
    const indexOffset = data.getUint32(at + 40, true), indexCount = data.getUint32(at + 44, true);
    const childCount = data.getUint32(at + 48, true), sourceCount = data.getUint32(at + 52, true);
    at += CLUSTER_LOD_NODE_BYTES;
    if (at + (childCount + sourceCount) * 4 > payloadEnd) invalid('truncated node memberships');
    const children = Array.from(words(childCount)), sourceTriangles = words(sourceCount);
    nodes.push({ bounds: { center, radius }, error, children, indexOffset, indexCount, sourceTriangles });
  }
  if (at !== payloadEnd) invalid('unclaimed payload bytes');
  let fallbackReason: string | null = null;
  try {
    if (reasonBytes) fallbackReason = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(at));
  } catch {
    invalid('fallback reason is not UTF-8');
  }
  const tree = { positions, normals, uvs, originalIndices, indices, nodes, root, material, fallbackReason };
  checkArchiveTree(tree);
  return tree;
}
