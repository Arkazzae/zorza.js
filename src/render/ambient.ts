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

import { AMBIENT_GROUND, AMBIENT_SKY, AMBIENT_UP, AmbientStruct } from './lighting-layout.ts';
import { fail } from '../core/assert.ts';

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

/**
 * Whether the record still holds the bad values last reported, NaN equal to NaN (a bad record holding a NaN is the same
 * bad record next frame). Written out, not through a helper: a double passed to a call V8 does not inline is boxed.
 */
function sameBad(b: Float64Array, a: Ambient): boolean {
  const sky = a.sky, ground = a.ground, dir = a.direction;
  const v = a.intensity, i = typeof v === 'number' ? v : NaN;
  let x = sky[0], y = b[0];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = sky[1]; y = b[1];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = sky[2]; y = b[2];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = ground[0]; y = b[3];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = ground[1]; y = b[4];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = ground[2]; y = b[5];
  if (!(x === y || (x !== x && y !== y))) return false;
  y = b[6];
  if (!(i === y || (i !== i && y !== y))) return false;
  x = dir[0]; y = b[7];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = dir[1]; y = b[8];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = dir[2]; y = b[9];
  return x === y || (x !== x && y !== y);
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
