import { fail } from '../core/assert.ts';
import { handleSplit, nextGeneration } from '../core/handle.ts';
import { acquire, createIndexPool, release as freeSlot, type IndexPool } from '../core/pool.ts';
import { releaseScope, type GpuMemory } from '../gpu/resources.ts';
import type { SceneHooks2D, SpriteHookBackend, SpriteHookBinding2D, SpriteHookRecord } from './sprite-hook-record.ts';
import {
  createColorMapRecord, setColorMapRange, type ColorMap2D, type ColorMapBackend, type ColorMapRecord,
} from './color-map.ts';
import type { Pixels2D, TextureFormat2D } from './texture-formats.ts';
import { finite32 } from './camera.ts';
import { blendCode, type BlendMode2D, type ShapeBatch, type ShapeBatch2D, type ShapeBatchOptions2D } from './shapes.ts';
import type { PickIndex2D } from './pick-index.ts';
import type { SceneFeatures2D } from './scene-features.ts';

// One quad per sprite or line: two position axes plus origin, a UV rectangle and a linear straight-alpha tint.
export const QUAD_FLOATS = 14;
export const QUAD_BYTES = QUAD_FLOATS * 4;

export type { Pixels2D } from './texture-formats.ts';
/** Linear RGB with straight alpha, all components in [0, 1]. */
export type Color2D = readonly [r: number, g: number, b: number, a: number];
export interface Texture2D { readonly width: number; readonly height: number; readonly format?: TextureFormat2D }
export interface TextureOptions2D extends Texture2D {
  /** Tightly packed rows in the selected format. The default is sRGB RGBA8 with straight alpha. */
  data?: Pixels2D;
}

export interface Region2D { x: number; y: number; width: number; height: number }
export interface SpriteOptions2D {
  texture: Texture2D;
  colorMap?: ColorMap2D;
  hook?: SpriteHookBinding2D;
  region?: Region2D;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** Clockwise radians around the pivot. */
  angle?: number;
  /** Normalized pivot within the sprite, defaults to its top-left corner. */
  pivotX?: number;
  pivotY?: number;
  tint?: Color2D;
  layer?: number;
  blend?: BlendMode2D;
  emission?: number;
}
export interface LineOptions2D {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** In world units. Ends are flat. A line of zero length draws a square. */
  width?: number;
  color?: Color2D;
  layer?: number;
  blend?: BlendMode2D;
  emission?: number;
}

export interface SceneOptions2D {
  spriteCapacity?: number;
  lineCapacity?: number;
  /** Additional retained-item blend modes. Alpha is always available. */
  blendModes?: readonly BlendMode2D[];
  /** Allocate the retained-item emission stream. */
  emission?: boolean;
  /** Fixed-capacity immediate batches, available in the same order on the scene. */
  shapeBatches?: readonly ShapeBatchOptions2D[];
  /** Data formats of the textures the scene draws through colour maps. */
  colorMaps?: readonly TextureFormat2D[];
  /** Clear color in linear RGB. Presentation is opaque. */
  clearColor?: readonly [r: number, g: number, b: number];
  /** Let adjacent sprites and lines on different textures share a draw, up to 16 textures in each. */
  batchTextures?: boolean;
  /** Index visible sprites for world-space queries. Requires picking on the engine. */
  picking?: boolean;
}

/** Item handles are scoped to this scene. Higher layers draw later, then insertion order breaks ties. */
export interface Scene2D {
  readonly destroyed: boolean;
  /**
   * Settles once the variants the scene declares have compiled, and rejects if one failed; settled at creation when the
   * engine or a ready scene declared them all, on either backend. The scene can be filled meanwhile, and renders after.
   */
  readonly ready: Promise<void>;
  readonly shapeBatches: readonly ShapeBatch2D[];
  /** Topmost visible sprite under the point, or zero. */
  pick(x: number, y: number): number;
  /** Writes hits topmost first up to the output's length. Returns the number written. */
  pickAll(x: number, y: number, out: Uint32Array): number;
  /** Like pickAll, testing rectangles against quads without hit masks. */
  pickRect(minX: number, minY: number, maxX: number, maxY: number, out: Uint32Array): number;
  setPickable(handle: number, pickable: boolean): void;
  setHitMask(texture: Texture2D, data: Uint8Array | Uint8ClampedArray | null, threshold?: number): void;
  addSprite(options: SpriteOptions2D): number;
  /** Places the pivot and sets its clockwise angle in radians, preserving the sprite's current size. */
  setSpritePose(handle: number, x: number, y: number, angle?: number): void;
  /**
   * Places the pivot from a y-up pose, such as a `zorzajs/physics2d` body's: (x, y) with +Y up and a counterclockwise
   * angle, scaled by `scale` world units per unit and offset by the world point (originX, originY).
   */
  setSpritePoseYUp(handle: number, x: number, y: number, angle?: number, scale?: number, originX?: number, originY?: number): void;
  /** setSpritePoseYUp for the first `count` sprites, from consecutive x, y, angle triples. Allocates nothing. */
  setSpritePosesYUp(handles: ArrayLike<number>, poses: ArrayLike<number>, count: number, scale?: number, originX?: number, originY?: number): void;
  setSpriteTransform(handle: number, x: number, y: number, width: number, height: number, angle?: number): void;
  setSpriteRegion(handle: number, x: number, y: number, width: number, height: number): void;
  setSpriteColorMap(handle: number, colorMap: ColorMap2D): void;
  setSpriteHook(handle: number, hook: SpriteHookBinding2D): void;
  /**
   * Rewrites the bounds of a sprite's range colour map in place, without allocating. Sprites that draw the same
   * `ColorMap2D` object over the same source texture share these bounds and change together.
   */
  setSpriteColorMapRange(handle: number, min: number, max: number): void;
  /**
   * Rewrites one parameter of a sprite's hook in place, without allocating: pass as many components as its type has.
   * Sprites that draw the same binding object over the same source texture share these values and change together.
   */
  setSpriteHookParam(handle: number, name: string, x: number, y?: number, z?: number, w?: number): void;
  addLine(options: LineOptions2D): number;
  setLine(handle: number, x0: number, y0: number, x1: number, y1: number, width?: number): void;
  setTint(handle: number, r: number, g: number, b: number, a?: number): void;
  setLayer(handle: number, layer: number): void;
  setVisible(handle: number, visible: boolean): void;
  setBlend(handle: number, blend: BlendMode2D): void;
  setEmission(handle: number, strength: number): void;
  remove(handle: number): void;
  destroy(): void;
}

/** The engine's record of a texture; each backend extends it with its GPU objects. */
export interface TextureRecord extends Texture2D {
  readonly renderTarget?: boolean;
  /** Live scene items that draw it. */
  users: number;
}

/** A linear RGBA clear colour. */
export interface ClearColor2D { readonly r: number; readonly g: number; readonly b: number; readonly a: number }

export interface ShapeStream2D<B> {
  readonly batches: readonly ShapeBatch[];
  readonly buffer: B;
  readonly offsets: Uint32Array;
}

const NO_SHAPES: readonly ShapeBatch2D[] = Object.freeze([]);
const NO_FORMATS: readonly TextureFormat2D[] = Object.freeze([]);
const READY: Promise<void> = Promise.resolve();

const WHITE: Color2D = [1, 1, 1, 1];
const REGION = 6;
const TINT = 10;

export function validColor(r: number, g: number, b: number, a: number): boolean {
  return r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1 && a >= 0 && a <= 1;
}

function checkLayer(layer: number): void {
  if ((layer | 0) !== layer) fail('2D layer: expected a signed 32-bit integer');
}

function checkSprite(x: number, y: number, width: number, height: number, angle: number, pivotX: number, pivotY: number): void {
  if (!finite32(x) || !finite32(y) || !finite32(width) || !finite32(height) || !Number.isFinite(angle) ||
    Math.fround(width) <= 0 || Math.fround(height) <= 0 || !(pivotX >= 0 && pivotX <= 1 && pivotY >= 0 && pivotY <= 1) ||
    !finite32(Math.abs(x) + width + height) || !finite32(Math.abs(y) + width + height)) {
    fail('2D sprite: expected finite coordinates, positive size and a pivot in [0, 1]');
  }
}

// finite32 by comparisons alone: once a frame, this runs before V8 optimizes it, where Math.fround boxes its result.
const F32_LIMIT = 2 ** 128 - 2 ** 103;

function checkYUp(scale: number, originX: number, originY: number): void {
  if (!(scale > 0 && scale < F32_LIMIT && originX < F32_LIMIT && originX > -F32_LIMIT && originY < F32_LIMIT && originY > -F32_LIMIT)) {
    fail('2D sprite: expected a finite positive scale and a finite origin');
  }
}

export function validRegion(texture: Texture2D, x: number, y: number, width: number, height: number, min = 1): boolean {
  return Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(width) && Number.isInteger(height) &&
    x >= 0 && y >= 0 && width >= min && height >= min && x + width <= texture.width && y + height <= texture.height;
}

function checkRegion(texture: Texture2D, x: number, y: number, width: number, height: number): void {
  if (!validRegion(texture, x, y, width, height)) fail('2D sprite: pixel region lies outside the texture');
}

function checkLine(x0: number, y0: number, x1: number, y1: number, width: number): void {
  if (!finite32(x0) || !finite32(y0) || !finite32(x1) || !finite32(y1) || !finite32(width) || Math.fround(width) <= 0 ||
    !finite32(Math.abs(x0) + Math.abs(x1) + width) || !finite32(Math.abs(y0) + Math.abs(y1) + width)) {
    fail('2D line: expected finite endpoints and positive width');
  }
}

function culled(q: Float32Array, o: number, x0: number, y0: number, x1: number, y1: number): boolean {
  const x = q[o], y = q[o + 1], xx = q[o + 2], xy = q[o + 3], yx = q[o + 4], yy = q[o + 5];
  return x + Math.max(0, xx) + Math.max(0, yx) < x0 || x + Math.min(0, xx) + Math.min(0, yx) > x1 ||
    y + Math.max(0, xy) + Math.max(0, yy) < y0 || y + Math.min(0, xy) + Math.min(0, yy) > y1;
}

type EffectDefinition = ColorMap2D | SpriteHookBinding2D;
type SpriteEffect<R extends TextureRecord> = ColorMapRecord<R> | SpriteHookRecord<R>;
type EffectBackend<R extends TextureRecord> = ColorMapBackend<R> & { readonly hookBackend?: SpriteHookBackend<R> };

interface RetainedEffect<R extends TextureRecord> {
  readonly definition: EffectDefinition;
  readonly effect: SpriteEffect<R>;
  readonly source: R;
  users: number;
}

/**
 * A scene's items and their painter order. `R` is the backend's texture record and `B` its quad buffer; prepare()
 * gathers the visible quads into `upload` and splits them into batches of one texture each.
 */
export class DrawScene<R extends TextureRecord = TextureRecord, B = unknown> implements Scene2D {
  readonly mem: GpuMemory;
  readonly buffer: B;
  readonly clear: ClearColor2D;
  readonly upload: Float32Array<ArrayBuffer>;
  readonly batchStart: Uint32Array;
  readonly batchTexture: (R | null)[];
  batchEffect: (SpriteEffect<R> | null)[] | null = null;
  /** Null for the stock alpha-only path. */
  readonly batchBlend: Uint8Array | null;
  /** Zero for a retained batch, otherwise the shape batch's declaration index plus one. */
  readonly batchShape: Uint32Array | null;
  readonly uploadEmission: Float32Array<ArrayBuffer> | null;
  readonly shapeStream: ShapeStream2D<B> | null;
  readonly emissionBuffer: B | null;
  readonly shapeBatches: readonly ShapeBatch2D[];
  batchCount = 0;
  quadBatches = 0;
  visible = 0;
  /** What the scene declared beyond the stock items (scene-features.ts), once it has loaded; null in a stock scene. */
  features: SceneFeatures2D<R, B> | null = null;
  #destroyed = false;
  #ready = READY;
  #compiled = true;
  #compileFailed = false;
  #compileError: unknown;
  #dirty = true;
  readonly #bounds = new Float64Array(4);
  readonly #slots: IndexPool;
  readonly #handles: Uint32Array;
  readonly #generations: Uint32Array;
  readonly #slotBits: number;
  readonly #slotMask: number;
  readonly #genLimit: number;
  readonly #order: Uint32Array;
  readonly #layers: Int32Array;
  // A negative ordinal marks a hidden item; its magnitude preserves creation order.
  readonly #creation: Float64Array;
  #styled: SceneFeatures2D<R, B> | null = null;
  readonly #blendModes: number;
  readonly #mapFormats: readonly TextureFormat2D[];
  readonly #effectBackend?: EffectBackend<R>;
  readonly #hooks?: SceneHooks2D;
  #effects: (RetainedEffect<R> | null)[] | null = null;
  #effectCache?: WeakMap<EffectDefinition, WeakMap<R, RetainedEffect<R>>>;
  readonly #blends: Uint8Array | null;
  readonly #emissions: Float32Array | null;
  readonly #sortedShapes: number[] | null;
  readonly #quads: Float32Array;
  readonly #spriteLayout: Float64Array; // pivotX, pivotY, width, height per slot
  readonly #textures: (R | null)[];
  readonly #textureLookup: ReadonlyMap<Texture2D, R>;
  readonly #white: R;
  readonly #onDestroy: (scene: DrawScene<R, B>) => void;
  readonly #spriteCapacity: number;
  readonly #lineCapacity: number;
  #spriteCount = 0;
  #serial = 0;
  pickIndex: PickIndex2D | null = null;
  readonly #pose = new Float64Array(3);

  constructor(
    mem: GpuMemory, buffer: B, clear: ClearColor2D, spriteCapacity: number, lineCapacity: number,
    textureLookup: ReadonlyMap<Texture2D, R>, white: R, onDestroy: (scene: DrawScene<R, B>) => void,
    blendModes = 1, emissionBuffer: B | null = null, shapeStream: ShapeStream2D<B> | null = null,
    effectBackend?: EffectBackend<R>, hooks?: SceneHooks2D,
    mapFormats: readonly TextureFormat2D[] = NO_FORMATS,
  ) {
    const capacity = spriteCapacity + lineCapacity;
    this.#mapFormats = mapFormats;
    this.mem = mem;
    this.buffer = buffer;
    this.clear = clear;
    this.upload = new Float32Array(capacity * QUAD_FLOATS);
    const shapeCount = shapeStream?.batches.length ?? 0;
    this.batchStart = new Uint32Array(capacity + shapeCount);
    this.batchTexture = Array<R | null>(capacity + shapeCount).fill(null);
    this.batchBlend = blendModes === 1 ? null : new Uint8Array(capacity + shapeCount);
    this.batchShape = shapeCount ? new Uint32Array(capacity + shapeCount) : null;
    this.shapeStream = shapeStream;
    this.shapeBatches = shapeStream?.batches ?? NO_SHAPES;
    this.emissionBuffer = emissionBuffer;
    this.uploadEmission = emissionBuffer === null ? null : new Float32Array(capacity);
    this.#blendModes = blendModes;
    this.#effectBackend = effectBackend;
    this.#hooks = hooks;
    this.#blends = blendModes === 1 ? null : new Uint8Array(capacity);
    this.#emissions = emissionBuffer === null ? null : new Float32Array(capacity);
    this.#sortedShapes = shapeStream
      ? Array.from(shapeStream.batches.keys()).sort((a, b) => shapeStream.batches[a].layer - shapeStream.batches[b].layer || a - b)
      : null;
    this.#slots = createIndexPool(capacity);
    this.#handles = new Uint32Array(capacity);
    this.#generations = new Uint32Array(capacity);
    const split = handleSplit(Math.max(1, capacity));
    this.#slotBits = split.slotBits;
    this.#slotMask = (1 << split.slotBits) - 1;
    this.#genLimit = split.genLimit;
    this.#order = new Uint32Array(capacity);
    this.#layers = new Int32Array(capacity);
    this.#creation = new Float64Array(capacity);
    this.#quads = new Float32Array(capacity * QUAD_FLOATS);
    this.#spriteLayout = new Float64Array(capacity * 4);
    this.#textures = Array<R | null>(capacity).fill(null);
    this.#textureLookup = textureLookup;
    this.#white = white;
    this.#onDestroy = onDestroy;
    this.#spriteCapacity = spriteCapacity;
    this.#lineCapacity = lineCapacity;
  }

  get destroyed(): boolean { return this.#destroyed; }

  get ready(): Promise<void> { return this.#ready; }

  /** Scene creation: the scene draws once `pending`, its pipeline compilation, settles. */
  compileWith(pending: Promise<void> | null): void {
    if (pending === null) return;
    this.#compiled = false;
    this.#ready = pending.then(() => { this.#compiled = true; }, (error: unknown) => {
      this.#compileFailed = true;
      this.#compileError = error;
      throw error;
    });
    // A caller that never awaits ready learns of a failure from render instead (checkCompiled).
    this.#ready.catch(() => {});
  }

  /** Colour-map variants compile with the scene, for the data formats it declared; other formats have none. */
  checkColorMap(format: TextureFormat2D): void {
    if (format !== 'rgba8' && !this.#mapFormats.includes(format)) fail(`2D scene: colour maps over ${format} textures were not declared`);
  }

  /** Before drawing: fails while the scene's pipelines compile, and rethrows their compile error. */
  checkCompiled(): void {
    if (this.#compiled) return;
    if (this.#compileFailed) throw this.#compileError;
    fail('2D scene: its pipelines are still compiling; await scene.ready before rendering it');
  }

  #checkBlend(blend: BlendMode2D): number {
    const code = blendCode(blend);
    if ((this.#blendModes & (1 << code)) === 0) fail('2D scene: blend mode was not declared');
    return code;
  }

  #checkEmission(strength: number): void {
    if (!finite32(strength) || strength < 0) fail('2D emission: expected a finite non-negative strength');
    if (strength > 0 && !this.#emissions) fail('2D scene: emission was not declared');
  }

  #checkOpen(): void {
    if (this.#destroyed) fail('2D scene was destroyed');
  }

  #slot(handle: number): number {
    this.#checkOpen();
    const slot = handle & this.#slotMask;
    if (handle === 0 || this.#handles[slot] !== handle) fail('2D scene: stale or invalid item handle');
    return slot;
  }

  // The key (layer, creation serial) is unique, so the first position not below it holds the slot itself when it is present.
  #lowerBound(slot: number, count: number): number {
    const layer = this.#layers[slot], serial = Math.abs(this.#creation[slot]);
    let low = 0, high = count;
    while (low < high) {
      const middle = (low + high) >>> 1, other = this.#order[middle];
      const otherLayer = this.#layers[other];
      if (otherLayer < layer || (otherLayer === layer && Math.abs(this.#creation[other]) < serial)) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  #removeFromOrder(slot: number): void {
    const count = this.#slots.count, index = this.#lowerBound(slot, count);
    this.#order.copyWithin(index, index + 1, count);
  }

  #insert(slot: number, count: number): void {
    // Keep insertion order even when a layer changes or a removed slot is reused.
    const low = this.#lowerBound(slot, count);
    this.#order.copyWithin(low + 1, low, count);
    this.#order[low] = slot;
    this.#dirty = true;
  }

  #allocate(texture: R, layer: number, blend: number, emission: number, ordinal = ++this.#serial): number {
    const slot = acquire(this.#slots);
    if (slot < 0) fail('2D scene capacity exceeded');
    const generation = nextGeneration(this.#generations[slot], this.#genLimit);
    this.#generations[slot] = generation;
    this.#handles[slot] = (generation << this.#slotBits) | slot;
    this.#layers[slot] = layer;
    this.#creation[slot] = ordinal;
    if (this.#blends) this.#blends[slot] = blend;
    if (this.#emissions) this.#emissions[slot] = emission;
    this.#textures[slot] = texture;
    texture.users++;
    this.#insert(slot, this.#slots.count - 1);
    return slot;
  }

  enablePicking(Index: typeof PickIndex2D): void {
    this.pickIndex = new Index({
      quads: this.#quads, creation: this.#creation, layers: this.#layers, handles: this.#handles,
      textures: this.#textures, lookup: this.#textureLookup, white: this.#white,
    }, this.#textures.length);
  }

  #picking(): PickIndex2D {
    this.#checkOpen();
    if (!this.pickIndex) fail('2D picking was not declared on this scene');
    return this.pickIndex;
  }

  pick(x: number, y: number): number { return this.#picking().pick(x, y); }

  pickAll(x: number, y: number, out: Uint32Array): number { return this.#picking().pickAll(x, y, out); }

  pickRect(x0: number, y0: number, x1: number, y1: number, out: Uint32Array): number {
    return this.#picking().pickRect(x0, y0, x1, y1, out);
  }

  setPickable(handle: number, pickable: boolean): void { this.#picking().setPickable(this.#spriteSlot(handle), pickable); }

  setHitMask(texture: Texture2D, data: Uint8Array | Uint8ClampedArray | null, threshold?: number): void {
    this.#picking().setHitMask(texture, data, threshold);
  }

  #spriteSlot(handle: number): number {
    const slot = this.#slot(handle);
    if (!this.#spriteLayout[slot * 4 + 2]) fail('2D scene: expected a sprite handle');
    return slot;
  }

  #writeQuad(slot: number, x: number, y: number, xx: number, xy: number, yx: number, yy: number): void {
    const o = slot * QUAD_FLOATS, q = this.#quads;
    q[o] = x; q[o + 1] = y; q[o + 2] = xx; q[o + 3] = xy; q[o + 4] = yx; q[o + 5] = yy;
    this.#dirty = true;
  }

  #writeRegion(slot: number, texture: Texture2D, x: number, y: number, width: number, height: number): void {
    const o = slot * QUAD_FLOATS + REGION, q = this.#quads;
    q[o] = x / texture.width; q[o + 1] = y / texture.height;
    q[o + 2] = width / texture.width; q[o + 3] = height / texture.height;
    this.#dirty = true;
  }

  #writeTint(slot: number, r: number, g: number, b: number, a: number): void {
    const o = slot * QUAD_FLOATS + TINT, q = this.#quads;
    q[o] = r; q[o + 1] = g; q[o + 2] = b; q[o + 3] = a;
    this.#dirty = true;
  }

  #writeSprite(slot: number, x: number, y: number, width: number, height: number, angle: number): void {
    const layout = slot * 4;
    this.#spriteLayout[layout + 2] = width; this.#spriteLayout[layout + 3] = height;
    this.setSpritePose(this.#handles[slot], x, y, angle);
  }

  #retainEffect(definition: EffectDefinition, texture: R): RetainedEffect<R> {
    this.#effectCache ??= new WeakMap();
    let bySource = this.#effectCache.get(definition);
    if (!bySource) this.#effectCache.set(definition, bySource = new WeakMap());
    let retained = bySource.get(texture);
    if (!retained) {
      let effect: SpriteEffect<R>;
      if ('mode' in definition) {
        const format = texture.format ?? 'rgba8';
        effect = createColorMapRecord(definition, format, this.#textureLookup);
        this.checkColorMap(format);
        this.#effectBackend?.prepareColorMap(this.mem, texture, effect);
        effect.palette.users++;
        if (effect.emission) effect.emission.users++;
      } else {
        // An engine that declared no hooks did not load their records.
        const hooks = this.#hooks;
        if (!hooks) fail(`2D sprite hook: unknown hook '${definition.name}'`);
        effect = hooks.retain(definition, texture, hooks.definitions, this.#textureLookup, this.mem, this.#effectBackend?.hookBackend);
      }
      retained = { definition, source: texture, effect, users: 0 };
      bySource.set(texture, retained);
    }
    retained.users++;
    return retained;
  }

  #releaseEffect(retained: RetainedEffect<R>): void {
    if (--retained.users > 0) return;
    const effect = retained.effect;
    if (effect.kind === 'map') {
      this.#effectBackend?.releaseColorMap(this.mem, effect);
      effect.palette.users--;
      if (effect.emission) effect.emission.users--;
    } else {
      this.#hooks!.release(effect, this.mem, this.#effectBackend?.hookBackend);
    }
    this.#effectCache!.get(retained.definition)!.delete(retained.source);
  }

  addSprite(options: SpriteOptions2D): number {
    this.#checkOpen();
    if (this.#spriteCount >= this.#spriteCapacity) fail('2D scene sprite capacity exceeded');
    const texture = this.#textureLookup.get(options.texture);
    if (!texture) fail('2D sprite: texture is destroyed or belongs to another engine');
    const rx = options.region?.x ?? 0, ry = options.region?.y ?? 0;
    const rw = options.region?.width ?? texture.width, rh = options.region?.height ?? texture.height;
    checkRegion(texture, rx, ry, rw, rh);
    const x = options.x ?? 0, y = options.y ?? 0, width = options.width ?? rw, height = options.height ?? rh;
    const angle = options.angle ?? 0, px = options.pivotX ?? 0, py = options.pivotY ?? 0;
    const layer = options.layer ?? 0, tint = options.tint ?? WHITE;
    checkLayer(layer);
    checkSprite(x, y, width, height, angle, px, py);
    if (!validColor(tint[0], tint[1], tint[2], tint[3])) fail('2D tint: expected RGBA components in [0, 1]');
    const blend = this.#checkBlend(options.blend ?? 'alpha'), emission = options.emission ?? 0;
    this.#checkEmission(emission);
    if (options.colorMap && options.hook) fail('2D sprite: a colour map and a hook cannot be combined');
    const definition = options.colorMap ?? options.hook;
    let effect: RetainedEffect<R> | null = null;
    if (definition) {
      effect = this.#retainEffect(definition, texture);
      this.#effects ??= Array<RetainedEffect<R> | null>(this.#textures.length).fill(null);
      this.batchEffect ??= Array<SpriteEffect<R> | null>(this.batchTexture.length).fill(null);
    } else if ((texture.format ?? 'rgba8') !== 'rgba8') {
      fail('2D sprite: a data texture requires a colour map or hook');
    }
    const slot = this.#allocate(texture, layer, blend, emission);
    if (effect) this.#effects![slot] = effect;
    this.#spriteCount++;
    this.#spriteLayout[slot * 4] = px; this.#spriteLayout[slot * 4 + 1] = py;
    this.#writeSprite(slot, x, y, width, height, angle);
    this.#writeRegion(slot, texture, rx, ry, rw, rh);
    this.#writeTint(slot, tint[0], tint[1], tint[2], tint[3]);
    return this.#handles[slot];
  }

  setSpriteColorMap(handle: number, colorMap: ColorMap2D): void {
    this.#replaceEffect(handle, colorMap, 'map');
  }

  setSpriteHook(handle: number, hook: SpriteHookBinding2D): void {
    this.#replaceEffect(handle, hook, 'hook');
  }

  setSpriteColorMapRange(handle: number, min: number, max: number): void {
    const effect = this.#effectOf(handle);
    if (effect?.kind !== 'map') fail('2D sprite: expected a sprite drawn through a colour map');
    setColorMapRange(effect, min, max);
    this.#effectBackend?.writeColorMap(effect);
  }

  setSpriteHookParam(handle: number, name: string, x: number, y?: number, z?: number, w?: number): void {
    const effect = this.#effectOf(handle);
    if (effect?.kind !== 'hook') fail('2D sprite: expected a sprite drawn through a hook');
    this.#hooks!.setParam(effect, name, x, y, z, w);
    this.#effectBackend?.hookBackend?.writeSpriteHook(effect);
  }

  #effectOf(handle: number): SpriteEffect<R> | undefined {
    const slot = this.#slot(handle);
    return this.#effects?.[slot]?.effect;
  }

  #replaceEffect(handle: number, definition: EffectDefinition, kind: SpriteEffect<R>['kind']): void {
    const slot = this.#slot(handle);
    const previous = this.#effects?.[slot];
    if (!previous || previous.effect.kind !== kind) fail('2D sprite: replacement requires an item with the same effect kind');
    if (previous.definition === definition) return;
    this.#effects![slot] = this.#retainEffect(definition, this.#textures[slot]!);
    this.#releaseEffect(previous);
    this.#dirty = true;
  }

  setSpritePose(handle: number, x: number, y: number, angle = 0): void {
    const pose = this.#pose;
    pose[0] = x; pose[1] = y; pose[2] = angle;
    this.#placePose(handle, pose, 0, 0, 0, 0);
  }

  setSpritePoseYUp(handle: number, x: number, y: number, angle = 0, scale = 1, originX = 0, originY = 0): void {
    checkYUp(scale, originX, originY);
    const pose = this.#pose;
    pose[0] = x; pose[1] = y; pose[2] = angle;
    this.#placePose(handle, pose, 0, scale, originX, originY);
  }

  setSpritePosesYUp(handles: ArrayLike<number>, poses: ArrayLike<number>, count: number, scale = 1, originX = 0, originY = 0): void {
    if (!Number.isInteger(count) || count < 0 || count > handles.length || count * 3 > poses.length) {
      fail('2D sprite: pose count exceeds the handles or the poses');
    }
    checkYUp(scale, originX, originY);
    for (let i = 0; i < count; i++) this.#placePose(handles[i], poses, i * 3, scale, originX, originY);
  }

  // Every number crosses this call tagged as the caller gave it (handles, offsets and the caller's scale and origin):
  // #writeSprite's arithmetic is inline, as a double handed to a call that is not inlined is boxed.
  #placePose(handle: number, poses: ArrayLike<number>, at: number, scale: number, originX: number, originY: number): void {
    const slot = this.#spriteSlot(handle), l = slot * 4, layout = this.#spriteLayout, q = this.#quads;
    const px = layout[l], py = layout[l + 1], width = layout[l + 2], height = layout[l + 3];
    // A zero origin becomes -0, which addition leaves every value alone: there the bits are those of x * scale and
    // -(y * scale), the negation a caller would write by hand.
    // A scale of zero is the ordinary screen-space setter.
    const x = scale ? poses[at] * scale + (originX || -0) : poses[at];
    const y = scale ? (originY || -0) - poses[at + 1] * scale : poses[at + 1];
    const angle = scale ? -poses[at + 2] : poses[at + 2];
    // The size and pivot were checked when set; this is what checkSprite adds for a position and an angle.
    if (!Number.isFinite(Math.fround(Math.abs(x) + width + height)) || !Number.isFinite(Math.fround(Math.abs(y) + width + height)) ||
      !Number.isFinite(angle)) checkSprite(x, y, width, height, angle, px, py);
    const c = Math.cos(angle), s = Math.sin(angle), o = slot * QUAD_FLOATS;
    const xx = c * width, xy = s * width, yx = -s * height, yy = c * height;
    q[o] = x - px * xx - py * yx; q[o + 1] = y - px * xy - py * yy; q[o + 2] = xx; q[o + 3] = xy; q[o + 4] = yx; q[o + 5] = yy;
    this.pickIndex?.moved(slot);
    this.#dirty = true;
  }

  setSpriteTransform(handle: number, x: number, y: number, width: number, height: number, angle = 0): void {
    const slot = this.#spriteSlot(handle);
    checkSprite(x, y, width, height, angle, this.#spriteLayout[slot * 4], this.#spriteLayout[slot * 4 + 1]);
    this.#writeSprite(slot, x, y, width, height, angle);
  }

  setSpriteRegion(handle: number, x: number, y: number, width: number, height: number): void {
    const slot = this.#spriteSlot(handle), texture = this.#textures[slot]!;
    checkRegion(texture, x, y, width, height);
    this.#writeRegion(slot, texture, x, y, width, height);
  }

  #writeLine(slot: number, x0: number, y0: number, x1: number, y1: number, width: number): void {
    const dx = x1 - x0, dy = y1 - y0, length = Math.hypot(dx, dy);
    if (length === 0) {
      this.#writeQuad(slot, x0 - width / 2, y0 - width / 2, width, 0, 0, width);
      return;
    }
    const nx = -dy / length * width, ny = dx / length * width;
    this.#writeQuad(slot, x0 - nx / 2, y0 - ny / 2, dx, dy, nx, ny);
  }

  addLine(options: LineOptions2D): number {
    this.#checkOpen();
    if (this.#slots.count - this.#spriteCount >= this.#lineCapacity) fail('2D scene line capacity exceeded');
    const { x0, y0, x1, y1, width = 1, color = WHITE, layer = 0 } = options;
    checkLayer(layer);
    checkLine(x0, y0, x1, y1, width);
    if (!validColor(color[0], color[1], color[2], color[3])) fail('2D tint: expected RGBA components in [0, 1]');
    const blend = this.#checkBlend(options.blend ?? 'alpha'), emission = options.emission ?? 0;
    this.#checkEmission(emission);
    const slot = this.#allocate(this.#white, layer, blend, emission);
    this.#writeLine(slot, x0, y0, x1, y1, width);
    this.#writeRegion(slot, this.#white, 0, 0, 1, 1);
    this.#writeTint(slot, color[0], color[1], color[2], color[3]);
    return this.#handles[slot];
  }

  setLine(handle: number, x0: number, y0: number, x1: number, y1: number, width = 1): void {
    const slot = this.#slot(handle);
    if (this.#textures[slot] !== this.#white) fail('2D scene: expected a line handle');
    checkLine(x0, y0, x1, y1, width);
    this.#writeLine(slot, x0, y0, x1, y1, width);
  }

  setTint(handle: number, r: number, g: number, b: number, a = 1): void {
    const slot = this.#slot(handle);
    if (!validColor(r, g, b, a)) fail('2D tint: expected RGBA components in [0, 1]');
    this.#writeTint(slot, r, g, b, a);
  }

  setLayer(handle: number, layer: number): void {
    const slot = this.#slot(handle);
    checkLayer(layer);
    if (this.#layers[slot] === layer) return;
    this.#removeFromOrder(slot);
    this.#layers[slot] = layer;
    this.#insert(slot, this.#slots.count - 1);
  }

  setVisible(handle: number, visible: boolean): void {
    const slot = this.#slot(handle), ordinal = this.#creation[slot];
    if (typeof visible !== 'boolean') fail('2D visibility: expected a boolean');
    if (visible === (ordinal > 0)) return;
    this.#creation[slot] = -ordinal;
    this.#dirty = true;
  }

  setBlend(handle: number, blend: BlendMode2D): void {
    const slot = this.#slot(handle), code = this.#checkBlend(blend);
    if (!this.#blends || this.#blends[slot] === code) return;
    this.#blends[slot] = code;
    this.#dirty = true;
  }

  setEmission(handle: number, strength: number): void {
    const slot = this.#slot(handle);
    this.#checkEmission(strength);
    if (!this.#emissions || this.#emissions[slot] === strength) return;
    this.#emissions[slot] = strength;
    this.#dirty = true;
  }

  remove(handle: number): void {
    const slot = this.#slot(handle), texture = this.#textures[slot]!;
    this.#removeFromOrder(slot);
    this.pickIndex?.removed(slot);
    this.#spriteLayout[slot * 4 + 2] = 0;
    this.#handles[slot] = 0;
    this.#textures[slot] = null;
    texture.users--;
    const effect = this.#effects?.[slot];
    if (effect) {
      this.#releaseEffect(effect);
      this.#effects![slot] = null;
    }
    if (texture !== this.#white) this.#spriteCount--;
    freeSlot(this.#slots, slot);
    this.#dirty = true;
  }

  // Text (text-scene.ts) builds a label from sprite slots through these. A label's glyphs order by its serial plus a
  // fraction each, so a label that grows keeps its glyphs together in painter order.
  /** A sprite slot on `texture`, ordered by `ordinal` within `layer`; its record is written through `records`. */
  addGlyph(texture: R, layer: number, ordinal: number): number {
    if (this.#spriteCount >= this.#spriteCapacity) fail('2D scene sprite capacity exceeded');
    this.#spriteCount++;
    return this.#handles[this.#allocate(texture, layer, 0, 0, ordinal)];
  }

  nextOrdinal(): number { return ++this.#serial; }

  slotOf(handle: number): number { return this.#slot(handle); }

  /** Quad records by slot. A caller that writes them calls touch. */
  get records(): Float32Array { return this.#quads; }

  touch(): void { this.#dirty = true; }

  retexture(slot: number, texture: R): void {
    const previous = this.#textures[slot]!;
    if (previous === texture) return;
    previous.users--;
    texture.users++;
    this.#textures[slot] = texture;
    this.#dirty = true;
  }

  referencesTexture(texture: R): boolean {
    return texture.users > 0 && this.#textures.includes(texture);
  }

  /** Lends the scene's features, once loaded, the item tables they gather from. */
  attach(features: SceneFeatures2D<R, B>): void {
    const scene = this;
    features.bind({
      quads: this.#quads, order: this.#order, layers: this.#layers, creation: this.#creation, textures: this.#textures,
      blends: this.#blends, emissions: this.#emissions, sortedShapes: this.#sortedShapes,
      get count() { return scene.#slots.count; }, get effects() { return scene.#effects; },
    });
    this.#styled = features;
    if (features.textures) this.features = features;
  }

  /** `zoom` and `ratio` (backing pixels per CSS pixel) place a text scene's glyphs on the device pixel grid. */
  prepare(x0: number, y0: number, x1: number, y1: number, zoom?: number, ratio?: number): boolean;
  prepare(x0: number, y0: number, x1: number, y1: number): boolean {
    const bounds = this.#bounds;
    if (!this.#dirty && bounds[0] === x0 && bounds[1] === y0 && bounds[2] === x1 && bounds[3] === y1) return false;
    bounds[0] = x0; bounds[1] = y0; bounds[2] = x1; bounds[3] = y1;
    this.#dirty = false;
    if (this.#styled) this.#styled.gather(x0, y0, x1, y1);
    else this.#gatherQuads(x0, y0, x1, y1);
    return true;
  }

  #gatherQuads(x0: number, y0: number, x1: number, y1: number): void {
    const q = this.#quads;
    let visible = 0, batches = 0, previous: R | null = null;
    for (let i = 0; i < this.#slots.count; i++) {
      const slot = this.#order[i], o = slot * QUAD_FLOATS;
      if (this.#creation[slot] < 0 || culled(q, o, x0, y0, x1, y1)) continue;
      const texture = this.#textures[slot]!;
      if (texture !== previous) {
        this.batchStart[batches] = visible;
        this.batchTexture[batches++] = texture;
        previous = texture;
      }
      const start = visible++ * QUAD_FLOATS;
      for (let j = 0; j < QUAD_FLOATS; j++) this.upload[start + j] = q[o + j];
    }
    this.batchTexture.fill(null, batches, this.batchCount);
    this.batchCount = this.quadBatches = batches;
    this.visible = visible;
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.pickIndex = this.#styled = this.features = null;
    for (let i = 0; i < this.#slots.count; i++) {
      const slot = this.#order[i], effect = this.#effects?.[slot];
      this.#textures[slot]!.users--;
      if (effect) this.#releaseEffect(effect);
    }
    this.#effects = this.batchEffect = null;
    this.#textures.fill(null);
    this.batchTexture.fill(null);
    if (this.shapeStream) for (const batch of this.shapeStream.batches) batch.close();
    releaseScope(this.mem);
    this.#onDestroy(this);
  }
}
