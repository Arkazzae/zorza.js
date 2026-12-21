// Load-time planning of a scene's statics, pure (no GPU work), shared by both renderers: which chunk each static goes
// in (a cell of the chunk size, a no-cast material's statics in chunks of their own), which are merged into a chunk's
// geometry and which drawn as instances (static-merge.ts), and which are drawn through the dynamic set instead. The
// WebGPU scene records each chunk's bundles from the plan (static-world.ts); the WebGL 2 scene draws each merged mesh
// as one instance of the dynamic set (gl/static-plan.ts).

import * as mat34 from '../core/math/mat34.ts';
import * as aabb from '../core/math/aabb.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { ResolvedStatic } from './content-defaults.ts';
import { mergeStatics, staticAxes, staticUniform, type MergedStatic } from './static-merge.ts';
import { DEFAULT_VISIBILITY } from '../scene-contract/views.ts';

/** Load-time planning, pure: chunk assignment and merge (tested in Node). */
/**
 * When the CPU culls through a hierarchy (cull-tree.ts, loaded then) instead of the flat loop, chosen at scene build
 * from the counts: static chunks on WebGPU, static instances on WebGL 2. Tests and benches set `force` (true: always,
 * false: never) before they create a scene. Below the counts the flat loop wins or there is little to gain
 * (bench/culling); above them the instance groups still leave a view that keeps much of the scene to the flat loop.
 */
export const CULL_HIERARCHY = { chunks: 1024, instances: 2048, force: null as boolean | null };

/** Whether a scene with `count` chunks or static instances takes the hierarchy, whose threshold is `from`. */
export function useHierarchy(count: number, from: number): boolean {
  return count > 0 && (CULL_HIERARCHY.force ?? count >= from);
}

export interface StaticPlan {
  chunkCount: number;
  /** Per static: its chunk, or −1 for one in `spawned`. */
  chunkOfStatic: Int32Array;
  /** Per chunk: 1 when its statics cast shadows. */
  chunkCasts: Uint8Array;
  /** Per chunk: its statics' visibility bits (StaticInstanceDesc.visibility), or null when every static has the default. */
  chunkVisibility: Uint32Array | null;
  instanced: number[];
  merged: MergedStatic[];
  mergedMeshes: MeshDesc[];
  /** Statics that read group 3 (staticReadsTargets), in content order: in no chunk, spawned into the dynamic set (spawnStatics). */
  spawned: number[];
}

/**
 * Whether static `s` draws, on any submesh, a material for which `readsTargets` holds (one that reads group 3: the
 * engine's glass, materials.ts FEATURE_GLASS). Such a static is spawned into the dynamic set at scene build instead of
 * being bundled or merged (ARCHITECTURE §20, Group 3 and bundles). `readsTargets` must answer false for an index out of
 * range, which the static world reports.
 */
export function staticReadsTargets(meshes: readonly MeshDesc[], s: ResolvedStatic, readsTargets: (material: number) => boolean): boolean {
  const subs = meshes[s.mesh].submeshes;
  for (let k = 0; k < subs.length; k++) if (readsTargets(s.materials?.[k] ?? subs[k].material)) return true;
  return false;
}

/**
 * The cell of a static's chunk: the cell of `chunkSize` that its box's centre is in, with `,n` for a static that casts
 * no shadow (castShadows false, or a material whose hook casts none), which goes in a chunk of its own. A scene edit
 * finds an added static's chunk by it. The last three arguments are scratch.
 */
export function staticCell(
  meshes: readonly MeshDesc[], s: ResolvedStatic, chunkSize: number, noCastMaterial: ((material: number) => boolean) | null,
  m34 = mat34.create(), box = aabb.create(), local = aabb.create(),
): string {
  const m = meshes[s.mesh];
  aabb.set(local, m.aabbMin[0], m.aabbMin[1], m.aabbMin[2], m.aabbMax[0], m.aabbMax[1], m.aabbMax[2]);
  const axes = staticAxes(s.scale);
  if (axes === null) mat34.writeTRS(m34, 0, s.position[0], s.position[1], s.position[2], s.rotation[0], s.rotation[1], s.rotation[2], s.rotation[3], staticUniform(s.scale));
  else mat34.writeTRS3(m34, 0, s.position[0], s.position[1], s.position[2], s.rotation[0], s.rotation[1], s.rotation[2], s.rotation[3], axes[0], axes[1], axes[2]);
  aabb.transformMat34(box, local, m34);
  // A static with a material whose hook casts no shadow (HookDesc.castShadows) goes in a chunk without shadows, whole.
  const noCast = s.castShadows === false || (noCastMaterial !== null && staticReadsTargets(meshes, s, noCastMaterial));
  // Statics with visibility bits other than the default share chunks only with statics of the same bits, so a camera's
  // mask picks whole chunks and merging, which stays inside a chunk, keeps the bits apart.
  const bits = s.visibility === undefined ? DEFAULT_VISIBILITY : s.visibility >>> 0;
  return `${Math.floor((box[0] + box[3]) * 0.5 / chunkSize)},${Math.floor((box[1] + box[4]) * 0.5 / chunkSize)},${Math.floor((box[2] + box[5]) * 0.5 / chunkSize)}${bits !== DEFAULT_VISIBILITY ? `,v${bits}` : ''}${noCast ? ',n' : ''}`;
}

/**
 * Chunks and merging of the statics. `readsTargets` (per material; default none) picks the statics spawned into the
 * dynamic set instead (staticReadsTargets): they get no chunk and are neither merged nor instanced here, and the
 * others are planned exactly as without them, merging counting only their own placements.
 */
export function planStatics(
  meshes: readonly MeshDesc[], statics: readonly ResolvedStatic[], chunkSize: number, merge: boolean,
  mergeableMaterial: (material: number) => boolean, readsTargets: ((material: number) => boolean) | null = null,
  noCastMaterial: ((material: number) => boolean) | null = null, uses: ArrayLike<number> | null = null,
): StaticPlan {
  const chunkOfStatic = new Int32Array(statics.length);
  const cells = new Map<string, number>();
  const casts: number[] = [];
  const visibility: number[] = [];
  let anyVisibility = false;
  const spawned: number[] = [];
  const m34 = mat34.create(), box = aabb.create(), local = aabb.create();
  for (let i = 0; i < statics.length; i++) {
    const s = statics[i];
    if (readsTargets !== null && (meshes[s.mesh].clusterLod || meshes[s.mesh].clusterStream || staticReadsTargets(meshes, s, readsTargets))) { chunkOfStatic[i] = -1; spawned.push(i); continue; }
    const key = staticCell(meshes, s, chunkSize, noCastMaterial, m34, box, local);
    const noCast = key.endsWith(',n');
    let c = cells.get(key);
    if (c === undefined) {
      c = cells.size; cells.set(key, c); casts.push(noCast ? 0 : 1);
      const bits = s.visibility === undefined ? DEFAULT_VISIBILITY : s.visibility >>> 0;
      visibility.push(bits);
      if (bits !== DEFAULT_VISIBILITY) anyVisibility = true;
    }
    chunkOfStatic[i] = c;
  }
  // The statics left: all of them unless some are spawned, then merged as a list of their own and numbered back.
  const kept = spawned.length === 0 ? null : statics.flatMap((_, i) => (chunkOfStatic[i] < 0 ? [] : [i]));
  const own = kept === null ? statics : kept.map(i => statics[i]);
  const back = (j: number): number => (kept === null ? j : kept[j]);
  const result = merge
    ? mergeStatics({ meshes, statics: own, mergeableMaterial, chunkOf: j => chunkOfStatic[back(j)], ...(uses !== null ? { uses } : {}) })
    : { instanced: own.map((_, j) => j), meshes: [], merged: [] };
  const instanced = kept === null ? result.instanced : result.instanced.map(back);
  const merged = kept === null ? result.merged : result.merged.map(m => ({ ...m, sources: m.sources.map(back) }));
  const chunkCasts = new Uint8Array(Math.max(1, cells.size));
  chunkCasts.set(casts);
  const chunkVisibility = anyVisibility ? Uint32Array.from({ length: Math.max(1, cells.size) }, (_, c) => visibility[c] ?? DEFAULT_VISIBILITY) : null;
  return { chunkCount: Math.max(1, cells.size), chunkOfStatic, chunkCasts, chunkVisibility, instanced, merged, mergedMeshes: result.meshes, spawned };
}
