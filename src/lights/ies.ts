// IES profiles: a light whose intensity follows a photometric file (ies-parse.ts) round its direction.

import { fail } from '../core/assert.ts';
import type { LightDesc, ShadowDesc } from '../scene-contract/content-types.ts';
import { IES_VERTICAL, type IesProfile } from './ies-parse.ts';
import { LAMP_IES, loadLamps, type LampText } from './shapes.ts';
import { finite3, positive, upVector } from './shape-checks.ts';

/** The widest profile that may cast shadows: the half angle a spot light's shadow view covers. */
const SHADOW_EXTENT = 80 * Math.PI / 180;

export interface IesLightOptions {
  readonly position: ArrayLike<number>;
  /** Where the profile's vertical angle 0 points. */
  readonly direction: ArrayLike<number>;
  /**
   * Where the horizontal angle 0 points, for a profile that is not the same all round; 90 degrees is to its left, seen
   * from behind the light. @default [0, 1, 0], or [0, 0, -1] for a light pointing up or down
   */
  readonly up?: ArrayLike<number>;
  readonly range: number;
  readonly color?: readonly [number, number, number];
  /**
   * The intensity in the profile's brightest direction, in the unit of a point or spot light. Pass `profile.peak` for
   * the file's candela. @default 1
   */
  readonly intensity?: number;
  readonly layer?: number;
  readonly channels?: number;
  readonly visible?: boolean;
  /** Only for a profile that is dark beyond 80 degrees from its direction. @default false */
  readonly castShadows?: boolean;
  readonly shadow?: ShadowDesc;
  readonly name?: string;
}

const TEXT: LampText = {
  bit: LAMP_IES,
  replaces: false,
  line: '    if (light.info.x > 255u) { radiance *= lampProfile(light, -L); }\n',
  wgsl: async () => (await import('../../shaders/lamp-ies.wgsl.ts')).LAMP_IES_WGSL,
  glsl: async () => (await import('../../shaders/gl/lamp-ies.glsl.ts')).LAMP_IES_GLSL,
};

/**
 * A light with a photometric profile, for `SceneContent.lights`. Its live Light is a spot's; leave its cone angles as
 * they are. A light declared in the content only: `addLight` refuses one.
 *
 * `lights: [iesLight(parseIes(text), { position: [0, 3, 0], direction: [0, -1, 0], range: 12, intensity: 40 })]`
 */
export function iesLight(profile: IesProfile, options: IesLightOptions): LightDesc {
  if (!(profile?.samples instanceof Float32Array) || profile.samples.length < profile.horizontal * IES_VERTICAL) {
    fail('iesLight: expected a profile from parseIes');
  }
  const { up, ...light } = options;
  finite3(options.position, 'iesLight: position');
  positive(options.range, 'iesLight: range');
  if (options.castShadows === true && profile.extent > SHADOW_EXTENT) {
    fail(`iesLight: this profile lights up to ${Math.round(profile.extent * 180 / Math.PI)} degrees from its direction, and shadows reach 80; leave castShadows off`);
  }
  // The cone holds the whole profile with a hard edge: it changes nothing in the forward pass, and is what everything
  // else (culling, shadows, volumetric media, particles) knows of the light.
  const outer = Math.max(profile.extent, 0.02);
  const shape = {
    text: TEXT, data: profile.samples,
    innerAngle: outer - 1e-3, outerAngle: outer,
    numbers: [profile.horizontal, 0, 0] as const,
    up: upVector(up, options.direction, 'iesLight'),
    dims: [IES_VERTICAL, profile.horizontal] as const,
  };
  return { ...light, kind: 'ies', shape, lamp: loadLamps } as unknown as LightDesc;
}
