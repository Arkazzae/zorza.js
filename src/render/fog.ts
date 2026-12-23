// Fog (ARCHITECTURE §17): exponential squared fog evaluated in the forward fragment shader (shaders/fog.wgsl.ts),
// f = 1 − exp(−(density · d)²), mixed into either scene-linear HDR or display sRGB.
//
// SceneOptions.fog selects the space and compiles the material variants at scene build. In display fog, even
// materials exempted by MaterialDesc.fog need the output colour conversion. Scene.fog holds the live colour and
// density sent through the frame uniform. Density 0 keeps the colour space and gives zero fog.

import { fail } from '../core/assert.ts';
import { DEFAULT_CLEAR_COLOR } from './content-defaults.ts';
import { F_FOG } from './material-layout.ts';
import { sceneToDisplay, TONEMAP_NEUTRAL } from './material-layout.ts';

/** When the fog is mixed into each surface's colour. */
export type FogSpace = 'hdr' | 'srgb';

const DEFAULT_SRGB_FOG = sceneToDisplay(
  new Float64Array(3), TONEMAP_NEUTRAL, 1, DEFAULT_CLEAR_COLOR[0], DEFAULT_CLEAR_COLOR[1], DEFAULT_CLEAR_COLOR[2],
);

/** Fog a scene is built with (SceneOptions.fog). */
export interface FogDesc {
  /** 'hdr' (default) mixes before tone mapping; 'srgb' mixes in display RGB and composites transparency there. */
  readonly space?: FogSpace;
  /** Linear scene RGB in 'hdr', or display sRGB in [0, 1] in 'srgb'. Defaults to the engine's default clear colour in that space. */
  readonly color?: ArrayLike<number>;
  /**
   * Per metre: f = 1 − exp(−(density · d)²), d the view depth, the distance along the camera's axis as three.js
   * measures it (default 0: no visible fog until the game sets one).
   */
  readonly density?: number;
}

/** The live fog of a scene built with one (Scene.fog): write its fields at any time; the next frame applies them. */
export interface Fog {
  /** Colour space chosen when the scene was built. */
  readonly space: FogSpace;
  /** Three colour components in the chosen space; write the components. */
  readonly color: Float64Array;
  density: number;
}

/** The fog record of a scene built with `desc`; fails, naming the field, on what is not a fog. Load time. */
export function createFog(desc: FogDesc): Fog {
  if (typeof desc !== 'object' || desc === null) fail('SceneOptions.fog must be an object');
  const space = desc.space === undefined ? 'hdr' : desc.space;
  if (space !== 'hdr' && space !== 'srgb') fail("SceneOptions.fog.space must be 'hdr' or 'srgb'");
  const max = space === 'srgb' ? 1 : Infinity;
  const color = Float64Array.from(desc.color ?? (space === 'srgb' ? DEFAULT_SRGB_FOG : DEFAULT_CLEAR_COLOR));
  if (color.length !== 3 || !color.every(c => Number.isFinite(c) && c >= 0 && c <= max)) {
    fail(space === 'srgb'
      ? 'SceneOptions.fog.color must be three finite numbers in [0, 1] (display sRGB)'
      : 'SceneOptions.fog.color must be three finite numbers ≥ 0 (linear RGB)');
  }
  const density = desc.density ?? 0;
  if (!(Number.isFinite(density) && density >= 0)) fail(`SceneOptions.fog.density must be a finite number ≥ 0, got ${density}`);
  return { get space() { return space; }, color, density };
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
