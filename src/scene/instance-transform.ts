import { fail } from '../core/assert.ts';
import { fromEuler, type EulerOrder } from '../core/math/quat.ts';
import type { MeshHit } from './mesh-picking.ts';
import type { PrimitiveHit } from './primitive-picking.ts';
import type { RenderBackend } from '../render/backend.ts';
import type { DynamicSet } from '../render/dynamic-draws.ts';
import type { Groups } from './groups.ts';
import type { LightRoot } from './light-object.ts';
import type { Many } from './many.ts';
import type { MeshPicker } from './mesh-picking.ts';
import type { ObjectRoot } from './instance.ts';

/** Named fields for a dynamic instance. Supply at most one rotation representation. */
export interface InstanceTransform {
  position?: ArrayLike<number>;
  /** Euler angles in radians. Defaults to XYZ order. */
  euler?: readonly [x: number, y: number, z: number, order?: EulerOrder];
  /** Unit quaternion [x, y, z, w]. */
  quaternion?: ArrayLike<number>;
  scale?: number | ArrayLike<number>;
}

function checkTransformArray(values: ArrayLike<number>, length: number, name: string): void {
  if (!values || values.length < length) fail(`${name}: expected ${length} numbers`);
  for (let i = 0; i < length; i++) {
    if (typeof values[i] !== 'number' || !Number.isFinite(Math.fround(values[i]))) fail(`${name}[${i}] is not finite`);
  }
}

/** Checks named components before the scene changes any state. Euler conversion reuses the caller's scratch. */
export function readTransformRotation(transform: InstanceTransform, scratch: Float64Array): ArrayLike<number> | undefined {
  const { position, scale, euler, quaternion } = transform;
  if (position !== undefined) checkTransformArray(position, 3, 'transform position');
  if (typeof scale === 'number') {
    if (!Number.isFinite(Math.fround(scale))) fail('transform: expected a finite scale');
  } else if (scale !== undefined) checkTransformArray(scale, 3, 'transform scale');
  if (euler !== undefined) {
    if (quaternion !== undefined) fail('transform: supply either euler or quaternion');
    if (!Number.isFinite(euler[0]) || !Number.isFinite(euler[1]) || !Number.isFinite(euler[2])) fail('transform: expected three finite Euler angles');
    return fromEuler(scratch, euler[0], euler[1], euler[2], euler[3]);
  }
  if (quaternion !== undefined) checkTransformArray(quaternion, 4, 'transform quaternion');
  return quaternion;
}

// The hit records picks fill (MeshHit, PrimitiveHit), apart from the pickers: a game creates and resets them with the
// package's other exports, and a scene that picks nothing loads no picker (mesh-picking.ts, line-picking.ts and
// primitive-picking.ts arrive by dynamic import once MeshDesc.pick or SceneOptions.lines asks for them).

export function createMeshHit(): MeshHit {
  return {
    object: null, block: null, blockIndex: -1, sourceNode: -1, sourceInstance: -1, staticIndex: -1, mesh: -1, submesh: -1, triangle: -1, t: Infinity,
    point: new Float32Array(3), normal: new Float32Array(3), uv: new Float32Array(2),
  };
}

export function resetMeshHit(h: MeshHit): MeshHit {
  h.object = null; h.block = null; h.blockIndex = -1; h.sourceNode = -1; h.sourceInstance = -1; h.staticIndex = -1; h.mesh = -1; h.submesh = -1; h.triangle = -1; h.t = Infinity;
  return h;
}

export function createPrimitiveHit(): PrimitiveHit {
  return { set: -1, handle: 0, kind: null, ordinal: -1, depth: Infinity, distance: Infinity, point: new Float32Array(3) };
}

export function resetPrimitiveHit(h: PrimitiveHit): PrimitiveHit {
  h.set = -1; h.handle = 0; h.kind = null; h.ordinal = -1; h.depth = Infinity; h.distance = Infinity;
  return h;
}

// What addMany (src/scene/many.ts) reaches in a scene: an internal hook, not a member of Scene. This file imports
// nothing at run time, so a game that imports addMany does not pull the scene's code into its start.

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
  /**
   * What the optional entries read of the scene beside its public members: the picker, the blocks of addMany by first
   * slot, the objects, the groups and the light objects (null until first used) for zorzajs/editing and
   * zorzajs/snapshot, and the backend, undefined once the scene is destroyed (zorzajs/compute). A tuple, to keep the
   * scene's start small.
   */
  parts(): readonly [MeshPicker | null, readonly Many[], ObjectRoot | null, Groups | null, LightRoot | null, RenderBackend | undefined];
}

/** The hook of each scene, set by the scene when it is made. */
export const manyHosts = new WeakMap<object, ManyHost>();

// A vector of three numbers that lives in its owner's array. Lights, volumes and emitters hand one out as `position`
// or `direction`: `sun.direction.y = -1` writes the owner's array at once and tells the owner, which marks what it must
// upload. Nothing is copied or built on a write, so a game may move a few such objects every frame.
//
// The setters' bodies allocate nothing (test/scene/live-vector-alloc-probe.ts, under each inlining flag set): they check,
// store and call the owner's callback, which takes no argument, so no number crosses a call inside them. A number the
// game computes and passes to a setter V8 did not inline is boxed at the call, in the game's code, as for any call.
// Instances (src/scene/instance.ts) do not use it: they write thousands of poses a frame through classes of their own.

/** The largest finite float32; a number past it would be stored as Infinity. */
const F32_MAX = 3.4028234663852886e38;

/**
 * Three numbers, x, y and z, kept in an engine-owned array: a write goes straight to the object it belongs to.
 * Reading by index (`v[0]`) and `length` make it an `ArrayLike<number>`, so it can be passed where an array of three
 * is taken. Values are stored as float32. Writes allocate nothing.
 * @example
 * scene.lights.lamp.position.y = 2.5;
 * scene.lights.lamp.position.set(0, 3, -1);
 * scene.lights.sun.direction.copy([0.3, -1, 0.2]);
 */
export class LiveVector implements ArrayLike<number> {
  readonly [index: number]: number;
  /**
   * The owner's array, the index of x in it, what tells the owner, and the name errors give: engine internals. An
   * owner that goes away moves the vector onto a copy of its last values (_detach), so that a kept vector never
   * writes into a slot another object took; its callback then throws.
   */
  _data: Float32Array;
  _at: number;
  readonly _changed: () => void;
  readonly _what: string;

  /** @internal Made by the engine: `what` names the member in errors (`light 'sun': position`). */
  constructor(data: Float32Array, at: number, changed: () => void, what: string) {
    this._data = data;
    this._at = at;
    this._changed = changed;
    this._what = what;
  }

  /** @internal Moves the vector onto a copy of its numbers, away from the owner's array. */
  _detach(): void {
    const o = this._at;
    this._data = this._data.slice(o, o + 3);
    this._at = 0;
  }

  /** Always 3. */
  get length(): 3 { return 3; }

  /**
   * The first number. In the unit of the member: metres for a position.
   * @throws {EngineError} On a value that is not a finite number; the vector keeps its value.
   */
  get x(): number { return this._data[this._at]; }
  set x(v: number) {
    if (typeof v !== 'number' || !(v >= -F32_MAX && v <= F32_MAX)) refuse(this._what, 'x', v);
    this._data[this._at] = v;
    this._changed();
  }

  /**
   * The second number.
   * @throws {EngineError} On a value that is not a finite number; the vector keeps its value.
   */
  get y(): number { return this._data[this._at + 1]; }
  set y(v: number) {
    if (typeof v !== 'number' || !(v >= -F32_MAX && v <= F32_MAX)) refuse(this._what, 'y', v);
    this._data[this._at + 1] = v;
    this._changed();
  }

  /**
   * The third number.
   * @throws {EngineError} On a value that is not a finite number; the vector keeps its value.
   */
  get z(): number { return this._data[this._at + 2]; }
  set z(v: number) {
    if (typeof v !== 'number' || !(v >= -F32_MAX && v <= F32_MAX)) refuse(this._what, 'z', v);
    this._data[this._at + 2] = v;
    this._changed();
  }

  // V8 does not inline numeric getters. Keep the last float and its boxed return value
  // separate so comparing the float does not unbox and rebox the result on every read.
  // Number.MAX_VALUE is outside float32. Object.is distinguishes the two signs of zero.
  #lastX = Number.MAX_VALUE;
  #lastY = Number.MAX_VALUE;
  #lastZ = Number.MAX_VALUE;
  #boxedX?: number;
  #boxedY?: number;
  #boxedZ?: number;

  /** `x`, read by index. */
  get 0(): number {
    const v = this._data[this._at];
    if (!Object.is(v, this.#lastX)) { this.#lastX = v; this.#boxedX = v; }
    return this.#boxedX!;
  }
  /** `y`, read by index. */
  get 1(): number {
    const v = this._data[this._at + 1];
    if (!Object.is(v, this.#lastY)) { this.#lastY = v; this.#boxedY = v; }
    return this.#boxedY!;
  }
  /** `z`, read by index. */
  get 2(): number {
    const v = this._data[this._at + 2];
    if (!Object.is(v, this.#lastZ)) { this.#lastZ = v; this.#boxedZ = v; }
    return this.#boxedZ!;
  }

  /**
   * Writes all three numbers at once; the owner is told once.
   * @returns This vector.
   * @throws {EngineError} When any of the three is not a finite number; then none is written.
   */
  set(x: number, y: number, z: number): this {
    if (typeof x !== 'number' || !(x >= -F32_MAX && x <= F32_MAX)) refuse(this._what, 'x', x);
    if (typeof y !== 'number' || !(y >= -F32_MAX && y <= F32_MAX)) refuse(this._what, 'y', y);
    if (typeof z !== 'number' || !(z >= -F32_MAX && z <= F32_MAX)) refuse(this._what, 'z', z);
    const d = this._data, o = this._at;
    d[o] = x; d[o + 1] = y; d[o + 2] = z;
    this._changed();
    return this;
  }

  /**
   * Writes the first three numbers of `from`: an array, a typed array or another vector. The owner is told once.
   * @returns This vector.
   * @throws {EngineError} When `from` holds fewer than three numbers or one of them is not finite; then none is written.
   */
  copy(from: ArrayLike<number>): this {
    if (Array.isArray(from)) {
      if (!(from.length >= 3)) fail(`${this._what}: expected an array of 3 numbers`);
      const d = this._data, o = this._at;
      const x = from[0], y = from[1], z = from[2];
      if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number'
        || !(x >= -F32_MAX && x <= F32_MAX && y >= -F32_MAX && y <= F32_MAX && z >= -F32_MAX && z <= F32_MAX)) refuseIn(this._what, from);
      d[o] = x; d[o + 1] = y; d[o + 2] = z;
    } else {
      copyNonArray(this, from);
    }
    this._changed();
    return this;
  }
}

// Keep array and non-array input shapes separate for length and indexed reads.
// Pass only references across this call so fractional coordinates stay unboxed.
function copyNonArray(target: LiveVector, from: ArrayLike<number>): void {
  if (from === null || typeof from !== 'object' || !(from.length >= 3)) fail(`${target._what}: expected an array of 3 numbers`);
  const d = target._data, o = target._at;
  if (from instanceof LiveVector) {
    const f = from._data, k = from._at;
    d[o] = f[k]; d[o + 1] = f[k + 1]; d[o + 2] = f[k + 2];
  } else if (from instanceof Float32Array) {
    const x = from[0], y = from[1], z = from[2];
    if (!(x >= -F32_MAX && x <= F32_MAX && y >= -F32_MAX && y <= F32_MAX && z >= -F32_MAX && z <= F32_MAX)) refuseIn(target._what, from);
    d[o] = x; d[o + 1] = y; d[o + 2] = z;
  } else if (from instanceof Float64Array) {
    const x = from[0], y = from[1], z = from[2];
    if (!(x >= -F32_MAX && x <= F32_MAX && y >= -F32_MAX && y <= F32_MAX && z >= -F32_MAX && z <= F32_MAX)) refuseIn(target._what, from);
    d[o] = x; d[o + 1] = y; d[o + 2] = z;
  } else {
    const x = from[0], y = from[1], z = from[2];
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number'
      || !(x >= -F32_MAX && x <= F32_MAX && y >= -F32_MAX && y <= F32_MAX && z >= -F32_MAX && z <= F32_MAX)) refuseIn(target._what, from);
    d[o] = x; d[o + 1] = y; d[o + 2] = z;
  }
}

/** Names the first of three numbers of `from` that is not a finite float32. */
function refuseIn(what: string, from: ArrayLike<unknown>): never {
  for (let k = 0; k < 3; k++) {
    const v = from[k];
    if (typeof v !== 'number' || !(v >= -F32_MAX && v <= F32_MAX)) refuse(what, 'xyz'[k], v);
  }
  return fail(`${what}: expected an array of 3 numbers`);
}

function refuse(what: string, axis: string, v: unknown): never {
  fail(`${what}.${axis}: expected a finite number, got ${String(v)}`);
}
