// The material states family's bits of the second feature word, its group bit, its parameter region and its texture,
// which its code (material-states.ts) and both backends' texts (shaders/material-states.wgsl.ts,
// shaders/gl/material-states.glsl.ts) read.
import type { BindingDef } from './bindings.ts';
import { M_BASE_COLOR, M_EMISSIVE, M_PBR, REGION_CLEARCOAT } from './material-layout.ts';

/** Second-word bits below this one are the lobes' (lobe-layout.ts). */
export const STATE_BITS_FIRST = 12;
/** The family's bits of the shader text: 12 to 15. 16 to 18 and 24 are the shaped lights' (src/lights/lamp-bits.ts). */
export const STATE_BITS = 0xf000;
/** The second word's bit: the material has a separate occlusion map (MaterialDesc.occlusion). */
export const FEATURE_AO = 1 << 12;
/** Second word: that map samples the secondary UV stream (MaterialDesc.secondaryUv lists 'occlusion'). */
export const FEATURE_AO_UV1 = 1 << 13;
/** The group bit (materials.ts groupFeatures) of a layout with the occlusion map and its sampler. */
export const GROUP_AO = 1 << 23;

/** The second word's bit: the material has a height map (MaterialDesc.bump). */
export const FEATURE_BUMP = 1 << 14;
/** Second word: a mask material's cut edge covers part of the pixel's samples (MaterialDesc.alphaToCoverage). */
export const FEATURE_COVERAGE = 1 << 15;
/** The group bit of a layout with the height map and its sampler: the one bit above a hook's texture shape id. */
export const GROUP_BUMP = 1 << 31;

/** Second word: a mask material cuts against the 4 × 4 ordered dither of the screen instead of alphaCutoff (MaterialDesc.alphaHash). */
export const FEATURE_HASH = 1 << 25;

/** Second word: the id of the material's render state (render-states.ts), 0 for the default one. */
export const STATE_ID_SHIFT = 19;
export const STATE_ID = 31 << STATE_ID_SHIFT;

/** The parameter regions of the states family's numbers, after the lobes' two (ME_*). */
export const REGION_STATES = REGION_CLEARCOAT + 3;
/** Region REGION_STATES: baseColor = the occlusion map's 2x2; emissive.xy = its offset. */
export const ME_AO_LINEAR = M_BASE_COLOR;
export const ME_AO_OFFSET = M_EMISSIVE;
/** Region REGION_STATES: pbr = the height map's 2x2; emissive.zw = its offset. */
export const ME_BUMP_LINEAR = M_PBR;
export const ME_BUMP_OFFSET = M_EMISSIVE + 2;
/** Region REGION_STATES + 1: baseColor = height factor, 1 for a world-space height, 1 for the second UV set. */
export const ME_BUMP_FACTOR = M_BASE_COLOR;

/** Where the occlusion map is bound: group 1 on WebGPU, after the hook textures' units' six lobe maps on WebGL 2. */
export const AO_BINDING = 28;
export const AO_UNIT = 6;
export const BUMP_BINDING = 30;
export const BUMP_UNIT = 7;

/** Group 1's bindings for the height map. */
export const BUMP_BINDINGS: readonly BindingDef[] = [
  { binding: BUMP_BINDING, wgsl: 'var bumpTex: texture_2d<f32>', visibility: 2, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: BUMP_BINDING + 1, wgsl: 'var bumpSampler: sampler', visibility: 2, entry: { sampler: { type: 'filtering' } } },
];

/** Group 1's bindings for the occlusion map. */
export const AO_BINDINGS: readonly BindingDef[] = [
  { binding: AO_BINDING, wgsl: 'var aoTex: texture_2d<f32>', visibility: 2 /* GPUShaderStage.FRAGMENT */, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: AO_BINDING + 1, wgsl: 'var aoSampler: sampler', visibility: 2, entry: { sampler: { type: 'filtering' } } },
];
