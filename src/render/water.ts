// Screen-space water (createWater): a depth-reading screen hook (screen-hooks.ts) whose sixteen parameter floats the
// Water object writes. createWater starts loading the shader text and returns at once; Engine.createScene hands the
// backend a description it waits for inside its own build (PendingScreenHook), so the backend still begins in that
// call. The hook's name, its parameter order and their packing are fixed: every scene with water shares one pipeline.

import { fail } from '../core/assert.ts';
import { hexToLinear } from '../core/math/color.ts';
import type { ScreenPassDesc } from './hook-core.ts';
import type { SceneChain } from './screen-chain-shared.ts';
import type { PendingScreenHook, ScreenHookDesc, ScreenParamValues } from './screen-hooks.ts';

/**
 * @experimental What `createWater` takes. Every field is also a live field of the returned {@link Water}. World units,
 * Y up.
 */
export interface WaterOptions {
  /** Minimum x, minimum z, maximum x and maximum z of the surface, in world units. Each minimum is below its maximum. */
  readonly bounds: readonly [number, number, number, number];
  /** Height of the surface, in world units. @default 0 */
  readonly height?: number;
  /** Steepness of the waves: the amplitude of the surface normal's tilt, 0 or more. 0 gives a flat mirror. @default 0.035 */
  readonly waves?: number;
  /**
   * Farthest a reflected ray looks for a surface, in world units, above 0. It sets neither the steps nor the hit test,
   * so surfaces within it reflect the same at any value. @default 24
   */
  readonly reach?: number;
  /** Depth of water over which the foam at a bank or obstacle fades out, in world units, 0 or more. 0 turns foam off. @default 0.12 */
  readonly foam?: number;
  /**
   * How far the bed seen through the surface shifts towards where the refracted ray meets it, 0 to 1. 0 shows the bed
   * straight behind the surface; 1 moves it the whole way. @default 0.65
   */
  readonly refraction?: number;
  /**
   * Whether the surface searches the screen for what it reflects. false reflects the sky alone and costs no march;
   * the bed, its refraction, absorption and foam stay. @default true
   */
  readonly reflections?: boolean;
  /**
   * Share of light the surface reflects when seen straight down, 0 to 1 (Schlick's F0); it rises to 1 at grazing
   * angles. The default is the air to water interface. @default 0.0204
   */
  readonly reflectance?: number;
  /**
   * Absorption per world unit of red, green and blue, each 0 or more. A path longer than ln 1024 over the smallest of
   * them lets less than 1/1024 of the bed's light through and counts as that long. @default [0.58, 0.16, 0.09]
   */
  readonly absorption?: readonly [number, number, number];
  /**
   * Colour reflected where a reflected ray finds no surface, and the tint of light scattered in the water: three linear
   * numbers, each 0 or more, or an sRGB string '#rrggbb' or '#rgb'. @default [0.32, 0.51, 0.74]
   */
  readonly sky?: readonly [number, number, number] | string;
}

/**
 * @experimental Screen-space water over an opaque bed, made by `createWater` and given to `Engine.createScene` as
 * `water`. Every field is live: a write reaches the next frame, compiles nothing and allocates nothing. A write that
 * changes nothing uploads nothing. Reading a vector field gives a frozen array of the numbers written.
 *
 * What may change in a minor release: the options, their defaults and the picture. The water belongs to one scene at a
 * time; after that scene's `destroy()` it may be given to another and keeps its numbers.
 */
export interface Water {
  /** Height of the surface, in world units. @default 0 */
  height: number;
  /** Steepness of the waves, 0 or more; 0 gives a flat mirror. @default 0.035 */
  waves: number;
  /** Farthest a reflected ray looks for a surface, in world units, above 0. @default 24 */
  reach: number;
  /** Depth of water over which the foam fades out, in world units, 0 or more; 0 turns foam off. @default 0.12 */
  foam: number;
  /** Whether the surface searches the screen for what it reflects; false reflects the sky alone. @default true */
  reflections: boolean;
  /** How far the bed seen through the surface shifts towards the refracted ray, 0 to 1. @default 0.65 */
  refraction: number;
  /** Share of light reflected when seen straight down, 0 to 1; it rises to 1 at grazing angles. @default 0.0204 */
  reflectance: number;
  /** Minimum x, minimum z, maximum x and maximum z of the surface, in world units. */
  get bounds(): readonly [number, number, number, number];
  set bounds(value: readonly [number, number, number, number]);
  /** Absorption per world unit of red, green and blue, each 0 or more. @default [0.58, 0.16, 0.09] */
  get absorption(): readonly [number, number, number];
  set absorption(value: readonly [number, number, number]);
  /** Linear colour of the sky the water reflects; takes three numbers or '#rrggbb' or '#rgb'. @default [0.32, 0.51, 0.74] */
  get sky(): readonly [number, number, number];
  set sky(value: readonly [number, number, number] | string);
}

/** The water hook's name, which the engine registers once for every scene with water. */
export const WATER_HOOK = 'zorzaWater';
/** Its parameters, in the order that packs them: four vec4f, sixteen floats. */
const WATER_PARAMS = { shore: 'vec4f', waterPlane: 'vec4f', extinction: 'vec4f', environment: 'vec4f' } as const;

// Floats of the parameter block: shore (bounds), waterPlane (height, reach, refraction, reflectance), extinction
// (absorption, foam), environment (sky, waves).
const BOUNDS = 0, HEIGHT = 4, REACH = 5, REFRACTION = 6, REFLECTANCE = 7, ABSORPTION = 8, FOAM = 11, SKY = 12, WAVES = 15;

/** The water hook's description, loaded once by the first createWater. */
let hook: Promise<ScreenHookDesc> | null = null;

/** The water hook's description: starts loading its shader text the first time. */
export function loadWaterHook(): Promise<ScreenHookDesc> {
  return hook ??= import('../../shaders/water.wgsl.ts').then(
    (m) => ({ name: WATER_HOOK, depth: true, wgsl: m.default, params: WATER_PARAMS }),
    // A failed download is tried again by the next scene with water.
    (error: unknown) => { hook = null; throw error; },
  );
}

function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(Math.fround(v));
}

/** A scene that is loading with the water: not destroyed. */
const LOADING = { destroyed: false } as const;

/** The scene methods createWaterScene reaches: Engine.createScene's, and Scene.internal.screen. */
type Create<S> = (content: object, options: Record<string, unknown> | undefined) => Promise<S>;
interface Owner { readonly destroyed: boolean }

class WaterObject implements Water {
  /** The numbers as written, in the block's order: the truth, which the scene's block holds rounded to float32. */
  readonly v = new Float64Array(16);
  /** The scene's parameter block while a live scene has the water, else null. */
  block: ScreenParamValues | null = null;
  /** The scene that has the water, LOADING while one loads with it, or null. */
  owner: Owner | null = null;
  /** Frozen arrays given by the vector getters; null after a write. */
  boundsRead: readonly [number, number, number, number] | null = null;
  absorptionRead: readonly [number, number, number] | null = null;
  skyRead: readonly [number, number, number] | null = null;
  /** Water.reflections: false uploads a reach of 0, which ends the march before its first step (water.wgsl.ts). */
  marches = true;

  constructor(options: WaterOptions) {
    if (options === null || typeof options !== 'object') fail('createWater: expected an options object with bounds');
    // development only {
    if ('slope' in options) fail('createWater: slope is called waves');
    // } development only
    const v = this.v;
    v[HEIGHT] = 0; v[REACH] = 24; v[REFRACTION] = 0.65; v[REFLECTANCE] = 0.0204;
    v[ABSORPTION] = 0.58; v[ABSORPTION + 1] = 0.16; v[ABSORPTION + 2] = 0.09; v[FOAM] = 0.12;
    v[SKY] = 0.32; v[SKY + 1] = 0.51; v[SKY + 2] = 0.74; v[WAVES] = 0.035;
    this.bounds = options.bounds;
    if (options.height !== undefined) this.height = options.height;
    if (options.waves !== undefined) this.waves = options.waves;
    if (options.reach !== undefined) this.reach = options.reach;
    if (options.foam !== undefined) this.foam = options.foam;
    if (options.refraction !== undefined) this.refraction = options.refraction;
    if (options.reflectance !== undefined) this.reflectance = options.reflectance;
    if (options.absorption !== undefined) this.absorption = options.absorption;
    if (options.sky !== undefined) this.sky = options.sky;
    if (options.reflections !== undefined) this.reflections = options.reflections;
    // A failed load is reported by the scene that waits for it.
    loadWaterHook().catch(() => {});
    Object.seal(this);
  }

  get height(): number { return this.v[HEIGHT]; }
  set height(value: number) {
    if (!finite(value)) fail('water.height: expected a finite number of world units');
    this.put(HEIGHT, value);
  }
  get waves(): number { return this.v[WAVES]; }
  set waves(value: number) {
    if (!finite(value) || value < 0) fail('water.waves: expected a finite number, 0 or more');
    this.put(WAVES, value);
  }
  get reach(): number { return this.v[REACH]; }
  set reach(value: number) {
    if (!finite(value) || !(Math.fround(value) > 0)) fail('water.reach: expected a finite number of world units above 0');
    this.put(REACH, value);
  }
  get reflections(): boolean { return this.marches; }
  set reflections(value: boolean) {
    if (typeof value !== 'boolean') fail('water.reflections: expected true or false');
    this.marches = value;
    this.sync(REACH, 1);
  }
  get foam(): number { return this.v[FOAM]; }
  set foam(value: number) {
    if (!finite(value) || value < 0) fail('water.foam: expected a finite number of world units, 0 or more');
    this.put(FOAM, value);
  }
  get refraction(): number { return this.v[REFRACTION]; }
  set refraction(value: number) {
    if (!finite(value) || value < 0 || value > 1) fail('water.refraction: expected a number from 0 to 1');
    this.put(REFRACTION, value);
  }
  get reflectance(): number { return this.v[REFLECTANCE]; }
  set reflectance(value: number) {
    if (!finite(value) || value < 0 || value > 1) fail('water.reflectance: expected a number from 0 to 1');
    this.put(REFLECTANCE, value);
  }

  get bounds(): readonly [number, number, number, number] {
    const v = this.v;
    return this.boundsRead ??= Object.freeze([v[BOUNDS], v[BOUNDS + 1], v[BOUNDS + 2], v[BOUNDS + 3]] as const);
  }
  set bounds(value: readonly [number, number, number, number]) {
    if (!this.vector(BOUNDS, value)) fail('water.bounds: expected ordered finite [minX, minZ, maxX, maxZ]');
    this.boundsRead = null;
  }
  get absorption(): readonly [number, number, number] {
    const v = this.v;
    return this.absorptionRead ??= Object.freeze([v[ABSORPTION], v[ABSORPTION + 1], v[ABSORPTION + 2]] as const);
  }
  set absorption(value: readonly [number, number, number]) {
    if (!this.vector(ABSORPTION, value)) fail('water.absorption: expected three finite numbers per world unit, each 0 or more');
    this.absorptionRead = null;
  }
  get sky(): readonly [number, number, number] {
    const v = this.v;
    return this.skyRead ??= Object.freeze([v[SKY], v[SKY + 1], v[SKY + 2]] as const);
  }
  set sky(value: readonly [number, number, number] | string) {
    if (typeof value === 'string') {
      if (!hexToLinear(rgb, value)) fail(`water.sky: '${value}' is not a colour: '#rrggbb' or '#rgb', or three linear numbers`);
      this.vector(SKY, rgb);
    } else if (!this.vector(SKY, value)) {
      fail(`water.sky: expected '#rrggbb', '#rgb' or three finite linear numbers, each 0 or more`);
    }
    this.skyRead = null;
  }

  // Pass the vector intact: calling a helper per component boxes doubles without inlining.
  vector(start: number, values: ArrayLike<number>): boolean {
    const bounds = start === BOUNDS, count = bounds ? 4 : 3;
    if (values?.length !== count) return false;
    for (let i = 0; i < count; i++) {
      const x = values[i];
      if (typeof x !== 'number' || !Number.isFinite(Math.fround(x)) || (!bounds && x < 0)) return false;
    }
    if (bounds && !(values[0] < values[2] && values[1] < values[3])) return false;
    for (let i = 0; i < count; i++) this.v[start + i] = values[i];
    this.sync(start, count);
    return true;
  }

  put(i: number, value: number): void {
    this.v[i] = value;
    this.sync(i, 1);
  }

  /** Mirror a range into the live scene's float32 block. */
  sync(start: number, count: number): void {
    const block = this.block;
    if (block === null) return;
    if (this.owner!.destroyed) { this.block = null; this.owner = null; return; }
    for (let i = start; i < start + count; i++) {
      const f = i === REACH && !this.marches ? 0 : Math.fround(this.v[i]);
      if (block.data[i] !== f) { block.data[i] = f; block.dirty = true; }
    }
  }

  /** SceneOptions.screenParams of the numbers written. */
  params(): Record<string, readonly number[]> {
    const v = Array.from(this.v);
    if (!this.marches) v[REACH] = 0;
    return { shore: v.slice(0, 4), waterPlane: v.slice(4, 8), extinction: v.slice(8, 12), environment: v.slice(12, 16) };
  }

  /**
   * Engine.createScene of content with water: claims the water before anything awaits, so two scenes cannot take it,
   * calls `create` with the content without it and the hook's description, which the backend waits for inside its
   * build, and binds the scene's parameter block once it is built. A failed build gives the water back.
   */
  createScene<S extends { readonly destroyed: boolean; readonly internal: unknown }>(
    create: Create<S>, content: { readonly water?: unknown }, options: Record<string, unknown> | undefined,
  ): Promise<S> {
    const owner = this.owner;
    if (owner === LOADING || (owner !== null && !owner.destroyed)) fail('createScene: this water belongs to another scene; destroy that scene first');
    const screen = options?.screen as ScreenHookDesc | readonly ScreenPassDesc[] | undefined;
    const list = Array.isArray(screen) ? screen as readonly ScreenPassDesc[] : null;
    const single = list === null ? screen as ScreenHookDesc | undefined : undefined;
    // Beside other passes water is one more of the chain (screen-chain-plan.ts), the last before the temporal resolve:
    // it refracts and reflects what the passes before it made, such as contact lighting's darkened bed.
    if (single !== undefined && single.depth !== true) {
      fail('createScene: beside water, give SceneOptions.screen as a list of passes, or one hook that reads depth (contactLighting)');
    }
    if (single === undefined && options?.screenParams !== undefined) {
      fail(list === null ? 'createScene: water sets the screen hook\'s parameters itself; give the Water\'s fields instead of SceneOptions.screenParams'
        : 'createScene: a list of screen passes takes each pass\'s values in its params, not SceneOptions.screenParams');
    }
    this.owner = LOADING;
    this.block = null;
    let built: Promise<S>;
    try {
      const { water: _, ...rest } = content;
      const loaded = loadWaterHook();
      loaded.catch(() => {}); // the backend awaits it, unless its build failed first
      const hook: PendingScreenHook = { name: WATER_HOOK, depth: true, wgsl: '', params: WATER_PARAMS, loaded };
      if (screen === undefined) built = create(rest, { ...options, screen: hook, screenParams: this.params() });
      else {
        const before = list ?? [{ name: single!.name, hook: single!, params: options!.screenParams as ScreenPassDesc['params'] }];
        const passes: ScreenPassDesc[] = [...before, { name: WATER_HOOK, hook, params: this.params() }];
        const { screenParams: _values, ...others } = options!;
        built = create(rest, { ...others, screen: passes });
      }
    } catch (error) {
      this.owner = null;
      throw error;
    }
    return built.then((scene) => {
      const internal = scene.internal as { readonly screen?: { readonly values: ScreenParamValues } | null; readonly chain?: SceneChain | null };
      const values = internal.chain?.values(WATER_HOOK) ?? internal.screen?.values ?? null;
      this.owner = scene;
      this.block = values;
      if (values !== null) values.water = true;
      // Fields written while the scene loaded.
      if (values !== null) this.sync(0, 16);
      return scene;
    }, (error: unknown) => {
      this.owner = null;
      throw error;
    });
  }
}

/** What Engine.createScene calls on the water it is given. */
export type WaterScene = Pick<WaterObject, 'createScene'>;

/** sky's colour string, read into this scratch. */
const rgb = new Float64Array(3);

/**
 * @experimental Creates screen-space water over an opaque bed and starts loading its shader; returns at once. Give it to
 * `Engine.createScene` beside `meshes` as `water`, and change its fields at any time.
 *
 * Water is a screen pass that reads depth. `SceneOptions.screen` beside it may be a list of passes or one hook that
 * reads depth, such as `contactLighting()`: water then runs after them, before the temporal resolve. Supply
 * the bed, the banks and obstacles as opaque geometry, with the surface open. It needs scene-linear colour (no fog in
 * `'srgb'` space).
 *
 * @throws An EngineError naming the field on a value out of its range.
 * @example
 * const lake = createWater({ bounds: [-20, -20, 20, 20], height: 0, waves: 0.07 });
 * const scene = await engine.createScene({ meshes, materials, water: lake });
 * lake.height += 0.01 * dt;
 */
export function createWater(options: WaterOptions): Water {
  return new WaterObject(options);
}
