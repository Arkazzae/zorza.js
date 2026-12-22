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
import type { ScreenEffect, ScreenPassDesc } from '../render/hook-core.ts';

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
