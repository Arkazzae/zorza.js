// Projected textures: a spot light whose colour is multiplied by a picture through its cone.

import { fail } from '../core/assert.ts';
import type { LightDesc, ShadowDesc } from '../scene-contract/content-types.ts';
import { LAMP_PROJECTOR, loadLamps, type LampText } from './shapes.ts';
import { finite3, positive, upVector } from './shape-checks.ts';

/** The most texels a picture may have across or down: each is 16 bytes of light data. */
export const PROJECTOR_MAX_SIZE = 512;

/** RGBA bytes in sRGB, rows from the top, as `ImageData` holds them; alpha is ignored. */
export interface ProjectorPicture {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array | Uint8ClampedArray;
}

/** A spot light with a picture: the fields of a spot light, and the picture's up direction. */
export interface ProjectorLightOptions {
  readonly position: ArrayLike<number>;
  /** Where the light points. */
  readonly direction: ArrayLike<number>;
  /** The picture's top. It must not be parallel to the direction. @default [0, 1, 0], or [0, 0, -1] for a light pointing up or down */
  readonly up?: ArrayLike<number>;
  /** The cone's half angle in radians, below pi/2. The picture's longer side spans the cone's width. */
  readonly outerAngle: number;
  /** @default 0.95 × outerAngle */
  readonly innerAngle?: number;
  readonly range: number;
  readonly color?: readonly [number, number, number];
  readonly intensity?: number;
  readonly layer?: number;
  readonly channels?: number;
  readonly visible?: boolean;
  readonly castShadows?: boolean;
  readonly shadow?: ShadowDesc;
  readonly name?: string;
}

const TEXT: LampText = {
  bit: LAMP_PROJECTOR,
  replaces: false,
  line: '    if (light.info.x > 255u) { radiance *= lampPicture(light, -L); }\n',
  wgsl: async () => (await import('../../shaders/lamp-projector.wgsl.ts')).LAMP_PROJECTOR_WGSL,
  glsl: async () => (await import('../../shaders/gl/lamp-projector.glsl.ts')).LAMP_PROJECTOR_GLSL,
};

/** sRGB bytes to linear light (IEC 61966-2-1). */
function linear(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** A picture's texels as linear vec4s. */
export function projectorTexels(picture: ProjectorPicture): Float32Array {
  const { width, height, data } = picture ?? {};
  const whole = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= PROJECTOR_MAX_SIZE;
  if (!whole(width) || !whole(height)) fail(`projectorLight: a picture is 1 to ${PROJECTOR_MAX_SIZE} texels each way, not ${width} × ${height}`);
  if (data?.length !== width * height * 4) fail(`projectorLight: the picture's data must hold ${width * height * 4} RGBA bytes, not ${data?.length}`);
  const table = Float32Array.from({ length: 256 }, (_, i) => linear(i));
  const out = new Float32Array(width * height * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = table[data[i]]; out[i + 1] = table[data[i + 1]]; out[i + 2] = table[data[i + 2]]; out[i + 3] = 1;
  }
  return out;
}

/** Pictures used before: lights that name the same one share its texels. */
const texels = new WeakMap<ProjectorPicture, Float32Array>();

/**
 * A spot light that projects `picture`, for `SceneContent.lights`. The picture is read once, here or at the first light
 * that names the same object. A light declared in the content only: `addLight` refuses one.
 *
 * `lights: [projectorLight(imageData, { position: [0, 3, 0], direction: [0, -1, 0], outerAngle: 0.5, range: 10 })]`
 */
export function projectorLight(picture: ProjectorPicture, options: ProjectorLightOptions): LightDesc {
  let data = texels.get(picture);
  if (data === undefined) texels.set(picture, data = projectorTexels(picture));
  const { up, outerAngle, innerAngle = outerAngle * 0.95, ...light } = options;
  if (!(outerAngle > 0 && outerAngle < Math.PI / 2)) fail(`projectorLight: outerAngle must be between 0 and pi/2, not ${String(outerAngle)}`);
  finite3(options.position, 'projectorLight: position');
  positive(options.range, 'projectorLight: range');
  const t = Math.tan(outerAngle), aspect = picture.width / picture.height;
  const shape = {
    text: TEXT, innerAngle, outerAngle, data,
    numbers: [aspect >= 1 ? t : t * aspect, aspect >= 1 ? t / aspect : t, 0] as const,
    up: upVector(up, options.direction, 'projectorLight'),
    dims: [picture.width, picture.height] as const,
  };
  return { ...light, kind: 'projector', shape, lamp: loadLamps } as unknown as LightDesc;
}
