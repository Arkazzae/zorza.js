// What a recorded draw draws, read from the scene's own tables (SceneCore) at the moment the draw is encoded: the
// dynamic draw list and order then describe exactly the view being drawn. Nothing is written.
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, DRAW_FIELDS } from '../render/draw-list.ts';
import { INSTANCE_FLOATS, I_MATERIAL } from '../render/instance-layout.ts';
import type { SceneCore } from '../render/backend.ts';
import type { FrameObject } from './frame-record.ts';

/** Slots listed per draw. */
const SLOTS = 64;

/** The mesh and submesh of geometry row `geo`. */
export function meshOf(scene: SceneCore, geo: number): { mesh: string | null; submesh: number } {
  const g = scene.arena.geometry, mesh = g.mesh[geo];
  let name: string | null = null;
  for (const [n, i] of scene.arena.names) if (i === mesh) { name = n; break; }
  return { mesh: name, submesh: geo - scene.arena.firstGeometry[mesh] };
}

/** The geometry row drawn by these arguments from the arena's buffers, or -1. */
export function geometryAt(scene: SceneCore, layout: number, indexFormat: number, firstIndex: number, baseVertex: number, vertexSlot = layout, indexSlot = indexFormat): number {
  const g = scene.arena.geometry;
  for (let i = 0; i < g.count; i++) {
    if (g.firstIndex[i] === firstIndex && g.baseVertex[i] === baseVertex && g.layout[i] === layout && g.indexFormat[i] === indexFormat && g.vertexSlot[i] === vertexSlot && g.indexSlot[i] === indexSlot) return i;
  }
  return -1;
}

/** The entry of the camera's dynamic draw list with this instance range, or -1. Ranges of one list do not overlap. */
export function dynamicEntry(scene: SceneCore, firstInstance: number, instanceCount: number): number {
  const list = scene.dynamic.list, d = list.data;
  for (let i = 0; i < list.count; i++) {
    const o = i * DRAW_FIELDS;
    if (d[o + D_FIRST_INSTANCE] === firstInstance && d[o + D_INSTANCE_COUNT] === instanceCount) return i;
  }
  return -1;
}

/** The geometry and material group of an entry of the scene's dynamic draw list. */
export function dynamicEntryState(scene: SceneCore, entry: number): { geometry: number; group: number } {
  const d = scene.dynamic.list.data, o = entry * DRAW_FIELDS;
  return { geometry: d[o + D_GEOMETRY], group: d[o + D_BIND_GROUP] };
}

/** Names of the materials that draw with material bind group `group`. */
export function groupMaterials(scene: SceneCore, group: number): string[] {
  const { bindGroupOf, names } = scene.materials;
  const out: string[] = [];
  for (let m = 0; m < bindGroupOf.length; m++) if (bindGroupOf[m] === group) out.push(names[m]);
  return out;
}

/** The instances [first, first + count) of the camera's dynamic draw order: their slots, materials and kind. */
export function instancesAt(scene: SceneCore, first: number, count: number): Pick<FrameObject, 'slots' | 'materials' | 'static'> {
  const dyn = scene.dynamic;
  const slots: number[] = [], materials = new Set<string>();
  let statics = 0;
  for (let i = first; i < first + count; i++) {
    const item = dyn.drawOrder[i], slot = dyn.itemInstance[item];
    if (slots.length < SLOTS) slots.push(slot);
    statics += dyn.staticSlot[slot];
    const material = scene.materials.names[dyn.recordsU32[item * INSTANCE_FLOATS + I_MATERIAL]];
    if (material !== undefined) materials.add(material);
  }
  return { slots, materials: [...materials], static: statics === count ? true : statics === 0 ? false : null };
}

/** The words a material and a geometry give a pipeline (the scene's per-view bits show in the pipeline's label). */
export function wordsOf(scene: SceneCore, material: number, geo: number): readonly [number, number] {
  return [scene.materials.featuresOf[material] | scene.arena.geometry.features[geo], scene.materials.features2Of[material]];
}
