// WebGL 2's statics in chunks (plan milestone 4: cached draw lists for static chunks). WebGL 2 draws every static
// through the dynamic set (gl/scene.ts). Planned as the WebGPU scene plans them (static-plan.ts planStatics: cells of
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

import type { ResolvedContent } from '../content-defaults.ts';
import type { MeshDesc } from '../../scene-contract/content-types.ts';
import type { HookDef } from '../hooks.ts';
import { ALPHA_BLEND, FEATURE_GLASS, FEATURE_IMPOSTOR, type MaterialTables } from '../materials.ts';
import { planStatics, type StaticPlan } from '../static-plan.ts';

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
  const lo = m.aabbMin, hi = m.aabbMax;
  const c = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  at[k * 3] = c[0]; at[k * 3 + 1] = c[1]; at[k * 3 + 2] = c[2];
  return { ...m, aabbMin: [lo[0] - c[0], lo[1] - c[1], lo[2] - c[2]], aabbMax: [hi[0] - c[0], hi[1] - c[1], hi[2] - c[2]] };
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
  const mergeable = (m: number): boolean => tables.alphaOf[m] !== ALPHA_BLEND && (tables.featuresOf[m] & (FEATURE_GLASS | FEATURE_IMPOSTOR)) === 0
    && !(tables.hookOf[m] !== 0 && hooks[tables.hookOf[m]]?.vertex === true);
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
