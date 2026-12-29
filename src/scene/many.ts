// Many instances of one mesh posed from one array: addMany(scene, 'grass', 10_000). A function of its own module, so a
// game that does not call it does not download it; it reaches the scene through an internal hook (instance-transform.ts).
// The block is not an object each: its instances cannot be given listeners, parents or labels, and a pick names one by
// the block and its index (MeshHit.block, blockIndex). A game that needs those for some of them makes them with scene.add.

import { fail } from '../core/assert.ts';
import { manyHosts, type ManyHost } from './instance-transform.ts';

// Words of the slot table (dynamic-draws.ts SLOT_INFO, S_GEN), repeated here so that this file loads none of it.
const SLOT_INFO = 4, S_GEN = 0;

/**
 * A block of instances of one mesh, made by addMany. Write their poses into `transforms`, 8 numbers an instance in the
 * layout of Scene.transforms (position x, y, z in metres, uniform scale, quaternion x, y, z, w), then call changed().
 */
export class Many {
  /** @internal */
  readonly _host: ManyHost;
  /** @internal The block's first slot. */
  readonly _first: number;
  /** @internal */
  readonly _handle: number;
  /** @internal */
  readonly _gen: number;
  /** Instances in the block. */
  readonly capacity: number;
  /** @internal */
  _count: number;
  /** @internal */
  _base: Float32Array | null = null;
  /** @internal */
  _view: Float32Array | null = null;

  /** @internal */
  constructor(host: ManyHost, first: number, capacity: number) {
    const dyn = host.dyn()!;
    this._host = host; this._first = first; this.capacity = capacity; this._count = capacity;
    this._handle = dyn.handles[first];
    this._gen = dyn.slotInfo[first * SLOT_INFO + S_GEN];
  }

  /** @internal The scene's instances, or a throw once the block was removed or its scene destroyed. */
  _live(): NonNullable<ReturnType<ManyHost['dyn']>> {
    const d = this._host.dyn();
    if (d === null) return fail('addMany: the scene was destroyed');
    if (d.handles[this._first] !== this._handle || d.slotInfo[this._first * SLOT_INFO + S_GEN] !== this._gen) fail('addMany: the block was removed');
    return d;
  }

  /** False once the block was removed, or its scene destroyed. */
  get alive(): boolean {
    const d = this._host.dyn();
    return d !== null && d.handles[this._first] === this._handle && d.slotInfo[this._first * SLOT_INFO + S_GEN] === this._gen;
  }

  /**
   * The block's poses, 8 numbers an instance: position x, y, z in metres, uniform scale, quaternion x, y, z, w (start
   * of instance i: i × 8). The scene replaces its arrays when it grows: read this each frame, do not keep it.
   */
  get transforms(): Float32Array {
    const t = this._live().transforms;
    if (t !== this._base) { this._base = t; this._view = t.subarray(this._first * 8, (this._first + this.capacity) * 8); }
    return this._view!;
  }

  /** Marks instances first … first + count − 1 of the block moved: they are drawn where `transforms` puts them. */
  changed(first = 0, count = this._count - first): void {
    this._live();
    if (!(Number.isInteger(first) && Number.isInteger(count) && first >= 0 && count >= 0 && first + count <= this.capacity)) {
      fail(`addMany: changed(${first}, ${count}) lies outside the block of ${this.capacity}`);
    }
    this._host.moved(this._first + first, count);
  }

  /** The instances drawn: the first `count` of the block; the rest are hidden. 0 to capacity. @default capacity */
  get count(): number { this._live(); return this._count; }
  set count(n: number) {
    this._live();
    if (!(Number.isInteger(n) && n >= 0 && n <= this.capacity)) fail(`addMany: count ${n} must be a whole number from 0 to ${this.capacity}`);
    for (let i = Math.min(n, this._count); i < Math.max(n, this._count); i++) this._host.show(this._first + i, i < n);
    this._count = n;
  }

  /** Removes every instance of the block; their slots are freed at the next frame. False when it was removed already. */
  remove(): boolean {
    if (!this.alive) return false;
    const d = this._host.dyn()!;
    for (let i = this.capacity - 1; i >= 0; i--) this._host.remove(d.handles[this._first + i]);
    return true;
  }
}

/**
 * `count` instances of `mesh` (a name or an index of the scene's meshes) in one block, as three.js's InstancedMesh:
 * one object with one array of poses, for grass, crowds and debris. Each starts at the origin with scale 1, visible.
 * Throws for a destroyed scene, a mesh it does not have, or a count that is not a whole number from 1.
 */
export function addMany(scene: { readonly transforms: Float32Array; readonly maxInstances: number }, mesh: string | number, count: number): Many {
  const host = manyHosts.get(scene) ?? fail('addMany: expected a scene of createScene');
  if (!(Number.isInteger(count) && count >= 1)) fail(`addMany: count ${count} must be a whole number from 1`);
  const block = new Many(host, host.reserve(mesh, count), count);
  host.own(block);
  return block;
}
