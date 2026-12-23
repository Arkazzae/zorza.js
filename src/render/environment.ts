// Group 0 resources other than the uniform buffers: the environment cube and
// its irradiance cube, the comparison sampler and the dummies a scene binds
// when it has no shadow atlas (shadow-maps.ts), no light clusters
// (cluster-lights.ts), no lightmaps or no probes. The default environment is
// a small procedural studio gradient, both cubes filled on the CPU at start-up.
// Custom environments are built separately by environment-bake.ts.
//
// Also here, so that they are not files of their own: the environment handle, the ambient cube and the split
// request. Each is loaded wherever this module is, and every separate module costs the first frame a file.

import { toHalf } from '../gpu/resources.ts';
import { fail } from '../core/assert.ts';
import type { LightmapSetDesc } from '../scene-contract/content-types.ts';
import { LIGHT_LAYERS } from './material-layout.ts';
import type { Environment } from './environments.ts';
import { AMBIENT_GROUND, AMBIENT_SKY, AMBIENT_UP, AmbientStruct } from './material-layout.ts';

export const ENV_SIZE = 32;
export const ENV_MIPS = 6; // 32 … 1
/** Face size of the environment's irradiance cube (ARCHITECTURE §23, decision 2), which the ambient pass reads. */
export const IRRADIANCE_SIZE = 16;
/** Face size of the CPU cube of the radiance function the irradiance is integrated over (§23, piece A1). */
export const IRRADIANCE_SOURCE_SIZE = 32;

/** Radiance along a unit direction (linear RGB into out[0..2]). */
export type RadianceFn = (out: Float64Array, x: number, y: number, z: number) => void;

export interface FrameResources {
  env: GPUTexture;
  envView: GPUTextureView;
  envSampler: GPUSampler;
  /** 1×1 depth texture (depth 0: everything lit) for scenes without shadow views. */
  shadowAtlas: GPUTexture;
  /** Its 2d-array view (binding 2 is texture_depth_2d_array). */
  shadowAtlasView: GPUTextureView;
  shadowSampler: GPUSampler;
  /** Black 1×1×1 array used when a scene has no lightmaps. */
  emptyLightmaps: GPUTexture;
  /** Zeroed probe buffer (probe count 0 in the frame uniform). */
  emptyProbes: GPUBuffer;
  /** Zeroed cluster grid and light-index list (clusterDims.w = 0: flat light loop). */
  emptyClusterGrid: GPUBuffer;
  emptyClusterLights: GPUBuffer;
  /** Black 1×1 bloom stand-in for the output pass. */
  black: GPUTexture;
  /**
   * The environment's irradiance cube (ARCHITECTURE §23): IRRADIANCE_SIZE², one level, each texel E/π at its centre
   * direction (the cosine-weighted mean radiance). Read by the ambient pass of every scene, never by the forward text.
   */
  irradiance: GPUTexture;
  irradianceView: GPUTextureView;
  /** Counts refills of the environment (none yet: piece A3's env.update): a scene remakes its ambient cube when it moves. */
  envVersion: number;
}

/**
 * Direction → face texel mapping of WebGPU cube maps (same as D3D/Vulkan):
 * face order +X −X +Y −Y +Z −Z, (sc, tc) in [−1, 1] with tc downwards.
 * Baked cubemaps from the asset pipeline must use the same convention.
 */
export function cubeDirection(out: Float64Array, face: number, sc: number, tc: number): void {
  let x = 0, y = 0, z = 0;
  switch (face) {
    case 0: x = 1; y = -tc; z = -sc; break;
    case 1: x = -1; y = -tc; z = sc; break;
    case 2: x = sc; y = 1; z = tc; break;
    case 3: x = sc; y = -1; z = -tc; break;
    case 4: x = sc; y = -tc; z = 1; break;
    default: x = -sc; y = -tc; z = -1; break;
  }
  const l = Math.hypot(x, y, z);
  out[0] = x / l; out[1] = y / l; out[2] = z / l;
}

/** Placeholder studio environment: dim gradient sky/ground, one cool and one warm soft highlight. */
export function studioRadiance(out: Float64Array, x: number, y: number, z: number): void {
  const up = Math.max(0, y), down = Math.max(0, -y), side = 1 - Math.abs(y);
  let r = 0.16 * up + 0.24 * side + 0.07 * down;
  let g = 0.12 * up + 0.19 * side + 0.05 * down;
  let b = 0.09 * up + 0.15 * side + 0.035 * down;
  // cool highlight towards −X, slightly up
  const w = Math.max(0, (-x * 0.92 + y * 0.2 - z * 0.33) - 0.85) / 0.15;
  r += 1.6 * w * w; g += 2.0 * w * w; b += 2.6 * w * w;
  // warm highlight towards +Z, low
  const h = Math.max(0, (z * 0.95 - y * 0.3) - 0.9) / 0.1;
  r += 2.4 * h * h; g += 1.2 * h * h; b += 0.4 * h * h;
  out[0] = r; out[1] = g; out[2] = b;
}

/**
 * CPU-prefiltered placeholder cube: level k is a cosine-power average whose
 * width grows with k, standing in for GGX prefiltering by roughness.
 */
export function buildEnvironmentData(): Uint16Array[] {
  const levels: Uint16Array[] = [];
  const dir = new Float64Array(3), c = new Float64Array(3);
  // Fixed sample set: Fibonacci sphere, with each sample's radiance evaluated once (it runs at
  // engine start-up on the main thread; per texel and sample it took most of a 0.25 s start).
  const N = 384;
  const samples = new Float64Array(N * 3), sampleRadiance = new Float64Array(N * 3);
  for (let i = 0; i < N; i++) {
    const yy = 1 - (2 * (i + 0.5)) / N, rr = Math.sqrt(1 - yy * yy), phi = i * 2.399963229728653;
    samples[i * 3] = Math.cos(phi) * rr; samples[i * 3 + 1] = yy; samples[i * 3 + 2] = Math.sin(phi) * rr;
    studioRadiance(c, samples[i * 3], samples[i * 3 + 1], samples[i * 3 + 2]);
    sampleRadiance[i * 3] = c[0]; sampleRadiance[i * 3 + 1] = c[1]; sampleRadiance[i * 3 + 2] = c[2];
  }
  for (let level = 0; level < ENV_MIPS; level++) {
    const size = ENV_SIZE >> level;
    const data = new Uint16Array(size * size * 6 * 4);
    const power = level === 0 ? 0 : 256 / Math.pow(4, level - 1);
    // d^power by repeated squaring (power is 4^k): a few multiplies instead of Math.pow. Samples
    // whose weight would be below 1e-12 are skipped: at least one sample lies within a few degrees
    // of every direction, so they move no half-float value (the output is checked to be the same).
    const squarings = power > 0 ? Math.round(Math.log2(power)) : 0;
    const dMin = power > 0 ? Math.pow(1e-12, 1 / power) : 0;
    for (let face = 0; face < 6; face++) {
      for (let ty = 0; ty < size; ty++) {
        for (let tx = 0; tx < size; tx++) {
          cubeDirection(dir, face, ((tx + 0.5) / size) * 2 - 1, ((ty + 0.5) / size) * 2 - 1);
          let r = 0, g = 0, b = 0;
          if (power === 0) {
            studioRadiance(c, dir[0], dir[1], dir[2]);
            r = c[0]; g = c[1]; b = c[2];
          } else {
            let wsum = 0;
            const dx = dir[0], dy = dir[1], dz = dir[2];
            for (let i = 0; i < N; i++) {
              const d = samples[i * 3] * dx + samples[i * 3 + 1] * dy + samples[i * 3 + 2] * dz;
              if (d <= dMin) continue;
              let wgt = d;
              for (let k = 0; k < squarings; k++) wgt *= wgt;
              r += sampleRadiance[i * 3] * wgt; g += sampleRadiance[i * 3 + 1] * wgt; b += sampleRadiance[i * 3 + 2] * wgt; wsum += wgt;
            }
            if (wsum > 0) { r /= wsum; g /= wsum; b /= wsum; }
            else { studioRadiance(c, dir[0], dir[1], dir[2]); r = c[0]; g = c[1]; b = c[2]; }
          }
          const o = ((face * size + ty) * size + tx) * 4;
          data[o] = toHalf(r); data[o + 1] = toHalf(g); data[o + 2] = toHalf(b); data[o + 3] = toHalf(1);
        }
      }
    }
    levels.push(data);
  }
  return levels;
}

/** Exact solid angle of texel (x, y) of a cube face of size S (the integral of the face's area element over it). */
export function texelSolidAngle(size: number, x: number, y: number): number {
  const x0 = (x / size) * 2 - 1, x1 = ((x + 1) / size) * 2 - 1, y0 = (y / size) * 2 - 1, y1 = ((y + 1) / size) * 2 - 1;
  return cornerArea(x0, y0) - cornerArea(x0, y1) - cornerArea(x1, y0) + cornerArea(x1, y1);
}

function cornerArea(x: number, y: number): number {
  return Math.atan2(x * y, Math.sqrt(x * x + y * y + 1));
}

/**
 * The irradiance cube of a radiance function (ARCHITECTURE §23, piece A1): RGB triples, face-major, rows top to
 * bottom, `size`² per face, each E/π at its texel's centre direction, the cosine-weighted sum of the function at the
 * texel centres of a `sourceSize`² cube, each weighted by its exact solid angle, divided by π. A uniform radiance L
 * gives L everywhere (to rounding), and so does a linear one, a + b·(d·u), give a + ⅔·b·(n·u).
 */
export function irradianceData(radiance: RadianceFn = studioRadiance, size = IRRADIANCE_SIZE, sourceSize = IRRADIANCE_SOURCE_SIZE): Float64Array {
  const n = sourceSize * sourceSize * 6;
  // Each source texel once: its direction, and its radiance × solid angle (one array per component: the loop below
  // runs 9.4 M times at the default sizes).
  const dx = new Float64Array(n), dy = new Float64Array(n), dz = new Float64Array(n);
  const wr = new Float64Array(n), wg = new Float64Array(n), wb = new Float64Array(n);
  const d = new Float64Array(3), c = new Float64Array(3);
  for (let face = 0, i = 0; face < 6; face++) {
    for (let y = 0; y < sourceSize; y++) {
      for (let x = 0; x < sourceSize; x++, i++) {
        cubeDirection(d, face, ((x + 0.5) / sourceSize) * 2 - 1, ((y + 0.5) / sourceSize) * 2 - 1);
        radiance(c, d[0], d[1], d[2]);
        const w = texelSolidAngle(sourceSize, x, y);
        dx[i] = d[0]; dy[i] = d[1]; dz[i] = d[2];
        wr[i] = c[0] * w; wg[i] = c[1] * w; wb[i] = c[2] * w;
      }
    }
  }
  const out = new Float64Array(size * size * 6 * 3);
  for (let face = 0, o = 0; face < 6; face++) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++, o += 3) {
        cubeDirection(d, face, ((x + 0.5) / size) * 2 - 1, ((y + 0.5) / size) * 2 - 1);
        const nx = d[0], ny = d[1], nz = d[2];
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < n; i++) {
          const cos = nx * dx[i] + ny * dy[i] + nz * dz[i];
          if (cos <= 0) continue;
          r += wr[i] * cos; g += wg[i] * cos; b += wb[i] * cos;
        }
        out[o] = r / Math.PI; out[o + 1] = g / Math.PI; out[o + 2] = b / Math.PI;
      }
    }
  }
  return out;
}

/** RGB triples as rgba16float texels (alpha 1), for writeTexture. */
export function halfTexels(rgb: Float64Array): Uint16Array {
  const texels = rgb.length / 3, out = new Uint16Array(texels * 4);
  const one = toHalf(1);
  for (let i = 0; i < texels; i++) {
    out[i * 4] = toHalf(rgb[i * 3]); out[i * 4 + 1] = toHalf(rgb[i * 3 + 1]); out[i * 4 + 2] = toHalf(rgb[i * 3 + 2]); out[i * 4 + 3] = one;
  }
  return out;
}

/**
 * The studio's irradiance cube as rgba16float texels: a constant of the engine, so it is computed once per page
 * and reused by both renderers. WebGL 2 uses these texels to fill each scene's ambient cube on the CPU.
 */
let studioIrradiance: Uint16Array | null = null;

/** The studio's irradiance cube (irradianceData of studioRadiance) as rgba16float texels, computed on the first call. */
export function studioIrradianceTexels(): Uint16Array {
  return studioIrradiance ??= halfTexels(irradianceData());
}

/**
 * Checks a baked lightmap set before either renderer uploads it (one rgba16float 2D array, layer = atlas ×
 * layersPerAtlas + light layer): its counts, its data length and the device's texture size and array layers.
 * Returns the array's layer count.
 */
export function checkLightmapSet(set: LightmapSetDesc, maxSize: number, maxLayers: number): number {
  if (!(set.layersPerAtlas >= 1 && set.layersPerAtlas <= LIGHT_LAYERS)) fail(`lightmaps: layersPerAtlas must be 1–${LIGHT_LAYERS}`);
  if (!(set.atlasCount >= 1 && set.atlasCount <= 255)) fail('lightmaps: atlasCount must be 1–255');
  const { width, height } = set, layers = set.layersPerAtlas * set.atlasCount;
  if (!(Number.isInteger(width) && Number.isInteger(height) && width >= 1 && height >= 1)) fail(`lightmaps: width and height must be whole numbers of at least 1, got ${width} × ${height}`);
  if (Math.max(width, height) > maxSize) fail(`lightmaps: ${width} × ${height} is larger than this device's textures (at most ${maxSize} texels a side)`);
  if (layers > maxLayers) fail(`lightmaps: ${layers} layers (atlasCount × layersPerAtlas) are more than this device's texture arrays hold (${maxLayers})`);
  if (set.data.length !== width * height * layers * 4) fail('lightmaps: data length does not match width × height × layers × 4');
  return layers;
}

export interface EnvironmentLifetime { dispose: (() => void) | null }

/** A released handle retains only this small record, never the engine or its device. */
export function environmentHandle(size: number, lifetime: EnvironmentLifetime): Environment {
  return Object.freeze({
    size,
    get destroyed() { return lifetime.dispose === null; },
    destroy(): void { lifetime.dispose?.(); },
  });
}

// Hemisphere ambient light (ARCHITECTURE §23, decisions 1 and 2): the scene's live record and its checks, and the
// per-frame check of what the ambient cube was made from (AmbientState, updateAmbient) with the texel formula's CPU
// twin, shared by both renderers. The cube that carries it to the WebGPU forward text, and the pass that makes the
// cube, are ambient-pass.ts; the WebGL 2 renderer fills its cube on the CPU (src/render/gl/environment.ts).
//
// Every scene has a live record, Scene.ambient: a hemisphere light with three.js's HemisphereLight formula and
// units, E(n) = intensity × mix(ground, sky, ½·(n·d) + ½), intensity in the units of a directional light's (E =
// intensity at the pole), colours linear, diffuse only, no shadows. It reaches the forward text through the scene's
// ambient cube (group 0 binding 10): 16² per face, rgba16float, no mips, each texel envIntensity × the environment's
// irradiance at its centre direction plus the hemisphere's E/π. The forward text samples that cube by the shading
// normal in place of the environment cube's last level, so it has no hemisphere code, branch, uniform or feature bit.

/** The hemisphere a scene is built with (SceneOptions.ambient). */
export interface AmbientDesc {
  /** Linear RGB towards `direction` (default 1, 1, 1, three.js's). Colours given in sRGB (hex, CSS) must be converted first. */
  readonly sky?: ArrayLike<number>;
  /** Linear RGB away from `direction` (default 1, 1, 1, three.js's). */
  readonly ground?: ArrayLike<number>;
  /** Irradiance at the pole, in a directional light's units (default 0: no hemisphere). */
  readonly intensity?: number;
  /** Towards the sky (default 0, 1, 0); normalised. */
  readonly direction?: ArrayLike<number>;
}

/**
 * The live hemisphere of a scene (Scene.ambient): write `intensity` and the components of the arrays at any time; the
 * next frame applies them. The arrays themselves cannot be replaced.
 */
export interface Ambient {
  /** Linear RGB (three numbers ≥ 0; write the components). */
  readonly sky: Float64Array;
  readonly ground: Float64Array;
  /** ≥ 0; 0 turns the hemisphere off. */
  intensity: number;
  /** Towards the sky: three finite numbers, not all 0 (normalised when the cube is made). */
  readonly direction: Float64Array;
}

/** The record of a scene built with `desc`; fails at load, naming the field, on what is not a hemisphere. */
export function createAmbient(desc: AmbientDesc = {}): Ambient {
  if (typeof desc !== 'object' || desc === null) fail('SceneOptions.ambient must be an object');
  const a: Ambient = {
    sky: Float64Array.from(desc.sky ?? [1, 1, 1]),
    ground: Float64Array.from(desc.ground ?? [1, 1, 1]),
    intensity: desc.intensity ?? 0,
    direction: Float64Array.from(desc.direction ?? [0, 1, 0]),
  };
  checkAmbient(a, 'SceneOptions.ambient');
  const d = a.direction, l = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
  d[0] /= l; d[1] /= l; d[2] /= l;
  // The arrays cannot be replaced (an assignment throws at the game's line, in a module's strict mode): their
  // components are numbers, so a frame's check reads only numbers and never throws.
  for (const key of ['sky', 'ground', 'direction'] as const) Object.defineProperty(a, key, { value: a[key], writable: false, enumerable: true });
  return a;
}

function colorOk(c: ArrayLike<number>): boolean {
  return c !== null && typeof c === 'object' && c.length === 3 && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Number.isFinite(c[2])
    && c[0] >= 0 && c[1] >= 0 && c[2] >= 0;
}

function intensityOk(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function directionOk(d: ArrayLike<number>): boolean {
  return d !== null && typeof d === 'object' && d.length === 3 && Number.isFinite(d[0]) && Number.isFinite(d[1]) && Number.isFinite(d[2])
    && (d[0] !== 0 || d[1] !== 0 || d[2] !== 0);
}

/** Whether the record is a hemisphere. Allocation-free. */
export function ambientValid(a: Ambient): boolean {
  return colorOk(a.sky) && colorOk(a.ground) && intensityOk(a.intensity) && directionOk(a.direction);
}

const shown = (v: unknown): string => (Array.isArray(v) || ArrayBuffer.isView(v) ? Array.from(v as ArrayLike<number>).join(', ') : String(v));

/** What is wrong with the record, naming the field (`where`.sky …) and its value, or null when it is a hemisphere. */
export function ambientProblem(a: Ambient, where: string): string | null {
  if (!colorOk(a.sky)) return `${where}.sky must be three finite numbers ≥ 0 (linear RGB), got ${shown(a.sky)}`;
  if (!colorOk(a.ground)) return `${where}.ground must be three finite numbers ≥ 0 (linear RGB), got ${shown(a.ground)}`;
  if (!intensityOk(a.intensity)) return `${where}.intensity must be a finite number ≥ 0, got ${String(a.intensity)}`;
  if (!directionOk(a.direction)) return `${where}.direction must be three finite numbers, not all 0, got ${shown(a.direction)}`;
  return null;
}

/** Fails (EngineError), naming the field, when the record is not a hemisphere. Load time. */
export function checkAmbient(a: Ambient, where: string): void {
  const problem = ambientProblem(a, where);
  if (problem !== null) fail(problem);
}

/** Floats of the ambient parameters: sky × intensity / π and envIntensity, ground × intensity / π, the unit direction. */
export const AMBIENT_UNIFORM_FLOATS = AmbientStruct.size / 4;
/** What updateAmbient compares: envIntensity, sky, ground, intensity, direction. */
const SEEN = 11;

/**
 * What a scene's ambient cube was last made from, on either renderer (the WebGPU cube and its pass are ambient-pass.ts;
 * the WebGL 2 renderer fills its cube on the CPU, src/render/gl/environment.ts).
 */
export interface AmbientState {
  /** The parameters the cube is made from (AMBIENT_UNIFORM_FLOATS): the ambient pass's uniform on WebGPU. */
  readonly data: Float32Array;
  /** What the cube was last checked against: envIntensity (≥ 0), sky, ground, intensity, direction as given. */
  readonly seen: Float64Array;
  /** The environment's version at that time; −1 before the first frame. */
  seenVersion: number;
  /** Set by updateAmbient: the cube is remade this frame. */
  dirty: boolean;
  /** The cube holds light (frame word time.w); false: the forward text skips both environment lookups. */
  lit: boolean;
  /** Frames on which the cube was made. */
  builds: number;
  /** The record holds values that are not a hemisphere, already reported: the cube keeps its last valid light. */
  bad: boolean;
  /** The record's ten numbers when that was reported (a different bad record is reported again). */
  readonly badSeen: Float64Array;
  /** Bad records reported (for tests and tools). */
  reports: number;
}

export function createAmbientState(): AmbientState {
  return {
    data: new Float32Array(AMBIENT_UNIFORM_FLOATS), seen: new Float64Array(SEEN), seenVersion: -1, dirty: false, lit: false, builds: 0,
    bad: false, badSeen: new Float64Array(SEEN - 1), reports: 0,
  };
}

/** A field's value as a number: anything else written to it counts as NaN (no coercion, which could throw). */
const num = (v: unknown): number => (typeof v === 'number' ? v : NaN);

// Read doubles inside the comparison loop. Passing one to a helper can
// allocate a boxed number when the engine does not inline the call.
function sameBadVector(b: Float64Array, offset: number, vector: Float64Array): boolean {
  for (let k = 0; k < 3; k++) {
    const x = vector[k], y = b[offset + k];
    if (x !== y && (x === x || y === y)) return false;
  }
  return true;
}

/** Repeated NaNs and either sign of zero describe the same invalid light. */
function sameBad(b: Float64Array, a: Ambient): boolean {
  const v = a.intensity, i = typeof v === 'number' ? v : NaN, y = b[6];
  return (i === y || (i !== i && y !== y)) && sameBadVector(b, 0, a.sky)
    && sameBadVector(b, 3, a.ground) && sameBadVector(b, 7, a.direction);
}

// Keep diagnostics outside the numeric update. A script can assign a value
// of any type to intensity even while other scenes use valid light records.
function reportBadAmbient(state: AmbientState, a: Ambient, report: (message: string) => void): void {
  const b = state.badSeen, sky = a.sky, ground = a.ground, dir = a.direction;
  b[0] = sky[0]; b[1] = sky[1]; b[2] = sky[2]; b[3] = ground[0]; b[4] = ground[1]; b[5] = ground[2];
  b[6] = num(a.intensity); b[7] = dir[0]; b[8] = dir[1]; b[9] = dir[2];
  state.bad = true;
  state.reports++;
  report(`${ambientProblem(a, 'scene.ambient')}; the ambient light keeps its last valid values until it is corrected`);
}

/**
 * The frame's check (at the start of a frame, before anything is uploaded). Compares envIntensity (a NaN or one ≤ 0
 * counts as 0, as the forward text's `exposure.y > 0` does), the record's numbers and the environment's version with
 * what the cube was last made from. Unchanged: nothing happens (`dirty` false, `lit` as it was). Changed and not a
 * hemisphere (a negative or non-finite value, a zero direction): never throws; the cube keeps its last valid light, and
 * `report` gets one message naming the field and value, once per bad record (a different bad record is reported again,
 * the same one never twice in a row). Changed and valid: when the cube holds light, writes `data` and sets `dirty`, so
 * the cube is made this frame. A black cube is not made: the forward text does not read it, and a later change that
 * lights it again differs from what was seen, so it is made then. Allocation-free but for the one report.
 */
export function updateAmbient(
  state: AmbientState, a: Ambient, envIntensity: number, envVersion: number, report: (message: string) => void,
): void {
  if (!applyAmbient(state, a, envIntensity, envVersion)) reportBadAmbient(state, a, report);
}

// Return false only for a newly invalid record. Keep the reporter and its
// callback out of the numeric path so collecting a scene's diagnostics
// cannot invalidate optimized updates for other scenes.
function applyAmbient(state: AmbientState, a: Ambient, envIntensity: number, envVersion: number): boolean {
  state.dirty = false;
  const e = envIntensity > 0 ? envIntensity : 0;
  const s = state.seen, sky = a.sky, ground = a.ground, dir = a.direction;
  if (envVersion === state.seenVersion && e === s[0] && a.intensity === s[7]
    && sky[0] === s[1] && sky[1] === s[2] && sky[2] === s[3] && ground[0] === s[4] && ground[1] === s[5] && ground[2] === s[6]
    && dir[0] === s[8] && dir[1] === s[9] && dir[2] === s[10]) {
    state.bad = false;
    return true;
  }
  // A held invalid record was validated and reported on its first frame.
  if (state.bad && sameBad(state.badSeen, a)) return true;
  if (!ambientValid(a)) return false;
  state.bad = false;
  s[0] = e; s[1] = sky[0]; s[2] = sky[1]; s[3] = sky[2]; s[4] = ground[0]; s[5] = ground[1]; s[6] = ground[2];
  s[7] = a.intensity; s[8] = dir[0]; s[9] = dir[1]; s[10] = dir[2];
  state.seenVersion = envVersion;
  const k = a.intensity / Math.PI;
  const hemisphere = k > 0 && (sky[0] > 0 || sky[1] > 0 || sky[2] > 0 || ground[0] > 0 || ground[1] > 0 || ground[2] > 0);
  state.lit = e > 0 || hemisphere;
  if (!state.lit) return true;
  const f = state.data, l = Math.sqrt(dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2]);
  f[AMBIENT_SKY] = sky[0] * k; f[AMBIENT_SKY + 1] = sky[1] * k; f[AMBIENT_SKY + 2] = sky[2] * k; f[AMBIENT_SKY + 3] = e;
  f[AMBIENT_GROUND] = ground[0] * k; f[AMBIENT_GROUND + 1] = ground[1] * k; f[AMBIENT_GROUND + 2] = ground[2] * k; f[AMBIENT_GROUND + 3] = 0;
  f[AMBIENT_UP] = dir[0] / l; f[AMBIENT_UP + 1] = dir[1] / l; f[AMBIENT_UP + 2] = dir[2] / l; f[AMBIENT_UP + 3] = 0;
  state.dirty = true;
  return true;
}

/**
 * One texel of the ambient cube from its unit direction (dx, dy, dz) and the environment's E/π there (er, eg, eb), into
 * out[o..o+2]: shaders/ambient.wgsl.ts ambientTexel on `data` (AmbientState.data), in float32 steps as the GPU takes them.
 */
export function ambientTexel(
  out: Float32Array, o: number, data: Float32Array, dx: number, dy: number, dz: number, er: number, eg: number, eb: number,
): void {
  const fr = Math.fround;
  const w = fr(fr(0.5 * fr(fr(fr(dx * data[AMBIENT_UP]) + fr(dy * data[AMBIENT_UP + 1])) + fr(dz * data[AMBIENT_UP + 2]))) + 0.5);
  const e = data[AMBIENT_SKY + 3];
  out[o] = fr(fr(fr(er * e) + data[AMBIENT_GROUND]) + fr(fr(data[AMBIENT_SKY] - data[AMBIENT_GROUND]) * w));
  out[o + 1] = fr(fr(fr(eg * e) + data[AMBIENT_GROUND + 1]) + fr(fr(data[AMBIENT_SKY + 1] - data[AMBIENT_GROUND + 1]) * w));
  out[o + 2] = fr(fr(fr(eb * e) + data[AMBIENT_GROUND + 2]) + fr(fr(data[AMBIENT_SKY + 2] - data[AMBIENT_GROUND + 2]) * w));
}

// What asks a scene's frames to split its main pass around an opaque colour capture (ARCHITECTURE §20), shared by
// both renderers: forward-pass.ts on WebGPU, gl/renderer.ts on WebGL 2. Kept without WGSL so WebGL 2 code can import it.

/**
 * What asks a scene's frames to split the main pass. Test switches for now (viewer `split=1|depth|show`,
 * `blend=0`); the engine's glass will add the flag its cull sets. Read every frame, written at any time.
 */
export interface SplitRequest {
  /** Split on every frame, as a frame with glass in view will (ARCHITECTURE §20, piece G2's proof). */
  force: boolean;
  /**
   * Split, and make part A's depth single-sampled between the parts for a part-B reader (none exists yet:
   * the glass reads none). Only where the tier has scene depth (knobs.depthOfField) and MSAA: the
   * nearest-sample resolve of §7 into the shared scene depth.
   */
  depth: boolean;
  /** Split, and let the output pass read opaqueColor in place of the scene colour. */
  show: boolean;
  /**
   * Draw only what part A draws: no glass and no blended item (static blend bundles, dynamic blended items and the late
   * draws): the picture `show` should give.
   */
  skipBlended: boolean;
}

export function createSplitRequest(): SplitRequest {
  return { force: false, depth: false, show: false, skipBlended: false };
}
