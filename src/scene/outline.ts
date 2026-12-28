// Selected-object outlines (createOutline, zorzajs/editing): the public types and the call. The rest loads with the first
// call: the selection (outline-selection.ts) and the pass of the scene's backend (render/outline-pass.ts,
// render/gl/outline-pass.ts).

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { GizmoObject } from './gizmo-target.ts';
import { manyHosts } from './instance-transform.ts';
import type { MeshHit } from './mesh-picking.ts';
import type { RectSelection } from './selection-rect.ts';

/** How one outline set looks. */
export interface OutlineStyle {
  /** Linear RGB and opacity, as other engine colours; the default is an amber. @default [1, 0.35, 0.01, 1] */
  readonly color?: ArrayLike<number>;
  /** Width in output pixels outside the object, above 0 and at most 16. @default 2 */
  readonly width?: number;
  /** Opacity, times the colour's, of the outline where another surface hides the object: 0 hides it, 1 draws it as the rest. @default 0.35 */
  readonly occluded?: number;
}

/**
 * What Scene.pick wrote into a MeshHit, which is one. `block` with `blockIndex` is an instance of addMany; `staticIndex`
 * a static placement; `object` an object of add. With `sourceNode` of 0 or more, only that imported instanced copy of
 * the mesh is selected; give `object` alone to select all of it. A hit of nothing selects nothing.
 */
export type OutlinePick = Partial<Pick<MeshHit, 'object' | 'block' | 'blockIndex' | 'staticIndex' | 'sourceNode' | 'sourceInstance'>>;

/**
 * What a set takes: what a gizmo takes (an object, a group with everything under it, `{ block, index }`), what a pick
 * named, or the index of a static in SceneContent.statics, as selectRect lists them.
 */
export type Selectable = GizmoObject | OutlinePick | number;

/** One set of selected things, outlined in one style. */
export interface OutlineSet {
  /** Entries held: a group counts once, and a removed object's entry is dropped at the next frame that draws. */
  readonly count: number;
  /** Adds `what`; false when it is held already or names nothing (a missed pick). */
  add(what: Selectable): boolean;
  /**
   * Adds the objects, members and statics of a rectangle selection; returns how many were not held already. Its
   * `groups` are left out: they name every group above what was touched, and so their other children too. Nothing is
   * added when one entry is refused.
   */
  addAll(picked: Pick<RectSelection, 'objects' | 'members' | 'statics'>): number;
  /** Removes what an earlier add of the same thing put in; false when it was not there. */
  delete(what: Selectable): boolean;
  /** Replaces the whole selection with `what`; false when it names nothing. */
  select(what: Selectable): boolean;
  clear(): void;
  /** Width in output pixels. Live, allocation-free. */
  width: number;
  /** Opacity of hidden parts, 0 to 1. Live, allocation-free. */
  occluded: number;
  /** Linear RGB and opacity. Live, allocation-free. */
  setColor(r: number, g: number, b: number, a?: number): void;
  /** Drops the set and frees its place for another. */
  remove(): void;
}

/** The outline of a scene (createOutline). Where sets overlap, the nearer object's set shows. */
export interface Outline {
  /** A new, empty set. At most eight live at once. */
  createSet(style?: OutlineStyle): OutlineSet;
  /** Deselects everything in every set; the next frame has no extra pass or target. */
  clear(): void;
  /**
   * Compiles the mask pipelines that meshes and materials added by scene edits since createOutline need. A frame never
   * compiles: until this resolves, such an object is left out of the outline and reported once through onError.
   */
  prepare(): Promise<void>;
  /** Releases everything; a later createOutline starts anew. */
  destroy(): void;
}

/** One outline per scene. */
const outlines = new WeakMap<object, Promise<Outline>>();

/**
 * Returns the outline of a scene, made at the first call: it loads the pass of the scene's backend and compiles the
 * pipelines of every mesh and material the scene holds, so no frame compiles. Later calls return the same outline until
 * it is destroyed.
 *
 * @param scene A scene of engine.createScene.
 * @returns The outline, with no set yet.
 * @throws EngineError (the promise rejects) for something that is no scene, or a destroyed one.
 * @example
 * const outline = await createOutline(scene);
 * const chosen = outline.createSet({ color: [0.1, 0.6, 1], width: 3 });
 * if (scene.pick(ray, hit)) chosen.select(hit);
 */
export async function createOutline(scene: object): Promise<Outline> {
  const host = manyHosts.get(scene) ?? fail('createOutline: expected a scene of createScene');
  if ((scene as Scene).destroyed) fail('createOutline: the scene is destroyed');
  let made = outlines.get(scene);
  if (made === undefined) {
    outlines.set(scene, made = import('./outline-selection.ts').then((m) => m.openOutline(scene as Scene, host, () => outlines.delete(scene))));
    made.catch(() => outlines.delete(scene));
  }
  return made;
}
