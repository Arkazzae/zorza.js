// Checks of sort class 3 and the engine's glass in a prepared dynamic set (ARCHITECTURE §20, piece G1), shared by the
// tests that put glass into their fields. What a draw is, is told from its items' records (the material word), not
// from their keys, so a wrong key is caught here as well as a wrong bound.

import assert from 'node:assert/strict';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../../src/render/draw-list.ts';
import { INSTANCE_FLOATS, I_MATERIAL } from '../../src/render/instance-layout.ts';
import { ALPHA_BLEND, FEATURE_GLASS, type MaterialSet } from '../../src/render/materials.ts';
import { GLASS_KEY, NO_CAST_KEY } from '../../src/render/sort.ts';

/** Whether item `it` of `set` holds a glass material (its record's material word has FEATURE_GLASS). */
export function itemIsGlass(set: DynamicSet, materials: MaterialSet, it: number): boolean {
  return (materials.featuresOf[set.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL]] & FEATURE_GLASS) !== 0;
}

/**
 * After a prepare: the segment bounds count the keys below class 3 and below the glass; draws [0, glassStart) hold no
 * glass and no blended item, [glassStart, opaqueEnd) only opaque or mask glass, [opaqueEnd, count) only blended items
 * (blended glass among them); every item of a draw has the draw's variant, bind group and geometry (a segment is drawn
 * with one item's state). Returns the number of glass draws.
 */
export function checkGlass(set: DynamicSet, materials: MaterialSet, label = ''): number {
  let casters = 0, solids = 0;
  for (let s = 0; s < set.segCount; s++) {
    if (set.segKey[s] < NO_CAST_KEY) casters++;
    if (set.segKey[s] < GLASS_KEY) solids++;
  }
  assert.equal(set.casterSegs, casters, `${label}: segments of casters`);
  assert.equal(set.glassSeg, solids, `${label}: first glass segment`);
  assert.ok(set.glassStart >= 0 && set.glassStart <= set.opaqueEnd && set.opaqueEnd <= set.list.count, `${label}: draw bounds`);
  const d = set.list.data, u32 = set.recordsU32;
  for (let i = 0; i < set.list.count; i++) {
    const o = i * DRAW_FIELDS, first = d[o + D_FIRST_INSTANCE], n = d[o + D_INSTANCE_COUNT];
    const part = i < set.glassStart ? 'solid' : i < set.opaqueEnd ? 'glass' : 'blend';
    for (let k = 0; k < n; k++) {
      const it = set.drawOrder[first + k], m = u32[it * INSTANCE_FLOATS + I_MATERIAL];
      const blend = materials.alphaOf[m] === ALPHA_BLEND, glass = (materials.featuresOf[m] & FEATURE_GLASS) !== 0;
      assert.equal(part, blend ? 'blend' : glass ? 'glass' : 'solid', `${label}: draw ${i} (${part}) holds material ${m}`);
      assert.equal(set.itemVariant[it], d[o + D_PIPELINE], `${label}: draw ${i}: an item of another variant`);
      assert.equal(set.itemBindGroup[it], d[o + D_BIND_GROUP], `${label}: draw ${i}: an item of another bind group`);
      assert.equal(set.itemGeometry[it], d[o + D_GEOMETRY], `${label}: draw ${i}: an item of another geometry`);
    }
  }
  return set.opaqueEnd - set.glassStart;
}
