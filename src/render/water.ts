// The waters of a scene (zorzajs/water) as data both backends draw from: each water's values in one uniform block,
// its outline's triangles and rings, and which waters the view being drawn holds. The backend halves (water-webgpu.ts,
// gl/water.ts) own the GPU objects. Writing a field or starting a ring allocates nothing in the frames that follow.

import { fail } from '../core/assert.ts';
import { hexToLinear } from '../core/math/color.ts';
import { checkVisibilityBits, DEFAULT_VISIBILITY } from '../scene-contract/views.ts';
import { MAX_OUTLINE_POINTS, triangulateOutline } from './water-shape.ts';

/** Most waters a scene takes. */
export const MAX_WATERS = 16;
/** Rings one water holds at once; the oldest gives way. */
export const MAX_RINGS = 32;

// Floats of a water's uniform block, the layout of struct Water in shaders/water.wgsl.ts.
const BOUNDS = 0, HEIGHT = 4, REACH = 5, REFRACTION = 6, REFLECTANCE = 7, ABSORPTION = 8, FOAM = 11, SKY = 12, WAVES = 15;
const SCATTER = 16, DEPTH = 19, POINTS = 20, RINGS = 21, FLAGS = 22, RING_SPEED = 24, RING_K = 25, RING_LENGTH = 26, RING_LIFE = 27;
export const W_MIRROR = 28, W_OUTLINE = 44, W_RINGS = 108;
export const WATER_FLOATS = W_RINGS + MAX_RINGS * 4;
export const FLAG_MIRROR = 1, FLAG_SKY = 2;
/** Depth of a water that was told none: deeper than any scene. */
const BOTTOMLESS = 1e30;
/** Floats of a water's triangles: x, z of three corners each. */
export const WATER_VERTEX_FLOATS = (MAX_OUTLINE_POINTS - 2) * 6;

/** @experimental A colour: three linear numbers, each 0 or more, or an sRGB string '#rrggbb' or '#rgb'. */
export type WaterColor = readonly [number, number, number] | string;

/** @experimental The look of a water's rings. */
export interface WaterRingLook {
  /** How fast a ring grows, in world units a second, above 0. @default 0.6 */
  readonly speed?: number;
  /** Length of its wave, in world units, above 0. @default 0.15 */
  readonly wavelength?: number;
  /** Seconds until it is gone, above 0. @default 2.5 */
  readonly life?: number;
}

/**
 * @experimental A planar mirror a water reflects where its ray finds nothing on the screen: a view target of the scene
 * (`TextureDesc.target`, by its number in `SceneContent.textures`) and the camera of the view that draws it.
 */
export interface WaterMirror {
  readonly texture: number;
  /** The mirror view's camera (reflectCamera of zorzajs/materials places it); its `viewProj` is read every frame. */
  readonly camera: { readonly viewProj: ArrayLike<number> };
}

/**
 * @experimental One water as `createWaters` takes it: a flat surface at `height`, shaped by `bounds` or `outline`.
 * Every field but `rings` and `mirror` is also a live field of its {@link Water}. World units, Y up.
 */
export interface WaterDesc {
  /** A rectangle: minimum x, minimum z, maximum x and maximum z. Give it or `outline`. */
  readonly bounds?: readonly [number, number, number, number];
  /** A simple polygon as x, z pairs, 3 to 32 points in either winding. Give it or `bounds`. */
  readonly outline?: readonly number[];
  /** Height of the surface. @default 0 */
  readonly height?: number;
  /** Steepness of the waves: the amplitude of the surface normal's tilt, 0 or more. 0 gives a flat mirror. @default 0.035 */
  readonly waves?: number;
  /** Farthest a reflected ray looks for a surface on the screen, above 0. @default 24 */
  readonly reach?: number;
  /** Depth of water over which the foam at a bank or obstacle fades out, 0 or more. 0 turns foam off. @default 0.12 */
  readonly foam?: number;
  /** How far the bed seen through the surface shifts towards where the refracted ray meets it, 0 to 1. @default 0.65 */
  readonly refraction?: number;
  /** Whether the surface searches the screen for what it reflects; false costs no march. @default true */
  readonly reflections?: boolean;
  /** Share of light reflected when seen straight down, 0 to 1; it rises to 1 at grazing angles. @default 0.0204 */
  readonly reflectance?: number;
  /** Absorption per world unit of red, green and blue, each 0 or more. @default [0.58, 0.16, 0.09] */
  readonly absorption?: readonly [number, number, number];
  /** Colour reflected where nothing else is found. null reflects the scene's environment. @default null */
  readonly sky?: WaterColor | null;
  /** Colour of the light the water itself scatters, seen through deep water. @default [0.013, 0.117, 0.155] */
  readonly scatter?: WaterColor;
  /**
   * How deep the water is at most, above 0: a longer path to the bed counts as this deep, and where there is no bed
   * at all the water has this depth over black. @default Infinity
   */
  readonly depth?: number;
  /** Visibility bits: the water is drawn in the views whose camera mask admits them. @default 1 */
  readonly visibility?: number;
  /** False draws nothing of it. @default true */
  readonly visible?: boolean;
  readonly rings?: WaterRingLook;
  readonly mirror?: WaterMirror;
}

/**
 * @experimental One water of a scene, from `createWaters`. A write reaches the next frame and compiles nothing.
 * Reading a vector field gives a frozen copy.
 */
export interface Water {
  height: number;
  waves: number;
  reach: number;
  foam: number;
  reflections: boolean;
  refraction: number;
  reflectance: number;
  depth: number;
  visibility: number;
  visible: boolean;
  /** The rectangle around the surface; writing it makes the surface that rectangle. */
  get bounds(): readonly [number, number, number, number];
  set bounds(value: readonly [number, number, number, number]);
  /** The surface's polygon as x, z pairs. */
  get outline(): readonly number[];
  set outline(value: readonly number[]);
  get absorption(): readonly [number, number, number];
  set absorption(value: readonly [number, number, number]);
  get sky(): readonly [number, number, number] | null;
  set sky(value: WaterColor | null);
  get scatter(): readonly [number, number, number];
  set scatter(value: WaterColor);
  /**
   * Starts a ring at x, z, such as where a drop falls; `strength` above 0, 1 by default. It starts with the next frame
   * and lasts `rings.life` seconds. A water holds 32 rings: a further one replaces the oldest. Allocation-free.
   */
  ripple(x: number, z: number, strength?: number): void;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(Math.fround(v));
/** A colour string, read into this scratch. */
const rgb = new Float64Array(3);

export class WaterState implements Water {
  /** The uniform block as uploaded; `dirty` asks the backend to upload it again. */
  readonly data = new Float32Array(WATER_FLOATS);
  dirty = true;
  /** The outline's triangles (x, z), and how many corners; `shapeDirty` asks for them to be uploaded again. */
  readonly vertices = new Float32Array(WATER_VERTEX_FLOATS);
  vertexCount = 0;
  shapeDirty = true;
  readonly mirror: WaterMirror | null;
  private points: readonly number[] = [];
  private box: readonly [number, number, number, number] = [0, 0, 0, 0];
  private absorbs: readonly [number, number, number] = [0.58, 0.16, 0.09];
  private skyRead: readonly [number, number, number] | null = null;
  private scatterRead: readonly [number, number, number] = [0.013, 0.117, 0.155];
  private h = 0;
  private w = 0.035;
  private far = 24;
  private froth = 0.12;
  private bend = 0.65;
  private f0 = 0.0204;
  private deepest = Infinity;
  private bits = DEFAULT_VISIBILITY;
  private shown = true;
  private marches = true;
  private readonly speed: number;
  private readonly life: number;
  /** Rings not yet given a start: the next frame's time. */
  private readonly pending = new Uint8Array(MAX_RINGS);
  private waiting = 0;
  private next = 0;

  constructor(desc: WaterDesc, where: string) {
    if (desc === null || typeof desc !== 'object') fail(`${where}: expected an object with bounds or outline`);
    if ((desc.bounds === undefined) === (desc.outline === undefined)) fail(`${where}: give bounds or outline, one of the two`);
    const d = this.data;
    const look = desc.rings ?? {};
    this.speed = look.speed ?? 0.6;
    const wavelength = look.wavelength ?? 0.15;
    this.life = look.life ?? 2.5;
    for (const [name, value] of [['speed', this.speed], ['wavelength', wavelength], ['life', this.life]] as const) {
      if (!finite(value) || !(Math.fround(value) > 0)) fail(`${where}: rings.${name} must be a number above 0`);
    }
    d[RING_SPEED] = this.speed; d[RING_K] = 2 * Math.PI / wavelength; d[RING_LENGTH] = wavelength; d[RING_LIFE] = this.life;
    const m = desc.mirror;
    if (m !== undefined && (m === null || !Number.isInteger(m.texture) || m.camera?.viewProj?.length !== 16)) {
      fail(`${where}: mirror is { texture: a view target's number, camera: the mirror view's camera }`);
    }
    this.mirror = m ?? null;
    if (desc.bounds !== undefined) this.bounds = desc.bounds;
    else this.outline = desc.outline!;
    this.height = desc.height ?? this.h;
    this.waves = desc.waves ?? this.w;
    this.reach = desc.reach ?? this.far;
    this.foam = desc.foam ?? this.froth;
    this.refraction = desc.refraction ?? this.bend;
    this.reflectance = desc.reflectance ?? this.f0;
    this.absorption = desc.absorption ?? this.absorbs;
    this.sky = desc.sky ?? null;
    this.scatter = desc.scatter ?? this.scatterRead;
    this.depth = desc.depth ?? this.deepest;
    this.visibility = desc.visibility ?? this.bits;
    this.visible = desc.visible ?? true;
    this.reflections = desc.reflections ?? true;
    Object.seal(this);
  }

  private put(i: number, value: number): void {
    const f = Math.fround(value);
    if (this.data[i] === f) return;
    this.data[i] = f;
    this.dirty = true;
  }

  get height(): number { return this.h; }
  set height(value: number) {
    if (!finite(value)) fail('water.height: expected a finite number of world units');
    this.put(HEIGHT, this.h = value);
  }
  get waves(): number { return this.w; }
  set waves(value: number) {
    if (!finite(value) || value < 0) fail('water.waves: expected a finite number, 0 or more');
    this.put(WAVES, this.w = value);
  }
  get reach(): number { return this.far; }
  set reach(value: number) {
    if (!finite(value) || !(Math.fround(value) > 0)) fail('water.reach: expected a finite number of world units above 0');
    this.far = value;
    // A reach of 0 ends the march before its first step.
    this.put(REACH, this.marches ? value : 0);
  }
  get reflections(): boolean { return this.marches; }
  set reflections(value: boolean) {
    if (typeof value !== 'boolean') fail('water.reflections: expected true or false');
    this.marches = value;
    this.put(REACH, value ? this.far : 0);
  }
  get foam(): number { return this.froth; }
  set foam(value: number) {
    if (!finite(value) || value < 0) fail('water.foam: expected a finite number of world units, 0 or more');
    this.put(FOAM, this.froth = value);
  }
  get refraction(): number { return this.bend; }
  set refraction(value: number) {
    if (!finite(value) || value < 0 || value > 1) fail('water.refraction: expected a number from 0 to 1');
    this.put(REFRACTION, this.bend = value);
  }
  get reflectance(): number { return this.f0; }
  set reflectance(value: number) {
    if (!finite(value) || value < 0 || value > 1) fail('water.reflectance: expected a number from 0 to 1');
    this.put(REFLECTANCE, this.f0 = value);
  }
  get depth(): number { return this.deepest; }
  set depth(value: number) {
    if (value !== Infinity && (!finite(value) || !(Math.fround(value) > 0))) fail('water.depth: expected a number of world units above 0, or Infinity');
    this.deepest = value;
    this.put(DEPTH, Math.min(value, BOTTOMLESS));
  }
  get visibility(): number { return this.bits; }
  set visibility(value: number) {
    checkVisibilityBits(value, 'water.visibility');
    this.bits = value;
  }
  get visible(): boolean { return this.shown; }
  set visible(value: boolean) {
    if (typeof value !== 'boolean') fail('water.visible: expected true or false');
    this.shown = value;
  }

  get bounds(): readonly [number, number, number, number] { return this.box; }
  set bounds(value: readonly [number, number, number, number]) {
    if (value?.length !== 4 || !value.every(finite) || !(value[0] < value[2] && value[1] < value[3])) {
      fail('water.bounds: expected ordered finite [minX, minZ, maxX, maxZ]');
    }
    const [x0, z0, x1, z1] = value;
    this.shape([x0, z0, x1, z0, x1, z1, x0, z1], 'water.bounds');
  }
  get outline(): readonly number[] { return this.points; }
  set outline(value: readonly number[]) {
    if (value === null || typeof value !== 'object' || typeof value.length !== 'number') fail('water.outline: expected x, z pairs');
    this.shape(Array.from(value), 'water.outline');
  }

  private shape(points: number[], where: string): void {
    const triangles = triangulateOutline(points, where);
    const d = this.data;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    d.fill(0, W_OUTLINE, W_RINGS);
    for (let i = 0; i < points.length; i += 2) {
      x0 = Math.min(x0, points[i]); x1 = Math.max(x1, points[i]);
      z0 = Math.min(z0, points[i + 1]); z1 = Math.max(z1, points[i + 1]);
      d[W_OUTLINE + i] = points[i]; d[W_OUTLINE + i + 1] = points[i + 1];
    }
    for (let i = 0; i < triangles.length; i++) {
      this.vertices[i * 2] = points[triangles[i] * 2]; this.vertices[i * 2 + 1] = points[triangles[i] * 2 + 1];
    }
    this.vertexCount = triangles.length;
    this.points = Object.freeze(points);
    this.box = Object.freeze([x0, z0, x1, z1] as const);
    d.set(this.box, BOUNDS);
    d[POINTS] = points.length / 2;
    this.dirty = this.shapeDirty = true;
  }

  get absorption(): readonly [number, number, number] { return this.absorbs; }
  set absorption(value: readonly [number, number, number]) {
    this.absorbs = this.colour(ABSORPTION, value, 'water.absorption: expected three finite numbers per world unit, each 0 or more');
  }
  get sky(): readonly [number, number, number] | null { return this.skyRead; }
  set sky(value: WaterColor | null) {
    this.skyRead = value === null ? null : this.colour(SKY, value, `water.sky: expected '#rrggbb', '#rgb', three finite linear numbers of 0 or more, or null`);
    const flags = this.data[FLAGS];
    this.put(FLAGS, value === null ? flags & ~FLAG_SKY : flags | FLAG_SKY);
  }
  get scatter(): readonly [number, number, number] { return this.scatterRead; }
  set scatter(value: WaterColor) {
    this.scatterRead = this.colour(SCATTER, value, `water.scatter: expected '#rrggbb', '#rgb' or three finite linear numbers of 0 or more`);
  }

  private colour(at: number, value: WaterColor, message: string): readonly [number, number, number] {
    let v: ArrayLike<number> = value as readonly number[];
    if (typeof value === 'string') {
      if (!hexToLinear(rgb, value)) fail(`${message}, not '${value}'`);
      v = rgb;
    }
    if (v?.length !== 3 || !finite(v[0]) || !finite(v[1]) || !finite(v[2]) || v[0] < 0 || v[1] < 0 || v[2] < 0) fail(message);
    for (let i = 0; i < 3; i++) this.put(at + i, v[i]);
    return Object.freeze([v[0], v[1], v[2]] as const);
  }

  ripple(x: number, z: number, strength = 1): void {
    if (!finite(x) || !finite(z) || !finite(strength) || !(strength > 0)) fail('water.ripple: expected finite x and z and a strength above 0');
    const i = this.next, at = W_RINGS + i * 4;
    this.next = (i + 1) % MAX_RINGS;
    this.data[at] = x; this.data[at + 1] = z; this.data[at + 3] = strength;
    if (this.pending[i] === 0) { this.pending[i] = 1; this.waiting++; }
    this.data[RINGS] = Math.max(this.data[RINGS], i + 1);
    this.dirty = true;
  }

  /** Starts the rings asked for since the last frame at `time`, and drops those whose life is over. */
  advance(time: number): void {
    const d = this.data;
    let count = d[RINGS];
    if (count === 0) return;
    if (this.waiting > 0) {
      for (let i = 0; i < MAX_RINGS; i++) {
        if (this.pending[i] === 0) continue;
        d[W_RINGS + i * 4 + 2] = time;
        this.pending[i] = 0;
      }
      this.waiting = 0;
      this.dirty = true;
    }
    // Trailing dead rings are no longer walked by the shader; one in the middle skips itself by its age.
    while (count > 0 && time - d[W_RINGS + (count - 1) * 4 + 2] >= this.life) count--;
    this.put(RINGS, count);
  }

  /** Writes the mirror camera's matrix of this frame. */
  reflect(): void {
    const m = this.mirror!.camera.viewProj;
    for (let i = 0; i < 16; i++) this.put(W_MIRROR + i, m[i]);
  }

  hasMirror(): void {
    this.put(FLAGS, this.data[FLAGS] | FLAG_MIRROR);
  }
}

/** What prepare reads of the camera it draws through. */
export interface WaterCamera {
  readonly mask: number;
  readonly planes: ArrayLike<number>;
  readonly invViewProj: ArrayLike<number>;
}

/** What prepare reads of a view: its mask, and the texture it draws into (null: the canvas). */
export interface WaterView {
  readonly mask: number;
  readonly texture: unknown;
}

// The two tests below read the numbers out of the water's block: a double passed to a function V8 did not inline, or
// read through a getter of such a function, is boxed, one allocation a frame.

/** Whether the water's box is at least partly on the inner side of every plane. */
function seen(planes: ArrayLike<number>, d: Float32Array): boolean {
  const x0 = d[BOUNDS], z0 = d[BOUNDS + 1], x1 = d[BOUNDS + 2], z1 = d[BOUNDS + 3], y = d[HEIGHT];
  for (let p = 0; p < 24; p += 4) {
    const a = planes[p], b = planes[p + 1], c = planes[p + 2];
    if (a * (a > 0 ? x1 : x0) + b * y + c * (c > 0 ? z1 : z0) + planes[p + 3] < 0) return false;
  }
  return true;
}

/**
 * Whether part of the picture starts under this water: the near plane's corners, through the inverse view-projection
 * at depth 1, reach below the surface and their rectangle in x and z meets the water's.
 */
function submerged(inverse: ArrayLike<number>, d: Float32Array): boolean {
  const m = inverse;
  let low = Infinity, x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (let k = 0; k < 4; k++) {
    const u = (k & 1) === 0 ? -1 : 1, v = (k & 2) === 0 ? -1 : 1;
    const w = m[3] * u + m[7] * v + m[11] + m[15];
    const x = (m[0] * u + m[4] * v + m[8] + m[12]) / w, z = (m[2] * u + m[6] * v + m[10] + m[14]) / w;
    low = Math.min(low, (m[1] * u + m[5] * v + m[9] + m[13]) / w);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
  }
  return low < d[HEIGHT] && x1 >= d[BOUNDS] && x0 <= d[BOUNDS + 2] && z1 >= d[BOUNDS + 1] && z0 <= d[BOUNDS + 3];
}

/** A scene's waters as a backend draws them: the states and, after `select`, which of them the view holds. */
export class WaterSet {
  readonly list: readonly WaterState[];
  /** After select: per water, whether its surface is drawn in the view, and whether the view starts under it. */
  readonly surface: Uint8Array;
  readonly under: Uint8Array;
  /** Per water with a mirror: the backend's texture of its target, which a view drawing into it may not read. */
  readonly targets: unknown[] = [];
  private readonly split: { depth: boolean };
  private readonly asked: boolean;
  private removed = false;

  constructor(descs: readonly WaterDesc[], split: { depth: boolean }) {
    if (!Array.isArray(descs) || descs.length === 0 || descs.length > MAX_WATERS) fail(`createWaters: expected 1 to ${MAX_WATERS} waters in a list`);
    this.list = descs.map((d, i) => new WaterState(d, `createWaters: waters[${i}]`));
    this.surface = new Uint8Array(this.list.length);
    this.under = new Uint8Array(this.list.length);
    this.split = split;
    this.asked = split.depth;
  }

  /**
   * Picks the waters of the view about to be drawn and starts their rings; returns whether there is one. While there
   * is, the frame splits its main pass around the opaque colour and depth they read.
   */
  select(camera: WaterCamera, view: WaterView | null | undefined, time: number): boolean {
    let any = false;
    const mask = view === null || view === undefined ? camera.mask : view.mask;
    const list = this.list;
    for (let i = 0; i < list.length; i++) {
      const water = list[i];
      water.advance(time);
      let surface = 0, under = 0;
      // A view that draws into a water's own mirror target is its mirror: the water has no place in it.
      if (!this.removed && water.visible && (mask & water.visibility) !== 0
        && (water.mirror === null || view === null || view === undefined || view.texture !== this.targets[i])) {
        surface = seen(camera.planes, water.data) ? 1 : 0;
        under = submerged(camera.invViewProj, water.data) ? 1 : 0;
        if (surface + under > 0) {
          any = true;
          if (water.mirror !== null) water.reflect();
        }
      }
      this.surface[i] = surface; this.under[i] = under;
    }
    this.split.depth = any || this.asked;
    return any;
  }

  drop(): void {
    this.removed = true;
    this.surface.fill(0); this.under.fill(0);
    this.split.depth = this.asked;
  }
}
