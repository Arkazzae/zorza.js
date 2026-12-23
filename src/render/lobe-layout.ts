// The KHR lobes' texture slots and the second word's bits that describe them, which the lobe code (lobes.ts) and both
// backends' lobe texts (shaders/lobes.wgsl.ts, shaders/gl/lobes.glsl.ts) read.
import type { BindingDef } from './bindings.ts';
import { M_BASE_COLOR, M_EMISSIVE, M_PBR, REGION_CLEARCOAT } from './material-layout.ts';

/** The parameter region of the KHR lobes' factors (ML_*), and of the one placement of their textures (MLP_*). */
export const REGION_LOBES = REGION_CLEARCOAT + 1;
export const REGION_LOBES_PLACEMENT = REGION_CLEARCOAT + 2;

/**
 * Region REGION_LOBES: baseColor = sheen colour (rgb) and sheen roughness; emissive = anisotropy strength, cosine and
 * sine of its rotation, diffuse roughness; pbr = iridescence strength, film IOR, thickness minimum and maximum.
 */
export const ML_SHEEN = M_BASE_COLOR;
export const ML_ANISOTROPY = M_EMISSIVE;
export const ML_DIFFUSE = M_EMISSIVE + 3;
export const ML_IRIDESCENCE = M_PBR;
/** Region REGION_LOBES_PLACEMENT: the 2x2 and the offset of the lobe textures' placement. */
export const MLP_LINEAR = M_BASE_COLOR;
export const MLP_OFFSET = M_EMISSIVE;

/** The second word's bit: the material has a KHR lobe. */
export const FEATURE_LOBES = 1;
/** The group bit (materials.ts groupFeatures) of a lobe material's layout; the six map bits it declares are above it. */
export const GROUP_LOBES = 1 << 16;

/** The first of the lobes' six map bits of the second word, in LOBE_SLOTS order. */
export const LOBE_MAP_SHIFT = 1;

/**
 * The lobe textures, in the order of the second word's map bits: the shader's name, the WebGPU binding (group 1), the
 * WebGL 2 unit (from UNIT_HOOK_TEXTURES, which no material with a lobe uses otherwise) and the format class it takes.
 */
export const LOBE_SLOTS: readonly { readonly name: string; readonly binding: number; readonly usage: 'color' | 'orm'; readonly what: string }[] = [
  { name: 'sheenColorTex', binding: 22, usage: 'color', what: 'its sheen colour map' },
  { name: 'sheenRoughnessTex', binding: 23, usage: 'orm', what: 'its sheen roughness map' },
  { name: 'diffuseRoughnessTex', binding: 24, usage: 'orm', what: 'its diffuse roughness map' },
  { name: 'iridescenceTex', binding: 25, usage: 'orm', what: 'its iridescence map' },
  { name: 'iridescenceThicknessTex', binding: 26, usage: 'orm', what: 'its iridescence thickness map' },
  { name: 'anisotropyTex', binding: 27, usage: 'orm', what: 'its anisotropy map' },
];

/** The second word's bit: the sheen roughness map is the colour map's texture, read from that sample's alpha. */
export const LOBE_SHARED_SHEEN = 1 << 7;
/** Second word bit 8: the iridescence thickness map is the strength map's texture, so one binding serves both. */
export const LOBE_SHARED_IRIDESCENCE = 1 << 8;

/** The second word's map bits, shifted down to bit 0. */
export const lobeMaps = (word2: number): number => (word2 >>> 1) & 63;

/** Group 1's bindings for the lobe maps a second word samples. */
export function lobeBindings(mask: number): BindingDef[] {
  return LOBE_SLOTS.filter((_, k) => (mask >>> k) & 1).map(s => ({
    binding: s.binding, wgsl: `var ${s.name}: texture_2d<f32>`, visibility: 2 /* GPUShaderStage.FRAGMENT */,
    entry: { texture: { sampleType: 'float', viewDimension: '2d' } },
  }));
}
