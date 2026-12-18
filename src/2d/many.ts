// Many sprites on one texture posed from one array, as a function of its own module, so that a
// game that does not call it does not download it. They are not objects each and cannot be picked: a game that needs
// to know which one is under the pointer tests the poses itself, or makes those sprites with addSprite.
import { fail } from '../core/assert.ts';
import type { DrawScene, Scene2D, Texture2D } from './scene.ts';
import type { SpriteOptions2D } from './sprite-objects.ts';

const Q = 14, LIMIT = 2 ** 128 - 2 ** 103;

/** Many sprites on one texture, posed from one array of x, y, rotation triples. */
export class Many2D {
  readonly #scene: DrawScene;
  readonly #slots: Int32Array;
  readonly #serial: number;
  readonly capacity: number;
  /** x, y and clockwise rotation of each sprite. Write it, then call changed(). */
  readonly poses: Float64Array;
  readonly #angles: Float64Array;
  #count: number;

  constructor(scene: DrawScene, slots: Int32Array) {
    this.#scene = scene;
    this.#slots = slots;
    this.#serial = scene.objects.creation[slots[0]];
    this.capacity = slots.length;
    this.#count = this.#serial < 0 ? 0 : slots.length;
    this.poses = new Float64Array(slots.length * 3);
    this.#angles = new Float64Array(slots.length * 3);
    const scalars = scene.objects.scalars;
    for (let i = 0; i < slots.length; i++) {
      const src = slots[i] * 4, dst = i * 3;
      this.poses[dst] = scalars[src];
      this.poses[dst + 1] = scalars[src + 1];
      this.poses[dst + 2] = scalars[src + 2];
      this.#angles[dst + 1] = 1;
    }
  }

  get alive(): boolean {
    const c = this.#scene.objects.creation[this.#slots[0]];
    return c === this.#serial || c === -this.#serial;
  }

  #live(): void {
    if (!this.alive) {
      if (this.#scene.destroyed) fail('2D scene was destroyed');
      fail('2D sprite block was removed');
    }
  }

  /** Sprites drawn, the first `count` of the block. */
  get count(): number { this.#live(); return this.#count; }
  set count(v: number) {
    this.#live();
    if (!Number.isInteger(v) || v < 0 || v > this.capacity) fail('2D sprite block: count must be an integer from 0 to its capacity');
    const scene = this.#scene, slots = this.#slots;
    for (let i = Math.min(v, this.#count); i < Math.max(v, this.#count); i++) scene.itemVisible(slots[i], i < v);
    this.#count = v;
  }

  /** Places sprites first … first + count − 1 from `poses`. */
  changed(first = 0, count = this.#count - first): void {
    this.#live();
    if (!Number.isInteger(first) || !Number.isInteger(count) || first < 0 || count < 0 || first + count > this.capacity) {
      fail('2D sprite block: changed range lies outside the block');
    }
    if (count === 0) return;
    // A later pose can throw after earlier quads were written. Hidden slots
    // are gathered when the visible prefix grows, which already dirties the scene.
    if (first < this.#count) this.#scene.touch();
    const h = this.#scene.objects, slots = this.#slots, poses = this.poses, pose = h.pose;
    pose[4] = h.scalars[slots[0] * 4 + 3];
    for (let i = first; i < first + count; i++) {
      const x = poses[i * 3], y = poses[i * 3 + 1], a = poses[i * 3 + 2];
      if (!(Math.abs(x) < LIMIT && Math.abs(y) < LIMIT && Number.isFinite(a))) fail('2D sprite block: expected finite poses');
      const at = i * 3, angles = this.#angles;
      if (angles[at] !== a) {
        angles[at] = a; angles[at + 1] = Math.cos(a); angles[at + 2] = Math.sin(a);
      }
      pose[0] = x; pose[1] = y; pose[2] = angles[at + 1]; pose[3] = angles[at + 2];
      h.quad(slots[i], false);
    }
  }

  remove(): void {
    if (!this.alive) return;
    const scene = this.#scene, slots = this.#slots;
    for (let i = slots.length - 1; i >= 0; i--) scene.free(slots[i]);
  }
}

/** `count` sprites on one texture of `scene`, posed from one array. */
export function addMany2D(scene: Scene2D, texture: Texture2D, count: number, options: Omit<SpriteOptions2D, 'texture'> = {}): Many2D {
  const s = scene as DrawScene;
  s.checkOpen();
  if (!Number.isInteger(count) || count < 1) fail('2D sprite block: count must be a positive integer');
  const slots = new Int32Array(count);
  const sprite = { ...options, texture };
  let made = 0;
  try {
    for (; made < count; made++) {
      const slot = slots[made] = s.addSprite(sprite).slot;
      // Not an object: the block writes the slot, and the object made on the way is dropped.
      s.objects.owners[slot] = null;
      // Not objects, so not picked.
      s.pickIndex?.removed(slot);
    }
  } catch (error) {
    for (let i = made - 1; i >= 0; i--) s.free(slots[i]);
    throw error;
  }
  const block = new Many2D(s, slots);
  const tables = s.tables(), record = s.textureOf(slots[0]);
  // One block in creation order. The first corner inside the viewport proves the quad intersects it.
  // A partial view, another item or a special shader takes the ordinary culling and batching path.
  if (!s.direct && !record.linear && options.visible !== false && slots.every((slot, i) => slot === i) &&
    tables.count === count && !('addText' in s)) {
    const scratch = s.upload;
    s.direct = () => {
      s.upload = scratch;
      if (!block.alive) { s.direct = undefined; return false; }
      if (tables.count !== count || !block.count) return false;
      const v = s.view, q = s.records;
      for (let i = 0, end = block.count * Q; i < end; i += Q) {
        if (q[i] < v[0] || q[i + 1] < v[1] || q[i] > v[2] || q[i + 1] > v[3]) return false;
      }
      s.upload = q;
      s.batchStart[0] = 0;
      s.batchTexture[0] = record;
      s.batchTexture.fill(null, 1, s.batchCount);
      s.batchCount = s.quadBatches = 1;
      s.visible = block.count;
      return true;
    };
  }
  return block;
}
