// Ready-made looks on the portable shader hooks (RFC 20 rung 1; src/render/hooks.ts): each function returns a hook
// description (HookDesc) that a scene registers (SceneOptions.hooks) and a material names (MaterialDesc.hook). They use
// only the surface and light functions of the portable subset, so they draw the same on WebGPU and WebGL 2, and the
// engine composes them into its own shaders as it does any hook: no engine shader carries them.
//
// What changes the code is an option of the function, written into the WGSL as a constant (the band count, the
// widths); what a material varies is a hook parameter (MaterialDesc.hookParams, Scene.setHookParam), 0 where unset,
// and every parameter here is a strength or a colour whose 0 adds nothing. Materials that differ only in their
// parameters share pipelines and draws. The material's own base colour (factor, texture, vertex colour and tint)
// colours each look.
//
// The reference: docs/reference/api/materials.md. The check: examples/material-presets-check.

import { fail } from '../core/assert.ts';
import type { HookDesc } from '../render/hook-core.ts';

/** Options of `matcap`. */
export interface MatcapOptions {
  /** The hook's name, which materials give as `hook` (default 'matcap'). */
  readonly name?: string;
  /** Whether its meshes cast shadows (default true). */
  readonly castShadows?: boolean;
}

/** Options of `toon`. */
export interface ToonOptions {
  /** The hook's name, which materials give as `hook` (default 'toon'). */
  readonly name?: string;
  /** How many flat tones each light gives, a whole number from 2 to 16 (default 3). */
  readonly bands?: number;
  /** Where the rim lies: where N·V, the cosine between the normal and the view, is at most this, in (0, 1] (default 0.3). */
  readonly rimWidth?: number;
  /** Where the highlight lies: where N·H is at least 1 − this, in (0, 1] (default 0.02). */
  readonly highlightSize?: number;
  /** Whether its meshes cast shadows (default true). */
  readonly castShadows?: boolean;
}

/** Options of `rim`. */
export interface RimOptions {
  /** The hook's name, which materials give as `hook` (default 'rim'). */
  readonly name?: string;
  /** How fast the glow falls off from the edge: the exponent of 1 − N·V, from 0.5 to 16 (default 3). */
  readonly power?: number;
  /** Whether its meshes cast shadows (default true). */
  readonly castShadows?: boolean;
}

/** A WGSL f32 literal of a finite number, with a decimal point (JavaScript writes 3 as `3`, WGSL needs `3.0`). */
function literal(v: number): string {
  const s = String(v);
  return /[.e]/.test(s) ? s : `${s}.0`;
}

function nameOf(preset: string, name: unknown): string {
  if (name === undefined) return preset;
  if (typeof name !== 'string') fail(`${preset}: name must be a string, not ${String(name)}`);
  return name;
}

function shadowsOf(preset: string, castShadows: unknown): boolean {
  if (castShadows === undefined) return true;
  if (typeof castShadows !== 'boolean') fail(`${preset}: castShadows must be a boolean, not ${String(castShadows)}`);
  return castShadows;
}

/** An option that is a number above `low` (from `low` when `closed`) up to `high`, or its default. */
function rangeOf(preset: string, option: string, v: unknown, fallback: number, low: number, high: number, closed = false): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !(closed ? v >= low : v > low) || !(v <= high)) {
    fail(`${preset}: ${option} must be a number ${closed ? 'from' : 'above'} ${low} ${closed ? 'to' : 'up to'} ${high}, not ${String(v)}`);
  }
  return v;
}

/**
 * Matcap: the colour is the base colour times one texture, the material's `hookTextures.matcap`, read at the normal as
 * the camera sees it. Use it on an unlit material (`unlit: true`): the matcap image holds the whole look, lights and
 * environment included, so the scene's lights do not reach it. The texture is read where the normal points in the
 * frame of the fragment's view ray, as the usual perspective-corrected matcap does: across = the camera's up × the
 * direction to the eye, up = that direction × across, at 0.5 + 0.495 · (N·across, −N·up). At the centre of the view
 * that is the view-space normal; elsewhere a sphere reads the same texels wherever it is on screen.
 */
export function matcap(options: MatcapOptions = {}): HookDesc {
  return {
    name: nameOf('matcap', options.name),
    castShadows: shadowsOf('matcap', options.castShadows),
    surfaceFrame: true,
    textures: ['matcap'],
    wgsl: /* wgsl */ `
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  let across = normalize(cross(s.cameraUp, s.view));
  let up = cross(s.view, across);
  let uv = vec2f(0.5 + 0.495 * dot(s.normal, across), 0.5 - 0.495 * dot(s.normal, up));
  var o = s;
  o.base = s.base * textureSample(matcap, hookSampler, uv).rgb;
  return o;
}`,
  };
}

/**
 * Toon: each light reaching the surface lights it in `bands` flat tones instead of a smooth falloff. x = N·L × the
 * light's shadow splits into `bands` equal steps; step k (k = 0 … bands − 1, x in [k / bands, (k + 1) / bands)) draws
 * k / (bands − 1) of the base colour / π × the light, so a sphere under one directional light shows exactly `bands`
 * tones, the side facing away in the darkest. A point or spot light's light still falls off smoothly with distance
 * within each tone, and several lights add their banded terms.
 *
 * Parameters (MaterialDesc.hookParams, 0 where unset):
 *   fill       vec3f  light under every tone, × the base colour: the darkest tone's colour (0: black)
 *   rim        f32    a hard bright edge on the lit side, where N·V ≤ rimWidth, × the light / π
 *   highlight  f32    a hard highlight where N·H ≥ 1 − highlightSize, × the light / π
 * The rim and the highlight need the light, like the tones above the darkest: they are not drawn in shadow or in the
 * darkest tone.
 *
 * The surface replaces the environment, ambient and lightmap light (which vary smoothly and would blur the tones) with
 * `fill`: its occlusion is 0, so an occlusion texture does nothing. Metallic and roughness do not change the look.
 */
export function toon(options: ToonOptions = {}): HookDesc {
  const bands = options.bands ?? 3;
  if (typeof bands !== 'number' || !Number.isInteger(bands) || bands < 2 || bands > 16) {
    fail(`toon: bands must be a whole number from 2 to 16, not ${String(bands)}`);
  }
  const rimWidth = rangeOf('toon', 'rimWidth', options.rimWidth, 0.3, 0, 1);
  const highlightSize = rangeOf('toon', 'highlightSize', options.highlightSize, 0.02, 0, 1);
  return {
    name: nameOf('toon', options.name),
    castShadows: shadowsOf('toon', options.castShadows),
    params: { fill: 'vec3f', rim: 'f32', highlight: 'f32' },
    wgsl: /* wgsl */ `
const toonBands = ${literal(bands)};
const toonRimWidth = ${literal(rimWidth)};
const toonHighlightSize = ${literal(highlightSize)};
const toonInvPi = 0.3183098861837907;

fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  o.occlusion = 0.0;
  o.emissive = s.emissive + s.base * s.params.fill;
  return o;
}

fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f {
  let band = min(floor(clamp(l.NoL * l.shadow, 0.0, 1.0) * toonBands), toonBands - 1.0);
  let lit = band > 0.0;
  let h = normalize(l.direction + l.view);
  let spot = select(0.0, s.params.highlight, lit && dot(l.normal, h) >= 1.0 - toonHighlightSize);
  let edge = select(0.0, s.params.rim, lit && l.NoV <= toonRimWidth);
  return (s.base * (band / (toonBands - 1.0)) + vec3f(spot + edge)) * l.color * toonInvPi;
}`,
  };
}

/**
 * Rim: a glow at the silhouette over the stock surface, which keeps its lighting. It adds `color` × (1 − N·V)^power to
 * the material's emissive light, N·V the cosine between the normal and the direction to the eye.
 *
 * Parameters (MaterialDesc.hookParams, 0 where unset):
 *   color  vec3f  the glow's colour at the very edge, linear RGB, may exceed 1 (0: no glow)
 */
export function rim(options: RimOptions = {}): HookDesc {
  const power = rangeOf('rim', 'power', options.power, 3, 0.5, 16, true);
  return {
    name: nameOf('rim', options.name),
    castShadows: shadowsOf('rim', options.castShadows),
    surfaceFrame: true,
    params: { color: 'vec3f' },
    wgsl: /* wgsl */ `
const rimPower = ${literal(power)};

fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  o.emissive = s.emissive + s.params.color * pow(1.0 - clamp(dot(s.normal, s.view), 0.0, 1.0), rimPower);
  return o;
}`,
  };
}
