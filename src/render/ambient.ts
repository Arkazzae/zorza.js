// Hemisphere ambient light (ARCHITECTURE §23, decisions 1 and 2): the scene's live record and its checks, shared by
// both renderers. The cube that carries it to the WebGPU forward text, and the pass that makes the cube, are
// ambient-pass.ts.
//
// Every scene has a live record, Scene.ambient: a hemisphere light with three.js's HemisphereLight formula and
// units, E(n) = intensity × mix(ground, sky, ½·(n·d) + ½), intensity in the units of a directional light's (E =
// intensity at the pole), colours linear, diffuse only, no shadows. It reaches the forward text through the scene's
// ambient cube (group 0 binding 10): 16² per face, rgba16float, no mips, each texel envIntensity × the environment's
// irradiance at its centre direction plus the hemisphere's E/π. The forward text samples that cube by the shading
// normal in place of the environment cube's last level, so it has no hemisphere code, branch, uniform or feature bit.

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
