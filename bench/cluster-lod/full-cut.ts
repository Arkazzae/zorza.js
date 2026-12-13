import type { ClusterLodSelection } from './selector.ts';
import type { ClusterLodTree } from './types.ts';

/** Prove the leaf partition and exact ordered source indices once before considering the shortcut. */
export function proveClusterLodFullCut(tree: ClusterLodTree): ((cut: ClusterLodSelection) => boolean) | null {
  const { indices, nodes, originalIndices } = tree;
  if (tree.fallbackReason !== null || !originalIndices.length || originalIndices.length % 3 !== 0) return null;
  const source = new Uint8Array(originalIndices.length / 3), leaves = new Uint8Array(nodes.length);
  let leafCount = 0, covered = 0;
  for (let id = 0; id < nodes.length; id++) {
    const node = nodes[id];
    if (node.children.length) continue;
    const { sourceTriangles, indexOffset, indexCount } = node;
    if (node.error !== 0 || !sourceTriangles.length || indexCount !== sourceTriangles.length * 3
      || !Number.isSafeInteger(indexOffset) || indexOffset < 0 || indexOffset % 3 !== 0
      || indexOffset + indexCount > indices.length) return null;
    leaves[id] = 1;
    leafCount++;
    for (let i = 0; i < sourceTriangles.length; i++) {
      const triangle = sourceTriangles[i];
      if (triangle >= source.length || source[triangle]) return null;
      source[triangle] = 1;
      covered++;
      for (let k = 0; k < 3; k++) {
        const vertex = originalIndices[triangle * 3 + k];
        if (vertex * 3 + 2 >= tree.positions.length || indices[indexOffset + i * 3 + k] !== vertex) return null;
      }
    }
  }
  if (covered !== source.length) return null;
  const seen = new Uint8Array(nodes.length);
  return cut => {
    if (cut.original || cut.count !== leafCount || cut.count > cut.nodes.length) return false;
    seen.fill(0);
    for (let i = 0; i < cut.count; i++) {
      const id = cut.nodes[i];
      if (leaves[id] !== 1 || seen[id]) return false;
      seen[id] = 1;
    }
    return true;
  };
}
