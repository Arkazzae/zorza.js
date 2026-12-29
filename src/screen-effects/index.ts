// Optional screen effects for a scene's pass chain (zorzajs/screen-effects): antialiasing on display colour (FXAA, SMAA)
// and motion blur from the temporal resolve's velocity. Each factory returns passes for SceneOptions.screen; the shader
// text of a backend loads with the scene that uses it, so a game without them fetches none of it.
//
// FXAA follows T. Lottes, "FXAA" (NVIDIA white paper, 2009): a local contrast test and a blend across the edge. Its
// search for an edge's ends and its sub-pixel term follow his later FXAA 3.11 (2011), with a search schedule of this
// engine's own (shaders/antialias.wgsl.ts). SMAA follows J. Jimenez, J. I. Echevarria, T. Sousa and D. Gutierrez, "SMAA:
// Enhanced Subpixel Morphological Antialiasing" (2012), its 1x mode without the diagonal and corner patterns; the
// coverage of each pattern is computed from the reconstructed line (A. Reshetov, "Morphological Antialiasing", 2009),
// so there are no lookup textures. Motion blur follows M. McGuire, P. Hennessy, M. Bukowski and B. Osman, "A
// Reconstruction Filter for Plausible Motion Blur" (2012), its taps jittered by interleaved gradient noise (J. Jimenez,
// "Next Generation Post Processing in Call of Duty: Advanced Warfare", 2014). Written from those descriptions;
// filter-math.ts holds the CPU twins of the maths.

import { fail } from '../core/assert.ts';
import type { ForwardEffect, ScreenEffect, ScreenPassDesc } from '../render/hook-core.ts';

export type { ScreenEffect } from '../render/hook-core.ts';

export interface AntialiasOptions {
  /** @default 'fxaa' */
  readonly method?: 'fxaa' | 'smaa';
  /**
   * The least luma step that counts as an edge. FXAA: as a share of the brightest of a pixel's neighbourhood. SMAA: as
   * display luma, and 0.1 by default. Live: `params.threshold` of pass 'fxaa' or 'smaaEdges'.
   *
   * @default 0.125
   */
  readonly threshold?: number;
  /** FXAA: the step below which dark areas are left alone, as display luma. @default 0.03125 */
  readonly thresholdMin?: number;
  /** FXAA: how much detail under a pixel (thin lines, single pixels) is softened, 0 to 1. @default 0.75 */
  readonly subpixel?: number;
}

export interface MotionBlurOptions {
  /** The share of a frame's time the shutter is open: the blur's whole length is this times a pixel's motion. @default 0.5 */
  readonly shutter?: number;
  /**
   * The largest radius a blur may reach each way, in pixels of the picture it blurs, fixed for the scene (it sets the size of the
   * velocity tiles): a whole number from 4 to 64. @default 32
   */
  readonly maxRadius?: number;
  /** A live limit at or below `maxRadius`. @default maxRadius */
  readonly radius?: number;
  /** The depth difference in metres over which two pixels count as one surface. @default 0.1 */
  readonly depthRange?: number;
  /** Also blur camera views that draw into textures and resolve temporally. @default false */
  readonly textureViews?: boolean;
  /** What happens without temporal antialiasing: createScene fails ('refuse'), or leaves the passes out. @default 'refuse' */
  readonly compat?: 'refuse' | 'skip';
}

const KEEP_DISPLAY = 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }';
const KEEP_RADIANCE = 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }';

function range(value: number, low: number, high: number, what: string): number {
  if (typeof value !== 'number' || !(value >= low && value <= high)) fail(`${what}: expected a number from ${low} to ${high}, not ${String(value)}`);
  return value;
}

function known(options: object, names: readonly string[], what: string): void {
  for (const k of Object.keys(options)) if (!names.includes(k)) fail(`${what}: unknown option '${k}'`);
}

function antialiasEffect(pick: 'fxaa' | 'smaaEdges' | 'smaaWeights' | 'smaaBlend'): ScreenEffect {
  return {
    motion: false,
    load: async (language) => (language === 'wgsl' ? await import('../../shaders/antialias.wgsl.ts') : await import('../../shaders/gl/antialias.glsl.ts'))[pick],
  };
}

/**
 * Antialiasing of the finished picture, for a view drawn without temporal antialiasing: passes for SceneOptions.screen,
 * after the output pass. They keep the alpha of a transparent canvas and leave a flat area exactly as it was. With
 * temporal antialiasing on, or on a tier with 4x multisampling, they run on top of it (and soften its result further).
 *
 * `screen: [...antialias()]`, then `scene.screen.pass('fxaa').params.subpixel = 0.5`.
 */
export function antialias(options: AntialiasOptions = {}): ScreenPassDesc[] {
  known(options, ['method', 'threshold', 'thresholdMin', 'subpixel'], 'antialias');
  const method = options.method ?? 'fxaa';
  if (method === 'fxaa') {
    return [{
      name: 'fxaa', stage: 'after-output',
      hook: {
        name: 'zorzaFxaa', wgsl: KEEP_DISPLAY, effect: antialiasEffect('fxaa'),
        params: { subpixel: 'f32', threshold: 'f32', thresholdMin: 'f32' },
      },
      params: {
        subpixel: range(options.subpixel ?? 0.75, 0, 1, 'antialias subpixel'),
        threshold: range(options.threshold ?? 0.125, 0, 1, 'antialias threshold'),
        thresholdMin: range(options.thresholdMin ?? 1 / 32, 0, 1, 'antialias thresholdMin'),
      },
    }];
  }
  if (method !== 'smaa') fail(`antialias: method '${String(method)}' is not 'fxaa' or 'smaa'`);
  if (options.subpixel !== undefined || options.thresholdMin !== undefined) fail('antialias: subpixel and thresholdMin are FXAA options');
  return [{
    name: 'smaaEdges', stage: 'after-output', output: { format: 'rgba8unorm' },
    hook: { name: 'zorzaSmaaEdges', wgsl: KEEP_DISPLAY, effect: antialiasEffect('smaaEdges'), params: { threshold: 'f32' } },
    params: { threshold: range(options.threshold ?? 0.1, 0.01, 1, 'antialias threshold') },
  }, {
    name: 'smaaWeights', stage: 'after-output', output: { format: 'rgba8unorm' }, inputs: { edges: 'smaaEdges' },
    hook: { name: 'zorzaSmaaWeights', wgsl: KEEP_DISPLAY, effect: antialiasEffect('smaaWeights') },
  }, {
    name: 'smaa', stage: 'after-output', inputs: { weights: 'smaaWeights' },
    hook: { name: 'zorzaSmaaBlend', wgsl: KEEP_DISPLAY, effect: antialiasEffect('smaaBlend') },
  }];
}

/**
 * Motion blur of moving objects and of the camera, from the per-pixel velocity of temporal antialiasing: passes for
 * SceneOptions.screen, before depth of field and bloom. Needs `engine.post.taa = true` before createScene. A frame
 * without valid motion (the first, a cut, temporal antialiasing turned off) is not blurred.
 *
 * `screen: [...motionBlur({ shutter: 0.5 })]`, then `scene.screen.pass('motionBlur').params.shutter = 1`.
 */
export function motionBlur(options: MotionBlurOptions = {}): ScreenPassDesc[] {
  known(options, ['shutter', 'maxRadius', 'radius', 'depthRange', 'textureViews', 'compat'], 'motionBlur');
  const tile = options.maxRadius ?? 32;
  if (!Number.isInteger(tile) || tile < 4 || tile > 64) fail(`motionBlur maxRadius: expected a whole number from 4 to 64, not ${String(tile)}`);
  const effect = (pick: 'tiles' | 'neighbours' | 'gather'): ScreenEffect => ({
    motion: true,
    load: async (language) => (language === 'wgsl' ? await import('../../shaders/motion-blur.wgsl.ts') : await import('../../shaders/gl/motion-blur.glsl.ts'))[pick](tile),
  });
  const shared = { stage: 'after-temporal', compat: options.compat ?? 'refuse', textureViews: options.textureViews ?? false } as const;
  const output = { scale: 1 / tile, format: 'rgba16float' } as const;
  return [{
    ...shared, name: 'motionBlurTiles', output,
    hook: { name: `zorzaBlurTiles${tile}`, wgsl: KEEP_RADIANCE, depth: true, effect: effect('tiles') },
  }, {
    ...shared, name: 'motionBlurNeighbours', output, inputs: { tiles: 'motionBlurTiles' },
    hook: { name: `zorzaBlurNeighbours${tile}`, wgsl: KEEP_RADIANCE, effect: effect('neighbours') },
  }, {
    ...shared, name: 'motionBlur', inputs: { tiles: 'motionBlurNeighbours' },
    hook: {
      name: `zorzaBlurGather${tile}`, wgsl: KEEP_RADIANCE, depth: true, effect: effect('gather'),
      params: { shutter: 'f32', radius: 'f32', depthRange: 'f32' },
    },
    params: {
      shutter: range(options.shutter ?? 0.5, 0, 4, 'motionBlur shutter'),
      radius: range(options.radius ?? tile, 0, tile, 'motionBlur radius'),
      depthRange: range(options.depthRange ?? 0.1, 0.001, 1000, 'motionBlur depthRange'),
    },
  }];
}

export interface AmbientOcclusionOptions {
  /** How far a surface reaches to occlude, in metres. Live: \`params.radius\`. @default 0.5 */
  readonly radius?: number;
  /** The power the visibility is raised to: 0 takes nothing away, above 1 darkens more. Live. @default 1 */
  readonly intensity?: number;
  /** The share of the rendered size the occlusion is computed at, then taken to full size by depth. @default 1 */
  readonly resolution?: 1 | 0.5;
  /** Directions through each pixel. @default 2 */
  readonly slices?: number;
  /** Depth samples along each side of a direction. @default 6 */
  readonly steps?: number;
  /** Also in camera views that draw into textures. @default false */
  readonly textureViews?: boolean;
  /** Where the device cannot draw it: createScene fails ('refuse'), or leaves it out. @default 'refuse' */
  readonly compat?: 'refuse' | 'skip';
}

export interface ScreenReflectionsOptions {
  /** The longest ray, in metres. Live: \`params.maxDistance\`. @default 20 */
  readonly maxDistance?: number;
  /** How thick what a ray meets is taken to be, in metres. Live: \`params.thickness\`. @default 0.3 */
  readonly thickness?: number;
  /** The roughness at which a surface stops reflecting the screen; it fades from half of it. Live. @default 0.4 */
  readonly maxRoughness?: number;
  /** The share of the rendered size the rays are traced at. @default 0.5 */
  readonly resolution?: 1 | 0.5;
  /** The most steps a ray takes, one a pixel at most. @default 64 */
  readonly steps?: number;
  /** Also in camera views that draw into textures. @default false */
  readonly textureViews?: boolean;
  /** Where the device cannot draw it: createScene fails ('refuse'), or leaves it out. @default 'refuse' */
  readonly compat?: 'refuse' | 'skip';
}

function whole(value: number, low: number, high: number, what: string): number {
  if (!Number.isInteger(value) || value < low || value > high) fail(`${what}: expected a whole number from ${low} to ${high}, not ${String(value)}`);
  return value;
}

function resolutionOf(value: number, what: string): number {
  if (value !== 1 && value !== 0.5) fail(`${what}: expected 1 or 0.5, not ${String(value)}`);
  return value;
}

/** An entry that is drawn inside the main pass: its hook only carries the parameters. */
function insidePass(
  name: string, hook: string, forward: ForwardEffect, params: Readonly<Record<string, number>>,
  options: { readonly textureViews?: boolean; readonly compat?: 'refuse' | 'skip' },
): ScreenPassDesc {
  return {
    name, compat: options.compat ?? 'refuse', textureViews: options.textureViews ?? false,
    hook: {
      name: hook, wgsl: KEEP_RADIANCE, depth: true, effect: { motion: false, load: async () => '', forward },
      params: Object.fromEntries(Object.keys(params).map((k) => [k, 'f32' as const])),
    },
    params,
  };
}

/**
 * Ground-truth ambient occlusion (GTAO) for SceneOptions.screen: corners and contacts lose ambient light, and only
 * ambient light, never direct light or emission. Opaque and masked surfaces only; volumes, blended surfaces and glass
 * come after it. WebGPU.
 *
 * \`screen: [...ambientOcclusion({ radius: 0.5 })]\`, then \`scene.screen.pass('ambientOcclusion').params.radius = 1\`.
 */
export function ambientOcclusion(options: AmbientOcclusionOptions = {}): ScreenPassDesc[] {
  known(options, ['radius', 'intensity', 'resolution', 'slices', 'steps', 'textureViews', 'compat'], 'ambientOcclusion');
  const forward: ForwardEffect = {
    kind: 'occlusion', resolution: resolutionOf(options.resolution ?? 1, 'ambientOcclusion resolution'),
    slices: whole(options.slices ?? 2, 1, 8, 'ambientOcclusion slices'), steps: whole(options.steps ?? 6, 1, 32, 'ambientOcclusion steps'),
  };
  return [insidePass('ambientOcclusion', `zorzaGtao_${forward.resolution === 1 ? 1 : 2}_${forward.slices}_${forward.steps}`, forward, {
    radius: range(options.radius ?? 0.5, 0.01, 100, 'ambientOcclusion radius'),
    intensity: range(options.intensity ?? 1, 0, 8, 'ambientOcclusion intensity'),
  }, options)];
}

/**
 * Screen-space reflections for SceneOptions.screen: where a surface's reflected ray finds another surface on screen, that
 * takes the place of the environment's reflection; elsewhere the environment's stays. Opaque and masked surfaces only; a
 * clear coat's own reflection stays the environment's. WebGPU.
 *
 * \`screen: [...screenReflections()]\`, then \`scene.screen.pass('screenReflections').params.maxRoughness = 0.2\`.
 */
export function screenReflections(options: ScreenReflectionsOptions = {}): ScreenPassDesc[] {
  known(options, ['maxDistance', 'thickness', 'maxRoughness', 'resolution', 'steps', 'textureViews', 'compat'], 'screenReflections');
  const forward: ForwardEffect = {
    kind: 'reflections', resolution: resolutionOf(options.resolution ?? 0.5, 'screenReflections resolution'),
    steps: whole(options.steps ?? 64, 4, 512, 'screenReflections steps'),
  };
  return [insidePass('screenReflections', `zorzaSsr_${forward.resolution === 1 ? 1 : 2}_${forward.steps}`, forward, {
    thickness: range(options.thickness ?? 0.3, 0.001, 100, 'screenReflections thickness'),
    maxDistance: range(options.maxDistance ?? 20, 0.1, 10_000, 'screenReflections maxDistance'),
    maxRoughness: range(options.maxRoughness ?? 0.4, 0.01, 1, 'screenReflections maxRoughness'),
  }, options)];
}
