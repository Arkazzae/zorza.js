// The objects scene.add returns (src/engine-scene.ts): an Instance whose position, rotation, quaternion and scale write
// the instance's slot in place, so the object keeps no copy of its pose. What it keeps is its handle and the full
// generation count of its slot when it was made (who it is, not its values), and once rotation is used, the three
// angles, their order and the four numbers it last wrote (rotation.y += d needs them).
//
// Every read and write first proves the object still owns its slot: the scene is alive (root.dyn), the slot holds the
// object's handle (not removed) and the slot's generation count is the one it was given (not a later instance whose
// handle repeats after the generation wrapped). Each access reads the scene's arrays afresh, so storage growth, which
// replaces them, cannot leave the object writing a dead array. A removed object, or one of a destroyed scene, throws.
//
// A child (parent at creation, or set later) has its position, rotation and scale in its parent's space: they are its
// attachment offset (src/scene/attachments.ts), which the resolver composes into the slot each frame. worldPosition
// composes that chain on read, so it is right before the frame's resolve too. A group's node writes the slot at the
// frame's sync (groups.ts), so until then an object linked into one reads its last pose.
//
// One angle (rotation.x, .y, .z) is known only from creation without a quaternion or after rotation.set. Any other
// writer of the four quaternion numbers (physics, animation, a bulk array, a parent's removal under 'detach', the
// object's own quaternion.set) makes every one-angle read or write throw until rotation.set: an Euler triple read back
// from a quaternion is not the one the game meant past 90°, and += on it turns the object the wrong way.
//
// Each setter is the check, the store and the mark, and nothing else: the number checks are written inline and the one
// call (pose() or read()) takes no number, so a setter that V8 calls instead of inlining (a large game update uses up the
// inlining budget) does not box its numbers. Numbers that go on into dynamic-draws.ts go through its DRAW_IN.
//
// Pointer events (on, off) keep their listeners here; the code that listens to the canvas and picks is
// instance-events.ts, loaded by the first on().

import { fail } from '../core/assert.ts';
import { makeParamsClass, type Params } from './params-object.ts';
import { hexToLinear } from '../core/math/color.ts';
import type { EulerOrder } from '../core/math/quat.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { DEFAULT_VISIBILITY, viewAt } from '../scene-contract/views.ts';
import { createMeshHit } from './instance-transform.ts';
import {
  checkUniformMeshScale, DRAW_IN, FIELD_IN, INSTANCE_FLOATS, I_LIGHT_MASK, I_MATERIAL, itemOf, markDirty, SCALE_IN, setDynamicCastShadows, setDynamicLightMask, setDynamicMorphWeights, setDynamicVisibility, setDynamicVisible,
  SLOT_INFO, S_GEN, writeDynamicField, writeDynamicScale, writeDynamicTint, writeDynamicUser, writeDynamicUvTransform, writeUniformScale,
  type DynamicSet, type SpawnOptions,
} from '../render/dynamic-draws.ts';
import { attach, detach, readChainWorld, type Attachments } from './attachments.ts';
import type { InstanceTransform } from './instance-transform.ts';
import type { BodyPoseSource } from './body-bindings.ts';
import type { MeshHit } from './mesh-picking.ts';
import type { SceneNode, Tags } from './groups.ts';

interface SceneCore {
  readonly meshArena?: readonly number[];
  readonly arena: Parameters<typeof writeDynamicUvTransform>[1];
  readonly materials: Parameters<typeof writeDynamicUvTransform>[2];
}

/** What the objects call in their scene (src/engine-scene.ts), with its checks. */
export interface ObjectOps {
  /** Spawns an instance and returns its handle; validates the mesh and the options before it takes a slot. */
  spawn(mesh: number | string, options: (SpawnOptions & InstanceTransform) | undefined): number;
  /** Content material `material` on submesh `submesh` (every one when undefined) of live slot `slot`. */
  setMaterial(slot: number, material: number | string, submesh: number | undefined): void;
  /** The content index of the material in the set's slot `slot` (an editable scene numbers them apart). */
  materialOf(slot: number): number | string;
  /** Whether instances of arena mesh `mesh` can be picked (MeshDesc.pick). */
  pickable(mesh: number): boolean;
  /** The tags of one of the scene's objects (SceneOptions.groups). */
  tags(object: Instance): Tags;
  /** Scene.pick. */
  pick(ray: Float32Array, hit: MeshHit, mask?: number): boolean;
  /** The canvas the scene's frames draw into. */
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  /** The camera of the last frame drawn into the canvas, when it showed this scene; else null. */
  camera(): Pick<Camera, 'invViewProj' | 'mask'> | import('../scene-contract/views.ts').PointerViews | null;
}

/** What a scene's objects reach. `dyn` becomes null when the scene is destroyed. */
export interface ObjectRoot {
  dyn: DynamicSet | null;
  readonly att: Attachments;
  readonly core: SceneCore;
  readonly ops: ObjectOps;
  /** The object made by add() for each slot; an entry is trusted only after objectAt's checks. */
  followers: Instance[];
  objects: (Instance | undefined)[];
  /** The pointer events' state once the first on() loaded them (instance-events.ts), else null. */
  events: { stop(): void } | null;
  /** The load of the pointer events' module, from the first on() until it is in. */
  eventsLoading: Promise<void> | null;
  /** The class of `params` (one getter and setter per instance field), made at its first use. */
  paramsClass: (new (o: Instance) => Params) | null;
}

export function createObjectRoot(dyn: DynamicSet, att: Attachments, core: SceneCore, ops: ObjectOps): ObjectRoot {
  const root: ObjectRoot = { dyn, att, core, ops, followers: [], objects: [], events: null, eventsLoading: null, paramsClass: null };
  dyn.releaseObject = slot => {
    const o = root.objects[slot];
    if (o) {
      o._linked?.gone(o);
      unbind(o);
      o._on = null;
      root.objects[slot] = undefined;
    }
  };
  return root;
}

/** The scene's part of destroy(): every object of it refuses from now on, and the canvas listeners go. */
export function releaseObjects(root: ObjectRoot): void {
  for (const o of root.followers) o._binding = null;
  root.followers.length = 0;
  root.dyn = null;
  root.objects = [];
  root.events?.stop();
  root.events = null;
  // A game may retain a view after destruction. Drop the render resources, attachments and canvas callbacks.
  Object.defineProperties(root, {
    core: { value: null }, att: { value: null }, ops: { value: null },
  });
}

// The midpoint from the largest finite float32 to 2**128 rounds to infinity.
const F32_OVERFLOW = 2 ** 128 - 2 ** 103;

/** Fails for a value that is not a finite float32 number (the check is inline in each setter; this only throws). */
function notF32(what: string): never {
  return fail(`${what}: expected a finite float32 value`);
}

function checkF32(v: number, what: string): void {
  if (typeof v !== 'number' || !(v > -F32_OVERFLOW && v < F32_OVERFLOW)) notF32(what);
}

const ORDERS: readonly EulerOrder[] = ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'];

function orderIndex(order: EulerOrder | undefined, keep: number): number {
  if (order === undefined) return keep;
  const i = ORDERS.indexOf(order);
  return i >= 0 ? i : fail(`rotation: order ${String(order)} is not one of XYZ, YXZ, ZXY, ZYX, YZX, XZY`);
}

/** The name of arena mesh `mesh`, for messages. */
function meshName(root: ObjectRoot, mesh: number): string {
  for (const [name, i] of root.core.arena.names) if (i === mesh) return `'${name}'`;
  return String(mesh);
}

// ---- the target of a pose write: the slot, or the attachment offset of a child --------------------------------------

/** Set by target(): the first of the eight pose numbers in the returned array, and the attachment row (−1: the slot). */
let tb = 0, tRow = -1;

function target(o: Instance, slot: number): Float32Array | Float64Array {
  const att = o._root.att;
  if (att.count !== 0 && slot < att.slotCapacity) {
    const r = att.rowOf[slot];
    if (r >= 0) { tb = r * 8; tRow = r; return att.offset; }
  }
  tb = slot * 8; tRow = -1;
  return o._root.dyn!.transforms;
}

/** After a write through target(): the slot is marked moved, or the row's offset changed. */
function marked(o: Instance, slot: number): void {
  if (tRow < 0) { markDirty(o._root.dyn!, slot); return; }
  const att = o._root.att;
  if (att.dirty[tRow] === 0) { att.dirty[tRow] = 1; att.dirtyRows++; }
}

function gone(o: Instance): never {
  return fail(o._root.dyn === null ? 'instance: the scene was destroyed' : 'instance: the object was removed (ask object.alive first)');
}

/** The array holding the object's pose (its slot, or its offset row as a child), from index tb; marks it moved. */
function pose(o: Instance): Float32Array | Float64Array {
  writable(o);
  const s = o._slot(), t = target(o, s);
  marked(o, s);
  return t;
}

/** The same array for a read (nothing marked). */
function read(o: Instance): Float32Array | Float64Array {
  return target(o, o._slot());
}

// ---- views ----------------------------------------------------------------------------------------------------------

/** What every view shares: the object it reads and writes through (each access proves the object owns its slot). */
class View {
  /** @internal */
  readonly _o: Instance;
  constructor(o: Instance) { this._o = o; }
}

/** An instance's position in metres: in the world, or in its parent's space for a child. */
export class Position extends View {
  get x(): number { return read(this._o)[tb]; }
  get y(): number { return read(this._o)[tb + 1]; }
  get z(): number { return read(this._o)[tb + 2]; }
  set x(v: number) { if (typeof v !== 'number' || !(v > -F32_OVERFLOW && v < F32_OVERFLOW)) notF32('position.x'); pose(this._o)[tb] = v; }
  set y(v: number) { if (typeof v !== 'number' || !(v > -F32_OVERFLOW && v < F32_OVERFLOW)) notF32('position.y'); pose(this._o)[tb + 1] = v; }
  set z(v: number) { if (typeof v !== 'number' || !(v > -F32_OVERFLOW && v < F32_OVERFLOW)) notF32('position.z'); pose(this._o)[tb + 2] = v; }
  /** Sets all three, in metres. */
  set(x: number, y: number, z: number): this {
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number'
      || !(x > -F32_OVERFLOW && x < F32_OVERFLOW && y > -F32_OVERFLOW && y < F32_OVERFLOW && z > -F32_OVERFLOW && z < F32_OVERFLOW)) notF32('position.set');
    const t = pose(this._o), b = tb;
    t[b] = x; t[b + 1] = y; t[b + 2] = z;
    return this;
  }
}

/** An instance's rotation as a unit quaternion: in the world, or in its parent's space for a child. */
export class Quaternion extends View {
  get x(): number { return read(this._o)[tb + 4]; }
  get y(): number { return read(this._o)[tb + 5]; }
  get z(): number { return read(this._o)[tb + 6]; }
  get w(): number { return read(this._o)[tb + 7]; }
  /**
   * Sets all four (a unit quaternion; it is drawn as given). One angle of `rotation` reads and writes refuse from now on,
   * until rotation.set gives all three.
   */
  set(x: number, y: number, z: number, w: number): this {
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number' || typeof w !== 'number'
      || !(x > -F32_OVERFLOW && x < F32_OVERFLOW && y > -F32_OVERFLOW && y < F32_OVERFLOW && z > -F32_OVERFLOW && z < F32_OVERFLOW
        && w > -F32_OVERFLOW && w < F32_OVERFLOW)) notF32('quaternion.set');
    const o = this._o, t = pose(o), b = tb + 4;
    t[b] = x; t[b + 1] = y; t[b + 2] = z; t[b + 3] = w;
    // The object's own quaternion write: one angle is unknown from now on, as after any other writer's.
    (o._rotation ??= new Rotation(o)).x_ = Number.NaN;
    return this;
  }
}

/**
 * Euler angles in radians, applied in `order` (intrinsic, as quat.fromEuler and three.js apply them). Keeps the three
 * angles, the order and the four numbers it last wrote, so that rotation.y += d can tell when another writer moved it.
 */
export class Rotation extends View {
  /** @internal NaN in x_: the angles are unknown (another writer, or the object's own quaternion.set, wrote the quaternion). */
  x_ = 0;
  /** @internal */
  y_ = 0;
  /** @internal */
  z_ = 0;
  /** @internal */
  order_ = 0;
  /** @internal The quaternion this object last wrote, as the array holds it. */
  lx = 0;
  /** @internal */
  ly = 0;
  /** @internal */
  lz = 0;
  /** @internal */
  lw = 1;
  /** The order the angles apply in: the last given to rotation.set or at add. @default 'XYZ' */
  get order(): EulerOrder { this._o._slot(); return ORDERS[this.order_]; }
  // The getters and setters call _check and _write, which take and return no number: the angle stays in this object.
  get x(): number { this._check(); return this.x_; }
  get y(): number { this._check(); return this.y_; }
  get z(): number { this._check(); return this.z_; }
  set x(v: number) { this._check(); writable(this._o); if (!(typeof v === 'number' && v - v === 0)) notAngle(); this.x_ = v; this._write(); }
  set y(v: number) { this._check(); writable(this._o); if (!(typeof v === 'number' && v - v === 0)) notAngle(); this.y_ = v; this._write(); }
  set z(v: number) { this._check(); writable(this._o); if (!(typeof v === 'number' && v - v === 0)) notAngle(); this.z_ = v; this._write(); }
  /** Sets all three angles in radians, and the order when given (it is kept for later one-angle writes). */
  set(x: number, y: number, z: number, order?: EulerOrder): this {
    this._o._slot();
    if (!(typeof x === 'number' && typeof y === 'number' && typeof z === 'number' && x - x === 0 && y - y === 0 && z - z === 0)) notAngle();
    writable(this._o);
    this.order_ = orderIndex(order, this.order_);
    this.x_ = x; this.y_ = y; this.z_ = z;
    this._write();
    return this;
  }
  /** @internal The ownership check, then _known. */
  _check(): void { this._known(this._o._slot()); }
  /** @internal Throws unless the angles are known and the quaternion still holds what this object last wrote. */
  _known(slot: number): void {
    if (this.x_ === this.x_) {
      const t = target(this._o, slot), b = tb;
      if (t[b + 4] === this.lx && t[b + 5] === this.ly && t[b + 6] === this.lz && t[b + 7] === this.lw) return;
      this.x_ = Number.NaN;
    }
    // One text for reads and writes: rotation.y += d reads first. The order in both lines is the object's own.
    const order = ORDERS[this.order_];
    fail(`rotation: one angle is unknown once something else set the quaternion (physics, animation, a bulk array or quaternion.set). Read all three with quat.toEuler(out, object.quaternion, '${order}') and set them with object.rotation.set(out[0], out[1], out[2], '${order}')`);
  }
  /** @internal */
  _write(): void {
    const slot = this._o._slot();
    const hx = this.x_ * 0.5, hy = this.y_ * 0.5, hz = this.z_ * 0.5;
    const s1 = Math.sin(hx), c1 = Math.cos(hx), s2 = Math.sin(hy), c2 = Math.cos(hy), s3 = Math.sin(hz), c3 = Math.cos(hz);
    const a = s1 * c2 * c3, b = c1 * s2 * s3, c = c1 * s2 * c3, d = s1 * c2 * s3, e = c1 * c2 * s3, f = s1 * s2 * c3, g = c1 * c2 * c3, h = s1 * s2 * s3;
    let qx: number, qy: number, qz: number, qw: number;
    switch (this.order_) {
      case 0: qx = a + b; qy = c - d; qz = e + f; qw = g - h; break; // XYZ
      case 1: qx = a + b; qy = c - d; qz = e - f; qw = g + h; break; // YXZ
      case 2: qx = a - b; qy = c + d; qz = e + f; qw = g - h; break; // ZXY
      case 3: qx = a - b; qy = c + d; qz = e - f; qw = g + h; break; // ZYX
      case 4: qx = a + b; qy = c + d; qz = e - f; qw = g - h; break; // YZX
      default: qx = a - b; qy = c - d; qz = e + f; qw = g + h; break; // XZY
    }
    const o = this._o, t = target(o, slot), o4 = tb + 4;
    t[o4] = qx; t[o4 + 1] = qy; t[o4 + 2] = qz; t[o4 + 3] = qw;
    // What the array holds now (float32-rounded in a slot): the comparison in _known is exact.
    this.lx = t[o4]; this.ly = t[o4 + 1]; this.lz = t[o4 + 2]; this.lw = t[o4 + 3];
    marked(o, slot);
  }
}

function notAngle(): never {
  return fail('rotation: expected finite radians');
}

/** An instance's scale on each axis (signed; negative is a mirror). Write it through `object.scale = …` or set(). */
export class Scale extends View {
  get x(): number { return axisScale(this._o, 0); }
  get y(): number { return axisScale(this._o, 1); }
  get z(): number { return axisScale(this._o, 2); }
  /** Sets the scale of each axis: `object.scale = [x, y, z]`. */
  set(x: number, y: number, z: number): this {
    const n = SCALE_IN;
    n[0] = x; n[1] = y; n[2] = z;
    this._o.scale = n;
    return this;
  }
}

function axisScale(o: Instance, k: number): number {
  const s = o._slot(), t = target(o, s), b = tb;
  if (tRow >= 0) return t[b + 3] * o._root.att.offsetAxes[tRow * 4 + k];
  const st = o._root.dyn!.st;
  return st !== null && st.capable[s] !== 0 ? t[b + 3] * st.ratios[s * 4 + k] : t[b + 3];
}

function readHexTint(v: string, n = new Float64Array(4)): Float64Array {
  if (!hexToLinear(n, v)) fail(`tint: ${v} is not a colour '#rgb' or '#rrggbb' (names are refused; alpha goes in [r, g, b, a])`);
  n[3] = 1;
  return n;
}

/** An instance's tint, linear numbers multiplied into its material's colour and alpha. */
export class Tint extends View {
  get r(): number { return tintAt(this._o, 0); }
  get g(): number { return tintAt(this._o, 1); }
  get b(): number { return tintAt(this._o, 2); }
  get a(): number { return tintAt(this._o, 3); }
}

function tintAt(o: Instance, k: number): number {
  const s = o._slot();
  return o._root.dyn!.tint[s * 4 + k];
}

/** An instance's place in the world in metres, its parents' poses applied: read-only. */
export class WorldPosition extends View {
  get x(): number { return worldAxis(this._o, 0); }
  get y(): number { return worldAxis(this._o, 1); }
  get z(): number { return worldAxis(this._o, 2); }
}

/** Scratch of worldAxis: the transform layout and three ratios (attachments.ts readChainWorld). */
const worldScratch = new Float64Array(11);

/** The world position composed from the current ancestry (right before the frame's resolve too), else the slot's. */
function worldAxis(o: Instance, k: number): number {
  const s = o._slot(), att = o._root.att, dyn = o._root.dyn!;
  const r = att.count !== 0 && s < att.slotCapacity ? att.rowOf[s] : -1;
  if (r < 0) return dyn.transforms[s * 8 + k];
  readChainWorld(att, dyn, r, worldScratch);
  return worldScratch[k];
}

/**
 * The object's world pose as the frame that follows will draw it: out[0..8) position, uniform scale, quaternion (the
 * transform layout of Scene.transforms), out[8..11) the per-axis ratios (1 1 1 without them). Composed from its parents'
 * current poses, as worldPosition is. Throws for a removed object. Allocation-free.
 */
export function readWorldPose(o: Instance, out: Float64Array): void {
  const s = o._slot(), att = o._root.att, dyn = o._root.dyn!;
  const r = att.count !== 0 && s < att.slotCapacity ? att.rowOf[s] : -1;
  if (r >= 0) { readChainWorld(att, dyn, r, out); return; }
  readSlotPose(dyn, s, out);
}

/**
 * The object's slot as the last frame resolved it: at the end of a frame (after its attachments were resolved) the
 * same numbers readWorldPose gives, without composing a chain. The labels read it after each rendered frame. False,
 * out untouched, for an object that is no longer alive. Allocation-free.
 */
export function readResolvedPose(o: Instance, out: Float64Array): boolean {
  const d = o._root.dyn;
  if (d === null) return false;
  const s = o._handle & d.slotMask;
  if (d.handles[s] !== o._handle || d.slotInfo[s * SLOT_INFO + S_GEN] !== o._gen) return false;
  readSlotPose(d, s, out);
  return true;
}

function readSlotPose(dyn: DynamicSet, s: number, out: Float64Array): void {
  const t = dyn.transforms, b = s * 8, st = dyn.st;
  for (let k = 0; k < 8; k++) out[k] = t[b + k];
  if (st !== null && st.capable[s] !== 0) { const r = st.ratios; out[8] = r[s * 4]; out[9] = r[s * 4 + 1]; out[10] = r[s * 4 + 2]; } else { out[8] = 1; out[9] = 1; out[10] = 1; }
}

/** Two numbers of an instance's UV transform (scale or offset), applied to uv0 after the material's own placement. */
export class UvPair extends View {
  /** @internal 0 for the scale, 2 for the offset. */
  readonly _k: number;
  constructor(o: Instance, k: number) { super(o); this._k = k; }
  get x(): number { return uvAt(this._o, this._k); }
  get y(): number { return uvAt(this._o, this._k + 1); }
  set x(v: number) { if (!(typeof v === 'number' && v > -F32_OVERFLOW && v < F32_OVERFLOW)) notUv(); const n = DRAW_IN; uvNow(this._o); n[this._k] = v; uvWrite(this._o); }
  set y(v: number) { if (!(typeof v === 'number' && v > -F32_OVERFLOW && v < F32_OVERFLOW)) notUv(); const n = DRAW_IN; uvNow(this._o); n[this._k + 1] = v; uvWrite(this._o); }
  /** Sets both: u, then v. */
  set(u: number, v: number): this {
    if (!(typeof u === 'number' && typeof v === 'number' && u > -F32_OVERFLOW && u < F32_OVERFLOW && v > -F32_OVERFLOW && v < F32_OVERFLOW)) notUv();
    const n = DRAW_IN;
    uvNow(this._o);
    n[this._k] = u; n[this._k + 1] = v;
    uvWrite(this._o);
    return this;
  }
}

function notUv(): never {
  return fail('uvScale, uvOffset: expected finite float32 values');
}

function uvAt(o: Instance, k: number): number {
  const s = o._slot(), uvx = o._root.dyn!.uvx;
  return uvx !== null ? uvx.values[s * 4 + k] : k < 2 ? 1 : 0;
}

/** DRAW_IN = the object's current UV transform (scale u, v, offset u, v). */
function uvNow(o: Instance): void {
  const s = o._slot(), uvx = o._root.dyn!.uvx, n = DRAW_IN;
  if (uvx === null) { n[0] = 1; n[1] = 1; n[2] = 0; n[3] = 0; return; }
  const v = uvx.values, b = s * 4;
  n[0] = v[b]; n[1] = v[b + 1]; n[2] = v[b + 2]; n[3] = v[b + 3];
}

function uvWrite(o: Instance): void {
  const root = o._root, s = o._slot();
  writeDynamicUvTransform(root.dyn!, root.core.arena, root.core.materials, s);
}

/** The three values portable shader hooks read as `user`. */
export class UserValues extends View {
  get x(): number { return userAt(this._o, 0); }
  get y(): number { return userAt(this._o, 1); }
  get z(): number { return userAt(this._o, 2); }
  /** Sets all three. */
  set(a: number, b: number, c: number): this {
    if (typeof a !== 'number' || typeof b !== 'number' || typeof c !== 'number'
      || !(a > -F32_OVERFLOW && a < F32_OVERFLOW && b > -F32_OVERFLOW && b < F32_OVERFLOW && c > -F32_OVERFLOW && c < F32_OVERFLOW)) notF32('user.set');
    const n = DRAW_IN, s = this._o._slot();
    n[0] = a; n[1] = b; n[2] = c;
    writeDynamicUser(this._o._root.dyn!, s);
    return this;
  }
}

function userAt(o: Instance, k: number): number {
  const s = o._slot(), u = o._root.dyn!.user;
  return u !== null ? u[s * 3 + k] : 0;
}

/**
 * An instance's values of the scene's instance fields (SceneOptions.instanceFields), by name: a number for an f32, an
 * array of 2 to 4 numbers for a vector. Reading a vector gives a new array.
 */
export type { Params } from './params-object.ts';

/** The class of `params` for the scene of `root`: one accessor per field of its layout. */
function paramsClass(root: ObjectRoot): new (o: Instance) => Params {
  if (root.paramsClass !== null) return root.paramsClass;
  const fl = root.dyn!.fields ?? fail('params: the scene declares no instance fields (SceneOptions.instanceFields)');
  return root.paramsClass = makeParamsClass<Instance>(fl.layout.fields, {
    input: FIELD_IN,
    base: o => o._slot() * fl.layout.floats,
    values: o => o._root.dyn!.fields!.values,
    write: (o, p) => {
      const slot = o._slot();
      writeDynamicField(o._root.dyn!, slot, p.name);
    },
    where: () => 'instance',
  });
}

// ---- events ---------------------------------------------------------------------------------------------------------

/** The pointer events an instance can listen to. */
export type InstanceEventType = 'pointerdown' | 'pointerup' | 'pointermove' | 'pointerover' | 'pointerout' | 'click';

/** Indices of InstanceEventType in Instance's listener lists (instance-events.ts dispatches by them). */
export const EVENT_TYPES: readonly InstanceEventType[] = ['pointerdown', 'pointerup', 'pointermove', 'pointerover', 'pointerout', 'click'];

/**
 * What a pointer listener gets: a new object, with its own `point` and `normal` arrays, for each call, so the listener
 * may keep it (in a variable, a list) and read it later; nothing of the engine writes into it afterwards.
 */
export interface InstancePointerEvent {
  readonly type: InstanceEventType;
  /** The object listened to. */
  readonly object: Instance;
  /**
   * The point of the object under the pointer, in world metres. For `pointerout`, the point of what the pointer is over
   * now, or NaN on each axis when it is over nothing of the scene; likewise `normal` and `distance`.
   */
  readonly point: readonly [number, number, number];
  /** The unit normal of the triangle hit there, in the world, facing its front side. */
  readonly normal: readonly [number, number, number];
  /** Metres from the camera's near plane to the point, along the pointer's ray; Infinity when nothing was hit. */
  readonly distance: number;
  /** CSS pixels from the canvas's left edge. */
  readonly x: number;
  /** CSS pixels from the canvas's top edge. */
  readonly y: number;
  /** The DOM button that changed: 0 main, 1 middle, 2 second; −1 for a move with none. */
  readonly button: number;
}

export type InstancePointerListener = (event: InstancePointerEvent) => void;

// ---- the object -----------------------------------------------------------------------------------------------------

/** Options of scene.add: each may be left out. */
export interface AddOptions {
  /** Metres, in the world, or in the parent's space for a child. @default [0, 0, 0] */
  position?: ArrayLike<number>;
  /**
   * Euler angles in radians and their order, as rotation.set takes them; the object keeps the order for later one-angle
   * writes. Not together with `quaternion`. @default [0, 0, 0, 'XYZ']
   */
  rotation?: readonly [number, number, number] | readonly [number, number, number, EulerOrder];
  /** A unit quaternion [x, y, z, w]. One angle of `rotation` then refuses until rotation.set. @default [0, 0, 0, 1] */
  quaternion?: ArrayLike<number>;
  /**
   * One number for all axes, or three. Three unequal numbers, or a negative one, need `stretch: true` on the mesh.
   * @default 1
   */
  scale?: number | ArrayLike<number>;
  /** The object this one hangs from: its position, rotation and scale are then in the parent's space. @default null */
  parent?: Instance | JointParent | null;
  /** What happens to this object when its parent is removed: removed too, or left where it is. @default 'remove' */
  onParentRemoved?: 'remove' | 'detach';
  /** '#rgb' or '#rrggbb' (sRGB, as colours of materials), or linear [r, g, b] or [r, g, b, a]. @default [1, 1, 1, 1] */
  tint?: string | ArrayLike<number>;
  /** @default true */
  visible?: boolean;
  /** The material of every submesh: a name or index into the scene's materials. @default the mesh's own */
  material?: number | string;
  /** The material of each submesh in order: indices into the scene's materials. @default the mesh's own */
  materials?: readonly number[];
  /** Whether it draws into shadow maps. Blended materials need a hook with positive shadowOpacity. @default true */
  castShadows?: boolean;
  /** Visibility bits: a camera view draws it when they overlap the view's mask. Not 0. @default 1 */
  visibility?: number;
  /** The light channels it receives, bit i for channel i. @default all */
  lightMask?: number;
  /** Three values portable shader hooks read as `user`. @default [0, 0, 0] */
  user?: ArrayLike<number>;
  /** Values of the scene's instance fields by name (SceneOptions.instanceFields). @default each field's own default */
  params?: Readonly<Record<string, number | readonly number[]>>;
  /** Morph weights, one per target of a mesh with morph targets. @default MorphDesc.weights */
  morphWeights?: ArrayLike<number>;
  /** First joint of this instance in the scene's joint buffer (a skinned mesh). @default 0 */
  jointOffset?: number;
}

interface FollowBody {
  readonly world: BodyPoseSource;
  readonly id: number;
  readonly alive: boolean;
}

interface Binding {
  index: number;
  body: FollowBody;
  interpolate: boolean;
  x: number;
  y: number;
  z: number;
}

const bodyPose = new Float64Array(7);

function unbind(o: Instance): void {
  if (!o._binding) return;
  const list = o._root.followers, i = o._binding.index;
  o._binding = null;
  list[i] = list[list.length - 1];
  list.pop();
  if (i < list.length) list[i]._binding!.index = i;
  if (!list.length) o._root.dyn!.syncFollowers = undefined;
}

function writable(o: Instance): void {
  if (o._linked !== null) fail('instance: it is in a group; move the node that group.add returned, or detach it first');
  if (o._binding?.body.alive) fail('instance: call object.follow(null) before changing its pose or parent');
  if (o._binding) unbind(o);
}

function syncFollowers(root: ObjectRoot): void {
  const d = root.dyn!, t = d.transforms, p = bodyPose;
  for (let i = root.followers.length - 1; i >= 0; i--) {
    const o = root.followers[i], b = o._binding!, body = b.body;
    if (!o.alive || !body.alive || !body.world.writePose(body.id, p, b.interpolate)) {
      unbind(o);
      continue;
    }
    const slot = o.slot, k = slot * 8;
    const x = p[3], y = p[4], z = p[5], w = p[6];
    // Rotate the local offset by the body's quaternion.
    const u = 2 * (y * b.z - z * b.y), v = 2 * (z * b.x - x * b.z), r = 2 * (x * b.y - y * b.x);
    t[k] = p[0] + b.x + w * u + y * r - z * v;
    t[k + 1] = p[1] + b.y + w * v + z * u - x * r;
    t[k + 2] = p[2] + b.z + w * r + x * v - y * u;
    t[k + 4] = x; t[k + 5] = y; t[k + 6] = z; t[k + 7] = w;
    (o._rotation ??= new Rotation(o)).x_ = Number.NaN;
    markDirty(d, slot);
  }
}

/**
 * One instance of a mesh in a scene, made by scene.add. Its members read and write the scene's arrays at once. Every
 * member but `alive`, `remove` and `off` throws once the object was removed or its scene destroyed.
 */
export interface JointParent {
  readonly onParentRemoved?: 'remove' | 'detach';
  readonly owner: Instance;
  readonly source: import('./attachments.ts').JointSource;
  readonly index: number;
}

export class Instance {
  /** @internal The source of a copy of a mesh a pack kept once; a pick names it (MeshHit.sourceNode). */
  declare _source?: import('../scene-contract/content-types.ts').MeshPlacement;
  /** @internal A hit on a part belongs to its whole model. */
  _modelOwner?: Instance;
  /** @internal */
  _binding: Binding | null = null;
  /** @internal The group node that places it (groups.ts), else null. */
  _linked: SceneNode | null = null;

  /**
   * Copy a physics body's pose each frame before children move. The offset is in metres in the body's frame.
   * Interpolation defaults to true. A removed body or follow(null) leaves the last pose in place.
   */
  follow(body: FollowBody | null, options?: { interpolate?: boolean; offset?: ArrayLike<number> }): this {
    const slot = this._slot();
    if (body === null) { unbind(this); return this; }
    if (this._linked !== null) writable(this);
    if (!body.alive) fail('follow: expected a live body');
    // The parent handle may have died before the attachment is flushed.
    if (this._root.att.rowOf[slot] >= 0) fail('follow: set object.parent = null first');
    const a = options?.offset, x = a ? a[0] : 0, y = a ? a[1] : 0, z = a ? a[2] : 0;
    checkF32(x, 'follow offset'); checkF32(y, 'follow offset'); checkF32(z, 'follow offset');
    const root = this._root;
    const index = this._binding?.index ?? root.followers.push(this) - 1;
    this._binding = { index, body, interpolate: options?.interpolate ?? true, x, y, z };
    root.dyn!.syncFollowers ??= () => syncFollowers(root);
    return this;
  }

  /** @internal The renderer's packed handle. */
  readonly _handle: number;
  /** @internal */
  readonly _root: ObjectRoot;
  /** @internal The slot's full generation count when the object was made (S_GEN). */
  readonly _gen: number;
  /** @internal */
  _position: Position | null = null;
  /** @internal */
  _rotation: Rotation | null = null;
  /** @internal */
  _quaternion: Quaternion | null = null;
  /** @internal */
  _scale: Scale | null = null;
  /** @internal */
  _tint: Tint | null = null;
  /** @internal */
  _world: WorldPosition | null = null;
  /** @internal */
  _uvScale: UvPair | null = null;
  /** @internal */
  _uvOffset: UvPair | null = null;
  /** @internal */
  _user: UserValues | null = null;
  /** @internal */
  _params: Params | null = null;
  /** @internal Listeners by EVENT_TYPES index, from the first on(). */
  _on: InstancePointerListener[][] | null = null;

  /** @internal */
  constructor(root: ObjectRoot, handle: number) {
    const dyn = root.dyn!, slot = handle & dyn.slotMask;
    this._handle = handle;
    this._root = root;
    this._gen = dyn.slotInfo[slot * SLOT_INFO + S_GEN];
  }

  /** @internal The object's slot, or a throw when it no longer owns one. */
  _slot(): number {
    const d = this._root.dyn;
    if (d === null) return gone(this);
    const h = this._handle, s = h & d.slotMask;
    if (d.handles[s] !== h || d.slotInfo[s * SLOT_INFO + S_GEN] !== this._gen) return gone(this);
    return s;
  }

  /** False once the object was removed (by remove(), with its parent, or with its scene). @default true */
  get alive(): boolean {
    const d = this._root.dyn;
    if (d === null) return false;
    const s = this._handle & d.slotMask;
    return d.handles[s] === this._handle && d.slotInfo[s * SLOT_INFO + S_GEN] === this._gen;
  }

  /** Its slot in the scene's bulk arrays: Scene.transforms from slot × 8, Scene.stretch from slot × 4. */
  get slot(): number { return this._slot(); }

  /** Its position in metres: in the world, or in the parent's space for a child. @default [0, 0, 0] */
  get position(): Position { this._slot(); return this._position ??= new Position(this); }
  /** Its rotation as Euler angles in radians, in the parent's space for a child. @default [0, 0, 0, 'XYZ'] */
  get rotation(): Rotation { this._slot(); return this._rotation ??= new Rotation(this); }
  /** Its rotation as a unit quaternion, in the parent's space for a child. @default [0, 0, 0, 1] */
  get quaternion(): Quaternion { this._slot(); return this._quaternion ??= new Quaternion(this); }
  /** Its scale on each axis, in the parent's space for a child. @default 1 */
  get scale(): Scale { this._slot(); return this._scale ??= new Scale(this); }
  /**
   * One number for all three axes, or three numbers. Three unequal numbers or a negative one need `stretch: true` on the
   * mesh, and throw otherwise.
   */
  set scale(v: number | ArrayLike<number>) {
    const s = this._slot(), dyn = this._root.dyn!;
    if (typeof v === 'number') {
      if (!(v > -F32_OVERFLOW && v < F32_OVERFLOW)) notF32('scale');
      // The common case stays a check, a store and a mark: a negative scale, a stretch scene or a child go to their own call.
      if (v < 0 || dyn.st !== null || this._linked !== null) { this._scaleSlow(s, v); return; }
      const t = target(this, s);
      if (tRow >= 0) { this._scaleSlow(s, v); return; }
      t[tb + 3] = v;
      markDirty(dyn, s);
      return;
    }
    if (v === null || typeof v !== 'object' || !(v.length >= 3)) fail('scale: expected a number or three numbers');
    const x = v[0], y = v[1], z = v[2];
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number'
      || !(x > -F32_OVERFLOW && x < F32_OVERFLOW && y > -F32_OVERFLOW && y < F32_OVERFLOW && z > -F32_OVERFLOW && z < F32_OVERFLOW)) notF32('scale');
    if (this._linked !== null) writable(this);
    const t = target(this, s), row = tRow;
    if (row < 0) {
      const n = DRAW_IN;
      n[0] = x; n[1] = y; n[2] = z;
      writeDynamicScale(dyn, s, this._root.core.arena.names);
      return;
    }
    // A child: the offset's uniform scale is the largest |component|, its factors the components divided by it.
    const att = this._root.att;
    if (att.kind[row] === 0 && (x !== y || y !== z || x < 0)) checkUniformMeshScale(dyn.mesh[s], this._root.core.arena.names, x, y, z);
    const m = Math.max(Math.abs(x), Math.abs(y), Math.abs(z)), a = att.offsetAxes, a4 = row * 4;
    t[row * 8 + 3] = m;
    a[a4] = m > 0 ? x / m : 1; a[a4 + 1] = m > 0 ? y / m : 1; a[a4 + 2] = m > 0 ? z / m : 1;
    if (att.dirty[row] === 0) { att.dirty[row] = 1; att.dirtyRows++; }
  }

  /** @internal A negative uniform scale (needs a stretch-capable mesh), a scene with per-axis scale, or a child. */
  _scaleSlow(s: number, v: number): void {
    if (this._linked !== null) writable(this);
    const dyn = this._root.dyn!, t = target(this, s), b = tb, row = tRow;
    if (row >= 0) {
      const att = this._root.att;
      if (v < 0 && att.kind[row] === 0) checkUniformMeshScale(dyn.mesh[s], this._root.core.arena.names, v, v, v);
      t[b + 3] = v;
      const a = att.offsetAxes, a4 = row * 4;
      a[a4] = 1; a[a4 + 1] = 1; a[a4 + 2] = 1;
      if (att.dirty[row] === 0) { att.dirty[row] = 1; att.dirtyRows++; }
      return;
    }
    if (v < 0 && !dyn.st?.capable[s]) checkUniformMeshScale(dyn.mesh[s], this._root.core.arena.names, v, v, v);
    if (dyn.st === null) t[b + 3] = v; else writeUniformScale(dyn, s, v);
    markDirty(dyn, s);
  }

  /** Its tint: linear numbers multiplied into the material's base colour and alpha. @default [1, 1, 1, 1] */
  get tint(): Tint { this._slot(); return this._tint ??= new Tint(this); }
  /**
   * '#rgb' or '#rrggbb' (sRGB, converted to linear numbers; alpha 1), or linear [r, g, b] or [r, g, b, a] (they may
   * exceed 1). Colour names are refused.
   */
  set tint(v: string | ArrayLike<number>) {
    const s = this._slot(), n = DRAW_IN;
    if (typeof v === 'string') {
      readHexTint(v, n);
    } else {
      if (v === null || typeof v !== 'object' || !(v.length >= 3)) fail('tint: expected \'#rgb\', \'#rrggbb\' or 3 or 4 linear numbers');
      checkF32(v[0], 'tint'); checkF32(v[1], 'tint'); checkF32(v[2], 'tint');
      const a = v.length > 3 ? v[3] : 1;
      checkF32(a, 'tint');
      n[0] = v[0]; n[1] = v[1]; n[2] = v[2]; n[3] = a;
    }
    writeDynamicTint(this._root.dyn!, s);
  }

  /** Whether it is drawn (and casts its shadow). Takes the truth value: 1 shows it, 0 and '' hide it. @default true */
  get visible(): boolean {
    const slot = this._slot();
    return this._linked?.ownsVisible === true ? this._linked.visible : this._root.dyn!.visible[slot] !== 0;
  }
  set visible(v: boolean) {
    this._slot();
    // In a group this is the object's own flag: a hidden ancestor still hides it.
    if (this._linked?.ownsVisible === true) this._linked.visible = !!v;
    else this._applyVisible(!!v);
  }

  /** @internal Shows or hides the slot. */
  _applyVisible(v: boolean): void {
    const s = this._slot();
    setDynamicVisible(this._root.dyn!, this._root.core.arena, s, v);
  }

  /**
   * Whether it casts shadows. A material that casts none stays out of the maps either way. Takes the truth
   * value. From 0.9.0. @default true
   */
  get castShadows(): boolean { const s = this._slot(); return this._root.dyn!.castShadow[s] !== 0; }
  set castShadows(v: boolean) { const s = this._slot(); setDynamicCastShadows(this._root.dyn!, s, v); }

  /** Its visibility bits, tested against each camera view's and pick's mask: a non-zero 32-bit integer. From 0.9.0. @default 1 */
  get visibility(): number { const s = this._slot(); return this._root.dyn!.visibility?.[s] ?? DEFAULT_VISIBILITY; }
  set visibility(bits: number) { const s = this._slot(); setDynamicVisibility(this._root.dyn!, s, bits); }

  /** Its light channels: a light reaches it when the two masks share a bit. From 0.9.0. @default 0xffffffff */
  get lightMask(): number {
    const s = this._slot(), dyn = this._root.dyn!;
    return dyn.recordsU32[itemOf(dyn, s, 0) * INSTANCE_FLOATS + I_LIGHT_MASK];
  }
  set lightMask(mask: number) { const s = this._slot(); setDynamicLightMask(this._root.dyn!, s, mask); }

  /** Its tags (scene.findByTag); the scene needs SceneOptions.groups. */
  get tags(): Tags { this._slot(); return this._root.ops.tags(this); }

  /** The material of its first submesh (a name or index into the scene's materials); writing sets every submesh's. */
  get material(): number | string {
    const s = this._slot(), dyn = this._root.dyn!;
    return this._root.ops.materialOf(dyn.recordsU32[itemOf(dyn, s, 0) * INSTANCE_FLOATS + I_MATERIAL]);
  }
  set material(m: number | string) {
    const s = this._slot();
    this._root.ops.setMaterial(s, m, undefined);
  }

  /** Sets the material of submesh `submesh` alone (a name or index into the scene's materials). */
  setMaterial(material: number | string, submesh: number): void {
    const s = this._slot();
    if (!(Number.isInteger(submesh) && submesh >= 0)) fail(`setMaterial: submesh ${submesh} must be a whole number from 0`);
    this._root.ops.setMaterial(s, material, submesh);
  }

  /** The scale of its UV transform, applied to uv0 after the material's placement. @default [1, 1] */
  get uvScale(): UvPair { this._slot(); return this._uvScale ??= new UvPair(this, 0); }
  /** The offset of its UV transform, applied after uvScale. @default [0, 0] */
  get uvOffset(): UvPair { this._slot(); return this._uvOffset ??= new UvPair(this, 2); }

  /** The three values portable shader hooks read as `user`. @default [0, 0, 0] */
  get user(): UserValues { this._slot(); return this._user ??= new UserValues(this); }

  /**
   * Its values of the scene's instance fields (SceneOptions.instanceFields) by name: `object.params.glow = 0.5`, a
   * vector as an array. Throws in a scene without instance fields, and for a field that it does not declare.
   */
  get params(): Params { this._slot(); return this._params ??= new (paramsClass(this._root))(this); }

  /**
   * Morph weights of a mesh with morph targets, from target `offset` on: weights[i] goes to target offset + i. A mesh
   * without targets ignores them.
   */
  setMorphWeights(weights: ArrayLike<number>, offset = 0): void {
    const s = this._slot();
    setDynamicMorphWeights(this._root.dyn!, s, weights, offset);
  }

  /**
   * Its place in the world in metres, its parents' poses applied: for a child of an object, as the next frame draws it.
   * An object in a group (group.add), and a child of one, reads what the last frame wrote: the node's worldPosition is
   * the current one. Read-only.
   */
  get worldPosition(): WorldPosition { this._slot(); return this._world ??= new WorldPosition(this); }

  /** The object it hangs from, or null. A parent that scene.add did not make reads as null. @default null */
  get parent(): Instance | null {
    const s = this._slot(), att = this._root.att;
    const r = att.count !== 0 && s < att.slotCapacity ? att.rowOf[s] : -1;
    return r < 0 ? null : objectAt(this._root, this._root.dyn!.handles[att.parent[r]]);
  }
  /**
   * Hangs this object from `p`: its position, rotation and scale keep their numbers and are from now on in p's space (as
   * three.js's parent.add). null takes it down where it is in the world: its numbers become its world pose. A parent
   * whose mesh says `stretch: true` needs a child whose mesh says it too. Chains are at most 8 deep.
   */
  set parent(p: Instance | JointParent | null) {
    const s = this._slot(), att = this._root.att;
    if (p === null) { detach(att, this._root.dyn!, this._handle); return; }
    const r = att.count !== 0 && s < att.slotCapacity ? att.rowOf[s] : -1;
    const previous = r >= 0 && att.policy[r] === 1 ? 'detach' : 'remove';
    this._attach(p, p instanceof Instance ? previous : p?.onParentRemoved ?? previous);
  }
  /** @internal The parent setter with the policy for the parent's removal: AddOptions.onParentRemoved, or the row's own. */
  _attach(parent: Instance | JointParent, policy: 'remove' | 'detach'): void {
    const s = this._slot(), dyn = this._root.dyn!, att = this._root.att;
    writable(this);
    const joint = parent instanceof Instance ? undefined : parent;
    const p = parent instanceof Instance ? parent : parent?.owner;
    if (!(p instanceof Instance)) fail('parent: expected an object of scene.add, or null');
    if (p._root !== this._root) fail('parent: the parent is in another scene');
    p._slot();
    const t = target(this, s), b = tb, row = tRow;
    const offset = PARENT_OFFSET;
    for (let k = 0; k < 8; k++) offset[k] = t[b + k];
    if (row >= 0) { const a = att.offsetAxes; offset[8] = a[row * 4]; offset[9] = a[row * 4 + 1]; offset[10] = a[row * 4 + 2]; }
    else { const st = dyn.st; if (st !== null && st.capable[s] !== 0) { offset[8] = st.ratios[s * 4]; offset[9] = st.ratios[s * 4 + 1]; offset[10] = st.ratios[s * 4 + 2]; } else { offset[8] = 1; offset[9] = 1; offset[10] = 1; } }
    attach(att, dyn, this._handle, p._handle, { offset, joint, onParentRemoved: policy });
  }

  /**
   * Removes the object, and its children that were added with onParentRemoved 'remove'. It is not alive from this call
   * on; its slot is reused after the next frame. False when it was removed already.
   */
  remove(): boolean {
    const root = this._root, d = root.dyn;
    if (d === null) return false;
    const h = this._handle, s = h & d.slotMask;
    if (d.handles[s] !== h || d.slotInfo[s * SLOT_INFO + S_GEN] !== this._gen) return false;
    if (root.objects[s] === this) root.objects[s] = undefined;
    this._linked?.gone(this);
    unbind(this);
    this._on = null;
    // despawnDynamic, written out: the handle is dead from here, the slot is released at the frame's flush.
    d.handles[s] = 0;
    d.staticSlot[s] = 0;
    d.pending[d.pendingCount++] = s;
    d.alive--;
    return true;
  }

  /**
   * Calls `fn` when the pointer acts on this object: 'pointerdown', 'pointerup', 'pointermove', 'pointerover' (it came
   * over the object), 'pointerout' (it left it), 'click' (down and up on the same object). The object's mesh must say
   * `pick: true`. Hits come from Scene.pick through the camera of the last frame that showed the scene in the canvas,
   * and only the nearest hit receives the event. A pickable static in front blocks it. Events do not bubble to parents.
   * A touch gives no 'pointerover' without a press.
   * The first on() of a scene loads the code that listens to the canvas.
   */
  on(type: InstanceEventType, fn: InstancePointerListener): this {
    const s = this._slot(), root = this._root;
    const i = EVENT_TYPES.indexOf(type);
    if (i < 0) fail(`on: no event ${String(type)}; one of ${EVENT_TYPES.join(', ')}`);
    if (typeof fn !== 'function') fail('on: expected a function');
    const mesh = root.dyn!.mesh[s];
    if (!root.ops.pickable(mesh)) fail(`on: the pointer cannot hit mesh ${meshName(root, mesh)}: add pick: true to it in the scene's content ({ ...mesh, pick: true })`);
    (this._on ??= [[], [], [], [], [], []])[i].push(fn);
    if (root.events === null && root.eventsLoading === null) loadEvents(root);
    return this;
  }

  /** Stops calling `fn` for `type`. Nothing happens when it was not listening, or when the object is gone. */
  off(type: InstanceEventType, fn: InstancePointerListener): this {
    const list = this._on?.[EVENT_TYPES.indexOf(type)];
    if (list !== undefined) { const k = list.indexOf(fn); if (k >= 0) list.splice(k, 1); }
    return this;
  }
}

/** The offset a new parent gets (attach copies it at once). */
const PARENT_OFFSET = new Float64Array(11);

function loadEvents(root: ObjectRoot): void {
  root.eventsLoading = import('./instance-events.ts').then((m) => {
    root.eventsLoading = null;
    if (root.dyn !== null && root.events === null) root.events = m.startEvents(root, { viewAt, createMeshHit });
  }, (e: unknown) => {
    root.eventsLoading = null;
    console.error('[zorza] on: the pointer events did not load', e);
  });
}

/** The live object made by add() for `handle`, or null (dead handle, slot reused by another, or not made by add()). */
export function objectAt(root: ObjectRoot, handle: number): Instance | null {
  const d = root.dyn;
  if (d === null || handle <= 0) return null;
  const s = handle & d.slotMask, o = root.objects[s];
  return o !== undefined && o._handle === handle && o.alive ? o._modelOwner ?? o : null;
}

/** scene.add: an instance of `mesh` (a name or an index of the scene's meshes) with `options`. */
export function addObject(root: ObjectRoot, mesh: number | string, options?: AddOptions): Instance {
  if (root.dyn === null) fail('add: the scene was destroyed');
  if (typeof mesh !== 'string' && typeof mesh !== 'number') fail('add: expected the name or the index of a mesh');
  const parent = options?.parent ?? null;
  if (parent !== null) {
    const owner = parent instanceof Instance ? parent : parent?.owner;
    if (!(owner instanceof Instance)) fail('add: parent must be an object of scene.add');
    if (owner._root !== root) fail('add: the parent is in another scene');
    owner._slot();
  }
  const rotation = options?.rotation;
  if (rotation !== undefined && options!.quaternion !== undefined) fail('add: give rotation or quaternion, not both');
  if (rotation !== undefined && !(Array.isArray(rotation) && rotation.length >= 3)) fail('add: rotation is [x, y, z] or [x, y, z, order]');
  const tint = options?.tint, params = options?.params;
  // The options go to the spawn as they are; only the names that differ get a copy (rotation, params, a tint by text).
  let spawn = options as (SpawnOptions & InstanceTransform) | undefined;
  if (rotation !== undefined || params !== undefined || typeof tint === 'string') {
    spawn = { ...options, euler: rotation as readonly [number, number, number, EulerOrder?] | undefined, fields: params, tint: typeof tint === 'string' ? readHexTint(tint) : tint };
    if (rotation !== undefined) orderIndex(rotation[3] as EulerOrder | undefined, 0);
  }
  const handle = root.ops.spawn(mesh, spawn);
  const o = register(root, handle);
  if (rotation !== undefined || options?.quaternion !== undefined) {
    const r = o._rotation = new Rotation(o);
    const dyn = root.dyn, t = dyn.transforms, b = (handle & dyn.slotMask) * 8 + 4;
    if (rotation !== undefined) {
      r.order_ = orderIndex(rotation[3] as EulerOrder | undefined, 0);
      r.x_ = rotation[0]; r.y_ = rotation[1]; r.z_ = rotation[2];
      r.lx = t[b]; r.ly = t[b + 1]; r.lz = t[b + 2]; r.lw = t[b + 3];
    } else {
      r.x_ = Number.NaN;
    }
  }
  if (options?.material !== undefined) {
    try { o.material = options.material; }
    catch (error) { o.remove(); throw error; }
  }
  if (parent !== null) {
    try {
      o._attach(parent, options!.onParentRemoved ?? (parent instanceof Instance ? 'remove' : parent.onParentRemoved ?? 'remove'));
    } catch (e) {
      o.remove();
      throw e;
    }
  }
  return o;
}

function register(root: ObjectRoot, handle: number): Instance {
  const o = new Instance(root, handle);
  const s = handle & root.dyn!.slotMask;
  while (root.objects.length <= s) root.objects.push(undefined);
  root.objects[s] = o;
  return o;
}
