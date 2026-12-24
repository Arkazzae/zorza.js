// Camera views in an editable scene (RFC 22 with views.ts): what a scene edit may do there. A scene build records, from
// its own content, which materials sample each view target (TextureDesc.target) and the visibility bits of the statics
// drawing with them (content-defaults.ts noteViewTargets), and a view list is planned against that. An edit keeps it true:
// it may add statics with visibility bits of their own (their chunks keep the bits: edit-statics.ts) and anything that
// does not reach a target, but it may not add a material that samples a target, add a static that draws with one,
// or release or replace a target. Both appliers run the check when they prepare an edit.

import { fail } from '../core/assert.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import type { MaterialDesc, MeshDesc } from '../scene-contract/content-types.ts';

/** Whether material `m` samples one of `targets` (content indices of view targets) in its base colour or emissive slot. */
function samples(m: MaterialDesc | undefined, targets: ReadonlySet<number>): boolean {
  if (m === undefined) return false;
  return [m.colorTexture, m.emissiveTexture].some((t) => typeof t === 'number' && targets.has(t));
}

/** Refuses, by name, what of `plan` would change which materials sample the scene's view targets or what draws with them. */
export function checkViewTargetEdit(
  plan: EditPlan, targets: ReadonlySet<number>, meshes: readonly (MeshDesc | undefined)[], materials: readonly (MaterialDesc | undefined)[],
): void {
  if (targets.size === 0) return;
  for (const i of [...plan.release.textures, ...plan.replaceTextures.map((r) => r.index)]) {
    if (targets.has(i)) fail(`scene edit: texture ${i} is a view target (TextureDesc.target), which an edit cannot release or replace yet`);
  }
  plan.addMaterials.descs.forEach((m, k) => {
    if (samples(m, targets) || Object.values(m.hookTextures ?? {}).some((t) => targets.has(t))) fail(`scene edit: material ${plan.addMaterials.first + k} (${m.name}) samples a view target, which a material an edit adds cannot yet; add it at createScene`);
  });
  const allMeshes = [...meshes];
  plan.addMeshes.descs.forEach((d, k) => { allMeshes[plan.addMeshes.first + k] = d; });
  plan.addStatics.descs.forEach((s, k) => {
    const subs = allMeshes[s.mesh]?.submeshes ?? [];
    for (let j = 0; j < subs.length; j++) {
      const m = s.materials?.[j] ?? subs[j].material;
      if (samples(materials[m], targets)) {
        fail(`scene edit: static ${plan.addStatics.first + k} draws material ${m}, which samples a view target; an edit cannot place such a static yet, place it at createScene`);
      }
    }
  });
}
