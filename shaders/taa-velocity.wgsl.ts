// The camera's motion for the temporal resolve (src/render/taa-frame.ts): for each pixel of the render rectangle the
// single-sample scene depth gives its point, which last frame's unjittered view-projection puts where the pixel was;
// the velocity target holds current minus previous in pixels of the scene target, y down (taa-math.ts), and
// TAA_INVALID_VELOCITY where no previous position exists. The background (depth 0, reverse-Z) is left to the resolve,
// which reprojects it through the same matrix. Moving instances overwrite their pixels afterwards.
//
// And the copy of the resolved colour back into the scene colour, in the scene's format, which depth of field, bloom
// and the output pass read. Into rg11b10ufloat the copy rounds each channel to the nearest value the format holds
// (6 mantissa bits for red and green, 5 for blue) before the store, whatever rounding the GPU's conversion does: a
// history converging on a flat colour from below stops a fraction of a step short of it, which a conversion toward
// zero turned into one whole step (up to 3 of 255 in blue) for as long as it took the history to cross the step.

import fullscreen from './fullscreen.wgsl.ts';
import { TAA_INVALID_VELOCITY } from '../src/render/taa-math.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

export default /* wgsl */ `
${fullscreen}

struct VelocityParams {
  // Render rectangle (width, height), this frame's jitter in NDC (x, y).
  rect: vec4f,
  // This frame's unjittered inverse view-projection, then last frame's unjittered view-projection.
  invViewProj: mat4x4f,
  prevViewProj: mat4x4f,
}
@group(0) @binding(0) var<uniform> vel: VelocityParams;
@group(0) @binding(1) var depthTex: texture_depth_2d;

@fragment
fn fs_camera_velocity(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let d = textureLoad(depthTex, p, 0);
  if (d <= 0.0) { return vec4f(0.0); }
  // The pixel's centre in NDC, the jitter it was drawn with taken out.
  let size = vel.rect.xy;
  let ndc = vec2f((f32(p.x) + 0.5) / size.x * 2.0 - 1.0, 1.0 - (f32(p.y) + 0.5) / size.y * 2.0) - vel.rect.zw;
  let world = vel.invViewProj * vec4f(ndc, d, 1.0);
  let prev = vel.prevViewProj * vec4f(world.xyz / world.w, 1.0);
  if (prev.w <= 0.0) { return vec4f(${float(TAA_INVALID_VELOCITY)}, 0.0, 0.0, 0.0); }
  let q = prev.xy / prev.w;
  let was = vec2f((q.x * 0.5 + 0.5) * size.x, (0.5 - q.y * 0.5) * size.y);
  return vec4f(vec2f(f32(p.x) + 0.5, f32(p.y) + 0.5) - was - vec2f(vel.rect.z * 0.5 * size.x, -vel.rect.w * 0.5 * size.y), 0.0, 0.0);
}

@group(0) @binding(2) var resolvedTex: texture_2d<f32>;

@fragment
fn fs_copy(v: FullscreenOut) -> @location(0) vec4f {
  return textureLoad(resolvedTex, vec2i(v.position.xy), 0);
}

/** x ≥ 0 with its f32 mantissa rounded to nearest (ties away from zero), its low drop bits cleared. */
fn roundMantissa(x: f32, drop: u32) -> f32 {
  let b = bitcast<u32>(max(x, 0.0));
  return bitcast<f32>((b + (1u << (drop - 1u))) & ~((1u << drop) - 1u));
}

@fragment
fn fs_copy_rg11b10(v: FullscreenOut) -> @location(0) vec4f {
  let c = textureLoad(resolvedTex, vec2i(v.position.xy), 0);
  return vec4f(roundMantissa(c.r, 17u), roundMantissa(c.g, 17u), roundMantissa(c.b, 18u), c.a);
}
` as string;
