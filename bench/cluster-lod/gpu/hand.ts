// The hand-made discrete levels decision C7 compares the cuts with. The engine has no generator of LOD levels
// for its users (src/scene/lod.ts takes the levels as given; nothing in src/, tools/ or docs/ makes them), so
// "hand-made" here is what a user can reach for in the repository: the old bench simplifier
// (bench/cluster-lod/simplify.ts) run once on the whole mesh per level, called as quality/old.ts calls it (the
// seams inspectMesh finds kept, no error limit). Each level starts from the source, at one cut's triangle count.
// simplify() keeps every vertex on an open border or a seam, so it may stop above the count asked.
import { inspectMesh } from '../geometry.ts';
import { simplify } from '../simplify.ts';
import type { ClusterLodMesh } from '../types.ts';
import type { HandLevel } from './levels.ts';

export function handLevels(mesh: ClusterLodMesh, targets: readonly number[]): HandLevel[] {
  const { triangles, seams, fallbackReason } = inspectMesh(mesh);
  if (fallbackReason !== null) throw new Error(`The old simplifier does not accept this mesh: ${fallbackReason}`);
  return targets.map(target => ({ target, indices: simplify(mesh, triangles, seams, Math.max(1, Math.floor(target)), Infinity).indices }));
}
