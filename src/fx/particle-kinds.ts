// Particle kinds (ARCHITECTURE §18): what a scene declares in SceneOptions.particles. A kind is everything that
// decides a pipeline and a parameter block (motion, look, blending, capacity); emitters of a kind are made and
// removed at run time without compiling or allocating anything. compileKind validates a description at load
// (fail at load, not in the frame) and turns it into the spawn parameters the CPU uses, the motion the sorted
// kinds mirror, the shader's parameter block and the pipeline features.

import { fail } from '../core/assert.ts';
import { CURVE_SAMPLES, ParticleKindStruct } from '../render/particle-layout.ts';
import { f32Index } from '../render/struct-layout.ts';
import { GROUND_BOUNCE, GROUND_KILL, GROUND_NONE, type MotionParams } from './particle-motion.ts';

/** A number, or a range [min, max] each particle draws from uniformly. */
export type ParticleRange = number | readonly [number, number];

/** Where particles start, in the emitter's frame. */
export type ParticleShape =
  | { readonly kind: 'point' }
  /** Inside a ball, or on its surface. */
  | { readonly kind: 'sphere'; readonly radius: number; readonly surface?: boolean }
  /** Inside a box of these full extents. */
  | { readonly kind: 'box'; readonly size: readonly [number, number, number] }
  /** On a disc across `direction`. */
  | { readonly kind: 'disc'; readonly radius: number }
  /** On a disc across `direction`, each particle's direction tilted outward by up to `angle` at the rim (a cone's mouth). */
  | { readonly kind: 'cone'; readonly radius: number; readonly angle: number };

/** [t, r, g, b, a]: linear RGB (above 1 for light) and straight alpha at the share t of a particle's life. */
export type ParticleColorKey = readonly [number, number, number, number, number];
/** [t, factor]: the size multiplied by factor at the share t of a particle's life. */
export type ParticleSizeKey = readonly [number, number];

/** One kind of emitter, declared when the scene is built (SceneOptions.particles). */
export interface ParticleKindDesc {
  readonly name: string;
  /** Particles one emitter holds at once: its ring, fixed at build. Spawns beyond it are dropped (stats.particles.dropped). */
  readonly capacity: number;
  /** Emitters of this kind that can exist at once (default 4): the kind's buffers hold maxEmitters × capacity particles. */
  readonly maxEmitters?: number;
  /** Particles per second a new emitter spawns (default 0: bursts only, or set emitter.rate). */
  readonly rate?: number;
  /** Seconds a particle lives (up to 256). */
  readonly life: ParticleRange;
  /** Where particles start (default a point). */
  readonly shape?: ParticleShape;
  /** Their direction in the emitter's frame (default +Y). */
  readonly direction?: readonly [number, number, number];
  /** Half-angle of the cone of directions around it, radians (default 0; π: every direction). */
  readonly spread?: number;
  /** Directions from the shape's centre through each start point instead of `direction` (an explosion). */
  readonly radial?: boolean;
  /** Start speed, m/s (default 0). */
  readonly speed?: ParticleRange;
  /** Share of the emitter's own velocity a particle starts with (default 0). */
  readonly inherit?: number;
  /** Acceleration in the world, m/s² (default none; [0, −9.81, 0] falls). */
  readonly gravity?: readonly [number, number, number];
  /** Linear drag, 1/s: the velocity relaxes towards gravity / drag (default 0). Not with a bouncing ground. */
  readonly drag?: number;
  /** A sinusoidal wander per axis with phases from the seed: amplitude (m) and frequency (Hz). */
  readonly turbulence?: { readonly amplitude: number; readonly frequency: number };
  /**
   * A ground plane at y = height (default 0): particles bounce on it (`bounce`: the share of the vertical speed kept,
   * at most 0.95, default 0.4; `friction`: the share of the horizontal speed kept per bounce, default 0.8), or with
   * `kill` die when they reach it.
   */
  readonly ground?: { readonly height?: number; readonly bounce?: number; readonly friction?: number; readonly kill?: boolean };
  /** Size in metres (the billboard's width). */
  readonly size: ParticleRange;
  /** Size factor over life, keys [t, factor] (default 1). */
  readonly sizeOverLife?: readonly ParticleSizeKey[];
  /** Colour: one linear RGBA (default white), or keys [t, r, g, b, a] over life. */
  readonly color?: readonly [number, number, number, number] | readonly ParticleColorKey[];
  /** First rotation in radians, and spin in radians per second, of camera-facing billboards (default 0). */
  readonly rotation?: ParticleRange;
  readonly spin?: ParticleRange;
  /** 'camera' (default): billboards face the camera; 'velocity': they stretch along the velocity. */
  readonly align?: 'camera' | 'velocity';
  /** Velocity-aligned billboards are longer by speed × stretch metres (default 0). */
  readonly stretch?: number;
  /** 'additive' (default) adds light and hides nothing; 'premultiplied' hides what is behind by its alpha. */
  readonly blend?: 'additive' | 'premultiplied';
  /**
   * Attenuate this kind through the volume in front of each particle.
   * @experimental
   */
  readonly volumeFade?: boolean;
  /** Premultiplied kinds: draw each emitter's particles far to near, sorted on the CPU every frame (its cost is in the stats). */
  readonly sort?: boolean;
  /** Index into the scene's textures (straight alpha, sRGB colour); without one a round soft dot. */
  readonly texture?: number;
  /** The texture is a sheet of columns × rows frames, played at fps (0: once over the life), from a random frame if asked. */
  readonly sheet?: { readonly columns: number; readonly rows: number; readonly frames?: number; readonly fps?: number; readonly randomStart?: boolean };
  /**
   * Fade out over this many metres in front of the scene's surfaces (soft particles; tiers with scene depth only, with or
   * without multisampling; drawn hard in a clipped view; default 0).
   */
  readonly soft?: number;
  /** Shade with the ambient light (environment and hemisphere) and the first directional light instead of the plain colour (default false: emissive). */
  readonly lit?: boolean;
  /**
   * Take the scene's forces (Particles.forces): a push and a swirl the game sets while it runs (default false).
   * From 0.9.0.
   */
  readonly forces?: boolean;
  /** In a scene with fog, whether these particles are fogged (default true). */
  readonly fog?: boolean;
}

/** Longest lifetime: the particle clock is sent to the GPU modulo PARTICLE_PERIOD, which must exceed it. */
export const MAX_LIFE = 256;
/** Seconds after which the particle clock the GPU sees wraps (f32 keeps 0.12 ms steps below it). */
export const PARTICLE_PERIOD = 1024;

/** Spawn shapes. */
export const SHAPE_POINT = 0;
export const SHAPE_SPHERE = 1;
export const SHAPE_BOX = 2;
export const SHAPE_DISC = 3;
export const SHAPE_CONE = 4;

/** The pipeline-deciding features of a kind. */
export interface KindFeatures {
  readonly sorted: boolean;
  readonly velocity: boolean;
  readonly sheet: boolean;
  readonly ground: number;
  readonly drag: boolean;
  readonly turbulence: boolean;
  readonly lit: boolean;
  readonly forces: boolean;
  readonly textured: boolean;
  readonly fog: boolean;
  readonly soft: boolean;
}

/** A kind as the system uses it. */
export interface Kind {
  readonly index: number;
  readonly name: string;
  readonly capacity: number;
  readonly maxEmitters: number;
  readonly rate: number;
  readonly lifeMin: number;
  readonly lifeMax: number;
  readonly shape: number;
  /** Sphere and disc radius, or the box's half extents (x, y, z), or the cone's radius and tan(angle). */
  readonly shapeA: number;
  readonly shapeB: number;
  readonly shapeC: number;
  readonly surface: boolean;
  /** Unit direction and two unit axes across it, in the emitter's frame. */
  readonly dir: Float64Array;
  readonly across1: Float64Array;
  readonly across2: Float64Array;
  /** 1 − cos(spread): a direction's cosine to its axis is 1 − u × this. */
  readonly spreadSpan: number;
  readonly radial: boolean;
  readonly speedMin: number;
  readonly speedMax: number;
  readonly inherit: number;
  readonly motion: MotionParams;
  /** Half the largest billboard extent at speed 0 (m) and the stretch (s): the cull reach of a particle's own size. */
  readonly halfSizeMax: number;
  readonly stretch: number;
  readonly texture: number;
  readonly additive: boolean;
  readonly volumeFade: boolean;
  readonly features: KindFeatures;
  /** The shader's parameter block (ParticleKindStruct). */
  readonly params: Float32Array;
  /** The pipeline name's suffix, from the features: kinds with equal features share pipelines. */
  readonly pipelineKey: string;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function range(v: ParticleRange | undefined, fallback: number, what: string, min = -Infinity): [number, number] {
  if (v === undefined) return [fallback, fallback];
  const [a, b] = typeof v === 'number' ? [v, v] : v;
  if (!finite(a) || !finite(b) || a > b || a < min) fail(`${what} must be a number or [min, max] with min ≤ max${min > -Infinity ? `, at least ${min}` : ''}`);
  return [a, b];
}

function vec3(v: readonly number[] | undefined, fallback: [number, number, number], what: string): [number, number, number] {
  if (v === undefined) return fallback;
  if (v.length !== 3 || !v.every(finite)) fail(`${what} must be three finite numbers`);
  return [v[0], v[1], v[2]];
}

/**
 * Samples piecewise-linear keys [t, …values] at CURVE_SAMPLES evenly spaced points of [0, 1] into `out`
 * (`width` values per sample at out[i × stride + offset …]); before the first key and after the last the curve holds.
 */
function sampleKeys(keys: readonly (readonly number[])[], width: number, out: Float32Array, base: number, stride: number, what: string): void {
  if (keys.length === 0) fail(`${what}: needs at least one key`);
  for (let k = 0; k < keys.length; k++) {
    const key = keys[k];
    if (key.length !== width + 1 || !key.every(finite)) fail(`${what}: key ${k} must be [t${width === 1 ? ', factor' : ', r, g, b, a'}] of finite numbers`);
    if (key[0] < 0 || key[0] > 1 || (k > 0 && key[0] < keys[k - 1][0])) fail(`${what}: key times must rise from 0 to 1`);
  }
  for (let i = 0; i < CURVE_SAMPLES; i++) {
    const t = i / (CURVE_SAMPLES - 1);
    let j = 0;
    while (j < keys.length - 1 && keys[j + 1][0] <= t) j++;
    const a = keys[j], b = keys[Math.min(j + 1, keys.length - 1)];
    const span = b[0] - a[0];
    const s = span > 0 ? Math.min(1, Math.max(0, (t - a[0]) / span)) : 0;
    for (let c = 0; c < width; c++) out[base + i * stride + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * s;
  }
}

/** Unit axes a and b across a unit direction d: a = normalize(w × d) for the world axis w least aligned with d, b = d × a. */
export function across(d: ArrayLike<number>, a: Float64Array, b: Float64Array): void {
  // w = (1, 0, 0) unless d is near it, then (0, 1, 0).
  const wx = Math.abs(d[0]) < 0.9 ? 1 : 0, wy = 1 - wx;
  let x = wy * d[2], y = -wx * d[2], z = wx * d[1] - wy * d[0];
  const l = Math.hypot(x, y, z);
  x /= l; y /= l; z /= l;
  a[0] = x; a[1] = y; a[2] = z;
  b[0] = d[1] * z - d[2] * y; b[1] = d[2] * x - d[0] * z; b[2] = d[0] * y - d[1] * x;
}

const P = ParticleKindStruct;
const K_GRAVITY = f32Index(P, 'gravity'), K_LIFE = f32Index(P, 'life'), K_SIZE = f32Index(P, 'size'), K_SPIN = f32Index(P, 'spin');
const K_GROUND = f32Index(P, 'ground'), K_SHEET = f32Index(P, 'sheet'), K_TURBULENCE = f32Index(P, 'turbulence'), K_RING = f32Index(P, 'ring');
const K_COLORS = f32Index(P, 'colors'), K_SIZES = f32Index(P, 'sizes');

/**
 * Validates one kind and compiles it (load time). `textures` is the scene's texture count, `fog` whether the
 * scene has fog, `softCapable` whether the tier has the scene depth soft particles read.
 */
export function compileKind(desc: ParticleKindDesc, index: number, textures: number, fog: boolean, softCapable: boolean): Kind {
  if (typeof desc !== 'object' || desc === null) fail(`SceneOptions.particles[${index}] must be an object`);
  const name = typeof desc.name === 'string' && desc.name !== '' ? desc.name : fail(`SceneOptions.particles[${index}] needs a name`);
  const what = `particle kind ${index} (${name})`;
  const capacity = desc.capacity;
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 1 << 22) fail(`${what}: capacity must be an integer from 1 to 4 194 304`);
  const maxEmitters = desc.maxEmitters ?? 4;
  if (!Number.isInteger(maxEmitters) || maxEmitters < 1 || maxEmitters > 4096) fail(`${what}: maxEmitters must be an integer from 1 to 4096`);
  // 32 bytes a particle in one storage binding (WebGPU's default maxStorageBufferBindingSize is 128 MiB).
  if (capacity * maxEmitters > 1 << 22) fail(`${what}: capacity × maxEmitters must be at most 4 194 304 particles`);
  const rate = desc.rate ?? 0;
  if (!finite(rate) || rate < 0) fail(`${what}: rate must be a finite number ≥ 0`);
  const [lifeMin, lifeMax] = range(desc.life, NaN, `${what}: life`, 0);
  if (!(lifeMax > 0) || lifeMax > MAX_LIFE) fail(`${what}: life must be above 0 and at most ${MAX_LIFE} s`);

  const shapeDesc = desc.shape ?? { kind: 'point' };
  let shape = SHAPE_POINT, shapeA = 0, shapeB = 0, shapeC = 0, surface = false;
  switch (shapeDesc.kind) {
    case 'point': break;
    case 'sphere':
      shape = SHAPE_SPHERE; shapeA = shapeDesc.radius; surface = shapeDesc.surface === true;
      if (!finite(shapeA) || shapeA < 0) fail(`${what}: shape.radius must be a finite number ≥ 0`);
      break;
    case 'box': {
      shape = SHAPE_BOX;
      const s = vec3(shapeDesc.size, [0, 0, 0], `${what}: shape.size`);
      if (s.some(c => c < 0)) fail(`${what}: shape.size must not be negative`);
      shapeA = s[0] / 2; shapeB = s[1] / 2; shapeC = s[2] / 2;
      break;
    }
    case 'disc':
      shape = SHAPE_DISC; shapeA = shapeDesc.radius;
      if (!finite(shapeA) || shapeA < 0) fail(`${what}: shape.radius must be a finite number ≥ 0`);
      break;
    case 'cone':
      shape = SHAPE_CONE; shapeA = shapeDesc.radius;
      if (!finite(shapeA) || shapeA < 0) fail(`${what}: shape.radius must be a finite number ≥ 0`);
      if (!finite(shapeDesc.angle) || shapeDesc.angle < 0 || shapeDesc.angle >= Math.PI / 2) fail(`${what}: shape.angle must be in [0, π/2)`);
      shapeB = Math.tan(shapeDesc.angle);
      break;
    default:
      fail(`${what}: shape.kind must be 'point', 'sphere', 'box', 'disc' or 'cone'`);
  }
  const d = vec3(desc.direction, [0, 1, 0], `${what}: direction`);
  const dl = Math.hypot(d[0], d[1], d[2]);
  if (!(dl > 0)) fail(`${what}: direction must not be zero`);
  const dir = new Float64Array([d[0] / dl, d[1] / dl, d[2] / dl]);
  const across1 = new Float64Array(3), across2 = new Float64Array(3);
  across(dir, across1, across2);
  const spread = desc.spread ?? 0;
  if (!finite(spread) || spread < 0 || spread > Math.PI) fail(`${what}: spread must be in [0, π]`);
  const [speedMin, speedMax] = range(desc.speed, 0, `${what}: speed`, 0);
  const inherit = desc.inherit ?? 0;
  if (!finite(inherit)) fail(`${what}: inherit must be a finite number`);

  const [gx, gy, gz] = vec3(desc.gravity, [0, 0, 0], `${what}: gravity`);
  const drag = desc.drag ?? 0;
  if (!finite(drag) || drag < 0) fail(`${what}: drag must be a finite number ≥ 0`);
  let ground = GROUND_NONE, height = 0, restitution = 0, friction = 0;
  if (desc.ground !== undefined) {
    const g = desc.ground;
    height = g.height ?? 0;
    if (!finite(height)) fail(`${what}: ground.height must be a finite number`);
    if (g.kill === true) {
      ground = GROUND_KILL;
    } else {
      ground = GROUND_BOUNCE;
      restitution = g.bounce ?? 0.4;
      friction = g.friction ?? 0.8;
      if (!finite(restitution) || restitution < 0 || restitution > 0.95) fail(`${what}: ground.bounce must be in [0, 0.95]`);
      if (!finite(friction) || friction < 0 || friction > 1) fail(`${what}: ground.friction must be in [0, 1]`);
      // With drag a hop is no parabola and its landing has no closed form.
      if (drag > 0) fail(`${what}: a bouncing ground needs drag 0 (with drag the bounces have no closed form); use ground.kill or no drag`);
    }
  }
  let turbulence = 0, turbulenceFrequency = 0;
  if (desc.turbulence !== undefined) {
    turbulence = desc.turbulence.amplitude; turbulenceFrequency = desc.turbulence.frequency * 2 * Math.PI;
    if (!finite(turbulence) || turbulence < 0 || !finite(turbulenceFrequency) || turbulenceFrequency < 0) fail(`${what}: turbulence needs a finite amplitude and frequency ≥ 0`);
  }
  const motion: MotionParams = { gx, gy, gz, drag, ground, height, restitution, friction, turbulence, turbulenceFrequency };

  const [sizeMin, sizeMax] = range(desc.size, NaN, `${what}: size`, 0);
  if (!finite(sizeMax)) fail(`${what}: size must be given (metres)`);
  const [rotMin, rotMax] = range(desc.rotation, 0, `${what}: rotation`);
  const [spinMin, spinMax] = range(desc.spin, 0, `${what}: spin`);
  const align = desc.align ?? 'camera';
  if (align !== 'camera' && align !== 'velocity') fail(`${what}: align must be 'camera' or 'velocity'`);
  const stretch = desc.stretch ?? 0;
  if (!finite(stretch) || stretch < 0) fail(`${what}: stretch must be a finite number ≥ 0`);
  const blend = desc.blend ?? 'additive';
  if (blend !== 'additive' && blend !== 'premultiplied') fail(`${what}: blend must be 'additive' or 'premultiplied'`);
  const sorted = desc.sort === true;
  if (sorted && blend === 'additive') fail(`${what}: additive particles need no order (sort is for premultiplied ones)`);
  const texture = desc.texture ?? -1;
  if (desc.texture !== undefined && !(Number.isInteger(texture) && texture >= 0 && texture < textures)) fail(`${what}: texture ${texture} is not one of the scene's ${textures} textures`);
  let columns = 1, rows = 1, frames = 1, fps = 0, randomStart = false;
  if (desc.sheet !== undefined) {
    if (texture < 0) fail(`${what}: a sprite sheet needs a texture`);
    const s = desc.sheet;
    columns = s.columns; rows = s.rows; frames = s.frames ?? columns * rows; fps = s.fps ?? 0; randomStart = s.randomStart === true;
    if (!Number.isInteger(columns) || columns < 1 || !Number.isInteger(rows) || rows < 1) fail(`${what}: sheet.columns and sheet.rows must be integers ≥ 1`);
    if (!Number.isInteger(frames) || frames < 1 || frames > columns * rows) fail(`${what}: sheet.frames must be an integer from 1 to columns × rows`);
    if (!finite(fps) || fps < 0) fail(`${what}: sheet.fps must be a finite number ≥ 0`);
  }
  const soft = desc.soft ?? 0;
  if (!finite(soft) || soft < 0) fail(`${what}: soft must be a finite number ≥ 0`);
  const lit = desc.lit === true;
  const fogged = fog && desc.fog !== false;

  const params = new Float32Array(ParticleKindStruct.size / 4);
  const u32 = new Uint32Array(params.buffer);
  params[K_GRAVITY] = gx; params[K_GRAVITY + 1] = gy; params[K_GRAVITY + 2] = gz; params[K_GRAVITY + 3] = drag;
  params[K_LIFE] = lifeMin; params[K_LIFE + 1] = lifeMax - lifeMin; params[K_LIFE + 2] = blend === 'additive' ? 1 : 0; params[K_LIFE + 3] = soft;
  params[K_SIZE] = sizeMin; params[K_SIZE + 1] = sizeMax - sizeMin; params[K_SIZE + 2] = stretch;
  params[K_SPIN] = rotMin; params[K_SPIN + 1] = rotMax - rotMin; params[K_SPIN + 2] = spinMin; params[K_SPIN + 3] = spinMax - spinMin;
  params[K_GROUND] = height; params[K_GROUND + 1] = restitution; params[K_GROUND + 2] = friction;
  params[K_SHEET] = columns; params[K_SHEET + 1] = rows; params[K_SHEET + 2] = frames; params[K_SHEET + 3] = fps;
  params[K_TURBULENCE] = turbulence; params[K_TURBULENCE + 1] = turbulenceFrequency;
  u32[K_RING] = capacity; u32[K_RING + 1] = 2 * capacity; u32[K_RING + 2] = randomStart ? 1 : 0;
  const color = desc.color ?? [1, 1, 1, 1];
  const colorKeys: readonly (readonly number[])[] = color.length > 0 && typeof color[0] === 'number'
    ? [[0, ...(color as readonly number[])]] : color as readonly ParticleColorKey[];
  sampleKeys(colorKeys, 4, params, K_COLORS, 4, `${what}: color`);
  for (let i = 0; i < CURVE_SAMPLES * 4; i++) if (params[K_COLORS + i] < 0) fail(`${what}: color must not be negative`);
  sampleKeys(desc.sizeOverLife ?? [[0, 1]], 1, params, K_SIZES, 1, `${what}: sizeOverLife`);
  let sizeCurveMax = 0;
  for (let i = 0; i < CURVE_SAMPLES; i++) {
    if (params[K_SIZES + i] < 0) fail(`${what}: sizeOverLife must not be negative`);
    sizeCurveMax = Math.max(sizeCurveMax, params[K_SIZES + i]);
  }

  const features: KindFeatures = {
    sorted, velocity: align === 'velocity', sheet: desc.sheet !== undefined, ground, drag: drag > 0, turbulence: turbulence > 0,
    lit, forces: desc.forces === true, textured: texture >= 0, fog: fogged, soft: soft > 0 && softCapable,
  };
  const pipelineKey = `${sorted ? '.sorted' : ''}${features.velocity ? '.velocity' : ''}${features.sheet ? '.sheet' : ''}`
    + `${ground === GROUND_KILL ? '.kill' : ground === GROUND_BOUNCE ? '.bounce' : ''}${features.drag ? '.drag' : ''}`
    + `${features.turbulence ? '.turbulence' : ''}${lit ? '.lit' : ''}${features.forces ? '.forces' : ''}${features.textured ? '.textured' : ''}${fogged ? '.fog' : ''}`;
  return {
    index, name, capacity, maxEmitters, rate, lifeMin, lifeMax,
    shape, shapeA, shapeB, shapeC, surface, dir, across1, across2, spreadSpan: 1 - Math.cos(spread), radial: desc.radial === true,
    speedMin, speedMax, inherit, motion,
    halfSizeMax: 0.5 * sizeMax * sizeCurveMax * Math.SQRT2, stretch, texture, additive: blend === 'additive', volumeFade: desc.volumeFade === true,
    features, params, pipelineKey,
  };
}
