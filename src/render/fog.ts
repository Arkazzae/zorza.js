// Fog (ARCHITECTURE §17): exponential squared fog evaluated in the forward fragment shader (shaders/fog.wgsl.ts),
// f = 1 − exp(−(density · d)²), mixed into linear scene-referred HDR before exposure and tone mapping.
//
// Whether a scene has fog is decided when it is built (SceneOptions.fog): such a scene compiles the fog variants of
// its materials (the feature word's FEATURE_FOG, materials.ts), except those that opt out (MaterialDesc.fog false),
// and a scene without it compiles and runs exactly what it did before fog existed. A scene built with fog has a live
// record, Scene.fog, whose colour and density the game may write at any time: they reach the shader
// through the frame uniform the next frame, for free. Density 0 shows no fog, but the fog variants still run; a
// scene built without fog cannot gain it without being built again (that would compile pipelines in a frame).

import { fail } from '../core/assert.ts';
import { DEFAULT_CLEAR_COLOR } from './forward-pass.ts';
import { F_FOG } from './frame-uniforms.ts';

/** Fog a scene is built with (SceneOptions.fog). */
export interface FogDesc {
  /** Linear scene-referred RGB, exposed and tone-mapped like the scene, like Scene.clearColor (default: its default). */
  readonly color?: ArrayLike<number>;
  /**
   * Per metre: f = 1 − exp(−(density · d)²), d the view depth, the distance along the camera's axis as three.js
   * measures it (default 0: no visible fog until the game sets one).
   */
  readonly density?: number;
}

/** The live fog of a scene built with one (Scene.fog): write its fields at any time; the next frame applies them. */
export interface Fog {
  /** Linear scene-referred RGB (three numbers; write the components). */
  readonly color: Float64Array;
  density: number;
}

/** The fog record of a scene built with `desc`; fails, naming the field, on what is not a fog. Load time. */
export function createFog(desc: FogDesc): Fog {
  if (typeof desc !== 'object' || desc === null) fail('SceneOptions.fog must be an object');
  const color = Float64Array.from(desc.color ?? DEFAULT_CLEAR_COLOR);
  if (color.length !== 3 || !color.every(c => Number.isFinite(c) && c >= 0)) fail('SceneOptions.fog.color must be three finite numbers ≥ 0 (linear RGB)');
  const density = desc.density ?? 0;
  if (!(Number.isFinite(density) && density >= 0)) fail(`SceneOptions.fog.density must be a finite number ≥ 0, got ${density}`);
  return { color, density };
}

/** Writes the fog field of the frame block (FrameFogStruct: colour and density). Allocation-free. */
export function writeFogUniforms(f: Float32Array, fog: Fog): void {
  const c = fog.color;
  f[F_FOG] = c[0]; f[F_FOG + 1] = c[1]; f[F_FOG + 2] = c[2]; f[F_FOG + 3] = fog.density;
}

/** The share of fog in front of a point at view depth `d`: 1 − exp(−(density · d)²). */
export function fogFactor(density: number, d: number): number {
  const x = density * d;
  return 1 - Math.exp(-x * x);
}

/**
 * Fog over a premultiplied colour (r·a, g·a, b·a, a) at factor `f`, as applyFog in shaders/fog.wgsl.ts: the colour
 * keeps 1 − f of itself and takes fog colour × alpha × f. With alpha 1 that is mix(colour, fog colour, f).
 */
export function fogPremultiplied(out: Float64Array, r: number, g: number, b: number, a: number, f: number, fog: ArrayLike<number>): Float64Array {
  out[0] = r * (1 - f) + fog[0] * (a * f);
  out[1] = g * (1 - f) + fog[1] * (a * f);
  out[2] = b * (1 - f) + fog[2] * (a * f);
  out[3] = a;
  return out;
}
