// The material states family's bits of the second feature word, its group bit, its parameter region and its texture,
// which its code (material-states.ts) and both backends' texts (shaders/material-states.wgsl.ts,
// shaders/gl/material-states.glsl.ts) read.
import type { BindingDef } from './bindings.ts';
import { M_BASE_COLOR, M_EMISSIVE, REGION_CLEARCOAT } from './material-layout.ts';

/** Second-word bits below this one are the lobes' (lobe-layout.ts). */
export const STATE_BITS_FIRST = 12;
/** The family's bits: 12 to 15. From 16 the word is the shaped lights' (src/lights/lamp-bits.ts). */
export const STATE_BITS = 0xf000;
/** The second word's bit: the material has a separate occlusion map (MaterialDesc.occlusion). */
export const FEATURE_AO = 1 << 12;
/** Second word: that map samples the secondary UV stream (MaterialDesc.secondaryUv lists 'occlusion'). */
export const FEATURE_AO_UV1 = 1 << 13;
/** The group bit (materials.ts groupFeatures) of a layout with the occlusion map and its sampler. */
export const GROUP_AO = 1 << 23;

/** The parameter region of the states family's numbers, after the lobes' two (ME_*). */
export const REGION_STATES = REGION_CLEARCOAT + 3;
/** Region REGION_STATES: baseColor = the occlusion map's 2x2; emissive.xy = its offset. */
export const ME_AO_LINEAR = M_BASE_COLOR;
export const ME_AO_OFFSET = M_EMISSIVE;

/** Where the occlusion map is bound: group 1 on WebGPU, after the hook textures' units' six lobe maps on WebGL 2. */
export const AO_BINDING = 28;
export const AO_UNIT = 6;

/** Group 1's bindings for the occlusion map. */
export const AO_BINDINGS: readonly BindingDef[] = [
  { binding: AO_BINDING, wgsl: 'var aoTex: texture_2d<f32>', visibility: 2 /* GPUShaderStage.FRAGMENT */, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: AO_BINDING + 1, wgsl: 'var aoSampler: sampler', visibility: 2, entry: { sampler: { type: 'filtering' } } },
];
