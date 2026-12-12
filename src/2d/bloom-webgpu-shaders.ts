import downsample13 from '../../shaders/downsample13.wgsl.ts';
import fullscreen from '../../shaders/fullscreen.wgsl.ts';
import upsample9 from '../../shaders/upsample9.wgsl.ts';

export const BLOOM_FILTERS_2D_WGSL: string = /* wgsl */ `
${fullscreen}
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;
${downsample13}
${upsample9}

// The chain sees the whole linear scene, so only light above display white may feed it: a peak channel at or below
// 1.0 passes nothing, a quadratic knee eases the excess in over [1, 2], and above that the excess past 1.5 passes.
// Scaling all channels by one factor keeps the hue.
fn overWhite(c: vec3f) -> vec3f {
  let peak = max(c.r, max(c.g, c.b));
  let knee = clamp(peak - 1.0, 0.0, 1.0);
  return c * (max(knee * knee * 0.5, peak - 1.5) / max(peak, 1e-4));
}

// Each destination cell covers a disjoint source rectangle. Threshold each source texel before
// averaging so a sub-mip emitter survives, including texels on the edge of an odd-sized target.
@fragment
fn first(v: FullscreenOut) -> @location(0) vec4f {
  let srcSize = textureDimensions(src);
  let dstSize = vec2u(round(v.position.xy / v.uv));
  let pixel = vec2u(v.position.xy);
  let begin = pixel * srcSize / dstSize;
  let end = (pixel + vec2u(1)) * srcSize / dstSize;
  var sum = vec3f(0.0);
  for (var y = begin.y; y < end.y; y++) {
    for (var x = begin.x; x < end.x; x++) {
      let c = textureLoad(src, vec2u(x, y), 0).rgb;
      let safe = select(vec3f(0.0), min(c, vec3f(65000.0)), (c == c) & (c >= vec3f(0.0)));
      sum += overWhite(safe);
    }
  }
  let extent = end - begin;
  return vec4f(sum / f32(extent.x * extent.y), 1.0);
}

@fragment
fn down(v: FullscreenOut) -> @location(0) vec4f {
  return vec4f(down13(v.uv, 1.0 / vec2f(textureDimensions(src)), vec2f(1.0), false), 1.0);
}

@fragment
fn up(v: FullscreenOut) -> @location(0) vec4f {
  return vec4f(up9(v.uv, 1.0 / vec2f(textureDimensions(src))), 1.0);
}
`;

export const BLOOM_PRESENT_2D_WGSL: string = /* wgsl */ `
${fullscreen}
struct Glow {
  strength: f32,
}
@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var bloom: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var<uniform> glow: Glow;

@fragment
fn present(v: FullscreenOut) -> @location(0) vec4f {
  let coord = vec2i(v.position.xy);
  let base = textureLoad(scene, coord, 0);
  let blurred = textureSampleLevel(bloom, linearSampler, v.uv, 0.0).rgb;
  return vec4f(base.rgb + blurred * glow.strength, 1.0);
}
`;
