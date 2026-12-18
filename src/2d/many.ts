// Many sprites on one texture posed from one array, as a function of its own module, so that a
// game that does not call it does not download it. They are not objects each and cannot be picked: a game that needs
// to know which one is under the pointer tests the poses itself, or makes those sprites with addSprite.
import { fail } from '../core/assert.ts';
import type { DrawScene, Scene2D, Texture2D } from './scene.ts';
import type { SpriteOptions2D } from './sprite-objects.ts';

const Q = 14, LIMIT = 2 ** 128 - 2 ** 103, TURN = 2 * Math.PI;
const MIN_BLOCK = 256, MAX_EXTENT = 65536;

// Each batch shares four strip vertices (local xy, uv, tint). All pose triples precede
// the vertices so that both backends can upload the whole scene in one contiguous write.
export interface PackedBlocks {
  bytes: number;
  plain?: boolean;
  draw(scene: Pick<DrawScene, 'buffer' | 'batchStart' | 'batchTexture' | 'batchCount' | 'visible' | 'packed'>,
    projection: Float32Array, pass?: GPURenderPassEncoder): void;
}

type Base = import('./renderer.ts').Renderer2D['base'];
const pipelines = new WeakMap<Base, Promise<PackedBlocks['draw'] | undefined>>();

async function load(base: Base, view: NonNullable<DrawScene['link']>['viewport']) {
  // A synchronous draw (even of another scene) can finish before the import does.
  try {
    if ('gpu' in base) {
      const module = await import('./many-webgpu.ts');
      if (!view.frame) return await module.createBlockDraw(base);
    } else {
      const module = await import('./many-gl.ts');
      if (!view.frame) return await module.createBlockDraw(base);
    }
  } catch (error) {
    // This optimisation is optional. Leave ordinary quads usable and let the next
    // scene retry. Real device loss and engine teardown must still reject readiness.
    pipelines.delete(base);
    if ('gpu' in base) {
      if (base.mem.released || base.gpu.lost) throw error;
    } else base.checkActive();
  }
}

function prepare(s: DrawScene, gather: ReturnType<typeof denseBlocks>): void {
  const link = s.link;
  if (!link || s.batchBlend || s.shapeStream || s.emissionBuffer) return;
  const base = link.base;
  if (base.options.renderTargets || base.options.bloom || base.options.spriteHookDefinitions?.size) return;
  let pipeline = pipelines.get(base);
  if (!pipeline) {
    // Blocks added during play can reuse a pipeline but never initiate a compile.
    if (link.viewport.frame) return;
    pipeline = load(base, link.viewport);
    pipelines.set(base, pipeline);
  }
  s.ready = Promise.all([s.ready, pipeline]).then(([, draw]) => {
    if (draw && !s.destroyed && s.direct === gather && !s.styles) gather.packed = { draw, bytes: 0, plain: false };
  });
  s.ready.catch(() => {});
}

/** Many sprites on one texture, posed from one array of x, y, rotation triples. */
export class Many2D {
  readonly #scene: DrawScene;
  readonly #slots: Int32Array;
  readonly #serial: number;
  readonly capacity: number;
  /** x, y and clockwise rotation of each sprite. Write it, then call changed(). */
  readonly poses: Float64Array;
  // While packed, the angle cache holds committed x/y/rotation triples instead.
  // The caller can change poses again before rendering, even without calling changed().
  readonly #angles: Float64Array;
  readonly #uniform: boolean;
  #count: number;
  // Anchor bounds plus maximum distance from the origin including both axes.
  readonly #bounds = new Float64Array(5);
  #wrap = false;
  #pending = false;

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
    if (this.poses.length !== this.capacity * 3) fail('2D sprite block: pose buffer was detached');
    // A later pose can throw after earlier quads were written. Hidden slots
    // are gathered when the visible prefix grows, which already dirties the scene.
    if (first < this.#count) this.#scene.touch();
    if (count === this.capacity && this.#count === count && this.#uniform) {
      const gather = this.#scene.direct as ReturnType<typeof denseBlocks> | undefined;
      if (gather?.packed && gather.canPack() && this.#slots[0] + count <= gather.capacity && this.#save()) return;
    }
    this.expand();
    this.#place(this.poses, first, count);
  }

  #save(): boolean {
    const poses = this.poses, h = this.#scene.objects, l = this.#slots[0] * 4;
    const scale = h.scalars[l + 3];
    const width = h.layout[l + 2] * scale, height = h.layout[l + 3] * scale;
    if (width + height >= LIMIT / 8) return false;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity, angle = 0;
    for (let i = 0; i < poses.length; i += 3) {
      const x = poses[i], y = poses[i + 1];
      angle = Math.max(angle, Math.abs(poses[i + 2]));
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x); bottom = Math.max(bottom, y);
    }
    // At very large angles even reducing modulo a turn in double precision loses
    // phase. The CPU handles those and validates invalid poses in order before a throw.
    if (!(angle < 2 ** 26 && left > -LIMIT / 2 && top > -LIMIT / 2 && right < LIMIT / 2 && bottom < LIMIT / 2)) return false;
    // Packed vertices add offsets to an already rounded anchor. Keep the Float32
    // spacing below 1/128 of the shorter side even after adding both rotated axes.
    const extent = Math.max(-left, -top, right, bottom) + width + height;
    if (!(extent < Math.min(width, height) * MAX_EXTENT)) return false;
    // The culler uses a separately rounded origin and two axes. Near the viewport
    // edge use those records instead of deciding visibility from a double anchor.
    const margin = extent * 2 ** -21;
    left -= margin; top -= margin; right += margin; bottom += margin;
    const view = this.#scene.view;
    if (view[0] < view[2] && (left < view[0] || top < view[1] || right > view[2] || bottom > view[3])) return false;
    const bounds = this.#bounds;
    bounds[0] = left; bounds[1] = top; bounds[2] = right; bounds[3] = bottom; bounds[4] = extent;
    this.#angles.set(poses);
    this.#wrap = angle >= TURN;
    this.#pending = true;
    return true;
  }

  /** @internal */
  expand(): void {
    if (!this.#pending) return;
    this.#pending = false;
    this.#place(this.#angles, 0, this.capacity);
  }

  /** @internal */
  pack(v: Float64Array, out: Float32Array, vertex: number): boolean {
    const bounds = this.#bounds;
    // An anchor lies on or inside its sprite. If one leaves the view fall back to
    // exact quad bounds, including the case where a sprite straddles the edge.
    if (!this.#pending || this.#count !== this.capacity || bounds[0] < v[0] || bounds[1] < v[1] ||
      bounds[2] > v[2] || bounds[3] > v[3]) return false;
    // Recheck at draw time, since the current camera or backing scale may have
    // changed since changed(). Keep Float32 spacing below 1/128 of a device pixel.
    if (bounds[4] * v[4] * v[5] >= MAX_EXTENT) return false;
    const base = this.#slots[0], h = this.#scene.objects, layout = h.layout, q = h.quads;
    const l = base * 4, u = base * Q + 6, k = h.scalars[l + 3];
    const poses = this.#angles;
    out.set(poses, base * 3);
    if (this.#wrap) {
      for (let i = 2; i < poses.length; i += 3) {
        const a = poses[i];
        // A neighbour crossing TURN must not change this sprite's rounding.
        if (Math.abs(a) >= TURN) out[base * 3 + i] = a - Math.round(a / TURN) * TURN;
      }
    }
    if (vertex < 0) return true; // Same corners and texture as the preceding block.
    for (let i = 0; i < 4; i++, vertex += 8) {
      const x = i & 1, y = i >> 1;
      out[vertex] = (x - layout[l]) * layout[l + 2] * k;
      out[vertex + 1] = (y - layout[l + 1]) * layout[l + 3] * k;
      out[vertex + 2] = q[u] + x * q[u + 2];
      out[vertex + 3] = q[u + 1] + y * q[u + 3];
      for (let j = 0; j < 4; j++) out[vertex + 4 + j] = q[u + 4 + j];
    }
    return true;
  }

  #place(poses: Float64Array, first: number, count: number): void {
    const h = this.#scene.objects, slots = this.#slots, angles = this.#angles;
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
        // Expanding a snapshot consumes it sequentially, replacing each triple
        // with that sprite's cached angle, cosine and sine only after reading it.
        const expanding = poses === angles;
        if (!expanding && count >= 256) {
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
          if (!expanding && Object.is(angles[key], a)) {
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
      direct.append(block);
      if (!start && count >= MIN_BLOCK) prepare(s, direct);
    }
  }
  return block;
}

// Blocks that fill the scene in painter order can lend their quad records to the renderer.
// The first gap (a hidden tail or a culled sprite) switches to a compacted stream for that view.
function denseBlocks(s: DrawScene) {
  const tables = s.tables(), scratch = s.upload;
  // Anchors, dimensions, scale, UVs and tint are immutable for block members.
  // Compare them only at creation. A packed draw can use just one set of corners.
  function sameCorners(a: number, b: number): boolean {
    const { scalars, layout, quads } = s.objects;
    if (scalars[4 * a + 3] !== scalars[4 * b + 3]) return false;
    for (let j = 0; j < 4; j++) if (layout[4 * a + j] !== layout[4 * b + j]) return false;
    for (let j = 6; j < Q; j++) if (quads[Q * a + j] !== quads[Q * b + j]) return false;
    return true;
  }
  const starts: number[] = [];
  let eligible = 0, plain = true;
  function pack(blocks: Many2D[], packed: PackedBlocks): boolean {
    const count = gather.capacity, n = starts.length;
    let start = 0, batch = 0;
    for (let i = 0; i < blocks.length; i++) {
      const first = batch < n && start === starts[batch];
      const vertex = first ? count * 3 + batch * 32 : -1;
      if (!blocks[i].pack(s.view, scratch, vertex)) return false;
      if (first) batch++;
      start += blocks[i].capacity;
    }
    for (let i = 0; i < n; i++) {
      s.batchStart[i] = starts[i];
      s.batchTexture[i] = s.textureOf(starts[i]);
    }
    s.batchTexture.fill(null, n, s.batchCount);
    s.batchCount = s.quadBatches = n;
    s.visible = count;
    packed.plain = plain;
    packed.bytes = count * 12 + n * 128;
    s.packed = packed;
    return true;
  }
  function gather(): boolean {
    s.upload = scratch;
    const blocks = gather.blocks;
    s.packed = undefined;
    if (gather.packed) {
      if (gather.canPack() && pack(blocks, gather.packed)) return true;
      for (let k = 0; k < blocks.length; k++) blocks[k].expand();
    }
    if (!gather.full()) return false;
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
  gather.full = () => tables.count === gather.capacity;
  gather.canPack = () => eligible === gather.capacity && gather.full();
  gather.append = (block: Many2D): void => {
    const start = gather.capacity;
    gather.blocks.push(block);
    gather.capacity += block.capacity;
    // Keep normal batching for small blocks and whenever sharing a texture
    // would otherwise take extra draws. MIN_BLOCK also guarantees room in scratch.
    if (eligible !== start || block.capacity < MIN_BLOCK) return;
    if (!start || s.textureOf(start) !== s.textureOf(start - 1)) starts.push(start);
    else if (!sameCorners(start - 1, start)) return;
    // Immutable per block. Keep one pipeline per scene, even for alternating tints.
    // Removing a tinted tail can conservatively leave the general pipeline selected.
    const q = s.objects.quads, t = start * Q + 10;
    if (q[t] !== 1 || q[t + 1] !== 1 || q[t + 2] !== 1 || q[t + 3] !== 1) plain = false;
    eligible = gather.capacity;
  };
  gather.packed = undefined as PackedBlocks | undefined;
  gather.detach = (block: Many2D): void => {
    const index = gather.blocks.indexOf(block);
    if (index < 0) return;
    // The remaining prefix still owns consecutive slots. Later blocks lie beyond a gap.
    while (gather.blocks.length > index) {
      const removed = gather.blocks.pop()!;
      if (removed !== block) removed.expand();
      gather.capacity -= removed.capacity;
    }
    eligible = Math.min(eligible, gather.capacity);
    while (starts.length && starts[starts.length - 1] >= eligible) starts.pop();
    s.packed = undefined;
    // Normal gathering must never compact in place over the scene's records.
    s.upload = scratch;
    if (!index) s.direct = undefined;
  };
  return gather;
}
