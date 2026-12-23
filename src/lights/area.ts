// Rectangular area lights: a description for SceneContent.lights. The shading is in shaders/lamp-area.wgsl.ts and its
// GLSL; the fitted table (ltc-table.ts) loads with the first scene that has an area light.

import { fail } from '../core/assert.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import { LAMP_AREA, loadLamps, type LampText } from './shapes.ts';
import { finite3, positive, upVector } from './shape-checks.ts';

/** A flat rectangle that emits light evenly, facing `direction`. */
export interface AreaLightOptions {
  /** The rectangle's centre. */
  readonly position: ArrayLike<number>;
  /** The side it emits towards. */
  readonly direction: ArrayLike<number>;
  /** The direction of its height. It must not be parallel to `direction`. @default [0, 1, 0], or [0, 0, -1] for a light facing up or down */
  readonly up?: ArrayLike<number>;
  readonly width: number;
  readonly height: number;
  /** Whether it emits from both faces, each as brightly. @default false */
  readonly twoSided?: boolean;
  /** How far from its centre it reaches, in metres. */
  readonly range: number;
  readonly color?: readonly [number, number, number];
  /**
   * Its intensity straight ahead, in the unit of a point or spot light: far away it lights as a light of that
   * intensity facing the same way would. The surface's radiance is intensity / (width × height), so a larger rectangle
   * of the same intensity looks dimmer up close. @default 1
   */
  readonly intensity?: number;
  readonly layer?: number;
  readonly channels?: number;
  readonly visible?: boolean;
  readonly name?: string;
}

const TEXT: LampText = {
  bit: LAMP_AREA,
  replaces: true,
  line: '    if (light.info.x > 255u) { if (lampIsArea(light)) { direct += lampArea(light, toLight, d2, N, V, NoV, s.roughness, s.footprint, f0, diffuseColor, ms); continue; } }\n',
  wgsl: async () => (await import('../../shaders/lamp-area.wgsl.ts')).LAMP_AREA_WGSL,
  glsl: async () => (await import('../../shaders/gl/lamp-area.glsl.ts')).LAMP_AREA_GLSL,
  check(options, content) {
    // The same for the material lobes: the area light's text shades the base layer, the coat and the specular alone.
    const lobed = content.materials?.find(m => m.sheen ?? m.anisotropy ?? m.iridescence ?? m.diffuseRoughness);
    if (lobed !== undefined) {
      fail(`area light: material '${lobed.name}' has sheen, anisotropy, iridescence or diffuse roughness, which an area light does not shade; leave one of the two out`);
    }
    // A light hook replaces the engine's BRDF for one direction; an area light has none to give it.
    const hook = options.hooks?.find(h => /\bfn\s+light\b/.test(h.wgsl ?? ''));
    if (hook !== undefined) fail(`area light: hook '${hook.name}' has a light function, which an area light cannot call; leave one of the two out`);
  },
};

/** The LTC table as two vec4s a cell. */
async function table(): Promise<Float32Array> {
  const source = (await import('./area-math.ts')).ltcTable();
  const out = new Float32Array(source.length / 6 * 8);
  for (let i = 0; i < source.length / 6; i++) out.set(source.subarray(i * 6, i * 6 + 6), i * 8);
  return out;
}

/**
 * A rectangular area light, for `SceneContent.lights`. It casts no shadows: `castShadows` is refused. A light declared
 * in the content only: `addLight` refuses one. Its live Light is a spot's (`position`, `direction`, colour, intensity,
 * range, visibility); its size is fixed.
 *
 * `lights: [areaLight({ position: [0, 3, 0], direction: [0, -1, 0], width: 2, height: 1, intensity: 20, range: 12 })]`
 */
export function areaLight(options: AreaLightOptions): LightDesc {
  const { up, width, height, twoSided = false, ...light } = options;
  finite3(options.position, 'areaLight: position');
  positive(options.range, 'areaLight: range');
  const halfWidth = positive(width, 'areaLight: width') / 2, halfHeight = positive(height, 'areaLight: height') / 2;
  if (typeof twoSided !== 'boolean') fail(`areaLight: twoSided must be true or false, not ${String(twoSided)}`);
  // The spot cone is what everything but the forward pass lights with (volumetric media, particles): the hemisphere in
  // front, fading by the cosine squared; all round for a two-sided light.
  const shape = {
    text: TEXT, data: table,
    innerAngle: twoSided ? Math.PI - 0.002 : 0, outerAngle: twoSided ? Math.PI : Math.PI / 2,
    numbers: [halfWidth, halfHeight, twoSided ? 1 : 0] as const,
    up: upVector(up, options.direction, 'areaLight'),
    dims: [32, 32] as const,
  };
  return { ...light, kind: 'area', shape, lamp: loadLamps } as unknown as LightDesc;
}
