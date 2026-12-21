// What addMany (src/scene/many.ts) reaches in a scene: an internal hook, not a member of Scene. This file imports
// nothing at run time, so a game that imports addMany does not pull the scene's code into its start.

import type { DynamicSet } from '../render/dynamic-draws.ts';
import type { Many } from './many.ts';
import type { MeshPicker } from './mesh-picking.ts';
import type { ObjectRoot } from './instance.ts';

/** The scene side of a block of instances, made by the scene (src/engine-scene.ts) at its first addMany. */
export interface ManyHost {
  /** The scene's instances; null once it is destroyed. */
  dyn(): DynamicSet | null;
  /** Reserves `count` new slots in a row for mesh `mesh` (a name or an index), every one visible; returns the first. */
  reserve(mesh: number | string, count: number): number;
  /** Notes the block made of the slots last reserved, so a pick can name it. */
  own(block: Many): void;
  /** Marks slots [first, first + count) moved. */
  moved(first: number, count: number): void;
  /** Shows or hides slot `slot`. */
  show(slot: number, visible: boolean): void;
  /** Removes the instance of `handle` (its slot is freed at the next frame). */
  remove(handle: number): void;
  /** What zorzajs/editing reads of the scene; throws once it is destroyed. */
  editing(): EditingSource;
}

/** The parts of a scene a rectangle selection walks. */
export interface EditingSource {
  /** Scene.internal. */
  readonly internal: { readonly dynamic: DynamicSet; readonly arena: { readonly aabbs: Float32Array }; readonly joints: Float32Array };
  readonly picker: MeshPicker | null;
  /** The blocks of addMany, by first slot. */
  readonly blocks: readonly Many[];
  readonly objects: ObjectRoot | null;
}

/** The hook of each scene, set by the scene when it is made. */
export const manyHosts = new WeakMap<object, ManyHost>();
