// Construction state kept only by an editable WebGPU scene.

import { createArenaPool } from './arena-pages.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import type { ResolvedContent } from './content-defaults.ts';
import type { FogSpace } from './fog.ts';
import type { HookDef } from './hook-core.ts';
import { editHooksOf } from './hook-streams.ts';
import type { InstanceFieldLayout } from './instance-fields.ts';
import { ALPHA_BLEND, FEATURE_IMPOSTOR, type MaterialSet, optional } from './materials.ts';
import { LAYOUT_SKINNED, type MeshArena } from './meshes.ts';
import type { SceneEdits } from './renderer.ts';
import { staticChunksOfBuild } from './static-edits.ts';
import type { StaticPlan } from './static-merge.ts';
import { strideOf } from './vertex-layout.ts';

/** SceneEdits.groupUsers and groupKeys of a material set built for `n` materials. */
function groupState(set: MaterialSet, n: number): Pick<SceneEdits, 'groupUsers' | 'groupKeys'> {
  const groupUsers = new Array<number>(set.bindGroups.length).fill(0), groupKeys: string[] = [];
  for (let i = 0; i < n; i++) groupUsers[set.bindGroupOf[i]]++;
  for (const [key, g] of set.keys ?? []) groupKeys[g] = key;
  return { groupUsers, groupKeys };
}

interface EditBuild {
  readonly content: ResolvedContent;
  readonly materials: MaterialSet<GPUBuffer, GPUBindGroup>;
  readonly arena: MeshArena<GPUBuffer>;
  readonly twins: Uint8Array;
  readonly fogSpace: FogSpace | null;
  readonly glassFallback: boolean;
  readonly hookMap: ReadonlyMap<string, HookDef>;
  readonly fieldLayout: InstanceFieldLayout | null;
  readonly plan: StaticPlan;
  /** The scene's dynamic set, as the build left it: the statics of `plan.spawned` in slot order, and nothing else. */
  readonly dynamic: DynamicSet;
  readonly chunkSize: number;
  readonly noCast: ((material: number) => boolean) | null;
  readonly merge: boolean;
  readonly world: SceneEdits['statics']['world'];
}

export function initSceneEdits({
  content, materials, arena, dynamic, twins, fogSpace, glassFallback, hookMap, fieldLayout, plan, chunkSize, noCast, merge, world,
}: EditBuild): SceneEdits {
  const handles = new Map<number, number>();
  for (let slot = 1, k = 0; slot < dynamic.count && k < plan.spawned.length; slot++) {
    if (dynamic.staticSlot[slot] === 1) handles.set(plan.spawned[k++], dynamic.handles[slot]);
  }
  const core = {
    meshArena: content.meshes.map((_, i) => i), meshNames: new Map<string, number>(), materialSlot: content.materials.map((_, i) => i),
    editHooks: editHooksOf(hookMap, fogSpace, glassFallback, fieldLayout),
  };
  // By renderer slot, as an edit writes it.
  const descs = [...content.materials];
  return {
    ...core, core,
    meshes: [...content.meshes], materials: descs, textures: [...content.textures], twins, fogSpace, glassFallback,
    needsSecondary: content.meshes.some(m => m.secondaryUv !== undefined), hooks: hookMap,
    // Page 0 of each pool is the build's buffer, all of it in use.
    vertexPools: [0, 1].map(l => createArenaPool(arena.vertexBuffers[l]?.size ?? 0, strideOf(l === LAYOUT_SKINNED ? 'skinned' : 'static'))),
    indexPools: [0, 1].map(f => createArenaPool(arena.indexBuffers[f]?.size ?? 0, 4)),
    vertexPages: [], indexPages: [], meshRanges: [], arenaFree: { meshes: [], rows: [] },
    freeMaterialSlots: [],
    ...groupState(materials, content.materials.length), groupPlainKeys: [], freeGroups: [],
    statics: {
      chunks: staticChunksOfBuild(content.meshes, content.statics, plan, chunkSize, noCast), handles, chunkSize, merge,
      // As the build's (an impostor's quad turns to the camera about its instance: never merged).
      mergeable: (set, m, added) => set.alphaOf[m] !== ALPHA_BLEND && (set.featuresOf[m] & FEATURE_IMPOSTOR) === 0
        && !(set.hookOf !== undefined && set.hookOf[m] !== 0 && world.forward.hooks.list[set.hookOf[m]]!.vertex) && !optional.m?.ownSpace?.(added?.get(m) ?? descs[m]!),
      noCast: (set, m) => (set.noCastOf?.[m] ?? 0) !== 0,
      world,
      chunkObjects: [], chunkResources: [], chunkMerged: [],
    },
  };
}
