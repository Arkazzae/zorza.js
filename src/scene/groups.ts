// Scene groups and tags (SceneOptions.groups). Loaded by createScene only for a scene that asks for them.
//
// A node table of its own: ids, names, parents, ordered children, local poses and application data. It is separate from
// the attachment table (attachments.ts): a node needs no renderer slot, and chains go MAX_GROUP_DEPTH levels deep.
// Once a frame, before the scene flush, each dirty subtree composes its world poses and writes them into what is linked
// there: instance slots, light records, camera vectors, and the baked parts of a packed scene's node. A frame in which
// no node changed costs one comparison.
//
// Group scale is uniform, as an instance slot's is: a slot holds no shear. A linked instance keeps its own scale per
// axis (a stretch-capable mesh), which a uniform parent composes exactly.
//
// A packed scene's node has its world matrix baked into its vertices (src/asset/authored-visibility.ts), so it gets
// current world × inverse rest world. The rest frame may be any rigid frame at the node's origin: the source's scale,
// mirror and shear stay in the vertices.
//
// Sync code is per frame: no allocation, and no number crosses a call (the values live in typed arrays).

import { fail } from '../core/assert.ts';
import type { EulerOrder } from '../core/math/quat.ts';
import { checkUniformMeshScale, DRAW_IN, markDirty, writeDynamicScale, type DynamicSet } from '../render/dynamic-draws.ts';
import {
  LIGHT_DIRECTIONAL, LIGHT_FLOATS, LIGHT_OWN, LIGHT_POINT, L_POS, markLight, O_DIR, O_VISIBLE, writeLightColor,
  writeLightDirection,
} from '../render/lights.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { MeshPlacement } from '../scene-contract/content-types.ts';
import type { Instance, ObjectRoot } from './instance.ts';
import type { Light, LightRoot } from './light-object.ts';
import type { Attachments } from './attachments.ts';

/** A node of a placement with its subtree, for SceneNode.add. */
export interface AuthoredNode {
  readonly source: number;
  /** False once the placement or this subtree was removed. */
  readonly alive: boolean;
  /** Removes the instances and lights of the subtree. */
  remove(): void;
  /** @internal The instances and lights of the subtree. */
  readonly _parts: readonly Instance[];
  /** @internal */
  readonly _lights: readonly Light[];
  /** @internal The pose of a part that is a copy of a shared mesh (asset/place-copies.ts). */
  readonly _poseCopy: (copy: MeshPlacement, delta: Float64Array, out: Float32Array, at: number, scale: { [axis: number]: number }) => void;
  /** @internal The same, node by node of the subtree, this one first. */
  readonly _entries: readonly AuthoredPiece[];
  /** @internal A rigid frame at the node's origin at rest: position, 1, quaternion. */
  readonly _rest: Float64Array;
  /** @internal Where the groups last put that frame. */
  readonly _pose: Float64Array;
  /** @internal Hidden by a group above. */
  _setShown(shown: boolean): void;
  /** @internal Freed from its group; `own` is the group node's own flag. */
  _release(own: boolean): void;
}

/**
 * @internal What one source node of an AuthoredNode holds. `at` is where the groups last put what the file baked there
 * (translation, scale, rotation), and `rel` is that within the movement of the whole subtree: a node under it may have
 * been moved alone before.
 */
export interface AuthoredPiece {
  readonly parts: readonly Instance[];
  readonly light: Light | undefined;
  /** The light's position and direction before `at`, six numbers. */
  readonly restLight: Float64Array | undefined;
  readonly at: Float64Array;
  readonly rel: Float64Array;
}

/** Levels in a chain of nodes, the root included. */
export const MAX_GROUP_DEPTH = 64;

/** What may hang from a group besides another group. */
export type Linkable = Instance | Light | Camera | AuthoredNode;

/** What scene.findByTag returns and scene.tags takes. */
export type Taggable = SceneNode | Instance | Light | Camera;

/** Tags of one object. They are independent of names, ids and renderer slots, and go when the object does. */
export interface Tags {
  /** Adds tags (non-empty strings); one it has already is kept once. */
  add(...tags: string[]): void;
  remove(...tags: string[]): void;
  has(tag: string): boolean;
}

/** scene.findByTag: an object matches when it has one of `any` (if given) and every one of `all` (if given). */
export interface TagQuery {
  any?: readonly string[];
  all?: readonly string[];
}

/** Options of scene.createGroup. */
export interface GroupOptions {
  /** A display name; several nodes may share one. */
  name?: string;
  /** A unique id of your choice. @default 'node-1', 'node-2', … */
  id?: string;
  /** The group this one hangs from. @default null */
  parent?: SceneNode | null;
  /** Metres, in the parent's space. @default [0, 0, 0] */
  position?: ArrayLike<number>;
  /** Euler angles in radians and their order. @default [0, 0, 0, 'XYZ'] */
  rotation?: readonly [number, number, number] | readonly [number, number, number, EulerOrder];
  /** A uniform factor, or three numbers (unequal ones only for a group without children). @default 1 */
  scale?: number | ArrayLike<number>;
  /** @default true */
  visible?: boolean;
  /** Anything of the application's; the engine does not read it. */
  data?: unknown;
}

/** Options of SceneNode.add for an object; a group keeps its own name, id and data. */
export interface LinkOptions {
  name?: string;
  id?: string;
  data?: unknown;
}

/** What SceneOptions.groups gives the scene (src/engine-scene.ts). */
export interface Groups {
  create(options?: GroupOptions): SceneNode;
  findByName(name: string): SceneNode | null;
  findAllByName(name: string): SceneNode[];
  findById(id: string): SceneNode | null;
  findByTag(query: TagQuery): Taggable[];
  tags(object: Taggable): Tags;
  /** The nodes without a parent, in creation order (saveScene). */
  roots(): SceneNode[];
  /** The tags of an object, sorted; empty without any (saveScene). */
  tagsOf(object: Taggable): string[];
  destroy(): void;
}

/** What the groups reach of their scene. */
export interface GroupScene {
  readonly dyn: DynamicSet;
  readonly att: Attachments;
  /** The names of the arena's meshes, for messages. */
  readonly meshNames: ReadonlyMap<string, number>;
  /** The scene's object and light roots, or null before the first object or light. */
  objects(): ObjectRoot | null;
  lights(): LightRoot | null;
}

const ORDERS: readonly EulerOrder[] = ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'];
const F32_MAX = 3.4028234663852886e38;

// Offsets in SceneNode._l (local pose) and SceneNode._w (world pose).
const PX = 0, SX = 3, QX = 6, EX = 10, LOCAL = 13;
const W_S = 3, W_Q = 4, WORLD = 8;

const KIND_GROUP = 0, KIND_INSTANCE = 1, KIND_LIGHT = 2, KIND_CAMERA = 3, KIND_AUTHORED = 4;

/** Cameras in a group of any scene: a camera has one owner. */
const linkedCameras = new WeakMap<Camera, SceneNode>();

function finite(v: unknown): v is number {
  return typeof v === 'number' && v >= -F32_MAX && v <= F32_MAX;
}

function notFinite(what: string): never {
  return fail(`${what}: expected a finite float32 value`);
}

// ---- views of a node's local pose -----------------------------------------------------------------------------------

/** A node's position in metres, in its parent's space. */
export class NodePosition {
  /** @internal */
  readonly _n: SceneNode;
  constructor(n: SceneNode) { this._n = n; }
  get x(): number { return this._n._live()._l[PX]; }
  get y(): number { return this._n._live()._l[PX + 1]; }
  get z(): number { return this._n._live()._l[PX + 2]; }
  set x(v: number) { if (!(typeof v === 'number' && v >= -F32_MAX && v <= F32_MAX)) notFinite('position.x'); const n = this._n._live(); n._l[PX] = v; n._mark(); }
  set y(v: number) { if (!(typeof v === 'number' && v >= -F32_MAX && v <= F32_MAX)) notFinite('position.y'); const n = this._n._live(); n._l[PX + 1] = v; n._mark(); }
  set z(v: number) { if (!(typeof v === 'number' && v >= -F32_MAX && v <= F32_MAX)) notFinite('position.z'); const n = this._n._live(); n._l[PX + 2] = v; n._mark(); }
  set(x: number, y: number, z: number): this {
    if (!(finite(x) && finite(y) && finite(z))) notFinite('position.set');
    const n = this._n._live();
    n._l[PX] = x; n._l[PX + 1] = y; n._l[PX + 2] = z;
    n._mark();
    return this;
  }
}

/** A node's rotation in its parent's space as a unit quaternion. */
export class NodeQuaternion {
  /** @internal */
  readonly _n: SceneNode;
  constructor(n: SceneNode) { this._n = n; }
  get x(): number { return this._n._live()._l[QX]; }
  get y(): number { return this._n._live()._l[QX + 1]; }
  get z(): number { return this._n._live()._l[QX + 2]; }
  get w(): number { return this._n._live()._l[QX + 3]; }
  /** Sets all four; one angle of `rotation` then refuses until rotation.set. */
  set(x: number, y: number, z: number, w: number): this {
    if (!(finite(x) && finite(y) && finite(z) && finite(w))) notFinite('quaternion.set');
    const n = this._n._live(), l = n._l;
    l[QX] = x; l[QX + 1] = y; l[QX + 2] = z; l[QX + 3] = w;
    n._angles = false;
    n._mark();
    return this;
  }
}

/** A node's rotation in its parent's space as Euler angles in radians, as Instance.rotation. */
export class NodeRotation {
  /** @internal */
  readonly _n: SceneNode;
  constructor(n: SceneNode) { this._n = n; }
  get order(): EulerOrder { return ORDERS[this._n._live()._order]; }
  get x(): number { return this._known()._l[EX]; }
  get y(): number { return this._known()._l[EX + 1]; }
  get z(): number { return this._known()._l[EX + 2]; }
  set x(v: number) { const n = this._known(); if (!(typeof v === 'number' && v - v === 0)) notAngle(); n._l[EX] = v; n._fromAngles(); }
  set y(v: number) { const n = this._known(); if (!(typeof v === 'number' && v - v === 0)) notAngle(); n._l[EX + 1] = v; n._fromAngles(); }
  set z(v: number) { const n = this._known(); if (!(typeof v === 'number' && v - v === 0)) notAngle(); n._l[EX + 2] = v; n._fromAngles(); }
  set(x: number, y: number, z: number, order?: EulerOrder): this {
    const n = this._n._live();
    if (!(typeof x === 'number' && typeof y === 'number' && typeof z === 'number' && x - x === 0 && y - y === 0 && z - z === 0)) notAngle();
    if (order !== undefined) n._order = orderIndex(order);
    const l = n._l;
    l[EX] = x; l[EX + 1] = y; l[EX + 2] = z;
    n._angles = true;
    n._fromAngles();
    return this;
  }
  /** @internal */
  _known(): SceneNode {
    const n = this._n._live();
    if (!n._angles) fail('rotation: one angle is unknown after a quaternion write or a detach that kept the world pose; set all three with rotation.set');
    return n;
  }
}

/** A node's scale in its parent's space. Unequal axes only for a node that can hold them. */
export class NodeScale {
  /** @internal */
  readonly _n: SceneNode;
  constructor(n: SceneNode) { this._n = n; }
  get x(): number { return this._n._live()._l[SX]; }
  get y(): number { return this._n._live()._l[SX + 1]; }
  get z(): number { return this._n._live()._l[SX + 2]; }
  set(x: number, y: number, z: number): this {
    this._n._live()._setScale(x, y, z);
    return this;
  }
}

/** A node's place in the world in metres, its parents' poses applied: read-only. */
export class NodeWorldPosition {
  /** @internal */
  readonly _n: SceneNode;
  constructor(n: SceneNode) { this._n = n; }
  get x(): number { return this._n._live()._computeWorld()[0]; }
  get y(): number { return this._n._live()._computeWorld()[1]; }
  get z(): number { return this._n._live()._computeWorld()[2]; }
}

function notAngle(): never {
  return fail('rotation: expected finite radians');
}

function orderIndex(order: EulerOrder): number {
  const i = ORDERS.indexOf(order);
  return i >= 0 ? i : fail(`rotation: order ${String(order)} is not one of XYZ, YXZ, ZXY, ZYX, YZX, XZY`);
}

// ---- the node -------------------------------------------------------------------------------------------------------

/**
 * A group, or an object linked into one (`object` is then the instance, light, camera or packed node). Its position,
 * rotation and scale are in its parent's space; a linked object follows them at the next frame, and its own pose
 * setters are not used while it is linked. Every member but `alive` and `remove` throws once the node is gone.
 */
export class SceneNode {
  readonly id: string;
  /** Anything of the application's. */
  data: unknown;
  /** The linked object, or null for a group. */
  readonly object: Linkable | null;
  /** @internal */
  readonly _g: GroupTable;
  /** @internal */
  readonly _kind: number;
  /** @internal */
  _name: string | null;
  /** @internal */
  _parent: SceneNode | null = null;
  /** @internal */
  readonly _children: SceneNode[] = [];
  /** @internal */
  readonly _l = new Float64Array(LOCAL);
  /** @internal */
  readonly _w = new Float64Array(WORLD);
  /** @internal The Euler angles in _l hold the rotation. */
  _angles = true;
  /** @internal */
  _order = 0;
  /** @internal Its own flag, and the flag with every ancestor's. */
  _own = true;
  /** @internal */
  _shown = true;
  /** @internal */
  _dirty = false;
  /** @internal */
  _dead = false;
  /** @internal A light's direction, or a camera's target offset and up, in the node's own space. */
  _aim: Float64Array | null = null;
  private _position: NodePosition | null = null;
  private _rotation: NodeRotation | null = null;
  private _quaternion: NodeQuaternion | null = null;
  private _scaleView: NodeScale | null = null;
  private _world: NodeWorldPosition | null = null;

  /** @internal */
  constructor(table: GroupTable, id: string, name: string | null, object: Linkable | null, kind: number) {
    this._g = table;
    this.id = id;
    this._name = name;
    this.object = object;
    this._kind = kind;
    this._l[SX] = 1; this._l[SX + 1] = 1; this._l[SX + 2] = 1;
    this._l[QX + 3] = 1;
  }

  /** @internal */
  _live(): SceneNode {
    if (this._dead || !this._objectAlive()) {
      return fail(`group '${this._name ?? this.id}': it was removed, or its object or scene was`);
    }
    return this;
  }

  /** @internal */
  _objectAlive(): boolean {
    const o = this.object;
    return o === null || this._kind === KIND_CAMERA || (o as Instance | Light | AuthoredNode).alive;
  }

  /** False once removed, detached from its last parent (a linked object), or its object or scene was removed. */
  get alive(): boolean { return !this._dead && this._objectAlive(); }

  get name(): string | null { return this._live()._name; }
  set name(v: string | null) {
    this._live();
    if (v !== null && typeof v !== 'string') fail('group.name: expected a string or null');
    this._name = v;
  }

  get parent(): SceneNode | null { return this._live()._parent; }

  /** Its children in the order they were added. */
  get children(): readonly SceneNode[] {
    this._live()._prune();
    return this._children;
  }

  /** The tags of this group, or of its linked instance, light or camera. */
  get tags(): Tags {
    this._live();
    return this._g.tags(this._kind === KIND_GROUP || this._kind === KIND_AUTHORED ? this : this.object as Taggable);
  }

  get position(): NodePosition { this._live(); return this._position ??= new NodePosition(this); }
  get rotation(): NodeRotation { this._live(); return this._rotation ??= new NodeRotation(this); }
  get quaternion(): NodeQuaternion { this._live(); return this._quaternion ??= new NodeQuaternion(this); }
  get scale(): NodeScale { this._live(); return this._scaleView ??= new NodeScale(this); }
  set scale(v: number | ArrayLike<number>) {
    this._live();
    if (typeof v === 'number') this._setScale(v, v, v);
    else if (v === null || typeof v !== 'object' || !(v.length >= 3)) fail('scale: expected a number or three numbers');
    else this._setScale(v[0], v[1], v[2]);
  }
  get worldPosition(): NodeWorldPosition { this._live(); return this._world ??= new NodeWorldPosition(this); }

  /**
   * Its own visibility. A hidden node hides everything under it, and each child keeps its own flag for when it is shown
   * again. A camera is not affected.
   */
  get visible(): boolean { return this._live()._own; }
  set visible(v: boolean) {
    this._live();
    this._own = !!v;
    this._refreshShown();
  }

  /**
   * Puts a group, or an instance, light, camera or packed node, at the end of this group's children and returns its
   * node. Its position, rotation and scale keep their numbers and are from now on in this group's space; a packed node
   * instead stays where it is. A node that has a parent moves here. Only a group (`object === null`) takes children.
   */
  add(child: SceneNode | Linkable, options?: LinkOptions): SceneNode {
    this._live();
    if (this._kind !== KIND_GROUP) fail(`group.add: '${this._name ?? this.id}' holds an object; only a group takes children`);
    const l = this._l;
    if (l[SX] !== l[SX + 1] || l[SX] !== l[SX + 2]) refuseStretchedGroup();
    return this._g.add(this, child, options);
  }

  /**
   * Takes this node out of its parent. A group becomes a root; a linked object is free again and its node is gone.
   * `keep: 'world'` (the default) leaves it where it is, 'local' keeps the numbers, read as world ones.
   */
  detach(options?: { keep?: 'world' | 'local' }): void {
    this._live();
    const keep = options?.keep ?? 'world';
    if (keep !== 'world' && keep !== 'local') fail("group.detach: keep is 'world' or 'local'");
    if (this._parent === null) return;
    this._g.reparent(this, null, keep === 'world');
  }

  /**
   * Removes this node and everything under it: instances, lights and packed nodes are removed from the scene, cameras
   * are only unlinked. With `releaseChildren` the children stay where they are, under this node's parent (a linked
   * object at the top is freed). False when it was removed already.
   */
  remove(options?: { releaseChildren?: boolean }): boolean {
    if (!this.alive) return false;
    this._g.remove(this, options?.releaseChildren === true);
    return true;
  }

  /** Calls `fn` for this node and everything under it, parents before children, children in order. */
  traverse(fn: (node: SceneNode) => void): void {
    this._live();
    fn(this);
    this._prune();
    for (const child of this._children.slice()) if (child.alive) child.traverse(fn);
  }

  /** @internal Instance and Light ask it whether their `visible` is this node's flag. */
  get ownsVisible(): boolean { return this._kind === KIND_INSTANCE || this._kind === KIND_LIGHT; }

  /** @internal An object of this node was removed. */
  gone(object: object): void {
    if (this._kind !== KIND_AUTHORED && object === this.object) this._g.drop(this);
  }

  /** @internal Drops children whose object went without telling (an attachment's policy). */
  _prune(): void {
    const c = this._children;
    for (let i = c.length - 1; i >= 0; i--) if (!c[i].alive) this._g.drop(c[i]);
  }

  /** @internal */
  _mark(): void {
    if (this._dirty) return;
    this._dirty = true;
    this._g.dirty[this._g.dirtyCount++] = this;
  }

  /** @internal The quaternion from the Euler angles in _l, as Instance.rotation computes it. */
  _fromAngles(): void {
    const l = this._l;
    const hx = l[EX] * 0.5, hy = l[EX + 1] * 0.5, hz = l[EX + 2] * 0.5;
    const s1 = Math.sin(hx), c1 = Math.cos(hx), s2 = Math.sin(hy), c2 = Math.cos(hy), s3 = Math.sin(hz), c3 = Math.cos(hz);
    const a = s1 * c2 * c3, b = c1 * s2 * s3, c = c1 * s2 * c3, d = s1 * c2 * s3, e = c1 * c2 * s3, f = s1 * s2 * c3, g = c1 * c2 * c3, h = s1 * s2 * s3;
    const o = this._order;
    // XYZ, YXZ, ZXY, ZYX, YZX, XZY
    l[QX] = o === 0 || o === 1 || o === 4 ? a + b : a - b;
    l[QX + 1] = o === 0 || o === 1 || o === 5 ? c - d : c + d;
    l[QX + 2] = o === 0 || o === 2 || o === 5 ? e + f : e - f;
    l[QX + 3] = o === 0 || o === 2 || o === 4 ? g - h : g + h;
    this._mark();
  }

  /** @internal */
  _setScale(x: number, y: number, z: number): void {
    if (!(finite(x) && finite(y) && finite(z))) notFinite('scale');
    if (this._kind === KIND_INSTANCE) {
      const dyn = this._g.scene.dyn, slot = (this.object as Instance).slot;
      if ((x !== y || y !== z || x < 0) && !dyn.st?.capable[slot]) checkUniformMeshScale(dyn.mesh[slot], this._g.scene.meshNames, x, y, z);
    } else {
      if (x !== y || y !== z) {
        if (this._kind !== KIND_GROUP) fail('scale: a light, camera or packed node takes one number for all axes');
        if (this._children.length !== 0) refuseStretchedGroup();
      }
      if (x < 0 || y < 0 || z < 0) fail('scale: a group, light, camera or packed node cannot be mirrored; give a mesh instance the negative scale');
    }
    const l = this._l;
    l[SX] = x; l[SX + 1] = y; l[SX + 2] = z;
    this._mark();
  }

  /** @internal _w from the local pose and the parent's _w (which must be current). */
  _compose(): void {
    const l = this._l, w = this._w, p = this._parent;
    if (p === null) {
      w[0] = l[PX]; w[1] = l[PX + 1]; w[2] = l[PX + 2];
      w[W_S] = l[SX];
      w[W_Q] = l[QX]; w[W_Q + 1] = l[QX + 1]; w[W_Q + 2] = l[QX + 2]; w[W_Q + 3] = l[QX + 3];
      return;
    }
    const a = p._w, s = a[W_S], qx = a[W_Q], qy = a[W_Q + 1], qz = a[W_Q + 2], qw = a[W_Q + 3];
    const vx = l[PX] * s, vy = l[PX + 1] * s, vz = l[PX + 2] * s;
    const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
    w[0] = a[0] + vx + qw * tx + qy * tz - qz * ty;
    w[1] = a[1] + vy + qw * ty + qz * tx - qx * tz;
    w[2] = a[2] + vz + qw * tz + qx * ty - qy * tx;
    w[W_S] = s * l[SX];
    const bx = l[QX], by = l[QX + 1], bz = l[QX + 2], bw = l[QX + 3];
    w[W_Q] = qw * bx + qx * bw + qy * bz - qz * by;
    w[W_Q + 1] = qw * by - qx * bz + qy * bw + qz * bx;
    w[W_Q + 2] = qw * bz + qx * by - qy * bx + qz * bw;
    w[W_Q + 3] = qw * bw - qx * bx - qy * by - qz * bz;
  }

  /** @internal _w composed from the whole chain as it is now. */
  _computeWorld(): Float64Array {
    this._parent?._computeWorld();
    this._compose();
    return this._w;
  }

  /** @internal Composes and writes this node and everything under it. */
  _update(): void {
    this._dirty = false;
    this._compose();
    this._apply();
    const c = this._children;
    for (let i = 0; i < c.length; i++) {
      if (!c[i]._objectAlive()) { this._g.drop(c[i]); i--; continue; }
      c[i]._update();
    }
  }

  /** @internal Writes _w into the linked object. */
  _apply(): void {
    switch (this._kind) {
      case KIND_INSTANCE: applyInstance(this); break;
      case KIND_LIGHT: applyLight(this); break;
      case KIND_CAMERA: applyCamera(this); break;
      case KIND_AUTHORED: applyAuthored(this); break;
      default: break;
    }
  }

  /** @internal Effective visibility here and below, after a flag or a parent changed. */
  _refreshShown(): void {
    this._shown = this._own && (this._parent === null || this._parent._shown);
    this._show();
    const c = this._children;
    for (let i = 0; i < c.length; i++) if (c[i]._objectAlive()) c[i]._refreshShown();
  }

  /** @internal */
  _show(): void {
    switch (this._kind) {
      case KIND_INSTANCE: (this.object as Instance)._applyVisible(this._shown); break;
      case KIND_LIGHT: {
        const light = this.object as Light, list = light._list;
        list.own[light.index * LIGHT_OWN + O_VISIBLE] = this._shown ? 1 : 0;
        writeLightColor(list, light.index);
        break;
      }
      case KIND_AUTHORED: (this.object as AuthoredNode)._setShown(this._shown); break;
      default: break;
    }
  }
}

function refuseStretchedGroup(): never {
  return fail('scale: a group with children takes one number for all axes, because a turned child of an unequally scaled group would be sheared, which an instance slot cannot hold; scale the meshes themselves');
}

// ---- what a node writes ---------------------------------------------------------------------------------------------

function applyInstance(n: SceneNode): void {
  const o = n.object as Instance, dyn = o._root.dyn!, slot = o._slot(), w = n._w, l = n._l;
  const t = dyn.transforms, b = slot * 8;
  t[b] = w[0]; t[b + 1] = w[1]; t[b + 2] = w[2];
  t[b + 4] = w[W_Q]; t[b + 5] = w[W_Q + 1]; t[b + 6] = w[W_Q + 2]; t[b + 7] = w[W_Q + 3];
  if (dyn.st !== null && dyn.st.capable[slot] !== 0) {
    const p = n._parent === null ? 1 : n._parent._w[W_S], s = DRAW_IN;
    s[0] = p * l[SX]; s[1] = p * l[SX + 1]; s[2] = p * l[SX + 2];
    writeDynamicScale(dyn, slot, n._g.scene.meshNames);
    return;
  }
  t[b + 3] = w[W_S];
  markDirty(dyn, slot);
}

/** Turns _aim[from .. from + 3) by the node's world rotation into `out` at `at`. */
const turned = new Float64Array(6);

function turnAim(n: SceneNode, from: number): void {
  const w = n._w, a = n._aim!, qx = w[W_Q], qy = w[W_Q + 1], qz = w[W_Q + 2], qw = w[W_Q + 3];
  const vx = a[from], vy = a[from + 1], vz = a[from + 2];
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  turned[from] = vx + qw * tx + qy * tz - qz * ty;
  turned[from + 1] = vy + qw * ty + qz * tx - qx * tz;
  turned[from + 2] = vz + qw * tz + qx * ty - qy * tx;
}

function applyLight(n: SceneNode): void {
  const light = n.object as Light, list = light._list, i = light.index, kind = list.kind[i], w = n._w;
  if (kind !== LIGHT_DIRECTIONAL) {
    const at = i * LIGHT_FLOATS + L_POS;
    list.f32[at] = w[0]; list.f32[at + 1] = w[1]; list.f32[at + 2] = w[2];
    markLight(list, i);
  }
  if (kind !== LIGHT_POINT) {
    turnAim(n, 0);
    const d = i * LIGHT_OWN + O_DIR;
    list.own[d] = turned[0]; list.own[d + 1] = turned[1]; list.own[d + 2] = turned[2];
    writeLightDirection(list, i);
  }
}

function applyCamera(n: SceneNode): void {
  const c = n.object as Camera, w = n._w;
  turnAim(n, 0);
  turnAim(n, 3);
  c.position[0] = w[0]; c.position[1] = w[1]; c.position[2] = w[2];
  c.target[0] = w[0] + turned[0]; c.target[1] = w[1] + turned[1]; c.target[2] = w[2] + turned[2];
  c.up[0] = turned[3]; c.up[1] = turned[4]; c.up[2] = turned[5];
}

/** current × inverse rest for a packed node's baked parts: translation, uniform scale, rotation. */
const delta = new Float64Array(8);

function applyAuthored(n: SceneNode): void {
  const node = n.object as AuthoredNode, w = n._w, rest = node._rest, pose = node._pose;
  for (let k = 0; k < WORLD; k++) pose[k] = w[k];
  // q = world × conjugate(rest); p = world − s · (q turns the rest origin).
  const ax = w[W_Q], ay = w[W_Q + 1], az = w[W_Q + 2], aw = w[W_Q + 3];
  const bx = -rest[W_Q], by = -rest[W_Q + 1], bz = -rest[W_Q + 2], bw = rest[W_Q + 3];
  const qx = aw * bx + ax * bw + ay * bz - az * by, qy = aw * by - ax * bz + ay * bw + az * bx;
  const qz = aw * bz + ax * by - ay * bx + az * bw, qw = aw * bw - ax * bx - ay * by - az * bz;
  const s = w[W_S], vx = rest[0] * s, vy = rest[1] * s, vz = rest[2] * s;
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  delta[0] = w[0] - (vx + qw * tx + qy * tz - qz * ty);
  delta[1] = w[1] - (vy + qw * ty + qz * tx - qx * tz);
  delta[2] = w[2] - (vz + qw * tz + qx * ty - qy * tx);
  delta[3] = s;
  delta[4] = qx; delta[5] = qy; delta[6] = qz; delta[7] = qw;
  for (let e = 0; e < node._entries.length; e++) {
    const piece = node._entries[e], at = piece.at, parts = piece.parts;
    compose(at, delta, piece.rel);
    for (let i = 0; i < parts.length; i++) {
      const o = parts[i];
      if (!o.alive) continue;
      const dyn = o._root.dyn!, slot = o._slot(), t = dyn.transforms;
      for (let k = 0; k < 8; k++) t[slot * 8 + k] = at[k];
      if (o._source !== undefined) {
        // at ∘ the copy's placement, which is its rest.
        node._poseCopy(o._source, at, t, slot * 8, DRAW_IN);
        if (dyn.st !== null && dyn.st.capable[slot] !== 0) { writeDynamicScale(dyn, slot, n._g.scene.meshNames); continue; }
        t[slot * 8 + 3] = DRAW_IN[0];
      }
      markDirty(dyn, slot);
    }
    if (piece.light?.alive) applyAuthoredLight(piece.light, piece.restLight!, at);
  }
}

function applyAuthoredLight(light: Light, rest: Float64Array, at: Float64Array): void {
  const list = light._list, i = light.index, kind = list.kind[i];
  if (kind !== LIGHT_DIRECTIONAL) {
    turnBy(at, rest, 0);
    const p = i * LIGHT_FLOATS + L_POS, s = at[W_S];
    list.f32[p] = s * turned[0] + at[0]; list.f32[p + 1] = s * turned[1] + at[1]; list.f32[p + 2] = s * turned[2] + at[2];
    markLight(list, i);
  }
  if (kind !== LIGHT_POINT) {
    turnBy(at, rest, 3);
    const d = i * LIGHT_OWN + O_DIR;
    list.own[d] = turned[0]; list.own[d + 1] = turned[1]; list.own[d + 2] = turned[2];
    writeLightDirection(list, i);
  }
}

/** v[from .. from + 3) turned by the quaternion of pose q, into `turned`. */
function turnBy(q: Float64Array, v: Float64Array, from: number): void {
  const qx = q[W_Q], qy = q[W_Q + 1], qz = q[W_Q + 2], qw = q[W_Q + 3];
  const vx = v[from], vy = v[from + 1], vz = v[from + 2];
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  turned[0] = vx + qw * tx + qy * tz - qz * ty;
  turned[1] = vy + qw * ty + qz * tx - qx * tz;
  turned[2] = vz + qw * tz + qx * ty - qy * tx;
}

/** out = a ∘ b for poses of position, one scale and rotation (the layout of _w). `out` is neither of them. */
function compose(out: Float64Array, a: Float64Array, b: Float64Array): void {
  turnBy(a, b, 0);
  const s = a[W_S];
  out[0] = a[0] + s * turned[0]; out[1] = a[1] + s * turned[1]; out[2] = a[2] + s * turned[2];
  out[W_S] = s * b[W_S];
  const qx = a[W_Q], qy = a[W_Q + 1], qz = a[W_Q + 2], qw = a[W_Q + 3];
  const bx = b[W_Q], by = b[W_Q + 1], bz = b[W_Q + 2], bw = b[W_Q + 3];
  out[W_Q] = qw * bx + qx * bw + qy * bz - qz * by;
  out[W_Q + 1] = qw * by - qx * bz + qy * bw + qz * bx;
  out[W_Q + 2] = qw * bz + qx * by - qy * bx + qz * bw;
  out[W_Q + 3] = qw * bw - qx * bx - qy * by - qz * bz;
}

/** out = the inverse of pose a, whose scale is not 0. */
function invert(out: Float64Array, a: Float64Array): void {
  out[W_S] = 1 / a[W_S];
  out[W_Q] = -a[W_Q]; out[W_Q + 1] = -a[W_Q + 1]; out[W_Q + 2] = -a[W_Q + 2]; out[W_Q + 3] = a[W_Q + 3];
  turnBy(out, a, 0);
  const s = -out[W_S];
  out[0] = s * turned[0]; out[1] = s * turned[1]; out[2] = s * turned[2];
}

/**
 * Takes a packed node as it is now, before it is linked: its frame's pose, each node's movement within the subtree's,
 * and the lights' places before their nodes' movement (the game may have moved them).
 */
function takeAuthored(node: AuthoredNode): void {
  const entries = node._entries, root = entries[0].at, back = new Float64Array(8), direction = new Float64Array(8);
  compose(node._pose, root, node._rest);
  for (const piece of entries) {
    const at = piece.at, same = at.every((v, k) => v === root[k]);
    if (same || root[W_S] === 0) {
      piece.rel.fill(0);
      piece.rel[W_S] = 1; piece.rel[W_Q + 3] = 1;
    } else {
      invert(back, root);
      compose(piece.rel, back, at);
    }
    const light = piece.light, rest = piece.restLight;
    if (!light?.alive || at[W_S] === 0) continue;
    invert(back, at);
    if (light.kind !== 'directional') {
      for (let k = 0; k < 3; k++) direction[k] = light.position[k];
      turnBy(back, direction, 0);
      for (let k = 0; k < 3; k++) rest![k] = back[W_S] * turned[k] + back[k];
    }
    if (light.kind !== 'point') {
      for (let k = 0; k < 3; k++) direction[k] = light.direction[k];
      turnBy(back, direction, 0);
      for (let k = 0; k < 3; k++) rest![3 + k] = turned[k];
    }
  }
}

// ---- the table ------------------------------------------------------------------------------------------------------

class GroupTable implements Groups {
  readonly scene: GroupScene;
  /** Every node, in creation order. */
  private readonly nodes = new Set<SceneNode>();
  private readonly byId = new Map<string, SceneNode>();
  /** Tagged objects, in the order each got its first tag. */
  /** Prefabs read and forget tags here (prefabs.ts). */
  readonly tagged = new Map<Taggable, Set<string>>();
  private readonly tagViews = new WeakMap<Taggable, Tags>();
  /** At this many tagged objects the removed ones are swept, so a game that never asks keeps none for long. */
  private sweepAt = 64;
  /** Nodes marked since the last sync; kept at its high-water length. */
  readonly dirty: (SceneNode | null)[] = [];
  dirtyCount = 0;
  private serial = 0;
  private destroyed = false;

  constructor(scene: GroupScene) {
    this.scene = scene;
    scene.dyn.syncGroups = () => this.sync();
  }

  private sync(): void {
    const list = this.dirty;
    for (let i = 0; i < this.dirtyCount; i++) {
      const n = list[i]!;
      list[i] = null;
      if (!n._dirty || n._dead) continue;
      // A dirty ancestor composes this node with itself.
      let a = n._parent;
      while (a !== null && !a._dirty) a = a._parent;
      if (a !== null) continue;
      if (!n._objectAlive()) { this.drop(n); continue; }
      n._update();
    }
    this.dirtyCount = 0;
  }

  create(options: GroupOptions = {}): SceneNode {
    const parent = options.parent ?? null;
    if (parent !== null) {
      this.own(parent, 'createGroup: parent');
      if (parent._kind !== KIND_GROUP) fail('createGroup: only a group takes children');
      const l = parent._l;
      if (l[SX] !== l[SX + 1] || l[SX] !== l[SX + 2]) refuseStretchedGroup();
      if (depth(parent) + 1 > MAX_GROUP_DEPTH) refuseDepth();
    }
    const { position: p, rotation: r, scale: s } = options;
    if (p !== undefined && !(p.length >= 3 && finite(p[0]) && finite(p[1]) && finite(p[2]))) notFinite('createGroup: position');
    if (r !== undefined && !(r.length >= 3 && finite(r[0]) && finite(r[1]) && finite(r[2]))) notFinite('createGroup: rotation');
    const order = r?.[3] === undefined ? 0 : orderIndex(r[3]);
    const scale = s === undefined ? [1, 1, 1] : typeof s === 'number' ? [s, s, s] : s;
    if (!(scale.length >= 3 && finite(scale[0]) && finite(scale[1]) && finite(scale[2]) && scale[0] >= 0 && scale[1] >= 0 && scale[2] >= 0)) {
      fail('createGroup: scale is a number or three numbers, none negative');
    }
    const node = this.make(options, null, KIND_GROUP);
    const l = node._l;
    if (p !== undefined) { l[PX] = p[0]; l[PX + 1] = p[1]; l[PX + 2] = p[2]; }
    l[SX] = scale[0]; l[SX + 1] = scale[1]; l[SX + 2] = scale[2];
    node._order = order;
    if (r !== undefined) { l[EX] = r[0]; l[EX + 1] = r[1]; l[EX + 2] = r[2]; node._fromAngles(); }
    node._own = options.visible === undefined ? true : !!options.visible;
    if (parent !== null) { node._parent = parent; parent._children.push(node); }
    node._shown = node._own && (parent === null || parent._shown);
    node._mark();
    return node;
  }

  private make(options: LinkOptions, object: Linkable | null, kind: number): SceneNode {
    const { id: wanted, name } = options;
    if (name !== undefined && typeof name !== 'string') fail('group: name must be a string');
    if (wanted !== undefined) {
      if (typeof wanted !== 'string' || wanted === '') fail('group: id must be a non-empty string');
      const old = this.byId.get(wanted);
      if (old !== undefined && !old.alive) this.drop(old);
      if (this.byId.has(wanted)) fail(`group: id '${wanted}' is taken`);
    }
    let id = wanted;
    if (id === undefined) do id = `node-${++this.serial}`; while (this.byId.has(id));
    const node = new SceneNode(this, id, name ?? null, object, kind);
    node.data = options.data;
    this.nodes.add(node);
    this.byId.set(id, node);
    return node;
  }

  private own(node: SceneNode, what: string): void {
    if (!(node instanceof SceneNode)) fail(`${what} must be a group of this scene`);
    node._live();
    if (node._g !== this) fail(`${what} is a group of another scene`);
  }

  add(parent: SceneNode, child: SceneNode | Linkable, options: LinkOptions | undefined): SceneNode {
    if (child === null || typeof child !== 'object') fail('group.add: expected a group, instance, light, camera or packed node');
    let node: SceneNode | undefined;
    if (child instanceof SceneNode) {
      this.own(child, 'group.add: the child');
      if (options !== undefined) fail('group.add: a group keeps its own name, id and data; options are for objects');
      node = child;
    } else {
      node = this.linked(child);
      if (node !== undefined && options !== undefined) fail('group.add: the object is linked already; change its node instead');
    }
    if (node !== undefined) {
      for (let a: SceneNode | null = parent; a !== null; a = a._parent) if (a === node) fail('group.add: a group cannot hang from itself or from its own descendant');
      if (depth(parent) + height(node) > MAX_GROUP_DEPTH) refuseDepth();
      // A child of this group already moves to the end.
      this.reparent(node, parent, false);
      return node;
    }
    if (depth(parent) + 1 > MAX_GROUP_DEPTH) refuseDepth();
    return this.link(parent, child as Linkable, options ?? {});
  }

  /** The node `object` is linked by in this scene. */
  private linked(object: Linkable): SceneNode | undefined {
    const o = object as { _linked?: SceneNode | null };
    const node = 'viewProj' in object ? linkedCameras.get(object) : o._linked;
    if (node === undefined || node === null) return undefined;
    if (node._g !== this) fail('group.add: the object is linked in another scene');
    return node.object === object ? node : fail('group.add: the object belongs to a packed node that is linked already');
  }

  private link(parent: SceneNode, object: Linkable, options: LinkOptions): SceneNode {
    if ('viewProj' in object) return this.linkCamera(parent, object, options);
    if ('_parts' in object) return this.linkAuthored(parent, object, options);
    if ('_root' in object && '_handle' in object) return this.linkInstance(parent, object, options);
    if ('_list' in object) return this.linkLight(parent, object, options);
    return fail('group.add: expected a group, instance, light, camera or packed node');
  }

  private attachNew(parent: SceneNode, node: SceneNode): SceneNode {
    node._parent = parent;
    parent._children.push(node);
    node._shown = node._own && parent._shown;
    node._show();
    node._mark();
    return node;
  }

  private linkInstance(parent: SceneNode, o: Instance, options: LinkOptions): SceneNode {
    if (o._root !== this.scene.objects()) fail('group.add: the instance is of another scene');
    const slot = o._slot(), { dyn, att } = this.scene;
    if (att.count !== 0 && slot < att.slotCapacity && att.rowOf[slot] >= 0) fail('group.add: the instance has a parent; set instance.parent = null first');
    if (o._binding?.body.alive) fail('group.add: the instance follows a physics body; call follow(null) first');
    const node = this.make(options, o, KIND_INSTANCE);
    const l = node._l, t = dyn.transforms, b = slot * 8;
    l[PX] = t[b]; l[PX + 1] = t[b + 1]; l[PX + 2] = t[b + 2];
    for (let k = 0; k < 4; k++) l[QX + k] = t[b + 4 + k];
    const st = dyn.st, stretched = st !== null && st.capable[slot] !== 0;
    for (let k = 0; k < 3; k++) l[SX + k] = stretched ? t[b + 3] * st.ratios[slot * 4 + k] : t[b + 3];
    node._angles = l[QX] === 0 && l[QX + 1] === 0 && l[QX + 2] === 0 && l[QX + 3] === 1;
    node._own = o.visible;
    o._linked = node;
    return this.attachNew(parent, node);
  }

  private linkLight(parent: SceneNode, light: Light, options: LinkOptions): SceneNode {
    if (light._root !== this.scene.lights()) fail('group.add: the light is of another scene');
    if (!light.alive) fail('group.add: the light was removed');
    const list = light._list, i = light.index;
    const node = this.make(options, light, KIND_LIGHT);
    const l = node._l;
    if (list.kind[i] !== LIGHT_DIRECTIONAL) for (let k = 0; k < 3; k++) l[PX + k] = list.f32[i * LIGHT_FLOATS + L_POS + k];
    node._aim = new Float64Array(6);
    for (let k = 0; k < 3; k++) node._aim[k] = list.own[i * LIGHT_OWN + O_DIR + k];
    node._own = light.visible;
    light._linked = node;
    return this.attachNew(parent, node);
  }

  private linkCamera(parent: SceneNode, camera: Camera, options: LinkOptions): SceneNode {
    const node = this.make(options, camera, KIND_CAMERA);
    const l = node._l, aim = node._aim = new Float64Array(6);
    for (let k = 0; k < 3; k++) {
      l[PX + k] = camera.position[k];
      aim[k] = camera.target[k] - camera.position[k];
      aim[3 + k] = camera.up[k];
    }
    linkedCameras.set(camera, node);
    return this.attachNew(parent, node);
  }

  private linkAuthored(parent: SceneNode, authored: AuthoredNode, options: LinkOptions): SceneNode {
    if (!authored.alive) fail('group.add: the packed node was removed');
    const root = this.scene.objects();
    for (const o of authored._parts) {
      if (o._root !== root) fail('group.add: the packed node is in another scene');
      if (o._linked !== null) fail('group.add: a part of this packed node, or of its subtree, is linked already');
    }
    for (const light of authored._lights) {
      if (light._root !== this.scene.lights()) fail('group.add: the packed node is in another scene');
      if (light._linked !== null) fail('group.add: a light of this packed node, or of its subtree, is linked already');
    }
    const parentWorld = parent._computeWorld();
    if (parentWorld[W_S] === 0) fail('group.add: a packed node cannot keep its place under a group of scale 0');
    const node = this.make(options, authored, KIND_AUTHORED);
    takeAuthored(authored);
    setLocalFromWorld(node, authored._pose, parent, 1);
    for (const o of authored._parts) o._linked = node;
    for (const light of authored._lights) light._linked = node;
    return this.attachNew(parent, node);
  }

  /** Moves `node` under `to` (null: to the top, which frees a linked object), keeping its world or its local pose. */
  reparent(node: SceneNode, to: SceneNode | null, keepWorld: boolean): void {
    if (keepWorld) {
      node._computeWorld();
      if (to !== null && to._computeWorld()[W_S] === 0) fail('group: a node cannot keep its world pose under a group of scale 0');
      const was = node._parent === null ? 1 : node._parent._w[W_S];
      setLocalFromWorld(node, node._w, to, was);
    }
    const from = node._parent;
    if (from !== null) from._children.splice(from._children.indexOf(node), 1);
    node._parent = to;
    to?._children.push(node);
    if (to === null && node._kind !== KIND_GROUP) {
      node._compose();
      node._apply();
      node._shown = node._own;
      if (node._kind === KIND_AUTHORED) (node.object as AuthoredNode)._release(node._own);
      else node._show();
      this.drop(node);
      return;
    }
    node._refreshShown();
    node._mark();
  }

  remove(node: SceneNode, release: boolean): void {
    node._prune();
    const children = node._children.slice();
    if (release) {
      const to = node._parent;
      // Refuse before anything changes.
      if (to !== null && to._computeWorld()[W_S] === 0 && children.length !== 0) fail('group.remove: the children cannot keep their places under a group of scale 0');
      for (const child of children) this.reparent(child, to, true);
    } else {
      for (const child of children) if (child.alive) this.remove(child, false);
    }
    const object = node.object;
    this.drop(node);
    if (node._kind === KIND_INSTANCE || node._kind === KIND_LIGHT) (object as Instance | Light).remove();
    else if (node._kind === KIND_AUTHORED) (object as AuthoredNode).remove();
  }

  /** Forgets `node` (its object is left as it is, and is free again). */
  drop(node: SceneNode): void {
    if (node._dead) return;
    node._dead = true;
    node._dirty = false;
    const p = node._parent;
    if (p !== null) p._children.splice(p._children.indexOf(node), 1);
    node._parent = null;
    for (const child of node._children) child._parent = null;
    node._children.length = 0;
    this.nodes.delete(node);
    this.byId.delete(node.id);
    this.tagged.delete(node);
    unlink(node);
  }

  findByName(name: string): SceneNode | null {
    for (const n of this.nodes) if (n._name === name && n.alive) return n;
    return null;
  }

  findAllByName(name: string): SceneNode[] {
    const out: SceneNode[] = [];
    for (const n of this.nodes) if (n._name === name && n.alive) out.push(n);
    return out;
  }

  findById(id: string): SceneNode | null {
    const n = this.byId.get(id);
    return n !== undefined && n.alive ? n : null;
  }

  tags(object: Taggable): Tags {
    if (object === null || typeof object !== 'object') fail('tags: expected a group, instance, light or camera');
    // An object node shares its object's tags.
    if (object instanceof SceneNode) {
      this.own(object, 'tags: the node');
      if (object._kind !== KIND_GROUP && object._kind !== KIND_AUTHORED) return this.tags(object.object as Taggable);
    } else if (!('viewProj' in object)) {
      if (!('alive' in object)) fail('tags: expected a group, instance, light or camera');
      if (!object.alive) fail('tags: the object was removed');
      const root = '_handle' in object ? this.scene.objects() : this.scene.lights();
      if (object._root !== root) fail('tags: the object is of another scene');
    }
    let view = this.tagViews.get(object);
    if (view === undefined) this.tagViews.set(object, view = this.tagView(object));
    return view;
  }

  private tagView(object: Taggable): Tags {
    const check = (): void => {
      if (this.destroyed) fail('tags: the scene was destroyed');
      if ('alive' in object && !object.alive) fail('tags: the object was removed');
    };
    const name = (tag: string): void => {
      if (typeof tag !== 'string' || tag === '') fail('tags: a tag is a non-empty string');
    };
    return {
      add: (...tags) => {
        check();
        tags.forEach(name);
        if (tags.length === 0) return;
        let set = this.tagged.get(object);
        if (set === undefined) {
          if (this.tagged.size >= this.sweepAt) {
            this.sweep();
            this.sweepAt = 2 * this.tagged.size + 64;
          }
          this.tagged.set(object, set = new Set());
        }
        for (const tag of tags) set.add(tag);
      },
      remove: (...tags) => {
        check();
        const set = this.tagged.get(object);
        if (set === undefined) return;
        for (const tag of tags) set.delete(tag);
        if (set.size === 0) this.tagged.delete(object);
      },
      has: (tag) => {
        check();
        return this.tagged.get(object)?.has(tag) === true;
      },
    };
  }

  findByTag(query: TagQuery): Taggable[] {
    const any = query?.any, all = query?.all;
    if (!(any?.length || all?.length)) fail('findByTag: give any: [tags] or all: [tags]');
    this.sweep();
    const out: Taggable[] = [];
    for (const [object, set] of this.tagged) {
      if (any?.length && !any.some(t => set.has(t))) continue;
      if (all?.length && !all.every(t => set.has(t))) continue;
      out.push(object);
    }
    return out;
  }

  roots(): SceneNode[] {
    return [...this.nodes].filter(n => n._parent === null && n.alive);
  }

  tagsOf(object: Taggable): string[] {
    return [...(this.tagged.get(object) ?? [])].sort();
  }

  private sweep(): void {
    for (const object of this.tagged.keys()) if ('alive' in object && !object.alive) this.tagged.delete(object);
  }

  destroy(): void {
    this.destroyed = true;
    for (const n of this.nodes) {
      n._dead = true;
      unlink(n);
      n._parent = null;
      n._children.length = 0;
    }
    this.nodes.clear();
    this.byId.clear();
    this.tagged.clear();
    this.dirty.length = 0;
    this.dirtyCount = 0;
    this.scene.dyn.syncGroups = undefined;
  }
}

/** Takes the node's mark off its object. */
function unlink(node: SceneNode): void {
  switch (node._kind) {
    case KIND_INSTANCE: (node.object as Instance)._linked = null; break;
    case KIND_LIGHT: (node.object as Light)._linked = null; break;
    case KIND_CAMERA: linkedCameras.delete(node.object as Camera); break;
    case KIND_AUTHORED: {
      const a = node.object as AuthoredNode;
      for (const o of a._parts) if (o._linked === node) o._linked = null;
      for (const l of a._lights) if (l._linked === node) l._linked = null;
      break;
    }
    default: break;
  }
}

/** The local pose that gives world pose `w` under `parent`; `was` is the scale of the parent it leaves. */
function setLocalFromWorld(node: SceneNode, w: Float64Array, parent: SceneNode | null, was: number): void {
  const l = node._l;
  const a = parent === null ? null : parent._w;
  const s = a === null ? 1 : a[W_S], qx = a === null ? 0 : -a[W_Q], qy = a === null ? 0 : -a[W_Q + 1], qz = a === null ? 0 : -a[W_Q + 2], qw = a === null ? 1 : a[W_Q + 3];
  const vx = w[0] - (a === null ? 0 : a[0]), vy = w[1] - (a === null ? 0 : a[1]), vz = w[2] - (a === null ? 0 : a[2]);
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  const bx = w[W_Q], by = w[W_Q + 1], bz = w[W_Q + 2], bw = w[W_Q + 3], ws = w[W_S];
  l[PX] = (vx + qw * tx + qy * tz - qz * ty) / s;
  l[PX + 1] = (vy + qw * ty + qz * tx - qx * tz) / s;
  l[PX + 2] = (vz + qw * tz + qx * ty - qy * tx) / s;
  l[QX] = qw * bx + qx * bw + qy * bz - qz * by;
  l[QX + 1] = qw * by - qx * bz + qy * bw + qz * bx;
  l[QX + 2] = qw * bz + qx * by - qy * bx + qz * bw;
  l[QX + 3] = qw * bw - qx * bx - qy * by - qz * bz;
  if (node._kind === KIND_INSTANCE) {
    for (let k = 0; k < 3; k++) l[SX + k] *= was / s;
  } else if (node._kind === KIND_GROUP && (l[SX] !== l[SX + 1] || l[SX] !== l[SX + 2])) {
    for (let k = 0; k < 3; k++) l[SX + k] *= was / s;
  } else {
    l[SX] = l[SX + 1] = l[SX + 2] = ws / s;
  }
  node._angles = false;
}

/** Nodes from the top down to `node`, both counted. */
function depth(node: SceneNode): number {
  let n = 0;
  for (let a: SceneNode | null = node; a !== null; a = a._parent) n++;
  return n;
}

/** Levels of the subtree under `node`, itself counted. */
function height(node: SceneNode): number {
  let h = 0;
  for (const c of node._children) h = Math.max(h, height(c));
  return h + 1;
}

function refuseDepth(): never {
  return fail(`group: a chain of groups is at most ${MAX_GROUP_DEPTH} levels deep`);
}

export function createGroups(scene: GroupScene): Groups {
  return new GroupTable(scene);
}
