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
  readonly #uniform: boolean;
  #count: number;

  constructor(scene: DrawScene, slots: Int32Array) {
    this.#scene = scene;
    this.#slots = slots;
    this.#serial = scene.objects.creation[slots[0]];
    this.capacity = slots.length;
    this.#count = this.#serial < 0 ? 0 : slots.length;
    this.poses = new Float64Array(slots.length * 3);
    this.#angles = new Float64Array(slots.length * 3);
    const { scalars, layout } = scene.objects, base = slots[0] * 4;
    let uniform = true;
    for (let i = 0; i < slots.length; i++) {
      const src = slots[i] * 4, dst = i * 3;
      if (src !== base + 4 * i || layout[src] !== layout[base] || layout[src + 1] !== layout[base + 1] ||
        layout[src + 2] !== layout[base + 2] || layout[src + 3] !== layout[base + 3]) uniform = false;
      this.poses[dst] = scalars[src];
      this.poses[dst + 1] = scalars[src + 1];
      this.poses[dst + 2] = scalars[src + 2];
      this.#angles[dst + 1] = 1;
    }
    this.#uniform = uniform;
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
    const h = this.#scene.objects, slots = this.#slots, poses = this.poses, angles = this.#angles;
    const q = h.quads, layout = h.layout, scale = h.scalars[slots[0] * 4 + 3];
    const end = first + count;
    if (this.#uniform) {
      // The block owns consecutive slots with the same immutable dimensions and anchor.
      const base = slots[0], l = base * 4, px = layout[l], py = layout[l + 1];
      const width = layout[l + 2] * scale, height = layout[l + 3] * scale;
      // |axis| <= dimension and anchors are in [0, 1]. Each range check in quad is
      // bounded by |position| + 2 * (width + height). Keep a large rounding margin.
      if (width + height < LIMIT / 8) {
        // Sample a bounded prefix. Repeating headings can share the existing sine/cosine
        // triples by angle. Independent rotations keep the sequential per-sprite cache.
        let shared = false;
        if (count >= 256) {
          const start = first * 3 + 2;
          for (let j = start + 3; j < start + 256 * 3; j += 3) {
            if (poses[j] === poses[start]) { shared = true; break; }
          }
        }
        for (let at = first * 3, o = (base + first) * Q; first < end; first++, at += 3, o += Q) {
          const x = poses[at], y = poses[at + 1], a = poses[at + 2];
          if (!(Math.abs(x) < LIMIT / 2 && Math.abs(y) < LIMIT / 2 && Number.isFinite(a))) break;
          // Multiplicative hashing chooses a slot only. The full angle decides each hit.
          const key = shared ? ((a * 0x9e3779b1) >>> 24) * 3 : at;
          let c: number, s: number;
          if (Object.is(angles[key], a)) {
            c = angles[key + 1]; s = angles[key + 2];
          } else {
            c = Math.cos(a); s = Math.sin(a);
            angles[key] = a; angles[key + 1] = c; angles[key + 2] = s;
          }
          const xx = c * width, xy = s * width, yx = -s * height, yy = c * height;
          q[o] = x - px * xx - py * yx; q[o + 1] = y - px * xy - py * yy;
          q[o + 2] = xx; q[o + 3] = xy; q[o + 4] = yx; q[o + 5] = yy;
        }
      }
    }
    // Fragmented blocks and extreme coordinates take the ordinary placement checks in order.
    if (first === end) return;
    const pose = h.pose;
    pose[4] = scale;
    for (let i = first, at = first * 3; i < end; i++, at += 3) {
      const x = poses[at], y = poses[at + 1], a = poses[at + 2];
      if (!(Math.abs(x) < LIMIT && Math.abs(y) < LIMIT && Number.isFinite(a))) fail('2D sprite block: expected finite poses');
      if (!Object.is(angles[at], a)) {
        angles[at] = a; angles[at + 1] = Math.cos(a); angles[at + 2] = Math.sin(a);
      }
      pose[0] = x; pose[1] = y; pose[2] = angles[at + 1]; pose[3] = angles[at + 2];
      h.quad(slots[i], false);
    }
  }

  remove(): void {
    if (!this.alive) return;
    const scene = this.#scene, slots = this.#slots;
    (scene.direct as ReturnType<typeof denseBlocks> | undefined)?.detach(this);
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
  const start = slots[0];
  const tables = s.tables();
  if (!s.styles && !('addText' in s) && !s.textureOf(start).linear && start + count === tables.count &&
    slots.every((slot, i) => slot === start + i && tables.order[slot] === slot)) {
    const direct = (s.direct as ReturnType<typeof denseBlocks> | undefined) ?? denseBlocks(s);
    if (direct.capacity === start) {
      s.direct = direct;
      direct.blocks.push(block);
      direct.capacity += count;
    }
  }
  return block;
}

// Blocks that fill the scene in painter order can lend their quad records to the renderer.
// The first gap (a hidden tail or a culled sprite) switches to a compacted stream for that view.
function denseBlocks(s: DrawScene) {
  const tables = s.tables(), scratch = s.upload;
  function gather(): boolean {
    s.upload = scratch;
    const blocks = gather.blocks;
    if (tables.count !== gather.capacity) return false;
    const v = s.view, q = s.records;
    const left = v[0], top = v[1], right = v[2], bottom = v[3];
    let start = 0, written = 0, batches = 0, compact = false;
    for (let k = 0; k < blocks.length; k++) {
      const block = blocks[k];
      if (!block.alive) { s.direct = undefined; return false; }
      const first = written, end = (start + block.count) * Q;
      for (let i = start * Q; i < end; i += Q) {
        const x = q[i], y = q[i + 1];
        if ((x < left && x + Math.max(0, q[i + 2]) + Math.max(0, q[i + 4]) < left) ||
          (x > right && x + Math.min(0, q[i + 2]) + Math.min(0, q[i + 4]) > right) ||
          (y < top && y + Math.max(0, q[i + 3]) + Math.max(0, q[i + 5]) < top) ||
          (y > bottom && y + Math.min(0, q[i + 3]) + Math.min(0, q[i + 5]) > bottom)) continue;
        if (written !== i) {
          if (!compact) {
            for (let j = 0; j < written; j++) scratch[j] = q[j];
            compact = true;
          }
          for (let j = 0; j < Q; j++) scratch[written + j] = q[i + j];
        }
        written += Q;
      }
      const record = s.textureOf(start);
      if (first < written && (!batches || s.batchTexture[batches - 1] !== record)) {
        s.batchStart[batches] = first / Q;
        s.batchTexture[batches++] = record;
      }
      start += block.capacity;
    }
    if (!compact) s.upload = q;
    s.batchTexture.fill(null, batches, s.batchCount);
    s.batchCount = s.quadBatches = batches;
    s.visible = written / Q;
    return true;
  }
  gather.blocks = [] as Many2D[];
  gather.capacity = 0;
  gather.detach = (block: Many2D): void => {
    const index = gather.blocks.indexOf(block);
    if (index < 0) return;
    // The remaining prefix still owns consecutive slots. Later blocks lie beyond a gap.
    while (gather.blocks.length > index) gather.capacity -= gather.blocks.pop()!.capacity;
    // Normal gathering must never compact in place over the scene's records.
    s.upload = scratch;
    if (!index) s.direct = undefined;
  };
  return gather;
}
