// Post-processing settings (the plain record a game writes, `engine.post`) and
// the post uniform block the post passes and the output pass read. The
// uniform is the post chain's own buffer, so the frame uniform layout stays
// untouched. Every effect is switched by a flag bit: an effect that is off
// costs nothing and changes no pixel.

import { defineStruct, f32Index } from './struct-layout.ts';
import { invertToneMap, TONEMAP_ACES, TONEMAP_AGX, TONEMAP_LINEAR, TONEMAP_NEUTRAL } from './post-tonemap.ts';
import { srgbToLinear } from '../core/math/color.ts';

export type ToneMapper = 'neutral' | 'aces' | 'agx' | 'none';

/**
 * What a game sets. Plain fields, read once per frame; change them at any
 * time. Effects the quality tier does not support (QualityKnobs) are ignored.
 */
export interface PostSettings {
  /** Tone mapping operator (default 'neutral': Khronos PBR Neutral). */
  toneMapper: ToneMapper;
  /**
   * Bloom amount, energy-conserving: output = mix(scene, blurred scene, bloom).
   * 0 turns the bloom passes off (default). Natural lens glare is 0.02–0.06.
   */
  bloom: number;
  /** Bloom spread 0–1: share of each wider blur level (default 0.7). */
  bloomRadius: number;
  /** Colour LUT blend 0–1 (default 1). The LUT is neutral until Engine.setColorLut. */
  lutStrength: number;
  /** Vignette darkening at the image corners, 0–1 (default 0). */
  vignette: number;
  /** Film grain amplitude in display units, 0–1 (default 0; 0.03–0.08 is visible). */
  grain: number;
  /** Grain pattern seed; −1 (default) advances it every rendered frame. */
  grainSeed: number;
  /** Dither amplitude in 8-bit steps (default 1; 0 = off). Hides banding in dark gradients. */
  dither: number;
  /** Meter the scene and adapt exposure over time (default false). Multiplies Scene.exposure. */
  autoExposure: boolean;
  /** Bias of the metered exposure in stops (default 0). */
  exposureCompensation: number;
  /** Range the automatic multiplier may take, in stops relative to Scene.exposure (default −4 … +4). */
  autoExposureMin: number;
  autoExposureMax: number;
  /** Adaptation rates in 1/s towards a brighter / a darker scene (defaults 3 and 1). */
  adaptBrighter: number;
  adaptDarker: number;
  /** Depth of field (default false; needs QualityKnobs.depthOfField). */
  depthOfField: boolean;
  /** Distance in metres that is in focus (default 5). */
  focusDistance: number;
  /**
   * Lens aperture (entrance pupil) diameter in metres (default 0.05). Blur grows with it and with a
   * narrower field of view, as with a real lens: circle of confusion = aperture / focus × focal length
   * in pixels × |1 − focus / distance|.
   */
  aperture: number;
  /** Largest blur radius as a fraction of the image height (default 0.02). */
  maxBlur: number;
  /** Hold `targetGpuMs` by scaling the internal resolution between the tier's bounds (default false). */
  dynamicResolution: boolean;
  /** GPU frame time the dynamic resolution aims to stay under, ms (default 14). */
  targetGpuMs: number;
  /** Internal resolution as a fraction of the canvas when dynamicResolution is off (default 1, capped by the tier). */
  renderScale: number;
  /** Contrast-adaptive sharpening applied when the scene is upscaled, 0–1 (default 0.5; 0 = plain bilinear). */
  sharpen: number;
  /**
   * Temporal antialiasing (default false; Engine.caps.taa says whether the backend draws it): the projection jitters
   * by a sub-pixel offset each frame and a resolve blends each frame with the history of the last ones, reprojected
   * by the scene's motion, before depth of field, bloom and the output pass. Its code loads the first time it is on.
   * Engine.cut starts its history afresh.
   */
  taa: boolean;
  /** The current frame's weight in the temporal blend, (0, 1] (default 0.1): higher follows motion faster, lower smooths more. */
  taaBlend: number;
  /**
   * Screen-space reflections (default false; Engine.caps.ssr says whether the backend draws them): smooth surfaces
   * reflect what the frame shows, before the temporal resolve and tone mapping. Its code loads the first time it is on.
   */
  ssr: boolean;
  /** Steps a reflected ray takes at most (default 32). */
  ssrSteps: number;
  /** View-space length of the longest reflected ray, metres (default 20). */
  ssrMaxDistance: number;
  /** How far behind a surface a ray still hits it, as a share of its distance (default 0.1). */
  ssrThickness: number;
  /** Trace resolution: 1 (full) or 0.5 (half, default). */
  ssrResolution: 1 | 0.5;
  /** Test aid: replace the scene with HDR ramps to check tone mapping and banding (default false). */
  debugRamp: boolean;
  /**
   * Benchmarking aid: encode the bloom, auto-exposure, depth-of-field and depth-resolve passes this
   * many times per frame (default 1, at most 64). The image does not change, except that auto
   * exposure adapts once per repetition; GPU cost per extra repetition is the pass cost, measurable
   * on a busy machine.
   */
  passRepeat: number;
  /**
   * Draw a frame straight into the canvas when nothing in it needs the HDR scene colour (default true): no post effect
   * here on, no screen hook, camera view, glass, blended item, line set or particle, an opaque canvas and the full
   * render scale. Its solids tone-map and dither their own colour, with no HDR target and no output pass, so the frame
   * costs less GPU time; antialiased edges average display colour rather than radiance. False always draws the HDR way.
   */
  directOutput: boolean;
}

export function createPostSettings(): PostSettings {
  return {
    toneMapper: 'neutral', bloom: 0, bloomRadius: 0.7, lutStrength: 1, vignette: 0, grain: 0, grainSeed: -1, dither: 1,
    autoExposure: false, exposureCompensation: 0, autoExposureMin: -4, autoExposureMax: 4, adaptBrighter: 3, adaptDarker: 1,
    depthOfField: false, focusDistance: 5, aperture: 0.05, maxBlur: 0.02,
    dynamicResolution: false, targetGpuMs: 14, renderScale: 1, sharpen: 0.5,
    taa: false, taaBlend: 0.1, ssr: false, ssrSteps: 32, ssrMaxDistance: 20, ssrThickness: 0.1, ssrResolution: 0.5,
    debugRamp: false, passRepeat: 1, directOutput: true,
  };
}

export function toneMapperId(t: ToneMapper): number {
  return t === 'aces' ? TONEMAP_ACES : t === 'agx' ? TONEMAP_AGX : t === 'none' ? TONEMAP_LINEAR : TONEMAP_NEUTRAL;
}

/**
 * The linear scene-referred colour that comes out on screen as the sRGB colour `srgb` (three components in [0, 1]:
 * 8-bit values / 255) under `toneMapper` at `exposure` (scene.exposure × the automatic multiplier): the inverse of the
 * output pass's exposure, tone mapping and sRGB encoding. For a scene colour a game knows by its displayed value, such
 * as Scene.clearColor or a fog colour taken from an engine that draws them after tone mapping (three.js's
 * WebGLRenderer does both). Exact, to dither, for a pixel that is that colour alone, with bloom, the LUT, vignette and
 * grain off; a colour the tone mapper cannot produce (a channel of 255, or a saturation beyond its gamut) gives the
 * nearest one it reaches. Load time or rarely: it allocates nothing, but runs a bisection for 'agx'.
 */
export function sceneColorForDisplay(out: Float64Array, srgb: ArrayLike<number>, toneMapper: ToneMapper = 'neutral', exposure = 1): Float64Array {
  invertToneMap(out, toneMapperId(toneMapper), srgbToLinear(srgb[0]), srgbToLinear(srgb[1]), srgbToLinear(srgb[2]));
  out[0] /= exposure; out[1] /= exposure; out[2] /= exposure;
  return out;
}

export const FLAG_BLOOM = 1;
export const FLAG_LUT = 2;
export const FLAG_VIGNETTE = 4;
export const FLAG_GRAIN = 8;
export const FLAG_DITHER = 16;
export const FLAG_SHARPEN = 32;
export const FLAG_DOF = 64;
export const FLAG_AUTO_EXPOSURE = 128;
export const FLAG_DEBUG_RAMP = 256;
export const FLAG_DISPLAY_COLOR = 512;

/** Mid-grey the auto exposure maps the metered average to. */
export const EXPOSURE_KEY = 0.18;
/** Upper bound of the depth-of-field gather radius in half-resolution pixels. */
export const DOF_MAX_RADIUS = 32;
/** Depth-of-field tile edge in half-resolution pixels (near-field reach is found per tile). */
export const DOF_TILE = 16;

/** Depth of field's half-resolution and tile sizes for a canvas (both backends). */
export function dofSizes(canvasWidth: number, canvasHeight: number): { half: [number, number]; tiles: [number, number] } {
  const hw = Math.max(1, Math.floor(canvasWidth / 2)), hh = Math.max(1, Math.floor(canvasHeight / 2));
  return { half: [hw, hh], tiles: [Math.ceil(hw / DOF_TILE), Math.ceil(hh / DOF_TILE)] };
}

export const PostStruct = defineStruct('Post', [
  // xy: scene uv scale (rendered sub-rectangle / allocated size, per axis); zw: largest scene uv
  // to sample (centre of the last rendered texel; 1 when the whole target is rendered)
  ['sceneUv', 'vec4f'],
  // xy: allocated scene size in texels, zw: rendered sub-rectangle size in texels
  ['sceneSize', 'vec4f'],
  // x tone mapper, y effect flags (FLAG_*), z grain seed, w depth-of-field sample count
  ['mode', 'vec4u'],
  // x LUT strength, y vignette, z grain, w dither amplitude in 8-bit steps
  ['grade', 'vec4f'],
  // x LUT size, y canvas aspect (width / height), z sharpen weight (CAS peak, negative), w render scale
  ['misc', 'vec4f'],
  // x bloom mix, y bloom radius, zw first-downsample tap spacing in scene uv
  ['bloom', 'vec4f'],
  // auto exposure: x key × 2^compensation, y smallest multiplier, z largest multiplier, w 1 = snap (no adaptation)
  ['exposure', 'vec4f'],
  // x adaptation rate towards brighter (1/s), y towards darker, z frame dt (s), w unused
  ['adapt', 'vec4f'],
  // depth of field: x CoC at infinity (half-res px), y focus distance / near plane, z largest radius (half-res px), w unused
  ['dof', 'vec4f'],
]);

export const POST_FLOATS = PostStruct.size >> 2;
const P_SCENE_UV = f32Index(PostStruct, 'sceneUv');
const P_SCENE_SIZE = f32Index(PostStruct, 'sceneSize');
const P_MODE = f32Index(PostStruct, 'mode');
const P_GRADE = f32Index(PostStruct, 'grade');
const P_MISC = f32Index(PostStruct, 'misc');
const P_BLOOM = f32Index(PostStruct, 'bloom');
const P_EXPOSURE = f32Index(PostStruct, 'exposure');
const P_ADAPT = f32Index(PostStruct, 'adapt');
const P_DOF = f32Index(PostStruct, 'dof');

export const POST_WGSL = PostStruct.wgsl + /* wgsl */ `
const FLAG_BLOOM: u32 = ${FLAG_BLOOM}u;
const FLAG_LUT: u32 = ${FLAG_LUT}u;
const FLAG_VIGNETTE: u32 = ${FLAG_VIGNETTE}u;
const FLAG_GRAIN: u32 = ${FLAG_GRAIN}u;
const FLAG_DITHER: u32 = ${FLAG_DITHER}u;
const FLAG_SHARPEN: u32 = ${FLAG_SHARPEN}u;
const FLAG_DOF: u32 = ${FLAG_DOF}u;
const FLAG_AUTO_EXPOSURE: u32 = ${FLAG_AUTO_EXPOSURE}u;
const FLAG_DEBUG_RAMP: u32 = ${FLAG_DEBUG_RAMP}u;
const FLAG_DISPLAY_COLOR: u32 = ${FLAG_DISPLAY_COLOR}u;
`;

/** Per-frame values the post uniform needs besides the settings. Preallocated, mutated in place. */
export interface PostFrame {
  canvasWidth: number;
  canvasHeight: number;
  /** Allocated scene target size. */
  allocWidth: number;
  allocHeight: number;
  /** Rendered sub-rectangle. */
  renderWidth: number;
  renderHeight: number;
  /** Effects that will actually run this frame (settings ∧ knobs ∧ resources). */
  flags: number;
  /** Bloom mip 0 size (0 when no bloom chain). */
  bloomWidth: number;
  bloomHeight: number;
  lutSize: number;
  frame: number;
  dt: number;
  fovY: number;
  near: number;
  dofSamples: number;
  /** Snap the auto exposure this frame (first frame it runs). */
  exposureReset: boolean;
}

export function createPostFrame(): PostFrame {
  return {
    canvasWidth: 1, canvasHeight: 1, allocWidth: 1, allocHeight: 1, renderWidth: 1, renderHeight: 1, flags: 0,
    bloomWidth: 0, bloomHeight: 0, lutSize: 2, frame: 0, dt: 0, fovY: 1, near: 0.05, dofSamples: 0, exposureReset: true,
  };
}

/** Level sizes of the bloom chain: [width, height] per level (WebGPU mip rule, floor, at least 1). Both backends. */
export function bloomMipSizes(canvasWidth: number, canvasHeight: number, divisor: number, maxMips: number): [number, number][] {
  const w0 = Math.max(1, Math.floor(canvasWidth / divisor)), h0 = Math.max(1, Math.floor(canvasHeight / divisor));
  const levels = Math.max(0, Math.min(maxMips, Math.floor(Math.log2(Math.max(w0, h0))) + 1));
  const sizes: [number, number][] = [];
  for (let i = 0; i < levels; i++) sizes.push([Math.max(1, w0 >> i), Math.max(1, h0 >> i)]);
  return sizes;
}

/** Effect flags requested by the settings alone (knobs and resources are applied by the caller). */
export function settingsFlags(s: PostSettings, upscaling: boolean): number {
  let flags = 0;
  if (s.bloom > 0) flags |= FLAG_BLOOM;
  if (s.lutStrength > 0) flags |= FLAG_LUT;
  if (s.vignette > 0) flags |= FLAG_VIGNETTE;
  if (s.grain > 0) flags |= FLAG_GRAIN;
  if (s.dither > 0) flags |= FLAG_DITHER;
  if (upscaling && s.sharpen > 0) flags |= FLAG_SHARPEN;
  if (s.depthOfField) flags |= FLAG_DOF;
  if (s.autoExposure) flags |= FLAG_AUTO_EXPOSURE;
  if (s.debugRamp) flags |= FLAG_DEBUG_RAMP;
  return flags;
}

/**
 * Circle of confusion at infinity in half-resolution pixels (thin lens, focus distance much larger
 * than the focal length): aperture / focus × focal length in pixels, halved.
 */
export function cocAtInfinity(fovY: number, aperture: number, focusDistance: number, canvasHeight: number): number {
  const focalPx = canvasHeight / (2 * Math.tan(fovY * 0.5));
  return (Math.max(0, aperture) / Math.max(focusDistance, 1e-3)) * focalPx * 0.5;
}

/** Writes the post uniform block. Allocation-free. */
export function writePostUniforms(f32: Float32Array, u32: Uint32Array, s: PostSettings, p: PostFrame): void {
  const fullW = p.renderWidth >= p.allocWidth, fullH = p.renderHeight >= p.allocHeight;
  f32[P_SCENE_UV] = p.renderWidth / p.allocWidth;
  f32[P_SCENE_UV + 1] = p.renderHeight / p.allocHeight;
  f32[P_SCENE_UV + 2] = fullW ? 1 : (p.renderWidth - 0.5) / p.allocWidth;
  f32[P_SCENE_UV + 3] = fullH ? 1 : (p.renderHeight - 0.5) / p.allocHeight;
  f32[P_SCENE_SIZE] = p.allocWidth; f32[P_SCENE_SIZE + 1] = p.allocHeight;
  f32[P_SCENE_SIZE + 2] = p.renderWidth; f32[P_SCENE_SIZE + 3] = p.renderHeight;
  u32[P_MODE] = toneMapperId(s.toneMapper);
  u32[P_MODE + 1] = p.flags;
  u32[P_MODE + 2] = s.grainSeed >= 0 ? s.grainSeed >>> 0 : p.frame >>> 0;
  u32[P_MODE + 3] = p.dofSamples;
  f32[P_GRADE] = Math.min(1, Math.max(0, s.lutStrength));
  f32[P_GRADE + 1] = Math.min(1, Math.max(0, s.vignette));
  f32[P_GRADE + 2] = Math.max(0, s.grain);
  f32[P_GRADE + 3] = Math.max(0, s.dither);
  f32[P_MISC] = p.lutSize;
  f32[P_MISC + 1] = p.canvasWidth / p.canvasHeight;
  // FidelityFX CAS peak: −1 / lerp(8, 5, sharpness).
  const sharp = Math.min(1, Math.max(0, s.sharpen));
  f32[P_MISC + 2] = -1 / (8 + (5 - 8) * sharp);
  f32[P_MISC + 3] = p.renderHeight / p.canvasHeight;
  f32[P_BLOOM] = Math.min(1, Math.max(0, s.bloom));
  f32[P_BLOOM + 1] = Math.min(1, Math.max(0, s.bloomRadius));
  // First downsample tap spacing: half a bloom-mip-0 texel, but never more than one scene texel
  // (wider spacing would skip scene texels at quarter resolution and alias small highlights).
  const bw = Math.max(1, p.bloomWidth), bh = Math.max(1, p.bloomHeight);
  f32[P_BLOOM + 2] = Math.min(1, (0.5 * p.renderWidth) / bw) / p.allocWidth;
  f32[P_BLOOM + 3] = Math.min(1, (0.5 * p.renderHeight) / bh) / p.allocHeight;
  f32[P_EXPOSURE] = EXPOSURE_KEY * Math.pow(2, s.exposureCompensation);
  f32[P_EXPOSURE + 1] = Math.pow(2, Math.min(s.autoExposureMin, s.autoExposureMax));
  f32[P_EXPOSURE + 2] = Math.pow(2, Math.max(s.autoExposureMin, s.autoExposureMax));
  f32[P_EXPOSURE + 3] = p.exposureReset ? 1 : 0;
  f32[P_ADAPT] = Math.max(0, s.adaptBrighter);
  f32[P_ADAPT + 1] = Math.max(0, s.adaptDarker);
  f32[P_ADAPT + 2] = p.dt;
  f32[P_ADAPT + 3] = 0;
  const maxRadius = Math.min(DOF_MAX_RADIUS, Math.max(1, s.maxBlur * p.canvasHeight * 0.5));
  f32[P_DOF] = cocAtInfinity(p.fovY, s.aperture, s.focusDistance, p.canvasHeight);
  f32[P_DOF + 1] = Math.max(s.focusDistance, 1e-3) / p.near;
  f32[P_DOF + 2] = maxRadius;
  f32[P_DOF + 3] = 0;
}
