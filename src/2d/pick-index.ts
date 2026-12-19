// Hit testing for a 2D scene that declares picking (SceneOptions2D.picking): a
// dynamic AABB tree over the scene's sprites, kept current as their quads change, so a point or rectangle query
// visits the few sprites near it instead of all of them. Topmost means drawn last: the highest layer, then the latest
// creation. Hidden sprites are skipped and lines are never indexed.
//
// The tree holds each pickable sprite as a leaf whose box is its quad's bounds widened by a margin, so a sprite that
// moves a little stays in its leaf. Inner nodes bound their two children and are kept balanced by rotations, as in an
// AVL tree. Every number a query or an update computes stays in typed arrays: a double handed to a call that V8 does
// not inline is boxed.

import { fail } from '../core/assert.ts';
import { QUAD_FLOATS } from './quad-layout.ts';
import type { TextureRecord, Texture2D, DrawScene } from './scene.ts';
import type { Sprite2D } from './sprite-objects.ts';

/** What the index reads from its scene: the arrays the scene owns, shared, never copied. */
export interface PickSource2D {
  /** QUAD_FLOATS per slot: the world corner, the width and height axes, the normalized texture region, the tint. */
  readonly quads: Float32Array;
  readonly layers: Int32Array;
  /** Creation serial per slot, negative while the item is hidden. */
  readonly creation: Float64Array;
  /** The object on each slot; picking answers with these. */
  readonly owners: readonly (object | null)[];
  readonly textures: readonly (TextureRecord | null)[];
  /** The texture record of lines, which are not picked. */
  readonly white: TextureRecord;
  readonly lookup: ReadonlyMap<Texture2D, TextureRecord>;
  checkOpen(): void;
}

/** A 1-bit coverage mask of a texture, one bit per texel, rows top first. */
interface HitMask { readonly width: number; readonly height: number; readonly bits: Uint32Array }

/**
 * The seam for anything that places sprites without writing their quads (group transforms composed elsewhere):
 * writes the world corner of the sprite in `slot` and its width and height axes into out[0..5]. Today a sprite's
 * quad is already in world space. Whoever changes what this returns for a slot calls `moved(slot)`, or `refit()`.
 */
export function spriteWorldQuad(source: PickSource2D, slot: number, out: Float64Array): void {
  const q = source.quads, o = slot * QUAD_FLOATS;
  out[0] = q[o]; out[1] = q[o + 1]; out[2] = q[o + 2]; out[3] = q[o + 3]; out[4] = q[o + 4]; out[5] = q[o + 5];
}

type Writable = (Sprite2D | null)[];

export class PickIndex2D {
  readonly #source: PickSource2D;
  // Nodes: a leaf has height 0 and holds one slot; an inner node has two children.
  readonly #box: Float64Array;
  readonly #parent: Int32Array;
  readonly #left: Int32Array;
  readonly #right: Int32Array;
  readonly #height: Int32Array;
  readonly #slotOf: Int32Array;
  /** Leaf node of each slot, or -1. */
  readonly #leaf: Int32Array;
  /** Slots taken out of picking by setPickable. */
  readonly #off: Uint8Array;
  readonly #stack: Int32Array;
  readonly #hits: Int32Array;
  // [corner x, corner y, width axis x, y, height axis x, y], then the query: point x, y or rectangle min, max.
  readonly #quad = new Float64Array(6);
  readonly #query = new Float64Array(4);
  readonly #bounds = new Float64Array(4);
  readonly #cost = new Float64Array(6);
  #masks: WeakMap<TextureRecord, HitMask> | null = null;
  #root = -1;
  #free = -1;
  #used = 0;

  constructor(source: PickSource2D, capacity: number) {
    this.#source = source;
    const nodes = Math.max(1, 2 * capacity);
    this.#box = new Float64Array(nodes * 4);
    this.#parent = new Int32Array(nodes);
    this.#left = new Int32Array(nodes);
    this.#right = new Int32Array(nodes);
    this.#height = new Int32Array(nodes);
    this.#slotOf = new Int32Array(nodes);
    this.#leaf = new Int32Array(capacity).fill(-1);
    this.#off = new Uint8Array(capacity);
    this.#stack = new Int32Array(nodes);
    this.#hits = new Int32Array(capacity);
  }

  /** The quad of `slot` changed: refit its leaf, or add it when it is a pickable sprite not indexed yet. */
  moved(slot: number): void {
    const source = this.#source;
    if (this.#off[slot] || source.textures[slot] === source.white) return;
    this.#tightBounds(slot);
    const b = this.#bounds, node = this.#leaf[slot];
    const minX = b[0], minY = b[1], maxX = b[2], maxY = b[3];
    const margin = (maxX - minX + maxY - minY) * 0.0625;
    if (node >= 0) {
      const box = this.#box, o = node * 4;
      // Still inside its widened box, which is not much larger than a fresh one would be: nothing to do.
      if (box[o] <= minX && box[o + 1] <= minY && box[o + 2] >= maxX && box[o + 3] >= maxY &&
        box[o + 2] - box[o] <= maxX - minX + 4 * margin && box[o + 3] - box[o + 1] <= maxY - minY + 4 * margin) return;
      this.#removeLeaf(node);
      this.#release(node);
    }
    const leaf = this.#allocate();
    const box = this.#box, o = leaf * 4;
    box[o] = minX - margin; box[o + 1] = minY - margin; box[o + 2] = maxX + margin; box[o + 3] = maxY + margin;
    this.#height[leaf] = 0;
    this.#slotOf[leaf] = slot;
    this.#leaf[slot] = leaf;
    this.#insertLeaf(leaf);
  }

  /** The item in `slot` was removed: drop its leaf and forget its picking state. */
  removed(slot: number): void {
    const node = this.#leaf[slot];
    this.#off[slot] = 0;
    if (node < 0) return;
    this.#removeLeaf(node);
    this.#release(node);
    this.#leaf[slot] = -1;
  }

  /** Every indexed slot's world quad may have changed (the seam's input moved for all of them). */
  refit(): void {
    const leaf = this.#leaf;
    for (let slot = 0; slot < leaf.length; slot++) if (leaf[slot] >= 0) this.moved(slot);
  }

  isPickable(slot: number): boolean { return !this.#off[slot]; }

  setPickable(slot: number, pickable: boolean): void {
    const source = this.#source;
    if (source.textures[slot] === source.white) fail('2D scene: expected a sprite');
    if (typeof pickable !== 'boolean') fail('2D picking: expected a boolean');
    if (pickable === !this.#off[slot]) return;
    if (pickable) {
      this.#off[slot] = 0;
      this.moved(slot);
    } else {
      this.removed(slot);
      this.#off[slot] = 1;
    }
  }

  setHitMask(texture: Texture2D, data: Uint8Array | Uint8ClampedArray | null, threshold = 0): void {
    const record = this.#source.lookup.get(texture);
    if (!record) fail('2D sprite: texture is destroyed or belongs to another engine');
    if (data === null) {
      this.#masks?.delete(record);
      return;
    }
    const width = record.width, height = record.height, texels = width * height;
    if (!(data instanceof Uint8Array || data instanceof Uint8ClampedArray) || data.length !== texels * 4 ||
      !Number.isInteger(threshold) || threshold < 0 || threshold > 254) {
      fail('2D hit mask: expected RGBA8 bytes covering the texture and an integer alpha threshold in [0, 254]');
    }
    const masks = this.#masks ??= new WeakMap();
    let mask = masks.get(record);
    if (!mask || width !== mask.width || height !== mask.height) {
      masks.set(record, mask = { width, height, bits: new Uint32Array(Math.ceil(texels / 32)) });
    }
    const bits = mask.bits;
    bits.fill(0);
    for (let i = 0; i < texels; i++) if (data[i * 4 + 3] > threshold) bits[i >>> 5] |= 1 << (i & 31);
  }

  /** The topmost visible pickable sprite under the world point, or null. */
  pick(x: number, y: number): Sprite2D | null {
    this.#point(x, y);
    return this.pickPoint(this.#query);
  }

  /** pick, reading the point from p[0], p[1]: for callers whose coordinates are computed doubles. */
  pickPoint(p: Float64Array): Sprite2D | null {
    const q = this.#query;
    if (p !== q) { q[0] = p[0]; q[1] = p[1]; }
    if (!Number.isFinite(q[0]) || !Number.isFinite(q[1])) fail('2D picking: expected a finite point');
    const source = this.#source, layers = source.layers, creation = source.creation;
    let best = -1;
    for (let top = this.#begin(); top > 0;) {
      const node = this.#stack[--top];
      if (!this.#boxHasPoint(node)) continue;
      if (this.#height[node]) {
        this.#stack[top++] = this.#left[node];
        this.#stack[top++] = this.#right[node];
        continue;
      }
      const slot = this.#slotOf[node];
      // Rejected by its painter key before the exact test: below the best hit so far, or hidden.
      if (creation[slot] < 0 || (best >= 0 && (layers[slot] < layers[best] ||
        (layers[slot] === layers[best] && creation[slot] < creation[best])))) continue;
      if (this.#hasPoint(slot)) best = slot;
    }
    return best < 0 ? null : source.owners[best] as Sprite2D | null;
  }

  /** Every visible pickable sprite under the world point, topmost first, up to out.length; returns the count written. */
  pickAll(x: number, y: number, out: Writable): number {
    this.#point(x, y);
    let count = 0;
    for (let top = this.#begin(); top > 0;) {
      const node = this.#stack[--top];
      if (!this.#boxHasPoint(node)) continue;
      if (this.#height[node]) {
        this.#stack[top++] = this.#left[node];
        this.#stack[top++] = this.#right[node];
        continue;
      }
      const slot = this.#slotOf[node];
      if (this.#source.creation[slot] >= 0 && this.#hasPoint(slot)) this.#hits[count++] = slot;
    }
    return this.#write(count, out);
  }

  /**
   * Every visible pickable sprite whose quad overlaps the world rectangle (edges included), topmost first, up to
   * out.length; returns the count written. Hit masks are not consulted.
   */
  pickRect(minX: number, minY: number, maxX: number, maxY: number, out: Writable): number {
    const q = this.#query;
    q[0] = minX; q[1] = minY; q[2] = maxX; q[3] = maxY;
    if (!(Number.isFinite(minX) && Number.isFinite(minY) && Number.isFinite(maxX) && Number.isFinite(maxY)) || minX > maxX || minY > maxY) {
      fail('2D picking: expected a finite rectangle with its minimum below its maximum');
    }
    const box = this.#box;
    let count = 0;
    for (let top = this.#begin(); top > 0;) {
      const node = this.#stack[--top], o = node * 4;
      if (box[o] > q[2] || box[o + 2] < q[0] || box[o + 1] > q[3] || box[o + 3] < q[1]) continue;
      if (this.#height[node]) {
        this.#stack[top++] = this.#left[node];
        this.#stack[top++] = this.#right[node];
        continue;
      }
      const slot = this.#slotOf[node];
      if (this.#source.creation[slot] >= 0 && this.#overlapsRect(slot)) this.#hits[count++] = slot;
    }
    return this.#write(count, out);
  }

  // ---------------------------------------------------------------- queries

  #point(x: number, y: number): void {
    const q = this.#query;
    if (!Number.isFinite(x) || !Number.isFinite(y)) fail('2D picking: expected a finite point');
    q[0] = x; q[1] = y;
  }

  /** Pushes the root, if any, and returns the stack height. */
  #begin(): number {
    if (this.#root < 0) return 0;
    this.#stack[0] = this.#root;
    return 1;
  }

  #boxHasPoint(node: number): boolean {
    const box = this.#box, o = node * 4, x = this.#query[0], y = this.#query[1];
    return x >= box[o] && x <= box[o + 2] && y >= box[o + 1] && y <= box[o + 3];
  }

  /** The exact test: the point lies in the quad (left and top edges included, right and bottom excluded) and on a set mask bit. */
  #hasPoint(slot: number): boolean {
    const q = this.#quad;
    spriteWorldQuad(this.#source, slot, q);
    const px = this.#query[0] - q[0], py = this.#query[1] - q[1];
    const det = q[2] * q[5] - q[3] * q[4];
    if (det === 0) return false;
    const u = (px * q[5] - py * q[4]) / det, v = (q[2] * py - q[3] * px) / det;
    if (!(u >= 0 && u < 1 && v >= 0 && v < 1)) return false;
    const masks = this.#masks;
    if (masks === null) return true;
    const mask = masks.get(this.#source.textures[slot]!);
    if (mask === undefined) return true;
    // The texel the GPU samples there: the region's normalized corner plus the local coordinate across its size.
    const r = this.#source.quads, o = slot * QUAD_FLOATS + 6, w = mask.width, h = mask.height;
    const owner = this.#source.owners[slot] as Sprite2D;
    if (owner.tiled) {
      // The hook repeats inside an atlas region. Mirror the whole panel before wrapping the texel.
      const { rect, panel } = owner.tiled;
      const x = Math.floor(u * panel[0]), y = Math.floor(v * panel[1]);
      const tx = rect[0] + ((r[o + 2] < 0 ? panel[0] - 1 - x : x) + panel[2]) % rect[2];
      const ty = rect[1] + ((r[o + 3] < 0 ? panel[1] - 1 - y : y) + panel[3]) % rect[3];
      const texel = ty * w + tx;
      return (mask.bits[texel >>> 5] >>> (texel & 31) & 1) === 1;
    }
    // An atlas region starts and ends on integer texels. Undo float32 rounding
    // before testing a texel boundary. Clips and resized targets can cut through a texel.
    const fractional = owner.uv || this.#source.textures[slot]!.renderTarget;
    const sampleX = fractional ? (r[o] + u * r[o + 2]) * w : Math.round(r[o] * w) + u * Math.round(r[o + 2] * w);
    const sampleY = fractional ? (r[o + 1] + v * r[o + 3]) * h : Math.round(r[o + 1] * h) + v * Math.round(r[o + 3] * h);
    const tx = Math.min(w - 1, Math.max(0, r[o + 2] < 0 ? Math.ceil(sampleX) - 1 : Math.floor(sampleX)));
    const ty = Math.min(h - 1, Math.max(0, r[o + 3] < 0 ? Math.ceil(sampleY) - 1 : Math.floor(sampleY)));
    const texel = ty * w + tx;
    return (mask.bits[texel >>> 5] >>> (texel & 31) & 1) === 1;
  }

  /** Separating axes between the quad (a parallelogram) and the query rectangle, edges touching counting as overlap. */
  #overlapsRect(slot: number): boolean {
    const q = this.#quad, r = this.#query;
    spriteWorldQuad(this.#source, slot, q);
    const x = q[0], y = q[1], ax = q[2], ay = q[3], bx = q[4], by = q[5];
    // The rectangle's axes: the quad's own bounds.
    if (x + Math.min(0, ax) + Math.min(0, bx) > r[2] || x + Math.max(0, ax) + Math.max(0, bx) < r[0] ||
      y + Math.min(0, ay) + Math.min(0, by) > r[3] || y + Math.max(0, ay) + Math.max(0, by) < r[1]) return false;
    const cx = (r[0] + r[2]) * 0.5, cy = (r[1] + r[3]) * 0.5, hx = (r[2] - r[0]) * 0.5, hy = (r[3] - r[1]) * 0.5;
    // The normal of each quad edge: the quad spans [0, n·other axis] from its corner, the rectangle its centre ± extent.
    for (let k = 0; k < 2; k++) {
      const nx = k ? -by : -ay, ny = k ? bx : ax, span = k ? nx * ax + ny * ay : nx * bx + ny * by;
      const start = nx * (x - cx) + ny * (y - cy), extent = Math.abs(nx) * hx + Math.abs(ny) * hy;
      if (Math.min(start, start + span) > extent || Math.max(start, start + span) < -extent) return false;
    }
    return true;
  }

  /** Sorts the first `count` hits topmost first and writes their handles. */
  #write(count: number, out: Writable): number {
    const hits = this.#hits;
    // Insertion sort: hits under one point or in one selection are few, and are often nearly in order already.
    for (let i = 1; i < count; i++) {
      const slot = hits[i];
      let j = i - 1;
      while (j >= 0 && this.#above(slot, hits[j])) {
        hits[j + 1] = hits[j];
        j--;
      }
      hits[j + 1] = slot;
    }
    const written = Math.min(count, out.length), owners = this.#source.owners;
    for (let i = 0; i < written; i++) out[i] = owners[hits[i]] as Sprite2D | null;
    return written;
  }

  #above(a: number, b: number): boolean {
    const layers = this.#source.layers, creation = this.#source.creation;
    return layers[a] > layers[b] || (layers[a] === layers[b] && creation[a] > creation[b]);
  }

  // ---------------------------------------------------------------- the tree

  #tightBounds(slot: number): void {
    const q = this.#source.quads, o = slot * QUAD_FLOATS, b = this.#bounds;
    const x = q[o], y = q[o + 1], ax = q[o + 2], ay = q[o + 3], bx = q[o + 4], by = q[o + 5];
    if (ay === 0 && bx === 0 && ax >= 0 && by >= 0) {
      b[0] = x; b[1] = y; b[2] = x + ax; b[3] = y + by;
      return;
    }
    b[0] = x + Math.min(0, ax) + Math.min(0, bx); b[1] = y + Math.min(0, ay) + Math.min(0, by);
    b[2] = x + Math.max(0, ax) + Math.max(0, bx); b[3] = y + Math.max(0, ay) + Math.max(0, by);
  }

  #allocate(): number {
    let node = this.#free;
    if (node >= 0) this.#free = this.#parent[node];
    else node = this.#used++;
    this.#parent[node] = this.#left[node] = this.#right[node] = -1;
    return node;
  }

  #release(node: number): void {
    this.#parent[node] = this.#free;
    this.#free = node;
  }

  /** Half perimeters (width plus height) into cost[k]: of the union of `node` and `leaf`, and of `node` alone at k + 3. */
  #grow(node: number, leaf: number, k: number): void {
    const box = this.#box, i = node * 4, j = leaf * 4, cost = this.#cost;
    cost[k] = Math.max(box[i + 2], box[j + 2]) - Math.min(box[i], box[j]) + Math.max(box[i + 3], box[j + 3]) - Math.min(box[i + 1], box[j + 1]);
    cost[k + 3] = box[i + 2] - box[i] + box[i + 3] - box[i + 1];
  }

  #insertLeaf(leaf: number): void {
    if (this.#root < 0) {
      this.#root = leaf;
      this.#parent[leaf] = -1;
      return;
    }
    // Descend to the sibling where joining costs least: the perimeter of the new parent, plus what going lower would
    // add to the perimeter of every ancestor on the way, as each must grow to hold the leaf.
    const height = this.#height, cost = this.#cost;
    let sibling = this.#root;
    while (height[sibling]) {
      const left = this.#left[sibling], right = this.#right[sibling];
      this.#grow(sibling, leaf, 0);
      this.#grow(left, leaf, 1);
      this.#grow(right, leaf, 2);
      const here = 2 * cost[0], inherited = 2 * (cost[0] - cost[3]);
      const downLeft = cost[1] - (height[left] ? cost[4] : 0) + inherited;
      const downRight = cost[2] - (height[right] ? cost[5] : 0) + inherited;
      if (here < downLeft && here < downRight) break;
      sibling = downLeft < downRight ? left : right;
    }
    const above = this.#parent[sibling], joined = this.#allocate();
    this.#parent[joined] = above;
    if (above < 0) this.#root = joined;
    else if (this.#left[above] === sibling) this.#left[above] = joined;
    else this.#right[above] = joined;
    this.#left[joined] = sibling;
    this.#right[joined] = leaf;
    this.#parent[sibling] = this.#parent[leaf] = joined;
    this.#refitUp(joined);
  }

  #removeLeaf(leaf: number): void {
    if (leaf === this.#root) {
      this.#root = -1;
      return;
    }
    const joined = this.#parent[leaf], above = this.#parent[joined];
    const sibling = this.#left[joined] === leaf ? this.#right[joined] : this.#left[joined];
    this.#parent[sibling] = above;
    if (above < 0) this.#root = sibling;
    else if (this.#left[above] === joined) this.#left[above] = sibling;
    else this.#right[above] = sibling;
    this.#release(joined);
    if (above >= 0) this.#refitUp(above);
  }

  /** Rebalances and refits `node` and every ancestor. */
  #refitUp(node: number): void {
    for (let index = node; index >= 0; index = this.#parent[index]) {
      index = this.#balance(index);
      this.#refit(index);
    }
  }

  #refit(node: number): void {
    const box = this.#box, left = this.#left[node], right = this.#right[node];
    const o = node * 4, l = left * 4, r = right * 4;
    box[o] = Math.min(box[l], box[r]); box[o + 1] = Math.min(box[l + 1], box[r + 1]);
    box[o + 2] = Math.max(box[l + 2], box[r + 2]); box[o + 3] = Math.max(box[l + 3], box[r + 3]);
    this.#height[node] = 1 + Math.max(this.#height[left], this.#height[right]);
  }

  /** Lifts the taller child of `node` into its place when the children's heights differ by more than one. */
  #balance(node: number): number {
    const height = this.#height, left = this.#left[node], right = this.#right[node];
    // A leaf, or a node whose own height is not refitted yet: its children's heights decide.
    if (left < 0) return node;
    const skew = height[right] - height[left];
    if (skew > 1) return this.#lift(node, right, true);
    if (skew < -1) return this.#lift(node, left, false);
    return node;
  }

  /**
   * `up`, the taller child of `node`, takes its place: it keeps its own taller child and hands the shorter one to
   * `node`, in the position `up` held. Returns `up`, refitted.
   */
  #lift(node: number, up: number, fromRight: boolean): number {
    const above = this.#parent[node], first = this.#left[up], second = this.#right[up];
    const keep = this.#height[first] > this.#height[second] ? first : second, give = keep === first ? second : first;
    this.#parent[up] = above;
    if (above < 0) this.#root = up;
    else if (this.#left[above] === node) this.#left[above] = up;
    else this.#right[above] = up;
    if (fromRight) this.#right[node] = give;
    else this.#left[node] = give;
    this.#parent[give] = node;
    this.#parent[node] = up;
    this.#left[up] = node;
    this.#right[up] = keep;
    this.#refit(node);
    this.#refit(up);
    return up;
  }

  /** @internal For tests: the tree's height, its leaf count, and whether every link, box and height is consistent. */
  check(): { height: number; leaves: number; valid: boolean } {
    let leaves = 0, valid = true;
    const visit = (node: number, parent: number): number => {
      if (this.#parent[node] !== parent) valid = false;
      if (!this.#height[node]) {
        leaves++;
        if (this.#leaf[this.#slotOf[node]] !== node) valid = false;
        return 0;
      }
      const left = this.#left[node], right = this.#right[node];
      const hl = visit(left, node), hr = visit(right, node), box = this.#box, o = node * 4;
      for (const child of [left, right]) {
        const c = child * 4;
        if (box[c] < box[o] || box[c + 1] < box[o + 1] || box[c + 2] > box[o + 2] || box[c + 3] > box[o + 3]) valid = false;
      }
      if (this.#height[node] !== 1 + Math.max(hl, hr)) valid = false;
      return this.#height[node];
    };
    const height = this.#root < 0 ? -1 : visit(this.#root, -1);
    return { height, leaves, valid };
  }
}

export function createPickIndex2D(source: PickSource2D, capacity: number): PickIndex2D {
  return new PickIndex2D(source, capacity);
}

/** Only scenes with a spatial index need query and hit-mask dispatch. */
export function attachPicking<R extends TextureRecord, B>(scene: DrawScene<R, B>): void {
  if (scene.pickIndex) return;
  const tables = scene.tables();
  scene.pickIndex = new PickIndex2D(tables, tables.textures.length);
  for (let i = 0; i < tables.owners.length; i++) {
    if (scene.objects.isSprite(i)) scene.pickIndex.moved(i);
  }
  const index = (): PickIndex2D => {
    tables.checkOpen();
    // Sprites that compute their quads late place them before any query.
    scene.flushObjects();
    return scene.pickIndex!;
  };
  scene.pick = (x, y) => index().pick(x, y);
  scene.spritePickable = (slot, pickable) => index().setPickable(slot, pickable);
  scene.pickAll = (x, y, out) => index().pickAll(x, y, out);
  scene.pickRect = (x0, y0, x1, y1, out) => index().pickRect(x0, y0, x1, y1, out);
  scene.setHitMask = (texture, data, threshold) => index().setHitMask(texture, data, threshold);
}
