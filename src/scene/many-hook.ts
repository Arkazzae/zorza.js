// What addMany (src/scene/many.ts) reaches in a scene: an internal hook, not a member of Scene. This file imports
// nothing at run time, so a game that imports addMany does not pull the scene's code into its start.

import type { SceneCore } from '../render/backend.ts';
import type { DynamicSet } from '../render/dynamic-draws.ts';
import type { Attachments } from './attachments.ts';
import type { Groups } from './groups.ts';
import type { ObjectRoot } from './instance.ts';
import type { LightRoot } from './light-object.ts';
import type { Many } from './many.ts';
import type { MeshPicker } from './mesh-picking.ts';
import type { ObjectRoot } from './instance.ts';

/**
 * What saveScene (src/snapshot/) reads of a live scene, in this order: the lights, the scene's core with its instances and
 * attachments, the scene.add objects (null until the first), the groups (null until the first group or tag call), the
 * addMany blocks (the removed ones among them), the material names, and the editor (SceneOptions.editable), or null.
 */
export type SceneInspect = readonly [
  lights: LightRoot,
  scene: { readonly internal: SceneCore; readonly dyn: DynamicSet; readonly att: Attachments },
  objects: ObjectRoot | null,
  groups: Groups | null,
  blocks: readonly Many[],
  materialNames: readonly (string | undefined)[],
  editor: unknown,
];

/** The scene side of a block of instances, made by the scene (src/engine-scene.ts) at its first addMany. */
export interface ManyHost {
  /** The scene's parts for saveScene; throws once it is destroyed. */
  inspect(): SceneInspect;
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
  /**
   * What zorzajs/editing reads of the scene beside its public `internal`: the picker, the blocks of addMany by first
   * slot, and the objects. A tuple, to keep the scene's start small.
   */
  parts(): readonly [MeshPicker | null, readonly Many[], ObjectRoot | null];
}

/** The hook of each scene, set by the scene when it is made. */
export const manyHosts = new WeakMap<object, ManyHost>();
