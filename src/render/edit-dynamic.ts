// What only a scene edit (RFC 22) does to the dynamic set (dynamic-draws.ts), on either backend: it writes again what
// the instances hold of a replaced mesh, and forgets what the set keeps of released materials and meshes.

import { markCold, markDirty, S_NEXT, S_STATE, SLOT_INFO, slotDisplacement, UV_FLOATS, type DynamicSet } from './dynamic-draws.ts';
import { foldUv, I_LIGHTMAP, I_MATERIAL, I_POS_OFFSET, I_POS_SCALE, INSTANCE_FLOATS, writeInstanceFloats } from './instance-layout.ts';
import type { MaterialSet } from './materials.ts';
import { MESH_FLOATS, type MeshArena } from './meshes.ts';

/**
 * Lets no released slot keep its items for a later spawn (itemsMatch compares an item's geometry row and material
 * word): a scene edit released materials, and a later one may give a released material's slot (SceneCore.materialSlot)
 * to another, whose keys, variant and blend state the items would not hold. Each such slot's next spawn writes its
 * items afresh, as one of another kind does. One pass over the free queues and the removals still waiting for the
 * frame's flush: the instances removed with the release, and the statics the edit itself took away (WebGL 2), join a
 * queue only then, and releaseDynamic keeps the mark.
 */
export function forgetReleasedItems(set: DynamicSet): void {
  const info = set.slotInfo;
  // An epoch of −1, which no count of rebuilds equals; bit 0 is kept.
  for (let b = 0; b < set.sigCount; b++) {
    for (let slot = set.sigHead[b]; slot >= 0; slot = info[slot * SLOT_INFO + S_NEXT]) info[slot * SLOT_INFO + S_STATE] |= -2;
  }
  for (let k = 0; k < set.pendingCount; k++) info[set.pending[k] * SLOT_INFO + S_STATE] |= -2;
}

/**
 * A byte for each of `meshes` arena meshes, 1 where `replaced` names it, or null when it names none: made while an edit
 * is prepared, for the one walk of the instances at its publish point (refreshMeshRecords).
 */
export function markReplaced(replaced: readonly { readonly arena: number }[], meshes: number): Uint8Array | null {
  if (replaced.length === 0) return null;
  const marks = new Uint8Array(meshes);
  for (const r of replaced) marks[r.arena] = 1;
  return marks;
}

/**
 * Writes again what every live instance of a marked arena mesh holds of the mesh (its dequantisation and uv0 range from
 * MeshArena.meshInfo, which writeItem folds the material's placement and the instance's UV transform into), after a
 * scene edit replaced the meshes' vertices and ranges in their rows. Everything else the instances hold stays: rows,
 * keys, material, tint, user values, UV transform. Queues their records for upload. One pass over the slots, however
 * many meshes are marked.
 */
export function refreshMeshRecords(set: DynamicSet, arena: MeshArena, materials: MaterialSet, marks: Uint8Array): void {
  const f = set.records, u32 = set.recordsU32, uvx = set.uvx;
  for (let slot = 1; slot < set.count; slot++) {
    const mesh = set.mesh[slot];
    // A mesh past the marks is one the edit added: it has no instance yet, and reads as unmarked.
    if (!marks[mesh] || set.handles[slot] === 0) continue;
    set.cullRadius[slot] = arena.cullRadius[mesh] + slotDisplacement(set, materials, slot);
    let it = set.firstItem[slot];
    for (let s = 0, n = set.itemCount[slot]; s < n; s++, it = set.itemNext[it]) {
      const o = it * INSTANCE_FLOATS, material = u32[o + I_MATERIAL], w = u32[o + I_POS_SCALE + 3];
      const lm = o + I_LIGHTMAP;
      writeInstanceFloats(f, o, arena.meshInfo, mesh * MESH_FLOATS, f[lm], f[lm + 1], f[lm + 2], f[lm + 3], set.tint, slot * 4);
      u32[o + I_POS_SCALE + 3] = w;
      if (set.fields !== null) f[o + I_POS_OFFSET + 3] = set.fields.layout.tag;
      if (materials.uvFold[material] !== 0) foldUv(f, o, materials.uv, material * 4);
      if (uvx !== null && uvx.on[slot] !== 0) foldUv(f, o, uvx.values, slot * UV_FLOATS);
      markCold(set, it);
    }
    markDirty(set, slot);
  }
}

/**
 * Forgets the bucket the set keeps for arena mesh `mesh` (meshBucket, which lets a spawn skip its checks): a scene edit
 * gave the index of a released mesh to another, whose submeshes, materials and kind are its own.
 */
export function forgetMesh(set: DynamicSet, mesh: number): void {
  if (mesh < set.meshBucket.length) set.meshBucket[mesh] = -1;
  // The mesh that takes this place has no morph targets (an edit refuses one that has).
  if (set.morph !== null && mesh < set.morph.meshes.targets.length) set.morph.meshes.targets[mesh] = 0;
}
