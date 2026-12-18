// Every item of a 2D scene is an object over one of the scene's slots. There are no item handles: the scene hands an object its slot, and only the object writes it.
//
// An object keeps its slot and the slot's creation serial, which the scene sets once for each allocation, never reuses
// and clears to zero when the item is removed or the scene is destroyed. Every write compares the two, so a removed
// object, a destroyed scene and a reused slot all fail the same comparison.
//
// A sprite keeps four scalars per slot (x, y, rotation, scale) in one Float64Array; width, height and anchor are the
// scene's sprite layout. Writes mark the slot and the scene computes each marked quad once, before it gathers or
// picks. The setter stays small (a check, a store and a mark) so that V8 inlines several of them into one loop.
import { bindPointers, type Listener, type PointerKind } from './tools.ts';
import { fail } from '../core/assert.ts';
import type { Text2D, TextOptions2D, TextScene2D } from './text-types.ts';
import type { ColorMap2D } from './color-map.ts';
import type { BlendMode2D } from './shapes.ts';
import type { HookParam2D, HookParams2D, SpriteHookBinding2D } from './sprite-hook-record.ts';
import type { DrawScene, Region2D, Texture2D } from './scene.ts';

import { QUAD_FLOATS as Q } from './quad-layout.ts';
const TINT = 10;
const LIMIT = 2 ** 128 - 2 ** 103;
const MAX_DEPTH = 32;

/** '#rrggbb', 0xrrggbb (both sRGB) or linear [r, g, b]. */
export type Tint2D = string | number | readonly [r: number, g: number, b: number];

/** What every item takes: sprites, lines and text labels. */
export interface ItemOptions2D {
  /** Signed 32-bit draw order. Higher values draw later. @default 0 */
  layer?: number;
  /** A blend mode declared on the scene. @default 'alpha' */
  blend?: BlendMode2D;
  /** Nonnegative glow strength. Positive values need scene emission. @default 0 */
  emission?: number;
  /** Color multiplier in sRGB hex or linear RGB. @default 0xffffff */
  tint?: Tint2D;
  /** Opacity from 0 to 1. @default 1 */
  alpha?: number;
  /** Draw and pick the item while its ancestors are visible. @default true */
  visible?: boolean;
}

export interface SpriteOptions2D extends ItemOptions2D {
  texture: Texture2D;
  /** Source rectangle in integer texels. @default whole texture */
  region?: Region2D;
  /** Mirror the picture horizontally inside its rectangle. @default false */
  flipX?: boolean;
  /** Mirror the picture vertically inside its rectangle. @default false */
  flipY?: boolean;
  /** Horizontal position in world units, positive to the right. @default 0 */
  x?: number;
  /** Vertical position in world units, positive downward. @default 0 */
  y?: number;
  /** Size before scale; defaults to the region's. @default region width */
  width?: number;
  /** Positive height in world units before scaling. @default region height */
  height?: number;
  /** Clockwise radians around the anchor. @default 0 */
  rotation?: number;
  /** Uniform, multiplies width and height. @default 1 */
  scale?: number;
  /** Normalized anchor on both axes; anchorX and anchorY override it. @default 0 */
  anchor?: number;
  /** Horizontal anchor from 0 to 1. @default anchor */
  anchorX?: number;
  /** Vertical anchor from 0 to 1. @default anchor */
  anchorY?: number;
  /** Mapping from data texels to colors. @default none */
  colorMap?: ColorMap2D;
  /** Custom sampling shader binding. @default none */
  hook?: SpriteHookBinding2D;
}

export interface LineOptions2D extends ItemOptions2D {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** In world units. Ends are flat. A line of zero length draws a square. @default 1 */
  width?: number;
}

function badTint(): never { fail('2D tint: expected #rrggbb, 0xrrggbb or linear [r, g, b] in [0, 1]'); }

// development only {
/**
 * Plain JavaScript can still pass the names options had before 0.8.0: the development copy fails on them and names
 * their successors. The production form has no such check, and no such text.
 */
export function checkRenamed(options: object): void {
  const o = options as { angle?: unknown; pivotX?: unknown; pivotY?: unknown; color?: unknown };
  if (o.angle !== undefined || o.pivotX !== undefined || o.pivotY !== undefined || o.color !== undefined) {
    fail('2D options: angle, pivotX, pivotY and color are now rotation, anchorX, anchorY, and tint with alpha');
  }
}
// } development only

function srgb(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Linear value of each sRGB byte: a tint write looks it up rather than calls srgb, which would box its result. */
const SRGB_LINEAR = Float64Array.from({ length: 256 }, (_, i) => srgb(i / 255));

function encode(c: number): number {
  return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
}

/** The linear RGB of a tint, written into q[o..o+2]. */
export function writeTint(q: Float32Array, o: number, tint: Tint2D): void {
  let r: number, g: number, b: number;
  if (typeof tint === 'string') {
    if (!/^#[\da-f]{6}$/i.test(tint)) badTint();
    tint = parseInt(tint.slice(1), 16);
  }
  if (typeof tint === 'number') {
    if (!Number.isInteger(tint) || tint < 0 || tint > 0xffffff) badTint();
    r = SRGB_LINEAR[tint >> 16]; g = SRGB_LINEAR[(tint >> 8) & 255]; b = SRGB_LINEAR[tint & 255];
  } else {
    r = tint[0]; g = tint[1]; b = tint[2];
    if (!(r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1)) badTint();
  }
  q[o] = r; q[o + 1] = g; q[o + 2] = b;
}

/** Reads a tint back as 0xrrggbb (sRGB, rounded). */
export function readTint(q: Float32Array, o: number): number {
  return encode(q[o]) << 16 | encode(q[o + 1]) << 8 | encode(q[o + 2]);
}

/** The live pose of a Body2D, independent of the physics module at runtime. */
interface FollowBody {
  readonly alive: boolean;
  readonly id: number;
  readonly world: { writePose(id: number, out: Float64Array): Float64Array };
}

interface FollowOptions {
  /** World units per metre. @default 1 */
  pixelsPerMeter?: number;
  /** Horizontal origin in world units. @default 0 */
  originX?: number;
  /** Vertical origin in world units. @default 0 */
  originY?: number;
  /** Blend the last two fixed ticks. @default true */
  interpolate?: boolean;
}

type Follower = Sprite2D | Group2D;
interface Binding { body: FollowBody; k: number; x: number; y: number; interpolate: boolean }

function follow(host: ObjectHost2D, item: Follower, body: FollowBody | null,
  { pixelsPerMeter: k = 1, originX: x = 0, originY: y = 0, interpolate = true }: FollowOptions = {}): void {
  item.check();
  if (!body) {
    host.followers?.delete(item);
    item.binding = undefined;
    return;
  }
  if (!body.alive || !(k > 0 && k < LIMIT && Math.abs(x) < LIMIT && Math.abs(y) < LIMIT)) {
    fail('2D follow: expected a live body, finite origin and positive pixelsPerMeter');
  }
  const binding = { body, k, x, y, interpolate };
  sync(item, binding);
  (host.followers ??= new Set()).add(item);
  item.binding = binding;
}

const sample = new Float64Array(3);
function sync(item: Follower, binding: Binding): void {
  const { body, k, x, y, interpolate } = binding;
  const world = body.world as FollowBody['world'] & { _drawPose(id: number, out: Float64Array): void };
  if (interpolate) world._drawPose(body.id, sample);
  else world.writePose(body.id, sample);
  const p = item.p, o = item.o;
  const px = x + sample[0] * k, py = y - sample[1] * k, rotation = -sample[2];
  if (p[o] === px && p[o + 1] === py && p[o + 2] === rotation) return;
  p[o] = px; p[o + 1] = py; p[o + 2] = rotation;
  item.moved();
}

function locked(): never { fail('2D pose: call follow(null) before writing a followed pose'); }

/** What a scene lends its objects: its own arrays, shared, plus the scalars and marks only objects use. */
export class ObjectHost2D {
  followers?: Set<Follower>;
  #syncBodies(): void {
    for (const item of this.followers!) {
      if (item.alive && item.binding!.body.alive) sync(item, item.binding!);
      else {
        this.followers!.delete(item);
        item.binding = undefined;
      }
    }
  }
  declare readonly scene: DrawScene;
  declare readonly quads: Float32Array;
  declare readonly layout: Float64Array;
  declare readonly creation: Float64Array;
  /** x, y, rotation, scale for each sprite slot; x0, y0, x1, y1 for each line slot. */
  declare readonly scalars: Float64Array;
  declare readonly parents: (Group2D | null)[];
  /** The object on each slot, for picking and pointer events. */
  declare readonly owners: (Item2D | null)[];
  readonly #marked: Uint8Array;
  readonly #markedList: Int32Array;
  #markedCount = 0;
  /** Groups marked since the last flush, the first markedGroupCount of them; the list only grows. */
  readonly #markedGroups: Group2D[] = [];
  #markedGroupCount = 0;
  /** Scratch: X, Y, A, S of each depth while composing groups. */
  readonly world = new Float64Array(4 * (MAX_DEPTH + 1));
  /**
   * The pose quad() places: x, y, cos and sin of the rotation, scale. Its callers write it here rather than pass it, so
   * that no number is boxed when V8 does not inline quad().
   */
  readonly pose = new Float64Array(5);
  constructor(scene: DrawScene, quads: Float32Array, layout: Float64Array, creation: Float64Array) {
    this.scene = scene;
    this.quads = quads;
    this.layout = layout;
    this.creation = creation;
    const slots = creation.length;
    this.scalars = new Float64Array(slots * 4);
    this.parents = Array<Group2D | null>(slots).fill(null);
    this.owners = Array<Item2D | null>(slots).fill(null);
    this.#marked = new Uint8Array(slots);
    this.#markedList = new Int32Array(slots);
  }

  /** A write changed the scalars or layout of sprite `slot`. */
  changed(slot: number): void {
    if (this.#marked[slot] === 0) {
      this.#marked[slot] = 1;
      this.#markedList[this.#markedCount++] = slot;
    }
  }

  isSprite(slot: number): boolean { return this.owners[slot] instanceof Sprite2D; }

  /** Computes every marked quad. The scene calls it before it gathers or picks. */
  flush(): void {
    if (this.followers?.size) this.#syncBodies();
    const groups = this.#markedGroups, count = this.#markedGroupCount;
    if (!count && !this.#markedCount) return;
    // Earlier writes must reach the upload even when the last pose throws.
    this.scene.touch(!count);
    for (let i = 0; i < count; i++) {
      const group = groups[i];
      if (group.alive && !group.underMarked()) this.#placeGroup(group, 1);
    }
    const list = this.#markedList, marked = this.#marked, marks = this.#markedCount;
    let i = 0;
    try {
      for (; i < marks; i++) {
        const slot = list[i];
        marked[slot] = 0;
        // A marked ancestor already placed this sprite. Freed slots have no owner.
        const parent = count && this.parents[slot];
        if (this.isSprite(slot) && !(parent && (parent.marked || parent.underMarked()))) this.place(slot);
      }
    } finally {
      // A pose that cannot be placed throws: the slots after it stay marked for the next flush, and the bad one is
      // marked again by its next write.
      for (let j = 0; j < count; j++) groups[j].marked = false;
      this.#markedGroupCount = 0;
      list.copyWithin(0, i + 1, marks);
      this.#markedCount = i < marks ? marks - i - 1 : 0;
    }
  }

  place(slot: number): void {
    const parent = this.parents[slot];
    if (parent !== null) {
      this.composeTo(parent, 0);
      this.#placeAt(slot, 0);
      return;
    }
    const sc = this.scalars, s = slot * 4, a = sc[s + 2], pose = this.pose;
    pose[0] = sc[s]; pose[1] = sc[s + 1]; pose[2] = Math.cos(a); pose[3] = Math.sin(a); pose[4] = sc[s + 3];
    this.quad(slot, true);
  }

  /** Compose ancestors in place. Depth zero is reserved for individual items, including lines drawn during a group flush. */
  composeTo(group: Group2D, d: number): void {
    if (group.parent) {
      this.composeTo(group.parent, d);
      this.#compose(group, d, d);
    } else this.world.set(group.p, d * 4);
  }

  /** World of `group` at depth `to`, from its parent's world at depth `from`. */
  #compose(group: Group2D, from: number, to: number): void {
    const w = this.world, f = from * 4, t = to * 4, p = group.p;
    const X = w[f], Y = w[f + 1], A = w[f + 2], S = w[f + 3];
    const pc = Math.cos(A) * S, ps = Math.sin(A) * S, x = p[0], y = p[1];
    w[t] = X + x * pc - y * ps; w[t + 1] = Y + x * ps + y * pc; w[t + 2] = p[2] + A; w[t + 3] = S * p[3];
  }

  /** Places a member sprite under the group world at depth d. */
  #placeAt(slot: number, d: number): void {
    const w = this.world, o = d * 4, sc = this.scalars, s = slot * 4;
    const X = w[o], Y = w[o + 1], A = w[o + 2], S = w[o + 3];
    const pc = Math.cos(A) * S, ps = Math.sin(A) * S, x = sc[s], y = sc[s + 1], a = sc[s + 2] + A;
    const pose = this.pose;
    pose[0] = X + x * pc - y * ps; pose[1] = Y + x * ps + y * pc; pose[2] = Math.cos(a) * S; pose[3] = Math.sin(a) * S;
    pose[4] = sc[s + 3];
    this.quad(slot, true);
    const sprite = this.owners[slot] as Sprite2D;
    if (sprite.uv || sprite.parent!.clip) sprite.crop();
  }

  /** Recomputes every sprite below a marked group, composing each level once. addGroup bounds the depth. */
  #placeGroup(group: Group2D, d: number): void {
    if (d === 1) this.composeTo(group, d);
    else this.#compose(group, d - 1, d);
    const { sprites, groups, items } = group;
    for (let i = 0; i < sprites.length; i++) this.#placeAt(sprites[i].slot, d);
    for (let i = 0; i < groups.length; i++) this.#placeGroup(groups[i], d + 1);
    for (let i = 0; i < items.length; i++) items[i].placeInGroup();
  }

  /** A group's pose changed. */
  groupMoved(group: Group2D): void {
    if (!group.marked) {
      group.marked = true;
      this.#markedGroups[this.#markedGroupCount++] = group;
    }
  }

  // The arithmetic and its order are those of today's #placePose (and of sprite-tools' groups), so the bits match
  // today's setSpriteTransform with the scaled size, and a group member of scale 1 those of today's groups.
  quad(slot: number, pick: boolean): void {
    const pose = this.pose, x = pose[0], y = pose[1], c = pose[2], s = pose[3], k = pose[4];
    const l = this.layout, L = slot * 4, q = this.quads, o = slot * Q;
    const px = l[L], py = l[L + 1], width = l[L + 2] * k, height = l[L + 3] * k;
    const xx = c * width, xy = s * width, yx = -s * height, yy = c * height;
    const x0 = x - px * xx - py * yx, y0 = y - px * xy - py * yy;
    if (!(Math.abs(x0) + Math.abs(xx) + Math.abs(yx) < LIMIT && Math.abs(y0) + Math.abs(xy) + Math.abs(yy) < LIMIT)) {
      fail('2D sprite: the placed sprite lies outside the drawable range');
    }
    q[o] = x0; q[o + 1] = y0; q[o + 2] = xx; q[o + 3] = xy; q[o + 4] = yx; q[o + 5] = yy;
    if (pick) this.scene.pickIndex?.moved(slot);
  }

}

/** What sprites, lines and text labels share: one slot, its tint, alpha, layer, visibility, blend and emission. */
export class Item2D {
  /** Internal: the scene's object storage. */
  declare readonly h: ObjectHost2D;
  /** Internal: the record this item draws; a removed item's slot goes to the next item added. */
  declare readonly slot: number;
  /** Internal: the creation serial the slot held when this item was made; live() compares it. */
  declare readonly serial: number;

  constructor(host: ObjectHost2D, slot: number) {
    this.h = host;
    this.slot = slot;
    this.serial = host.creation[slot];
    host.owners[slot] = this;
  }

  /** False once the item was removed or its scene destroyed; every other field then throws. */
  get alive(): boolean {
    const c = this.h.creation[this.slot];
    return c === this.serial || c === -this.serial;
  }

  /** The slot, or a failure once the item was removed or its scene destroyed. */
  live(): number {
    const slot = this.slot, c = this.h.creation[slot];
    if (c !== this.serial && c !== -this.serial) this.gone();
    return slot;
  }

  /** Cold path of live(), kept out of it so the setters that call it stay small enough to inline. */
  gone(): never {
    this.h.scene.checkOpen();
    fail('2D item was removed');
  }

  /** Opacity in [0, 1]; 1 by default. */
  get alpha(): number { return this.h.quads[this.live() * Q + TINT + 3]; }
  set alpha(v: number) { this.h.scene.itemAlpha(this.live(), v); }

  /**
   * Colour multiplied into the texture: `#rrggbb`, `0xrrggbb` or linear `[r, g, b]` in [0, 1]. Reads back as 0xrrggbb
   * (sRGB, rounded). White by default.
   */
  get tint(): Tint2D { return readTint(this.h.quads, this.live() * Q + TINT); }
  set tint(v: Tint2D) { this.h.scene.itemTint(this.live(), v); }

  #visible = true;
  clipped = false;
  placeInGroup(): void {}
  /** The visibility the game set; a hidden group hides its members without changing it. */
  get visible(): boolean { this.live(); return this.#visible; }
  set visible(v: boolean) {
    const slot = this.live();
    if (typeof v !== 'boolean') fail('2D visibility: expected a boolean');
    this.#visible = v;
    this.showWith(this.h.parents[slot]?.shown ?? true);
  }

  /** Internal: a group's visibility changed. */
  showWith(groupShown: boolean): void {
    this.h.scene.itemVisible(this.slot, this.#visible && groupShown && !this.clipped);
  }



  /** Draw order: higher layers draw over lower ones, and within a layer the item added later draws on top. */
  get layer(): number { return this.h.scene.itemLayerOf(this.live()); }
  set layer(v: number) { this.h.scene.itemLayer(this.live(), v); }

  /** One of the blend modes the scene declared. */
  get blend(): BlendMode2D { return this.h.scene.itemBlendOf(this.live()); }
  set blend(v: BlendMode2D) { this.h.scene.itemBlend(this.live(), v); }

  /** Glow strength for a scene that declared emission; 0 by default. */
  get emission(): number { return this.h.scene.itemEmissionOf(this.live()); }
  set emission(v: number) { this.h.scene.itemEmission(this.live(), v); }

  /** Frees the slot. Later writes fail; a second remove does nothing. */
  remove(): void {
    if (!this.alive) return;
    const parent = this.h.parents[this.slot];
    if (parent !== null) {
      this.h.parents[this.slot] = null;
      if (!parent.removing) parent.forget(this);
    }
    if (this.h.followers?.size && this instanceof Sprite2D) this.h.followers.delete(this);
    this.h.scene.free(this.slot);
  }
}

// A pose setter is `this.p[this.at(i)] = v`: small enough that V8 inlines it at every write, outside the inlining
// budget (setters carry no call counts, so V8 tries them last and a long update function has spent the budget by then).
// at() takes and returns small integers, so no pose value crosses a call and none is boxed. The lazy flush places the
// quad, and its range check refuses a position or rotation that is not finite; scale is checked in its setter.
function badPose(): never {
  fail('2D pose: expected a finite position and rotation and a positive finite scale');
}


/** A sprite. Fields read and write the scene's records; remove() frees its slot. */
export class Sprite2D extends Item2D {
  /** @internal Sampling parameters shared with the optional tiled sprite hook for masked point queries. */
  declare tiled?: { rect: number[]; panel: number[] };
  /** Internal: the pose, x, y, rotation and scale of each slot. */
  declare readonly p: Float64Array;
  /** Internal: where this sprite's pose starts in p. */
  declare readonly o: number;

  listeners?: Map<PointerKind, Set<Listener>>;
  /** Subscribe to world-space pointer events. Await scene.ready for the initial picking index. */
  on(type: PointerKind, fn: Listener): void {
    this.live();
    const scene = this.h.scene;
    if (!scene.unlisten) bindPointers(scene);
    const listeners = this.listeners ??= new Map();
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)!.add(fn);
  }

  /** Remove a listener registered with on. */
  off(type: PointerKind, fn: Listener): void {
    this.live();
    this.listeners?.get(type)?.delete(fn);
  }

  constructor(host: ObjectHost2D, slot: number) {
    super(host, slot);
    this.p = host.scalars;
    this.o = slot * 4;
  }

  /** Internal: fails unless the sprite is alive. */
  check(): void { this.live(); }
  /** Internal: the sprite's quad is placed again at the next flush. */
  moved(): void { this.h.changed(this.slot); }
  /** @internal */
  binding?: Binding;
  /** Copy a physics pose before each draw or pick. Pass null to keep the last pose. */
  follow(body: FollowBody | null, options?: FollowOptions): void {
    follow(this.h, this, body, options);
  }

  at(i: number): number {
    const s = this.live();
    if (i < 3 && this.binding?.body.alive) locked();
    this.h.changed(s);
    return s * 4 + i;
  }

  /** Position of the anchor in world units, inside its group when it has one. Placed at the next render or pick. */
  get x(): number { return this.p[this.live() * 4]; }
  set x(v: number) {
    this.p[this.at(0)] = v;
  }
  /** Position of the anchor in world units; y grows downward, as on the screen. */
  get y(): number { return this.p[this.live() * 4 + 1]; }
  set y(v: number) {
    this.p[this.at(1)] = v;
  }
  /** Radians, clockwise on the screen, around the anchor. */
  get rotation(): number { return this.p[this.live() * 4 + 2]; }
  set rotation(v: number) {
    this.p[this.at(2)] = v;
  }
  /** Multiplies width and height; positive. 1 by default. */
  get scale(): number { return this.p[this.live() * 4 + 3]; }
  set scale(v: number) {
    const at = this.at(3); if (!(v > 0 && v < LIMIT)) badPose(); this.p[at] = v;
  }

  /** Drawn width: the sprite's width times its scale. */
  get width(): number { const slot = this.live(); return this.h.layout[slot * 4 + 2] * this.p[slot * 4 + 3]; }
  set width(v: number) { this.#layout(2, v / this.scale); }
  get height(): number { const slot = this.live(); return this.h.layout[slot * 4 + 3] * this.p[slot * 4 + 3]; }
  set height(v: number) { this.#layout(3, v / this.scale); }

  /** The point the sprite is placed and rotated by, as a fraction of its width: 0 left, 1 right. */
  get anchorX(): number { return this.h.layout[this.live() * 4]; }
  set anchorX(v: number) { this.#layout(0, v); }
  /** As anchorX, of its height: 0 top, 1 bottom. */
  get anchorY(): number { return this.h.layout[this.live() * 4 + 1]; }
  set anchorY(v: number) { this.#layout(1, v); }
  /** Reads anchorX; writing sets both axes. */
  get anchor(): number { return this.anchorX; }
  set anchor(v: number) { this.anchorX = v; this.anchorY = v; }

  // Anchors (0, 1) lie in [0, 1]; sizes (2, 3) are positive and finite as float32.
  #layout(at: number, v: number): void {
    const slot = this.live();
    if (!(at < 2 ? v >= 0 && v <= 1 : Math.fround(v) > 0 && Math.fround(v) < LIMIT)) fail('2D sprite: expected a positive finite size and an anchor in [0, 1]');
    this.h.layout[slot * 4 + at] = v;
    this.moved();
  }

  /** The group the sprite was added to, or null. */
  get parent(): Group2D | null { return this.h.parents[this.live()]; }

  /** Internal: uncut UVs, allocated only for clipped members. */
  uv?: Float32Array;
  get flipX(): boolean { return this.#flipped(0); }
  set flipX(value: boolean) { this.#flip(0, value); }
  get flipY(): boolean { return this.#flipped(1); }
  set flipY(value: boolean) { this.#flip(1, value); }

  #flipped(axis: number): boolean {
    const o = this.live() * Q;
    return (this.uv ? this.uv[axis + 2] : this.h.quads[o + 8 + axis]) < 0;
  }

  #flip(axis: number, value: boolean): void {
    if (this.#flipped(axis) === value) return;
    const q = this.uv ?? this.h.quads, o = (this.uv ? 0 : this.slot * Q + 6) + axis;
    q[o] += q[o + 2];
    q[o + 2] *= -1;
    if (this.uv) this.moved();
    this.h.scene.touch();
  }

  /** Internal: intersect each local axis with the clip, then shorten its world axis and UV span. */
  crop(): void {
    const clip = this.parent!.clip, q = this.h.quads, o = this.slot * Q;
    const uv = this.uv ??= q.slice(o + 6, o + 10);
    if (clip && this.rotation) fail('2D group: a clip requires axis-aligned children');
    let hidden = false;
    for (let i = 0; i < 2; i++) {
      const size = i ? this.height : this.width;
      const start = this.p[this.o + i] - this.h.layout[this.o + i] * size;
      const min = clip ? ((i ? clip.y : clip.x) - start) / size : 0;
      const left = Math.max(0, min), right = clip ? Math.min(1, min + (i ? clip.height : clip.width) / size) : 1;
      const a = o + 2 + i * 2;
      hidden ||= left >= right;
      q[o] += left * q[a]; q[o + 1] += left * q[a + 1];
      q[a] *= right - left; q[a + 1] *= right - left;
      q[o + 6 + i] = uv[i] + left * uv[i + 2];
      q[o + 8 + i] = (right - left) * uv[i + 2];
    }
    // A clipped child can change its UVs even when its visible rectangle stays fixed.
    this.h.scene.touch();
    if (!clip) this.uv = undefined;
    this.clipped = hidden;
    this.showWith(this.parent!.shown);
    this.h.scene.pickIndex?.moved(this.slot);
  }

  /** Pixel region of the texture this sprite draws; its size stays. */
  set region(v: Region2D) { this.#source(v, true); }
  /** Another texture of the same engine and format, drawn whole. */
  set texture(v: Texture2D) { this.#source(v, false); }

  #source(value: Texture2D | Region2D, region: boolean): void {
    const x = this.flipX, y = this.flipY, scene = this.h.scene;
    if (region) scene.spriteRegion(this.live(), value as Region2D);
    else scene.spriteTexture(this.live(), value);
    this.uv = undefined;
    this.flipX = x; this.flipY = y;
    if (this.parent) this.moved();
  }
  /** Another colour map, or hook binding, in place of the one the sprite was made with. */
  set colorMap(v: ColorMap2D) { this.#replace(v, 'map'); }
  set hook(v: SpriteHookBinding2D) { this.#replace(v, 'hook'); }

  #replace(v: ColorMap2D | SpriteHookBinding2D, kind: 'map' | 'hook'): void {
    const slot = this.live(), scene = this.h.scene;
    scene.spriteEffects(true).replace(slot, v, kind, scene.textureOf(slot));
  }
  /**
   * The parameters of this sprite's hook by name: `sprite.params.phase = 0.5`, and an array for a vector. A write is
   * drawn at the next render, allocates nothing and is shared with sprites drawing the same binding over the same texture.
   * Only the parameters the hook declares exist: writing another name throws a TypeError that names it, and reading
   * one gives undefined.
   */
  get params(): HookParams2D {
    const slot = this.live();
    return this.h.scene.spriteEffects().params(slot, this);
  }

  /** Internal: a write through params. */
  writeParam(field: HookParam2D, value: unknown): void { const slot = this.live(); this.h.scene.spriteEffects().write(slot, field, value); }
  /** Internal: a read through params. */
  readParam(field: HookParam2D): number | number[] { const slot = this.live(); return this.h.scene.spriteEffects().read(slot, field); }
  /** Whether picking and pointer events see this sprite. */
  get pickable(): boolean {
    const slot = this.live();
    return this.h.scene.pickIndex?.isPickable(slot) ?? true;
  }
  set pickable(v: boolean) { this.h.scene.spritePickable(this.live(), v); }



}

/** A line between two points. set() moves both ends; width is in world units. */
export class Line2D extends Item2D {
  override placeInGroup(): void { this.width = this.width; }
  get x0(): number { return this.h.scalars[this.live() * 4]; }
  get y0(): number { return this.h.scalars[this.live() * 4 + 1]; }
  get x1(): number { return this.h.scalars[this.live() * 4 + 2]; }
  get y1(): number { return this.h.scalars[this.live() * 4 + 3]; }
  get width(): number { return this.h.layout[this.live() * 4 + 2]; }
  set width(v: number) {
    const s = this.h.scalars, o = this.live() * 4, e = this.h.pose;
    for (let i = 0; i < 4; i++) e[i] = s[o + i];
    e[4] = v;
    this.h.scene.writeLine(this.slot);
  }

  set(x0: number, y0: number, x1: number, y1: number): void {
    const slot = this.live();
    const e = this.h.pose;
    e[0] = x0; e[1] = y0; e[2] = x1; e[3] = y1; e[4] = this.h.layout[slot * 4 + 2];
    this.h.scene.writeLine(slot);
  }
}

/** A group: members keep their own pose, which the group's composes with. */
export class Group2D {
  readonly #h: ObjectHost2D;
  declare readonly parent: Group2D | null;
  readonly sprites: Sprite2D[] = [];
  readonly items: Item2D[] = [];
  #clip: Region2D | null = null;
  /** Local clipping rectangle for direct, axis-aligned sprites. @default null */
  get clip(): Region2D | null { this.check(); return this.#clip; }
  set clip(v: Region2D | null) {
    this.check();
    if (v) {
      if (![v.x, v.y, v.width, v.height].every(Number.isFinite) || v.width < 0 || v.height < 0) {
        fail('2D group: expected finite clip coordinates and non-negative dimensions');
      }
      if (this.sprites.some(sprite => sprite.rotation)) fail('2D group: a clip requires axis-aligned children');
    }
    this.#clip = v && Object.freeze({ ...v });
    this.moved();
  }

  readonly groups: Group2D[] = [];
  /** The pose: x, y, rotation, scale. */
  readonly p = new Float64Array([0, 0, 0, 1]);
  readonly o = 0;
  #alive = true;
  #visible = true;
  marked = false;
  removing = false;

  constructor(host: ObjectHost2D, parent: Group2D | null) {
    this.#h = host;
    this.parent = parent;
  }

  get alive(): boolean { return this.#alive && !this.#h.scene.destroyed; }

  check(): void {
    this.#h.scene.checkOpen();
    if (!this.#alive) fail('2D group was removed');
  }

  moved(): void { this.#h.groupMoved(this); }
  /** @internal */
  binding?: Binding;
  /** Copy a physics pose before each draw or pick. Pass null to keep the last pose. */
  follow(body: FollowBody | null, options?: FollowOptions): void {
    follow(this.#h, this, body, options);
  }

  at(i: number): number {
    this.check();
    if (i < 3 && this.binding?.body.alive) locked();
    this.#h.groupMoved(this);
    return i;
  }

  /** Internal: an ancestor is marked too, so placing it covers this group. */
  underMarked(): boolean {
    for (let g = this.parent; g !== null; g = g.parent) if (g.marked) return true;
    return false;
  }

  get x(): number { this.check(); return this.p[0]; }
  set x(v: number) {
    this.check();
    if (this.binding || this.p[0] !== v) this.p[this.at(0)] = v;
  }
  get y(): number { this.check(); return this.p[1]; }
  set y(v: number) {
    this.check();
    if (this.binding || this.p[1] !== v) this.p[this.at(1)] = v;
  }
  get rotation(): number { this.check(); return this.p[2]; }
  set rotation(v: number) {
    this.check();
    if (this.binding || this.p[2] !== v) this.p[this.at(2)] = v;
  }
  get scale(): number { this.check(); return this.p[3]; }
  set scale(v: number) {
    this.check();
    if (!(v > 0 && v < LIMIT)) badPose();
    if (this.p[3] !== v) this.p[this.at(3)] = v;
  }

  /** Internal: shown when this group and every ancestor are visible. */
  get shown(): boolean {
    for (let g: Group2D | null = this; g !== null; g = g.parent) if (!g.#visible) return false;
    return true;
  }

  get visible(): boolean { this.check(); return this.#visible; }
  set visible(v: boolean) {
    this.check();
    if (typeof v !== 'boolean') fail('2D visibility: expected a boolean');
    if (v === this.#visible) return;
    this.#visible = v;
    this.#show(this.shown);
  }

  #show(shown: boolean): void {
    for (const item of this.items) item.showWith(shown);
    for (const sprite of this.sprites) sprite.showWith(shown);
    for (const group of this.groups) group.#show(shown && group.#visible);
  }

  addSprite(options: SpriteOptions2D): Sprite2D {
    this.check();
    if (this.#clip && options.rotation) fail('2D group: a clip requires axis-aligned children');
    const sprite = this.#h.scene.addSprite(options, this);
    this.sprites.push(sprite);
    return sprite;
  }

  addLine(options: LineOptions2D): Line2D {
    this.check();
    return this.#adopt(this.#h.scene.addLine(options));
  }

  addText(options: TextOptions2D): Text2D {
    this.check();
    const scene = this.#h.scene as unknown as TextScene2D;
    if (!scene.addText) fail('2D text was not declared at engine creation');
    return this.#adopt(scene.addText(options));
  }

  #adopt<T extends Item2D>(item: T): T {
    this.items.push(item);
    this.#h.parents[item.slot] = this;
    item.showWith(this.shown);
    this.moved();
    return item;
  }

  addGroup(): Group2D {
    this.check();
    let depth = 1;
    for (let g: Group2D | null = this; g !== null; g = g.parent) depth++;
    if (depth > MAX_DEPTH) fail('2D group: nested deeper than 32');
    const group = new Group2D(this.#h, this);
    this.groups.push(group);
    return group;
  }

  /** Internal: a member sprite removed itself. */
  forget(sprite: Item2D): void {
    const items: Item2D[] = sprite instanceof Sprite2D ? this.sprites : this.items;
    const at = items.indexOf(sprite);
    if (at >= 0) items.splice(at, 1);
  }

  /** Removes the group with every member. A second remove does nothing. */
  remove(): void {
    if (!this.#alive) return;
    if (this.parent !== null && !this.parent.removing) {
      const at = this.parent.groups.indexOf(this);
      if (at >= 0) this.parent.groups.splice(at, 1);
    }
    this.#drop();
  }

  #drop(): void {
    this.#h.followers?.delete(this);
    this.removing = true;
    this.#alive = false;
    if (!this.#h.scene.destroyed) {
      for (const item of this.items) item.remove();
      for (const sprite of this.sprites) sprite.remove();
      for (const group of this.groups) group.#drop();
    }
    this.items.length = this.sprites.length = this.groups.length = 0;
  }
}
