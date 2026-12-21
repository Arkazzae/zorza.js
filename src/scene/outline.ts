// Selected-object outlines (Scene.createOutline), loaded by the first call with the pass of the scene's backend
// (render/outline-pass.ts, render/gl/outline-pass.ts). This module keeps what is selected: up to eight sets, each with a
// colour, a width and an opacity for the parts another surface hides. A selection names what picking names (a MeshHit is
// one), and it is read every frame, so a group's later children and a hidden or removed object follow without a call.

import { fail } from '../core/assert.ts';
import type { DynamicSet } from '../render/dynamic-draws.ts';
import {
  MAX_OUTLINE_SETS, MAX_OUTLINE_WIDTH, SOURCE_LIVE, SOURCE_STATIC, STYLE_FLOATS, STYLE_WIDTH, type OutlineModel, type OutlinePass, type SlotSink,
} from '../render/outline-draws.ts';
import type { SceneNode } from './groups.ts';
import type { Instance } from './instance.ts';
import type { Many } from './many.ts';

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
 * What a pick named: a MeshHit is one. `block` with `blockIndex` is an instance of addMany; `staticIndex` a static
 * placement; `object` an object of add. With `sourceNode` of 0 or more, only that imported instanced copy of the mesh
 * is selected; give `object` alone to select all of it. A hit of nothing selects nothing.
 */
export interface OutlinePick {
  readonly object?: Instance | null;
  readonly block?: Many | null;
  readonly blockIndex?: number;
  readonly staticIndex?: number;
  readonly sourceNode?: number;
  readonly sourceInstance?: number;
}

/** An object, a group with everything under it, or what a pick named. */
export type Selectable = Instance | SceneNode | OutlinePick;

/** One set of selected things, outlined in one style. */
export interface OutlineSet {
  /** Entries held: a group counts once, and a removed object's entry is dropped at the next frame. */
  readonly count: number;
  /** Adds `what`; false when it is held already or names nothing (a missed pick). */
  add(what: Selectable): boolean;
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

/** The outline of a scene (Scene.createOutline). Where sets overlap, the nearer object's set shows. */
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

/** The slot ownership of what is selected, checked at add: an object of another scene is refused. */
export interface OutlineHost {
  /** The scene's instances, or a throw once it was destroyed. */
  dyn(): DynamicSet;
  /** Static placements in the content. */
  readonly statics: number;
  /** Why static `index` cannot be outlined (an editable scene, a mesh merged away), or null. */
  refuseStatic(index: number): string | null;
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
    this.model.changed(e);
    return true;
  }

  delete(what: Selectable): boolean {
    this.live();
    const e = this.model.entry(what, false);
    const at = e === null ? -1 : this.find(e);
    if (at < 0) return false;
    this.entries.splice(at, 1);
    this.model.changed(e!);
    return true;
  }

  select(what: Selectable): boolean {
    this.live();
    const e = this.model.entry(what);
    this.clear();
    if (e === null) return false;
    this.entries.push(e);
    this.model.changed(e);
    return true;
  }

  clear(): void {
    this.live();
    const had = this.entries.some((e) => e.kind === K_STATIC);
    this.entries.length = 0;
    if (had) this.model.staticsChanged();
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
  staticsVersion = 0;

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

  changed(e: Entry): void {
    if (e.kind === K_STATIC) this.staticsChanged();
  }

  staticsChanged(): void {
    this.staticsVersion++;
  }

  selectedStatics(): readonly number[] {
    const all = new Set<number>();
    for (const set of this.sets) for (const e of set?.entries ?? []) if (e.kind === K_STATIC) all.add(e.index);
    return [...all].sort((a, b) => a - b);
  }

  /** The entry `what` names, or null for a pick of nothing. `check`: refuse removed objects (an add, not a delete). */
  entry(what: Selectable, check = true): Entry | null {
    if (what === null || typeof what !== 'object') fail('outline: expected an object, a group or a pick');
    const dyn = this.host.dyn();
    if ('_children' in what) {
      const node = what as SceneNode;
      if (node._g.scene.dyn !== dyn) fail('outline: the group is of another scene');
      if (check && node._dead) fail('outline: the group was removed');
      return { kind: K_NODE, ref: node, index: -1, node: WHOLE, instance: WHOLE };
    }
    if ('_handle' in what) {
      if (!('_root' in what)) fail('outline: select a block of addMany as { block, blockIndex }');
      return this.object(what as Instance, WHOLE, WHOLE, check);
    }
    const pick = what as OutlinePick;
    if (!('object' in pick || 'block' in pick || 'staticIndex' in pick)) fail('outline: expected an object, a group or a pick');
    const node = pick.sourceNode ?? WHOLE, instance = node < 0 ? WHOLE : pick.sourceInstance ?? WHOLE;
    const block = pick.block ?? null;
    if (block !== null) {
      const index = pick.blockIndex ?? -1;
      if (block._host.dyn() !== dyn) fail('outline: the block is of another scene');
      if (check && !(Number.isInteger(index) && index >= 0 && index < block.capacity)) fail(`outline: blockIndex ${index} is not in the block`);
      return { kind: K_BLOCK, ref: block, index, node: WHOLE, instance: WHOLE };
    }
    const index = pick.staticIndex ?? -1;
    if (index >= 0) {
      if (!(Number.isInteger(index) && index < this.host.statics)) fail(`outline: static ${index} is not in the scene`);
      const refusal = this.host.refuseStatic(index);
      if (refusal !== null) fail(refusal);
      return { kind: K_STATIC, ref: null, index, node: node < 0 ? WHOLE : node, instance };
    }
    const object = pick.object ?? null;
    return object === null ? null : this.object(object, node < 0 ? WHOLE : node, instance, check);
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

/** The front of an outline over the pass `make` builds for the model; `closed` runs when it is destroyed. */
export async function createOutline(
  host: OutlineHost, make: (model: OutlineModel) => Promise<OutlinePass>, closed: () => void,
): Promise<Outline> {
  const model = new Model(host);
  const pass = await make(model);
  let destroyed = false;
  const live = (): void => {
    if (destroyed) fail('outline: it was destroyed');
    host.dyn();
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
      closed();
    },
  };
}
