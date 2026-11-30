// Output pass bind group (its own group 0). Every post input is part of the
// layout from the start, bound to a dummy until its pass has a result, so
// switching effects on and off never changes a layout or a pipeline.

import type { BindingDef } from './bindings.ts';

const FRAGMENT = 2;
const VERTEX = 1;

export const OUTPUT_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<uniform> frame: Frame', visibility: VERTEX | FRAGMENT, entry: { buffer: { type: 'uniform' } } },
  { binding: 1, wgsl: 'var sceneColor: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 2, wgsl: 'var linearSampler: sampler', visibility: FRAGMENT, entry: { sampler: { type: 'filtering' } } },
  // Bloom mip 0 (canvas space).
  { binding: 3, wgsl: 'var bloomTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  // The post chain's own uniform block (post-settings.ts).
  { binding: 4, wgsl: 'var<uniform> post: Post', visibility: FRAGMENT, entry: { buffer: { type: 'uniform' } } },
  // Colour grading LUT, display-encoded in and out.
  { binding: 5, wgsl: 'var lutTex: texture_3d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '3d' } } },
  // Depth of field result at half resolution, premultiplied by its blend weight (alpha).
  { binding: 6, wgsl: 'var dofTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  // Auto exposure state written by post-exposure-pass.ts; [1] is the exposure multiplier.
  { binding: 7, wgsl: 'var<storage, read> exposureState: array<f32, 4>', visibility: FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
];
