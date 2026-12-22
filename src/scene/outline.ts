// Selected-object outlines (createOutline, zorzajs/editing). The first call loads the pass of the scene's backend
// (render/outline-pass.ts, render/gl/outline-pass.ts). This module keeps what is selected: up to eight sets, each with a
// colour, a width and an opacity for the parts another surface hides. A selection takes what picking, a rectangle
// selection and the gizmo name, and it is read every frame, so a group's later children and a hidden or removed object
// follow without a call.

import { fail } from '../core/assert.ts';
import type { SceneCore } from '../render/backend.ts';
import type { DynamicSet } from '../render/dynamic-draws.ts';
import type { GlBackend } from '../render/gl/renderer.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import {
  MAX_OUTLINE_SETS, MAX_OUTLINE_WIDTH, SOURCE_LIVE, SOURCE_STATIC, STYLE_FLOATS, STYLE_WIDTH, type OutlineModel, type OutlinePass, type SlotSink,
} from '../render/outline-draws.ts';
import type { Renderer, RenderScene } from '../render/renderer.ts';
import { resolveContent } from '../render/content-defaults.ts';
import type { Scene } from '../engine.ts';
import type { GizmoMember, GizmoObject } from './gizmo-target.ts';
import type { SceneNode } from './groups.ts';
import type { Instance } from './instance.ts';
import { manyHosts, type ManyHost } from './many-hook.ts';
import type { Many } from './many.ts';
import type { MeshHit, MeshPicker } from './mesh-picking.ts';
import type { RectSelection } from './selection-rect.ts';

/** How one outline set looks. */
export interface OutlineStyle {
  /** Linear RGB and opacity, as other engine colours; default an amber (1, 0.35, 0.01, 1). */
  readonly color?: ArrayLike<number>;
  /** Width in output pixels outside the object, above 0 and at most 16 (default 2). */
  readonly width?: number;
  /** Opacity, times the colour's, of the outline where another surface hides the object: 0 hides it, 1 draws it as the rest (default 0.35). */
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

const WHOLE = -1;
const K_OBJECT = 0, K_NODE = 1, K_BLOCK = 2, K_STATIC = 3;

interface Entry {
  readonly kind: number;
  readonly ref: object | null;
  /** The instance in a block, or the static's index. */
  readonly index: number;
  readonly node: number;
  readonly instance: number;
}

/** What the selection reads of its scene. */
interface OutlineHost {
  /** The scene's instances, or a throw once it was destroyed. */
  dyn(): DynamicSet;
  /** The copy of the meshes that say `pick: true`: their statics, and their imported copies' index ranges. */
  readonly picker: MeshPicker | null;
  readonly internal: SceneCore;
}

function parts(object: object): readonly Instance[] | undefined {
  return (object as { readonly _parts?: readonly Instance[] })._parts;
}

function srgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

class SetImpl implements OutlineSet {
  readonly entries: Entry[] = [];
  private readonly model: Model;
  readonly slot: number;
  private widthValue = 2;
  private occludedValue = 0.35;
  private removed = false;

  constructor(model: Model, slot: number, style: OutlineStyle) {
    this.model = model;
    this.slot = slot;
    const c = style.color ?? [1, 0.35, 0.01, 1];
    if (c.length < 3) fail('outline.createSet: color takes linear r, g, b and an optional opacity');
    this.setColor(c[0], c[1], c[2], c.length > 3 ? c[3] : 1);
    this.width = style.width ?? 2;
    this.occluded = style.occluded ?? 0.35;
  }

  private live(): void {
    if (this.removed) fail('outline set: it was removed');
    this.model.host.dyn();
  }

  get count(): number { return this.entries.length; }

  get width(): number { return this.widthValue; }
  set width(value: number) {
    this.live();
    if (!(value > 0 && value <= MAX_OUTLINE_WIDTH)) fail(`outline width ${value}: expected above 0 and at most ${MAX_OUTLINE_WIDTH} output pixels`);
    this.widthValue = value;
    this.model.style[STYLE_WIDTH + this.slot * 4] = value;
  }

  get occluded(): number { return this.occludedValue; }
  set occluded(value: number) {
    this.live();
    if (!(value >= 0 && value <= 1)) fail(`outline occluded ${value}: expected an opacity from 0 to 1`);
    this.occludedValue = value;
    this.model.style[STYLE_WIDTH + this.slot * 4 + 1] = value;
  }

  setColor(r: number, g: number, b: number, a = 1): void {
    this.live();
    if (!(r >= 0 && g >= 0 && b >= 0 && a >= 0 && a <= 1 && r + g + b < Infinity)) fail('outline colour: expected linear r, g, b of 0 or more and an opacity from 0 to 1');
    const s = this.model.style, o = this.slot * 4;
    s[o] = srgb(Math.min(1, r)); s[o + 1] = srgb(Math.min(1, g)); s[o + 2] = srgb(Math.min(1, b)); s[o + 3] = a;
  }

  add(what: Selectable): boolean {
    this.live();
    const e = this.model.entry(what);
    if (e === null || this.find(e) >= 0) return false;
    this.entries.push(e);
    this.model.changed();
    return true;
  }

  addAll(picked: Pick<RectSelection, 'objects' | 'members' | 'statics'>): number {
    this.live();
    // Every entry first, so that a refused one leaves the set as it was.
    const entries: Entry[] = [];
    for (const list of [picked.objects, picked.members, picked.statics]) for (const what of list) entries.push(this.model.entry(what)!);
    let added = 0;
    for (const e of entries) {
      if (this.find(e) >= 0) continue;
      this.entries.push(e);
      added++;
    }
    if (added > 0) this.model.changed();
    return added;
  }

  delete(what: Selectable): boolean {
    this.live();
    const e = this.model.entry(what, false);
    const at = e === null ? -1 : this.find(e);
    if (at < 0) return false;
    this.entries.splice(at, 1);
    this.model.changed();
    return true;
  }

  select(what: Selectable): boolean {
    this.live();
    const e = this.model.entry(what);
    this.entries.length = 0;
    if (e !== null) this.entries.push(e);
    this.model.changed();
    return e !== null;
  }

  clear(): void {
    this.live();
    this.entries.length = 0;
    this.model.changed();
  }

  remove(): void {
    if (this.removed) return;
    this.clear();
    this.drop();
  }

  /** As remove, without a live scene: the outline is destroyed. */
  drop(): void {
    this.entries.length = 0;
    this.removed = true;
    this.model.sets[this.slot] = null;
  }

  private find(e: Entry): number {
    return this.entries.findIndex((o) => o.kind === e.kind && o.ref === e.ref && o.index === e.index && o.node === e.node && o.instance === e.instance);
  }
}

class Model implements OutlineModel {
  readonly style = new Float32Array(STYLE_FLOATS);
  readonly sets: (SetImpl | null)[] = new Array<SetImpl | null>(MAX_OUTLINE_SETS).fill(null);
  readonly host: OutlineHost;
  /** The backend's pass, once made. */
  pass: OutlinePass | null = null;
  staticsVersion = 0;
  private statics = '';

  constructor(host: OutlineHost) {
    this.host = host;
  }

  get setCount(): number { return MAX_OUTLINE_SETS; }

  get active(): boolean {
    for (let i = 0; i < MAX_OUTLINE_SETS; i++) if (this.sets[i] !== null && this.sets[i]!.entries.length > 0) return true;
    return false;
  }

  get needsDepth(): boolean {
    for (let i = 0; i < MAX_OUTLINE_SETS; i++) if (this.sets[i] !== null && this.sets[i]!.entries.length > 0 && this.sets[i]!.occluded !== 1) return true;
    return false;
  }

  /** The entries changed: the statics' set is remade if theirs did, and the pass goes on or off the scene. */
  changed(): void {
    const statics = this.selectedStatics().join();
    if (statics !== this.statics) {
      this.statics = statics;
      this.staticsVersion++;
    }
    this.pass!.sync();
  }

  selectedStatics(): readonly number[] {
    const all = new Set<number>();
    for (const set of this.sets) for (const e of set?.entries ?? []) if (e.kind === K_STATIC) all.add(e.index);
    return [...all].sort((a, b) => a - b);
  }

  /** The entry `what` names, or null for a pick of nothing. `check`: refuse removed objects (an add, not a delete). */
  entry(what: Selectable, check = true): Entry | null {
    const dyn = this.host.dyn();
    if (typeof what === 'number') return this.placed(what, WHOLE, WHOLE);
    if (what === null || typeof what !== 'object') fail('outline: expected an object, a group, a pick or the index of a static');
    if ('_children' in what) {
      const node = what as SceneNode;
      if (node._g.scene.dyn !== dyn) fail('outline: the group is of another scene');
      if (check && node._dead) fail('outline: the group was removed');
      return { kind: K_NODE, ref: node, index: -1, node: WHOLE, instance: WHOLE };
    }
    if ('_handle' in what) {
      if (!('_root' in what)) fail('outline: select a block of addMany as { block, index }');
      return this.object(what as Instance, WHOLE, WHOLE, check);
    }
    const pick = what as OutlinePick & Partial<GizmoMember>;
    if (!('object' in pick || 'block' in pick || 'staticIndex' in pick)) fail('outline: expected an object, a group, a pick or the index of a static');
    const block = pick.block ?? null;
    if (block !== null) {
      const index = pick.index ?? pick.blockIndex ?? -1;
      if (block._host.dyn() !== dyn) fail('outline: the block is of another scene');
      if (check && !(Number.isInteger(index) && index >= 0 && index < block.capacity)) fail(`outline: index ${index} is not in the block`);
      return { kind: K_BLOCK, ref: block, index, node: WHOLE, instance: WHOLE };
    }
    const node = (pick.sourceNode ?? WHOLE) < 0 ? WHOLE : pick.sourceNode!, instance = node < 0 ? WHOLE : pick.sourceInstance ?? WHOLE;
    const index = pick.staticIndex ?? -1;
    if (index >= 0) return this.placed(index, node, instance);
    const object = pick.object ?? null;
    if (object === null) return null;
    if (node !== WHOLE && this.host.picker === null) fail('outline: an imported copy (sourceNode) needs its mesh to say MeshDesc.pick: true');
    return this.object(object, node, instance, check);
  }

  /** A static placement: one of a pick mesh whose geometry the backend still holds. */
  private placed(index: number, node: number, instance: number): Entry {
    const { picker, internal } = this.host;
    // An editable scene's placements and mesh indices move with its edits.
    if (internal.meshArena !== undefined) fail('outline: an editable scene selects objects and blocks, not statics or imported copies');
    const at = picker === null ? -1 : picker.staticIndex.indexOf(index);
    if (at < 0) fail(`outline: static ${index} cannot be outlined: it is not in the content, or its mesh does not say MeshDesc.pick: true`);
    if (internal.arena.uploaded[picker!.staticMesh[at]] === 0) {
      fail(`outline: the mesh of static ${index} was merged into static geometry and not uploaded; set SceneOptions.keepMergedSources to outline it`);
    }
    return { kind: K_STATIC, ref: null, index, node, instance };
  }

  private object(o: Instance, node: number, instance: number, check: boolean): Entry {
    if (o._root.dyn !== this.host.dyn()) {
      // A removed scene object keeps its root; one of another scene never had this one.
      if (check || o.alive) fail('outline: the object is of another scene');
    }
    const list = parts(o);
    if (check && !(list === undefined ? o.alive : list.some((p) => p.alive))) fail('outline: the object was removed');
    return { kind: K_OBJECT, ref: o, index: -1, node, instance };
  }

  forEach(set: number, sink: SlotSink, staticSlots: ReadonlyMap<number, number>): void {
    const entries = this.sets[set]?.entries;
    if (entries === undefined) return;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.kind === K_STATIC) {
        const slot = staticSlots.get(e.index);
        if (slot !== undefined) sink.slot(SOURCE_STATIC, slot, e.node, e.instance);
      } else if (!emit(e, sink)) {
        entries[i] = entries[entries.length - 1];
        entries.pop();
        i--;
      }
    }
  }
}

/** The slots of an entry of the live set; false when what it named is gone. */
function emit(e: Entry, sink: SlotSink): boolean {
  if (e.kind === K_OBJECT) return emitObject(e.ref as Instance, sink, e.node, e.instance);
  if (e.kind === K_BLOCK) {
    const block = e.ref as Many;
    if (!block.alive) return false;
    if (e.index < block._count) sink.slot(SOURCE_LIVE, block._first + e.index, WHOLE, WHOLE);
    return true;
  }
  const node = e.ref as SceneNode;
  if (node._dead) return false;
  emitNode(node, sink);
  return true;
}

function emitObject(o: Instance, sink: SlotSink, node: number, instance: number): boolean {
  const list = parts(o);
  if (list === undefined) {
    if (!o.alive) return false;
    sink.slot(SOURCE_LIVE, o._slot(), node, instance);
    return true;
  }
  let alive = false;
  for (let i = 0; i < list.length; i++) {
    if (!list[i].alive) continue;
    alive = true;
    sink.slot(SOURCE_LIVE, list[i]._slot(), node, instance);
  }
  return alive;
}

function emitNode(node: SceneNode, sink: SlotSink): void {
  const object = node.object;
  if (object !== null) {
    const list = parts(object);
    if (list !== undefined) {
      for (let i = 0; i < list.length; i++) if (list[i].alive) sink.slot(SOURCE_LIVE, list[i]._slot(), WHOLE, WHOLE);
    } else if ('_handle' in object) emitObject(object as Instance, sink, WHOLE, WHOLE);
  }
  const children = node._children;
  for (let i = 0; i < children.length; i++) emitNode(children[i], sink);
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
    outlines.set(scene, made = open(scene as Scene, host));
    made.catch(() => outlines.delete(scene));
  }
  return made;
}

async function open(scene: Scene, many: ManyHost): Promise<Outline> {
  const internal: SceneCore = scene.internal;
  const [picker, , , , , renderer] = many.parts();
  const dyn = (): DynamicSet => many.dyn() ?? fail('outline: the scene is destroyed');
  const model = new Model({ dyn, picker, internal });
  // Statics with their defaults filled in, to be spawned into the mask's own set.
  const statics = picker === null ? [] : resolveContent({ meshes: [], statics: picker.statics as Parameters<typeof resolveContent>[0]['statics'] }).statics;
  const content = { meshes: picker?.meshes ?? [], statics };
  let pass: OutlinePass;
  if (internal.backend === 'webgl2') {
    const module = await import('../render/gl/outline-pass.ts');
    dyn();
    pass = await module.createGlOutline((renderer as GlBackend).particleHost, internal as unknown as GlRenderScene, model, content);
  } else {
    const module = await import('../render/outline-pass.ts');
    dyn();
    pass = await module.createGpuOutline((renderer as unknown as { readonly renderer: Renderer }).renderer, internal as RenderScene, model, content);
  }
  model.pass = pass;
  let destroyed = false;
  const live = (): void => {
    if (destroyed) fail('outline: it was destroyed');
    dyn();
  };
  return {
    createSet(style = {}) {
      live();
      const slot = model.sets.indexOf(null);
      if (slot < 0) fail(`outline.createSet: at most ${MAX_OUTLINE_SETS} sets`);
      const set = new SetImpl(model, slot, style);
      model.sets[slot] = set;
      return set;
    },
    clear() {
      live();
      for (const set of model.sets) set?.clear();
    },
    prepare() {
      live();
      return pass.prepare();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const set of model.sets) set?.drop();
      pass.destroy();
      outlines.delete(scene);
    },
  };
}
