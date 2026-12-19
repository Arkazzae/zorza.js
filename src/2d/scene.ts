import type { LabelHost } from '../ui/labels.ts';
import { fail } from '../core/assert.ts';
import { acquire, createIndexPool, release as freeSlot, type IndexPool } from '../core/pool.ts';
import { releaseScope, type GpuMemory } from '../gpu/resources.ts';
import type { SceneHooks2D, SpriteHookBinding2D } from './sprite-hook-record.ts';
import type { ColorMapSource2D } from './color-map.ts';
import type { EffectBackend2D, EffectDefinition2D, RetainedEffect2D, SceneEffects2D, SpriteEffect2D } from './scene-effects.ts';
import type { Pixels2D, TextureFormat2D } from './texture-formats.ts';
import { finite32 } from './camera.ts';
import { blendCode, type BlendMode2D, type ShapeBatch, type ShapeBatch2D } from './shapes.ts';
import type { PickIndex2D, PickSource2D } from './pick-index.ts';
import type { SceneFeatures2D, SceneTables2D } from './scene-features.ts';
import {
  Group2D, ObjectHost2D, Line2D, Sprite2D, writeTint, type LineOptions2D, type SpriteOptions2D, type Tint2D,
} from './sprite-objects.ts';
// development only {
import { checkRenamed } from './sprite-objects.ts';
// } development only

import { QUAD_BYTES, QUAD_FLOATS } from './quad-layout.ts';
export { QUAD_FLOATS, QUAD_BYTES } from './quad-layout.ts';

export type { Pixels2D } from './texture-formats.ts';
/** Linear RGB with straight alpha, all components in [0, 1]. */
export type Color2D = readonly [r: number, g: number, b: number, a: number];
export interface Texture2D { readonly width: number; readonly height: number; readonly format?: TextureFormat2D }
export interface TextureOptions2D extends Texture2D {
  /** Tightly packed rows in the selected format. The default is sRGB RGBA8 with straight alpha. */
  data?: Pixels2D;
  /**
   * Sampling for ordinary RGBA8 sprites. Linear blends within the region in linear light, weighted by alpha.
   * Colour maps and hooks supply their own sampling. Data formats accept only nearest.
   * @default 'nearest'
   */
  filter?: 'nearest' | 'linear';
}

export interface Region2D { x: number; y: number; width: number; height: number }
export type { LineOptions2D, SpriteOptions2D } from './sprite-objects.ts';

export interface SceneOptions2D {
  /** Maximum live sprites, a nonnegative integer. @default 1024 */
  spriteCapacity?: number;
  /** Maximum live lines, a nonnegative integer. @default 128 */
  lineCapacity?: number;
  /** Additional retained-item blend modes. Alpha is always available. @default [] */
  blendModes?: readonly BlendMode2D[];
  /** Allocate the retained-item emission stream. @default false */
  emission?: boolean;
  /**
   * Shapes from `createShapes` or `createMesh`, drawn by this scene: each at its layer, equal layers in this order. A batch belongs to
   * one scene. @default [] */
  shapes?: readonly (ShapeBatch2D | import('./mesh.ts').Mesh2D)[];
  /** Data formats of the textures the scene draws through colour maps. @default [] */
  colorMaps?: readonly TextureFormat2D[];
  /** Linear RGB or straight RGBA. Defaults to transparent black with transparent enabled and opaque black otherwise. */
  clearColor?: readonly [r: number, g: number, b: number, a?: number];
  /** Let adjacent sprites and lines on different textures share a draw, up to 16 textures or 32 on WebGL 2 with 32 fragment texture units. @default false */
  batchTextures?: boolean;
  /** Index visible sprites for world-space queries. Await scene.ready before querying. @default false */
  picking?: boolean;
}

/** Every item is an object; higher layers draw later, then insertion order breaks ties. */
export interface Scene2D {
  readonly destroyed: boolean;
  /**
   * Settles once the variants the scene declares have compiled, and rejects if one failed; settled at creation when the
   * engine or a ready scene declared them all, on either backend. The scene can be filled meanwhile, and renders after.
   */
  readonly ready: Promise<void>;
  /** Topmost visible pickable sprite under the point, or null. */
  pick(x: number, y: number): Sprite2D | null;
  /** Writes hits topmost first up to the output's length. Returns the number written. */
  pickAll(x: number, y: number, out: (Sprite2D | null)[]): number;
  /** Like pickAll, testing rectangles against quads without hit masks. */
  pickRect(minX: number, minY: number, maxX: number, maxY: number, out: (Sprite2D | null)[]): number;
  setHitMask(texture: Texture2D, data: Uint8Array | Uint8ClampedArray | null, threshold?: number): void;
  addSprite(options: SpriteOptions2D): Sprite2D;
  addLine(options: LineOptions2D): Line2D;
  /** A group whose members keep their own pose. */
  addGroup(): Group2D;
  destroy(): void;
}

/** The engine's record of a texture; each backend extends it with its GPU objects. */
export interface TextureRecord extends Texture2D {
  /** Successful writes to this backing, including renders and resizes. */
  revision?: number;
  linear?: boolean;
  readonly renderTarget?: boolean;
  /** @internal Scratch surface and resolve pass for transparent output. */
  layer?: import('./target-layer.ts').Layer;
  /** Live scene items that draw it. */
  users: number;
}

export interface ShapeStream2D<B> {
  readonly batches: readonly ShapeBatch[];
  adopt(emission: boolean): void;
  uses(texture: TextureRecord): boolean;
  close(): void;
  readonly blends: number;
  readonly buffer: B;
  readonly offsets: Uint32Array;
}

const NO_FORMATS: readonly TextureFormat2D[] = Object.freeze([]);
const READY: Promise<void> = Promise.resolve();

const REGION = 6;
const TINT = 10;
const BLENDS: readonly BlendMode2D[] = ['alpha', 'add', 'multiply'];
const F32_LIMIT = 2 ** 128 - 2 ** 103;
/** Linear RGB of a tint while it is checked, before a slot is taken. */
const TINT_SCRATCH = new Float32Array(4);

/** Validate before reserving a slot, then copy the four packed channels together. */
function itemColor(tint: Tint2D | undefined, alpha: number): Float32Array {
  const packed = TINT_SCRATCH;
  if (tint !== undefined) writeTint(packed, 0, tint);
  else packed[0] = packed[1] = packed[2] = 1;
  packed[3] = alpha;
  return packed;
}

export function validColor(r: number, g: number, b: number, a: number): boolean {
  return r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1 && a >= 0 && a <= 1;
}

function checkLayer(layer: number): void {
  if ((layer | 0) !== layer) fail('2D layer: expected a signed 32-bit integer');
}

function checkSprite(x: number, y: number, width: number, height: number, angle: number, pivotX: number, pivotY: number): void {
  // With positive dimensions each bound also checks both dimensions and the coordinate.
  if (!Number.isFinite(angle) || !(Math.fround(width) > 0 && Math.fround(height) > 0) ||
    !(pivotX >= 0 && pivotX <= 1 && pivotY >= 0 && pivotY <= 1) ||
    !finite32(Math.abs(x) + width + height) || !finite32(Math.abs(y) + width + height)) {
    fail('2D sprite: expected finite coordinates, positive size and a pivot in [0, 1]');
  }
}

export function validRegion(texture: Texture2D, x: number, y: number, width: number, height: number, min = 1): boolean {
  return Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(width) && Number.isInteger(height) &&
    x >= 0 && y >= 0 && width >= min && height >= min && x + width <= texture.width && y + height <= texture.height;
}

function checkRegion(texture: Texture2D, x: number, y: number, width: number, height: number): void {
  if (!validRegion(texture, x, y, width, height)) fail('2D sprite: pixel region lies outside the texture');
}

/** Checks the line in e: x0, y0, x1, y1 and width (ObjectHost2D.pose), read there so that no call boxes them. */
function checkLine(e: Float64Array): void {
  const x0 = e[0], y0 = e[1], x1 = e[2], y1 = e[3], width = e[4], L = F32_LIMIT;
  const ax = Math.abs(x0) + Math.abs(x1) + width, ay = Math.abs(y0) + Math.abs(y1) + width;
  if (!(Math.fround(width) > 0 && ax < L && ay < L)) {
    fail('2D line: expected finite endpoints and positive width');
  }
}

/** Whether quad o of q lies outside the view v (x0, y0, x1, y1): the bounds stay in v, so a call boxes none of them. */
export function culled(q: Float32Array, o: number, v: Float64Array): boolean {
  const x0 = v[0], y0 = v[1], x1 = v[2], y1 = v[3], x = q[o], y = q[o + 1], xx = q[o + 2], xy = q[o + 3], yx = q[o + 4], yy = q[o + 5];
  return x + Math.max(0, xx) + Math.max(0, yx) < x0 || x + Math.min(0, xx) + Math.min(0, yx) > x1 ||
    y + Math.max(0, xy) + Math.max(0, yy) < y0 || y + Math.min(0, xy) + Math.min(0, yy) > y1;
}

/**
 * What a function imported beside the scene (createChunkedSurface and the like) needs of the engine that made it, so that
 * the engine carries no method for it. Set by the engine when it makes the scene.
 */
export interface EngineLink2D {
  readonly engine: unknown;
  readonly base: import('./renderer.ts').Renderer2D['base'];
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly viewport: { readonly width: number; readonly height: number; readonly frame: number };
  /** The largest texture side. */
  readonly limit: number;
  /** The engine was destroyed or lost its device. */
  gone(): boolean;
  /** Fails unless the engine is open and owns the scene. */
  check(scene: DrawScene): void;
}

/**
 * A scene's items and their painter order. `R` is the backend's texture record and `B` its quad buffer; prepareView()
 * gathers the visible quads into `upload` and splits them into batches of one texture each. Items are objects
 * (sprite-objects.ts): the slot methods below are theirs, and check every value a game hands them.
 */
export class DrawScene<R extends TextureRecord = TextureRecord, B = unknown> implements Scene2D {
  /** @internal */
  readonly labelHost: LabelHost<number> = { canvas: null, labels: null };
  declare readonly mem: GpuMemory;
  /** Internal: set by the engine that made the scene. */
  link: EngineLink2D | null = null;
  /** @internal Ordinary sprite projection data for grouped scenes. */
  declare axes?: import('./ordinary-axes.ts').SpriteAxes | null;
  /** @internal Optional cached children. */
  declare layers?: { update(): void; removed(slot: number): void; release(): void };
  camera?: import('./camera.ts').Camera2D;
  unlisten?: () => void;
  replay?: () => void;
  ready = READY;
  declare readonly buffer: B;
  /** One immutable RGBA sequence for WebGL clearBufferfv and WebGPU clearValue. */
  declare readonly clear: number[];
  declare upload: Float32Array<ArrayBuffer>;
  /** A dense sprite block can lend its records directly when no compaction is needed. */
  direct?: () => boolean;
  /** Active only when every draw uses the packed block layout. */
  declare packed?: import('./many.ts').PackedBlocks;
  declare readonly batchStart: Uint32Array;
  declare readonly batchTexture: (R | null)[];
  batchEffect: (SpriteEffect2D<R> | null)[] | null = null;
  /** Null for the stock alpha-only path. */
  declare readonly batchBlend: Uint8Array | null;
  /** Zero for a retained batch, otherwise the shape batch's declaration index plus one. */
  declare readonly batchShape: Uint32Array | null;
  declare readonly uploadEmission: Float32Array<ArrayBuffer> | null;
  declare readonly shapeStream: ShapeStream2D<B> | null;
  declare readonly emissionBuffer: B | null;
  batchCount = 0;
  quadBatches = 0;
  visible = 0;
  /** Changed range of the gathered stream, in whole quads. */
  firstUpload = 0;
  uploadCount = 0;
  /** What the scene declared beyond the stock items (scene-features.ts), once it has loaded; null in a stock scene. */
  features: SceneFeatures2D<R, B> | null = null;
  #destroyed = false;
  #compiled = true;
  #compileFailed = false;
  #compileError: unknown;
  // 0 is clean, 1 changes only poses, 2 needs a complete gather.
  #dirty: 0 | 1 | 2 = 2;
  readonly #bounds = new Float64Array(6);
  /**
   * The view prepareView() gathers: x0, y0, x1, y1 in world units, then the zoom and the backing pixels per CSS pixel.
   * engine.render writes it rather than passing six numbers it computed, which a call V8 does not inline would box.
   */
  readonly view = new Float64Array([0, 0, 0, 0, 1, 1]);
  readonly #slots: IndexPool;
  readonly #order: Uint32Array;
  readonly #layers: Int32Array;
  // A negative ordinal marks a hidden item; its magnitude preserves creation order. Zero: no item.
  readonly #creation: Float64Array;
  styles: SceneFeatures2D<R, B> | null = null;
  readonly #blendModes: number;
  readonly #mapFormats: readonly TextureFormat2D[];
  readonly #effectBackend?: EffectBackend2D<R>;
  readonly #hooks?: SceneHooks2D;
  /** The colour maps and hooks of the sprites (scene-effects.ts), made by the first sprite that has one; null until then. */
  effects: SceneEffects2D<R> | null = null;
  readonly #blends: Uint8Array | null;
  readonly #emissions: Float32Array | null;
  readonly #quads: Float32Array<ArrayBuffer>;
  readonly #spriteLayout: Float64Array; // pivotX, pivotY, width, height per sprite slot; width per line slot
  readonly #textures: (R | null)[];
  readonly #textureLookup: ReadonlyMap<Texture2D, R>;
  readonly #white: R;
  readonly #onDestroy: (scene: DrawScene<R, B>) => void;
  readonly #spriteCapacity: number;
  readonly #lineCapacity: number;
  #spriteCount = 0;
  #serial = 0;
  pickIndex: PickIndex2D | null = null;
  /** The objects' own tables: scalars, owners, marks. */
  declare readonly objects: ObjectHost2D;

  constructor(
    mem: GpuMemory, buffer: B, clear: number[], spriteCapacity: number, lineCapacity: number,
    textureLookup: ReadonlyMap<Texture2D, R>, white: R, onDestroy: (scene: DrawScene<R, B>) => void,
    blendModes = 1, emissionBuffer: B | null = null, shapeStream: ShapeStream2D<B> | null = null,
    effectBackend?: EffectBackend2D<R>, hooks?: SceneHooks2D,
    mapFormats: readonly TextureFormat2D[] = NO_FORMATS,
  ) {
    const capacity = spriteCapacity + lineCapacity;
    this.#mapFormats = mapFormats;
    this.mem = mem;
    this.buffer = buffer;
    this.clear = clear;
    this.upload = new Float32Array(capacity * QUAD_FLOATS);
    const shapeCount = shapeStream?.batches.length ?? 0, batches = capacity + shapeCount;
    this.batchStart = new Uint32Array(batches);
    this.batchTexture = Array<R | null>(batches).fill(null);
    this.batchBlend = blendModes === 1 ? null : new Uint8Array(batches);
    this.batchShape = shapeCount ? new Uint32Array(batches) : null;
    this.shapeStream = shapeStream;
    this.emissionBuffer = emissionBuffer;
    this.uploadEmission = emissionBuffer === null ? null : new Float32Array(capacity);
    this.#blendModes = blendModes;
    this.#effectBackend = effectBackend;
    this.#hooks = hooks;
    this.#blends = blendModes === 1 ? null : new Uint8Array(capacity);
    this.#emissions = emissionBuffer === null ? null : new Float32Array(capacity);
    this.#slots = createIndexPool(capacity);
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
    this.objects = new ObjectHost2D(this as unknown as DrawScene, this.#quads, this.#spriteLayout, this.#creation);
  }

  get destroyed(): boolean { return this.#destroyed; }

  /** Scene creation: the scene draws once `pending`, its pipeline compilation, settles. */
  compileWith(pending: Promise<void> | null): void {
    if (pending === null) return;
    this.#compiled = false;
    this.ready = pending.then(() => { this.#compiled = true; }, (error: unknown) => {
      this.#compileFailed = true;
      this.#compileError = error;
      throw error;
    });
    // A caller that never awaits ready learns of a failure from render instead (checkCompiled).
    this.ready.catch(() => {});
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

  checkOpen(): void {
    if (this.#destroyed) fail('2D scene was destroyed');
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

  #sameView(): boolean {
    const b = this.#bounds, v = this.view;
    // Packed poses also depend on device-pixel precision, even at unchanged world bounds.
    for (let i = this.packed ? 6 : 4; i--;) if (b[i] !== v[i]) return false;
    return true;
  }

  /** Position in the last gathered stream when all slots were visible and the view and order still match. */
  protected visibleSlot(slot: number): number {
    return !this.#dirty && this.visible === this.#slots.count && this.#sameView() ? this.#lowerBound(slot, this.visible) : -1;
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
    this.#dirty = 2;
  }

  #allocate(texture: R, layer: number, blend: number, emission: number, ordinal = ++this.#serial): number {
    const slot = acquire(this.#slots);
    if (slot < 0) fail('2D scene capacity exceeded');
    this.#layers[slot] = layer;
    this.#creation[slot] = ordinal;
    if (this.#blends) this.#blends[slot] = blend;
    if (this.#emissions) this.#emissions[slot] = emission;
    this.#textures[slot] = texture;
    texture.users++;
    this.#insert(slot, this.#slots.count - 1);
    return slot;
  }

  #noPicking(): never {
    this.checkOpen();
    return fail('2D picking was not declared on this scene');
  }

  pick: Scene2D['pick'] = this.#noPicking;
  pickAll: Scene2D['pickAll'] = this.#noPicking;
  pickRect: Scene2D['pickRect'] = this.#noPicking;
  setHitMask: Scene2D['setHitMask'] = this.#noPicking;

  #writeRegion(slot: number, texture: Texture2D, x: number, y: number, width: number, height: number): void {
    const o = slot * QUAD_FLOATS + REGION, q = this.#quads;
    q[o] = x / texture.width; q[o + 1] = y / texture.height;
    q[o + 2] = width / texture.width; q[o + 3] = height / texture.height;
    this.#dirty = 2;
  }

  /** The scene's effects, made by the object that asks for one: the colour map brings them, or the declared hooks. */
  #effectsFor(definition: EffectDefinition2D): SceneEffects2D<R> {
    if (this.effects) return this.effects;
    const isMap = 'mode' in definition;
    const make = isMap ? (definition as ColorMapSource2D).sceneEffects : this.#hooks?.sceneEffects;
    if (typeof make !== 'function') {
      if (isMap) fail('2D sprite: a colour map comes from createColorMap');
      fail(`2D sprite hook: unknown hook '${(definition as SpriteHookBinding2D).name}'`);
    }
    return this.effects = make(this, this.#textures.length, this.#textureLookup, this.#effectBackend, this.#hooks);
  }

  #texture(texture: Texture2D): R {
    const record = this.#textureLookup.get(texture);
    if (!record) fail('2D sprite: texture is destroyed or belongs to another engine');
    return record;
  }

  /**
   * A sprite from a game's options, checked, placed and tinted. The work stands here, not in a helper: the bytecode
   * stays over V8's limit for inlining one function, so a game loop that adds sprites keeps its inlining budget.
   */
  addSprite(options: SpriteOptions2D, parent: unknown = null): Sprite2D {
    this.checkOpen();
    if (this.#spriteCount >= this.#spriteCapacity) fail('2D scene sprite capacity exceeded');
    // development only {
    checkRenamed(options);
    // } development only
    const texture = this.#texture(options.texture);
    const rx = options.region?.x ?? 0, ry = options.region?.y ?? 0;
    const rw = options.region?.width ?? texture.width, rh = options.region?.height ?? texture.height;
    checkRegion(texture, rx, ry, rw, rh);
    const x = options.x ?? 0, y = options.y ?? 0, width = options.width ?? rw, height = options.height ?? rh;
    const angle = options.rotation ?? 0, scale = options.scale ?? 1, alpha = options.alpha ?? 1;
    const px = options.anchorX ?? options.anchor ?? 0, py = options.anchorY ?? options.anchor ?? 0;
    const layer = options.layer ?? 0;
    checkLayer(layer);
    checkSprite(x, y, width, height, angle, px, py);
    if (!(scale > 0 && scale < F32_LIMIT) || !(alpha >= 0 && alpha <= 1) || (options.visible !== undefined && typeof options.visible !== 'boolean')) {
      fail('2D sprite: expected a positive scale, an alpha in [0, 1] and a boolean visible');
    }
    const blend = this.#checkBlend(options.blend ?? 'alpha'), emission = options.emission ?? 0;
    this.#checkEmission(emission);
    if (options.colorMap && options.hook) fail('2D sprite: a colour map and a hook cannot be combined');
    const definition = options.colorMap ?? options.hook;
    if (!definition && (texture.format ?? 'rgba8') !== 'rgba8') fail('2D sprite: a data texture requires a colour map or hook');
    // A tint fails before anything is allocated.
    const tint = itemColor(options.tint, alpha);
    let effect: RetainedEffect2D<R> | null = null;
    if (definition) {
      effect = this.#effectsFor(definition).retain(definition, texture);
      this.batchEffect ??= Array<SpriteEffect2D<R> | null>(this.batchTexture.length).fill(null);
    }
    const slot = this.#allocate(texture, layer, blend, emission);
    if (effect) this.effects!.slots[slot] = effect;
    this.#spriteCount++;
    const objects = this.objects, l = slot * 4, layout = this.#spriteLayout, sc = objects.scalars;
    layout[l] = px; layout[l + 1] = py; layout[l + 2] = width; layout[l + 3] = height;
    sc[l] = x; sc[l + 1] = y; sc[l + 2] = angle; sc[l + 3] = scale;
    try {
      objects.place(slot);
    } catch (error) {
      this.free(slot);
      throw error;
    }
    this.#writeRegion(slot, texture, rx, ry, rw, rh);
    this.#quads.set(tint, slot * QUAD_FLOATS + TINT);
    const sprite = new Sprite2D(objects, slot);
    if (options.flipX) sprite.flipX = true;
    if (options.flipY) sprite.flipY = true;
    if (parent !== null) {
      objects.parents[slot] = parent as Group2D;
      objects.changed(slot);
    }
    if (options.visible === false) sprite.visible = false;
    else if (parent !== null && !(parent as Group2D).shown) sprite.showWith(false);
    return sprite;
  }

  addGroup(): Group2D {
    this.checkOpen();
    if (this.axes === undefined && !this.link?.viewport.frame) {
      this.axes = null;
      // Optional precision for grouped quads. Scenes can still draw while it loads.
      this.ready = this.ready.then(() => import('./ordinary-axes.ts').then(m => m.install(this), () => {}));
      this.ready.catch(() => {});
    }
    return new Group2D(this.objects, null);
  }


  /** Lines keep their ends in the objects' scalars and their width in the layout. */
  /**
   * Places line `slot` from objects.pose: x0, y0, x1, y1 and width, which the caller writes there rather than passes,
   * so that a call V8 does not inline boxes none of them.
   */
  writeLine(slot: number): void {
    const e = this.objects.pose;
    checkLine(e);
    const x0 = e[0], y0 = e[1], x1 = e[2], y1 = e[3], width = e[4];
    const s = this.objects.scalars, o = slot * 4;
    s[o] = x0; s[o + 1] = y0; s[o + 2] = x1; s[o + 3] = y1;
    this.#spriteLayout[o + 2] = width;
    const dx = x1 - x0, dy = y1 - y0, length = Math.sqrt(dx * dx + dy * dy), q = this.#quads, at = slot * QUAD_FLOATS;
    let xx = width, xy = 0, yx = 0, yy = width, x = x0 - width / 2, y = y0 - width / 2;
    if (length !== 0) {
      const nx = -dy / length * width, ny = dx / length * width;
      xx = dx; xy = dy; yx = nx; yy = ny; x = x0 - nx / 2; y = y0 - ny / 2;
    }
    q[at] = x; q[at + 1] = y; q[at + 2] = xx; q[at + 3] = xy; q[at + 4] = yx; q[at + 5] = yy;
    const parent = this.objects.parents[slot];
    if (parent) {
      this.objects.composeTo(parent, 0);
      const w = this.objects.world, c = Math.cos(w[2]) * w[3], s = Math.sin(w[2]) * w[3];
      for (let i = at; i < at + 6; i += 2) {
        const a = q[i], b = q[i + 1];
        q[i] = c * a - s * b; q[i + 1] = s * a + c * b;
      }
      q[at] += w[0]; q[at + 1] += w[1];
    }
    this.#dirty = 2;
  }

  addLine(options: LineOptions2D): Line2D {
    this.checkOpen();
    if (this.#slots.count - this.#spriteCount >= this.#lineCapacity) fail('2D scene line capacity exceeded');
    // development only {
    checkRenamed(options);
    // } development only
    const { x0, y0, x1, y1, width = 1, layer = 0, alpha = 1 } = options;
    checkLayer(layer);
    const e = this.objects.pose;
    e[0] = x0; e[1] = y0; e[2] = x1; e[3] = y1; e[4] = width;
    checkLine(e);
    if (!(alpha >= 0 && alpha <= 1)) fail('2D line: expected an alpha in [0, 1]');
    const tint = itemColor(options.tint, alpha);
    const blend = this.#checkBlend(options.blend ?? 'alpha'), emission = options.emission ?? 0;
    this.#checkEmission(emission);
    const slot = this.#allocate(this.#white, layer, blend, emission);
    e[0] = x0; e[1] = y0; e[2] = x1; e[3] = y1; e[4] = width;
    this.writeLine(slot);
    this.#writeRegion(slot, this.#white, 0, 0, 1, 1);
    this.#quads.set(tint, slot * QUAD_FLOATS + TINT);
    const line = new Line2D(this.objects, slot);
    if (options.visible === false) line.visible = false;
    return line;
  }

  // Item fields, by slot. A text scene overrides them for the first glyph slot of a label.

  itemAlpha(slot: number, alpha: number): void {
    if (!(alpha >= 0 && alpha <= 1)) fail('2D tint: expected an alpha in [0, 1]');
    this.#quads[slot * QUAD_FLOATS + TINT + 3] = alpha;
    this.#dirty = 2;
  }

  itemTint(slot: number, tint: Tint2D): void {
    writeTint(this.#quads, slot * QUAD_FLOATS + TINT, tint);
    this.#dirty = 2;
  }

  itemLayerOf(slot: number): number { return this.#layers[slot]; }

  itemLayer(slot: number, layer: number): void {
    checkLayer(layer);
    if (this.#layers[slot] === layer) return;
    this.#removeFromOrder(slot);
    this.#layers[slot] = layer;
    this.#insert(slot, this.#slots.count - 1);
  }

  itemVisible(slot: number, visible: boolean): void {
    const ordinal = this.#creation[slot];
    if (typeof visible !== 'boolean') fail('2D visibility: expected a boolean');
    if (visible === (ordinal > 0)) return;
    this.#creation[slot] = -ordinal;
    this.#dirty = 2;
  }

  itemBlendOf(slot: number): BlendMode2D { return BLENDS[this.#blends?.[slot] ?? 0]; }

  itemBlend(slot: number, blend: BlendMode2D): void {
    const code = this.#checkBlend(blend);
    if (!this.#blends || this.#blends[slot] === code) return;
    this.#blends[slot] = code;
    this.#dirty = 2;
  }

  itemEmissionOf(slot: number): number { return this.#emissions?.[slot] ?? 0; }

  itemEmission(slot: number, strength: number): void {
    this.#checkEmission(strength);
    if (!this.#emissions || this.#emissions[slot] === strength) return;
    this.#emissions[slot] = strength;
    this.#dirty = 2;
  }

  spriteRegion(slot: number, region: Region2D): void {
    const texture = this.#textures[slot]!, { x, y, width, height } = region;
    checkRegion(texture, x, y, width, height);
    this.#writeRegion(slot, texture, x, y, width, height);
  }

  spriteTexture(slot: number, texture: Texture2D): void {
    const record = this.#texture(texture), previous = this.#textures[slot]!;
    if ((record.format ?? 'rgba8') !== (previous.format ?? 'rgba8') || this.effects?.slots[slot]) {
      fail('2D sprite: a new texture must have the format of the old one and the sprite no colour map or hook');
    }
    this.retexture(slot, record);
    this.#writeRegion(slot, record, 0, 0, record.width, record.height);
  }

  /** The effects, for a sprite's colorMap, hook and params: fails while no sprite of the scene has one. */
  spriteEffects(replace = false): SceneEffects2D<R> {
    if (!this.effects) {
      if (replace) fail('2D sprite: replacement requires an item with the same effect kind');
      fail('2D sprite: expected a sprite drawn through a hook');
    }
    return this.effects;
  }

  /** The texture a slot draws. */
  textureOf(slot: number): R { return this.#textures[slot]!; }

  spritePickable(slot: number, pickable: boolean): void {
    if (this.pickIndex === null) this.#noPicking();
    this.flushObjects();
    this.pickIndex.setPickable(slot, pickable);
  }

  /** Frees an item's slot: its object fails from now on. */
  free(slot: number): void {
    this.checkOpen();
    const texture = this.#textures[slot]!;
    this.#removeFromOrder(slot);
    this.pickIndex?.removed(slot);
    this.#spriteLayout[slot * 4 + 2] = 0;
    // The serial identifies the allocation to objects: zero is no allocation.
    this.#creation[slot] = 0;
    this.objects.owners[slot] = null;
    this.objects.parents[slot] = null;
    this.#textures[slot] = null;
    texture.users--;
    this.effects?.free(slot);
    if (texture !== this.#white) this.#spriteCount--;
    freeSlot(this.#slots, slot);
    this.#dirty = 2;
    this.layers?.removed(slot);
  }

  // Text (text-scene.ts) builds a label from sprite slots through these. A label's glyphs order by its serial plus a
  // fraction each, so a label that grows keeps its glyphs together in painter order.
  /** A sprite slot on `texture`, ordered by `ordinal` within `layer`; its record is written through `records`. */
  addGlyph(texture: R, layer: number, ordinal: number): number {
    if (this.#spriteCount >= this.#spriteCapacity) fail('2D scene sprite capacity exceeded');
    this.#spriteCount++;
    return this.#allocate(texture, layer, 0, 0, ordinal);
  }

  nextOrdinal(): number { return ++this.#serial; }

  /** Quad records by slot. A caller that writes them calls touch. */
  get records(): Float32Array<ArrayBuffer> { return this.#quads; }

  /** Only a pose change can retain batch order, texture slots and colours. */
  touch(posesOnly = false): void { this.#dirty = posesOnly ? this.#dirty || 1 : 2; }

  retexture(slot: number, texture: R): void {
    const previous = this.#textures[slot]!;
    if (previous === texture) return;
    previous.users--;
    texture.users++;
    this.#textures[slot] = texture;
    this.#dirty = 2;
  }

  referencesTexture(texture: R): boolean {
    return texture.users > 0 && (this.#textures.includes(texture) || !!this.shapeStream?.uses(texture));
  }

  /** Scene-local views are lent to the lazy gatherer and spatial index. */
  tables(): SceneTables2D<R> & PickSource2D {
    const scene = this;
    return {
      quads: this.#quads, order: this.#order, layers: this.#layers, creation: this.#creation, textures: this.#textures,
      blends: this.#blends, emissions: this.#emissions, owners: this.objects.owners, lookup: this.#textureLookup, white: this.#white,
      get count() { return scene.#slots.count; }, get effects() { return scene.effects?.slots ?? null; },
      checkOpen: () => this.checkOpen(),
    };
  }

  /** Places the quads that sprites and groups marked since the last call. */
  flushObjects(): void {
    this.objects.flush();
  }

  // development only {
  /** @internal Source tests and benchmarks set a view here. Render and capture write the packed view directly. */
  prepare(x0: number, y0: number, x1: number, y1: number, zoom = 1, ratio = 1): boolean {
    const v = this.view;
    v[0] = x0; v[1] = y0; v[2] = x1; v[3] = y1; v[4] = zoom; v[5] = ratio;
    return this.prepareView();
  }
  // } development only

  /** Gathers the visible quads of `view` in painter order. A gather can require a redraw even with zero upload bytes. */
  prepareView(): boolean {
    this.flushObjects();
    const v = this.view;
    if (this.#dirty !== 2 && this.#sameView()) {
      if (!this.#dirty) return false;
      if (this.features?.refreshPoses(v)) {
        this.#dirty = 0;
        return !!this.uploadCount;
      }
    }
    this.#bounds.set(v);
    this.#dirty = 0;
    if (this.styles) this.styles.gather(v);
    else if (!this.direct?.()) this.#gatherQuads();
    this.uploadCount = this.visible;
    return true;
  }

  #gatherQuads(): void {
    const q = this.#quads, v = this.view;
    let visible = 0, batches = 0, previous: R | null = null;
    for (let i = 0; i < this.#slots.count; i++) {
      const slot = this.#order[i], o = slot * QUAD_FLOATS;
      if (this.#creation[slot] < 0 || culled(q, o, v)) continue;
      const texture = this.#textures[slot]!;
      if (texture !== previous) {
        this.batchStart[batches] = visible;
        this.batchTexture[batches++] = texture;
        previous = texture;
      }
      const start = visible++ * QUAD_FLOATS;
      for (let j = 0; j < QUAD_FLOATS; j++) this.upload[start + j] = q[o + j];
      // The upload alone carries the filter in the sign of tint alpha. Zero alpha draws nothing either way.
      if (texture.linear) this.upload[start + 13] *= -1;
    }
    this.batchTexture.fill(null, batches, this.batchCount);
    this.batchCount = this.quadBatches = batches;
    this.visible = visible;
  }


  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.unlisten?.();
    this.unlisten = this.replay = this.direct = this.packed = undefined;
    this.labelHost.labels?.release();
    this.labelHost.canvas = null;
    this.pickIndex = this.styles = this.features = null;
    for (let i = 0; i < this.#slots.count; i++) {
      const slot = this.#order[i];
      this.#textures[slot]!.users--;
      this.effects?.free(slot);
    }
    this.effects = this.batchEffect = null;
    this.objects.followers?.clear();
    this.#creation.fill(0);
    this.#textures.fill(null);
    this.batchTexture.fill(null);
    this.shapeStream?.close();
    this.layers?.release();
    releaseScope(this.mem);
    this.#onDestroy(this);
  }
}

/** Render and capture share the upload, so both must interpret its origin in the same basis. */
export function prepareProjection<R extends TextureRecord, B>(
  scene: DrawScene<R, B>, projection: Float32Array, origin: Float64Array, width: number, height: number,
  pixelsX: number, pixelsY: number,
): number {
  const x = origin[0], y = origin[1], zoom = scene.view[4];
  projection[0] = 2 * zoom / width; projection[1] = -2 * zoom / height;
  projection[2] = 2 * x / width - 1; projection[3] = 1 - 2 * y / height;
  const view = scene.view;
  view[0] = -x / zoom; view[1] = -y / zoom; view[2] = (width - x) / zoom; view[3] = (height - y) / zoom;
  view[5] = pixelsX / width;
  scene.layers?.update();
  const changed = scene.axes ? scene.axes.prepare(scene, projection, origin, width, height, pixelsX, pixelsY) : scene.prepareView();
  return changed ? scene.packed?.bytes ?? scene.uploadCount * QUAD_BYTES : 0;
}
