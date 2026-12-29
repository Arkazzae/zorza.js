// WebGL 2's statics in chunks. WebGL 2 draws every static
// through the dynamic set (gl/scene.ts). Planned as the WebGPU scene plans them (static-merge.ts planStatics: cells of
// the chunk size, the statics a mesh is placed by once merged per chunk and material, the rest instanced), each
// merged mesh becomes one instance of the dynamic set: one draw and one cull test for a chunk's geometry of a
// material, where every static was one of each. The per-frame cull tests a sphere centred on the instance origin
// (dynamic-draws.ts), so a merged mesh, in world space as the merge baked it, is moved to be centred on its box's
// centre and spawned there: at the identity pose its sphere would hold the world origin and never leave the view.
// Positions are stored relative to the mesh's box (vertex-layout.ts), so the move is the box's, not the vertices'. The instanced statics stay one instance each. A mesh
// every placement of which was merged is not uploaded (SceneOptions.keepMergedSources keeps it), as on WebGPU.
//
// An editable scene keeps a static an instance of its own: the WebGL 2 applier (edit-gl.ts) adds and removes statics
// as instances, and does not plan chunks again.

import * as aabb from '../../core/math/aabb.ts';
import * as mat34 from '../../core/math/mat34.ts';
import { markDirty, setDynamicLightmap, slotDisplacement, spawnDynamic, type DynamicSet } from '../dynamic-draws.ts';
import { TRANSFORM_FLOATS, writeTransform } from '../instance-layout.ts';
import type { MeshArena } from '../meshes.ts';
import type { ResolvedContent } from '../content-defaults.ts';
import type { MeshDesc } from '../../scene-contract/content-types.ts';
import type { HookDef } from '../hooks.ts';
import { FEATURE_GLASS, type MaterialSet, type MaterialTables } from '../materials.ts';
import { materialMerges, planStatics, type MergedStatic, type StaticPlan } from '../static-merge.ts';
import { culled, positionGrid } from '../vertex-layout.ts';

/** How a WebGL 2 scene places its statics. */
export interface GlStaticPlan {
  /** The plan, or null: every static an instance of its own (merging off, or an editable scene). */
  readonly plan: StaticPlan | null;
  /** The meshes the arena holds: the content's, then the merged ones (arena index content.meshes.length + k). */
  readonly meshes: readonly MeshDesc[];
  /** Per arena mesh, 1 for one not uploaded (merged everywhere), or undefined when every one is. */
  readonly skip: Uint8Array | undefined;
  /** The stretch twins by arena mesh (the merged ones have none). */
  readonly twins: Uint8Array;
  /** Where each merged mesh is spawned, 3 floats a mesh (its box's centre in the world); empty without a plan. */
  readonly mergedAt: Float64Array;
}

/** A merged mesh centred on its box: the box moved by −centre (the vertex bytes are relative to it), and the centre. */
function centred(m: MeshDesc, at: Float64Array, k: number): MeshDesc {
  // The centre of the box it is culled by, which lies on half the grid of a mesh with a position step.
  const { aabbMin: lo, aabbMax: hi } = culled(m);
  const c = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  at[k * 3] = c[0]; at[k * 3 + 1] = c[1]; at[k * 3 + 2] = c[2];
  const move = (v: ArrayLike<number>): number[] => [v[0] - c[0], v[1] - c[1], v[2] - c[2]];
  return { ...m, aabbMin: move(m.aabbMin), aabbMax: move(m.aabbMax), ...positionGrid?.movedBounds(m, move) };
}

/** WebGL 2's statics, planned (merged per chunk and material when `merge`). */
export function planGlStatics(
  content: ResolvedContent, tables: Pick<MaterialTables, 'alphaOf' | 'featuresOf' | 'hookOf' | 'noCastOf'>, hooks: readonly (HookDef | null)[],
  chunkSize: number, merge: boolean, keepMergedSources: boolean, twins: Uint8Array,
): GlStaticPlan {
  if (!merge || content.statics.length === 0) return { plan: null, meshes: content.meshes, skip: undefined, twins, mergedAt: new Float64Array(0) };
  // A vertex hook works in the mesh's own space, so its statics are instanced, never merged; a blended material is
  // drawn far to near per instance. As renderer.ts plans them. Glass is never merged either: drawn as glass it reads the
  // frame's targets, and WebGPU spawns such statics into the dynamic set (staticReadsTargets), their meshes uploaded
  // for a later spawn; drawn as the fallback it is blended. An impostor's quad turns to the camera about its instance.
  // `hooks` is empty for a scene without any, whose meshes with attributes stay instanced.
  const mergeable = (m: number, attributes?: MeshDesc['attributes']): boolean => (hooks.length > 0 || !attributes?.length) && (tables.featuresOf[m] & FEATURE_GLASS) === 0
    && materialMerges(tables.alphaOf[m], tables.hookOf[m] !== 0 && hooks[tables.hookOf[m]]?.vertex === true, tables.featuresOf[m], content.materials[m]);
  const noCast = tables.noCastOf.includes(1) ? (m: number): boolean => tables.noCastOf[m] !== 0 : null;
  const plan = planStatics(content.meshes, content.statics, chunkSize, true, mergeable, null, noCast);
  const mergedAt = new Float64Array(plan.mergedMeshes.length * 3);
  const meshes = [...content.meshes, ...plan.mergedMeshes.map((m, k) => centred(m, mergedAt, k))];
  const padded = new Uint8Array(meshes.length);
  padded.set(twins.subarray(0, Math.min(twins.length, content.meshes.length)));
  let skip: Uint8Array | undefined;
  if (!keepMergedSources && plan.merged.length > 0) {
    // Meshes whose every placement was merged need no copy of their own.
    const used = new Uint8Array(content.meshes.length), merged = new Uint8Array(content.meshes.length);
    for (const si of plan.instanced) used[content.statics[si].mesh] = 1;
    for (const m of plan.merged) for (const si of m.sources) merged[content.statics[si].mesh] = 1;
    skip = new Uint8Array(meshes.length);
    for (let i = 0; i < content.meshes.length; i++) if (merged[i] === 1 && used[i] === 0) skip[i] = 1;
  }
  return { plan, meshes, skip, twins: padded, mergedAt };
}

/**
 * The box of GL's static slots. Slot zero is reserved and edits can interleave statics with game spawns.
 * As in static-world.ts, expand the local mesh box before applying the instance transform.
 */
export function fitGlStaticBounds(out: Float32Array, dyn: DynamicSet, arena: MeshArena<unknown>, materials: MaterialSet): void {
  aabb.empty(out);
  const tr = dyn.transforms, ratios = dyn.st !== null ? dyn.st.ratios : null, a = arena.aabbs;
  const local = aabb.create(), world = aabb.create(), m34 = mat34.create();
  for (let h = 1; h < dyn.count; h++) {
    if (!dyn.staticSlot[h]) continue;
    const to = h * TRANSFORM_FLOATS, ro = h * 4;
    const u = tr[to + 3];
    if (ratios === null || (ratios[ro] === 1 && ratios[ro + 1] === 1 && ratios[ro + 2] === 1)) {
      mat34.writeTRS(m34, 0, tr[to], tr[to + 1], tr[to + 2], tr[to + 4], tr[to + 5], tr[to + 6], tr[to + 7], u);
    } else {
      mat34.writeTRS3(m34, 0, tr[to], tr[to + 1], tr[to + 2], tr[to + 4], tr[to + 5], tr[to + 6], tr[to + 7], u * ratios[ro], u * ratios[ro + 1], u * ratios[ro + 2]);
    }
    const mo = dyn.mesh[h] * 6;
    const pad = slotDisplacement(dyn, materials, h);
    aabb.set(local, a[mo] - pad, a[mo + 1] - pad, a[mo + 2] - pad, a[mo + 3] + pad, a[mo + 4] + pad, a[mo + 5] + pad);
    // gl/static-centre.ts.
    dyn.centred?.recentre(local, h);
    aabb.transformMat34(world, local, m34);
    aabb.union(out, out, world);
  }
}

/**
 * Spawns one instance of each merged static mesh (static-merge.ts MergedStatic; arena mesh `meshBase + m.mesh`), as a
 * renderer that draws statics through the dynamic set does with a chunk's merged geometry: unrotated and unscaled at
 * `at[3 m.mesh ..]` (the merge baked the placements in; the mesh is centred there, since the per-frame cull's sphere is
 * centred on the instance origin), with the group's material, tint and light mask, casting when its chunk casts
 * (`chunkCasts`), with its chunk's visibility bits (`chunkVisibility`, null when every static has the default), and its
 * lightmap atlas at the identity placement (uv1 already holds the atlas coordinates). Marked as the renderer's
 * (staticSlot). Returns the slots.
 */
export function spawnMergedStatics(
  set: DynamicSet, arena: MeshArena, materials: MaterialSet, merged: readonly MergedStatic[], meshBase: number, chunkCasts: ArrayLike<number>,
  chunkVisibility: ArrayLike<number> | null, at: ArrayLike<number>,
): number[] {
  const slots: number[] = [];
  for (const m of merged) {
    // The merged mesh's one submesh has the group's material as its own.
    const slot = spawnDynamic(set, arena, materials, meshBase + m.mesh, {
      tint: m.tint, lightMask: m.lightMask, castShadows: chunkCasts[m.chunk] !== 0, visibility: chunkVisibility?.[m.chunk],
    });
    set.staticSlot[slot] = 1;
    set.statics++;
    slots.push(slot);
    const o = m.mesh * 3;
    writeTransform(set.transforms, slot, at[o], at[o + 1], at[o + 2], 0, 0, 0, 1, 1);
    markDirty(set, slot);
    if (m.atlas >= 0) setDynamicLightmap(set, slot, m.atlas, 1, 1, 0, 0);
  }
  return slots;
}
