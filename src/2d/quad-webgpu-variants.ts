import { editText } from '../../shaders/edit-text.ts';
import { QUAD_WGSL } from './quad-webgpu-shaders.ts';

export interface QuadRead2D {
  /** Group 1 bindings and the functions the colour read calls. */
  readonly source: string;
  /** Declares linear colour with straight alpha, tinted. */
  readonly color: string;
  /** Whether it uses the stock sampler. */
  readonly sampler: boolean;
  /** What scales the item's emission strength besides in.emission. */
  readonly glow: string;
}

export function quadShader(emission: boolean, read?: QuadRead2D): string {
  let text = QUAD_WGSL;
  if (emission) text = editText(text, [
    ['@location(1) @interpolate(flat) tint: vec4f,', '@location(1) @interpolate(flat) tint: vec4f,\n  @location(2) @interpolate(flat) emission: f32,', 1],
    ['@location(3) tint: vec4f,', '@location(3) tint: vec4f,\n  @location(4) emission: f32,', 1],
    ['uvSize * corner, tint);', 'uvSize * corner, tint, emission);', 1],
    ['color.rgb * color.a, color.a', `color.rgb * color.a * (1.0 + in.emission${read?.glow ?? ''}), color.a`, 1],
  ], 'WebGPU emissive quads');
  if (read) {
    if (!read.sampler) text = editText(text, [['@group(0) @binding(1) var nearest: sampler;', '', 1]], 'WebGPU quad sampler');
    text = editText(text, [
      ['let color = textureSample(source, nearest, in.uv) * in.tint;', read.color, 1],
      ['@group(1) @binding(0) var source: texture_2d<f32>;', read.source, 1],
    ], 'WebGPU quad colour read');
  }
  return text;
}
