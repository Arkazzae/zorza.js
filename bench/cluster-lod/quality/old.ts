import { inspectMesh } from '../geometry.ts';
import { simplify } from '../simplify.ts';
import type { Simplifier } from './registry.ts';

/**
 * The simplifier that exists before decision C2 (bench/cluster-lod/simplify.ts), called the way builder.ts
 * calls it but once on the whole mesh: the split vertices inspectMesh finds as seams, no error limit.
 * simplify() itself also keeps every vertex on an open border or a seam, so on the ridge and the tube it
 * may stop above the target; compare.ts then compares every entry at the count it reached.
 */
export const oldSimplifier: Simplifier = (positions, normals, uvs, indices, locked, targetTriangles) => {
  const mesh = { positions, normals, uvs, indices, material: 0 };
  const { triangles, seams, fallbackReason } = inspectMesh(mesh);
  if (fallbackReason !== null) throw new Error(`The old simplifier does not accept this mesh: ${fallbackReason}`);
  for (const v of locked) seams.add(v);
  return { indices: simplify(mesh, triangles, seams, Math.max(1, Math.floor(targetTriangles)), Infinity).indices };
};
