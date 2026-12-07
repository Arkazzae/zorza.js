// The game's references to meshes and materials, counted over the dynamic set for scene edits (edits.ts
// CountLiveReferences): each slot with a live handle holds its mesh, and each of its items holds the material in its
// record (which is how a material override is seen). Slots the engine spawned for statics (DynamicSet.staticSlot) are
// left out: the edit ledger counts statics from the content. Run when an edit is planned and just before it publishes.

import type { DynamicSet } from '../render/dynamic-draws.ts';
import { INSTANCE_FLOATS, I_MATERIAL } from '../render/instance-layout.ts';

/** What the count reads of a dynamic set. */
export type ReferenceSource = Pick<DynamicSet, 'count' | 'handles' | 'mesh' | 'firstItem' | 'itemCount' | 'itemNext' | 'recordsU32'>;

/**
 * Adds the dynamic instances per mesh and their items per material to `meshes` and `materials`, skipping the slots
 * `staticSlot` marks (null: none). Indices past an array's end are not counted.
 */
export function countDynamicReferences(set: ReferenceSource, staticSlot: ArrayLike<number> | null, meshes: Uint32Array, materials: Uint32Array): void {
  // Slot 0 is the null slot.
  for (let slot = 1; slot < set.count; slot++) {
    if (set.handles[slot] === 0 || (staticSlot !== null && staticSlot[slot] !== 0)) continue;
    const mesh = set.mesh[slot];
    if (mesh >= 0 && mesh < meshes.length) meshes[mesh]++;
    let it = set.firstItem[slot];
    for (let k = set.itemCount[slot]; k > 0; k--, it = set.itemNext[it]) {
      const material = set.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL];
      if (material < materials.length) materials[material]++;
    }
  }
}
