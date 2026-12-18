import { editText } from '../../shaders/edit-text.ts';
import { GPU_READ, QUAD_WGSL } from './quad-webgpu-shaders.ts';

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
    ['+d),tint);', '+d),tint,emission);', 1],
  ], 'WebGPU emissive quads');
  if (read) {
    if (!read.sampler) text = editText(text, [['@group(0) @binding(1) var nearest: sampler;', '', 1]], 'WebGPU quad sampler');
    text = editText(text, [
      [GPU_READ, read.source, 1],
    ], 'WebGPU quad colour read');
  }
  if (!read && !emission) return text;
  const sample = read?.color ?? 'let color = readQuad(in);';
  const rgb = read ? 'color.rgb * color.a' : 'color.rgb';
  const factor = emission ? ` * (1.0 + in.emission${read?.glow ?? ''})` : '';
  return editText(text, [
    ['return readQuad(in);', `${sample}\n  return vec4f(${rgb}${factor}, color.a);`, 1],
  ], 'WebGPU quad output');
}
