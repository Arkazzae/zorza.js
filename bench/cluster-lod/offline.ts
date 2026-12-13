import { gzipSync } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { auditClusterLodCut } from './audit.ts';
import { triangleKey } from './geometry.ts';
import { checkArchiveTree, decodeClusterLodArchive, CLUSTER_LOD_HEADER_BYTES, CLUSTER_LOD_MAGIC, CLUSTER_LOD_NODE_BYTES, CLUSTER_LOD_VERSION } from './archive.ts';
import type { ClusterLodMesh, ClusterLodTree } from './types.ts';

function equal(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

function writeGeometry(
  view: DataView, at: number, positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint32Array,
): number {
  for (const array of [positions, normals, uvs]) {
    for (const value of array) { view.setFloat32(at, value, true); at += 4; }
  }
  for (const index of indices) { view.setUint32(at, index, true); at += 4; }
  return at;
}

function winding(a: number, b: number, c: number): boolean {
  return a < b && b < c || b < c && c < a || c < a && a < b;
}

/** Audit each complete level, carrying early leaves so every frontier still covers the source once. */
function auditLevels(tree: ClusterLodTree): void {
  if (tree.fallbackReason !== null) return;
  const sourceWinding = new Map<string, boolean>();
  for (let i = 0; i < tree.originalIndices.length; i += 3) {
    const a = tree.originalIndices[i], b = tree.originalIndices[i + 1], c = tree.originalIndices[i + 2];
    sourceWinding.set(triangleKey(a, b, c), winding(a, b, c));
  }
  let level = [tree.root];
  for (;;) {
    let refine = false, triangles = 0;
    for (const id of level) {
      const node = tree.nodes[id];
      triangles += node.indexCount / 3;
      if (node.children.length === 0) continue;
      refine = true;
      // The boundary audit observes oriented edge balance. A closed component can reverse that balance
      // without changing it, so also compare the winding of every face retained from the source.
      for (let i = node.indexOffset; i < node.indexOffset + node.indexCount; i += 3) {
        const a = tree.indices[i], b = tree.indices[i + 1], c = tree.indices[i + 2];
        const expected = sourceWinding.get(triangleKey(a, b, c));
        if (expected !== undefined && expected !== winding(a, b, c)) {
          throw new Error(`Cluster LOD archive: node ${id} reversed a source face`);
        }
      }
    }
    if (!refine) return; // Structural decoding already checks the exact source copy at every leaf.
    const audit = auditClusterLodCut(tree, { nodes: Uint32Array.from(level), count: level.length, triangles, original: false });
    if (!audit.valid) throw new Error(`Cluster LOD archive: invalid offline cut: ${audit.issues.join('; ')}`);
    level = level.flatMap(id => tree.nodes[id].children.length ? tree.nodes[id].children : [id]);
  }
}

/** Serializes an already built tree. The reference mesh must match the tree's full-detail geometry. */
export function encodeClusterLodArchive(mesh: ClusterLodMesh, tree: ClusterLodTree): Uint8Array {
  checkArchiveTree(tree);
  if (!(mesh.positions instanceof Float32Array) || !(mesh.normals instanceof Float32Array)
    || !(mesh.uvs instanceof Float32Array) || !(mesh.indices instanceof Uint32Array)
    || mesh.material !== tree.material || !equal(mesh.positions, tree.positions) || !equal(mesh.normals, tree.normals)
    || !equal(mesh.uvs, tree.uvs) || !equal(mesh.indices, tree.originalIndices)) {
    throw new Error('Cluster LOD archive: original mesh disagrees with tree');
  }
  const reason = tree.fallbackReason === null ? new Uint8Array(0) : new TextEncoder().encode(tree.fallbackReason);
  let length = CLUSTER_LOD_HEADER_BYTES + reason.length + (
    tree.positions.length + tree.normals.length + tree.uvs.length + tree.originalIndices.length + tree.indices.length
  ) * 4;
  for (const n of tree.nodes) length += CLUSTER_LOD_NODE_BYTES + (n.children.length + n.sourceTriangles.length) * 4;
  if (length > 0xffffffff) throw new RangeError('Cluster LOD archive exceeds the pilot byte limit');

  const result = new Uint8Array(length), data = new DataView(result.buffer);
  data.setUint32(0, CLUSTER_LOD_MAGIC, true);
  data.setUint32(4, CLUSTER_LOD_VERSION, true);
  data.setUint32(8, length, true);
  data.setUint32(12, tree.positions.length / 3, true);
  data.setUint32(16, tree.originalIndices.length, true);
  data.setUint32(20, tree.indices.length, true);
  data.setUint32(24, tree.nodes.length, true);
  data.setUint32(28, tree.root, true);
  data.setFloat64(32, tree.material, true);
  data.setUint32(40, reason.length, true);
  let at = writeGeometry(data, CLUSTER_LOD_HEADER_BYTES, tree.positions, tree.normals, tree.uvs, tree.originalIndices);
  const words = (values: ArrayLike<number>): void => {
    for (let i = 0; i < values.length; i++, at += 4) data.setUint32(at, values[i], true);
  };
  words(tree.indices);
  for (const node of tree.nodes) {
    for (const value of node.bounds.center) { data.setFloat64(at, value, true); at += 8; }
    data.setFloat64(at, node.bounds.radius, true);
    data.setFloat64(at + 8, node.error, true);
    at += 16;
    words([node.indexOffset, node.indexCount, node.children.length, node.sourceTriangles.length]);
    words(node.children);
    words(node.sourceTriangles);
  }
  result.set(reason, at);
  const decoded = decodeClusterLodArchive(result);
  if (!isDeepStrictEqual(decoded, tree)) throw new Error('Cluster LOD archive: decoded geometry or hierarchy differs from the original tree');
  auditLevels(decoded);
  return result;
}

/** Compares the complete archive to the little-endian original attribute and index payload alone. */
export function measureClusterLodArchive(mesh: ClusterLodMesh, archive: Uint8Array) {
  const byteLength = (mesh.positions.length + mesh.normals.length + mesh.uvs.length + mesh.indices.length) * 4;
  const original = new Uint8Array(byteLength);
  writeGeometry(new DataView(original.buffer), 0, mesh.positions, mesh.normals, mesh.uvs, mesh.indices);
  return {
    original: { bytes: original.length, gzipBytes: gzipSync(original).length },
    archive: { bytes: archive.length, gzipBytes: gzipSync(archive).length },
  };
}
