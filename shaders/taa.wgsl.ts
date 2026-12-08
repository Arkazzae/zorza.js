// Temporal antialiasing resolve (src/render/taa.ts), one fullscreen pass over the render rectangle: the current
// jittered scene colour and last frame's resolved history give this frame's resolved colour, which is also next
// frame's history. Step for step the CPU twin in src/render/taa-math.ts (taaResolve), which says what each step is
// for; the constants are generated from it.

import fullscreen from './fullscreen.wgsl.ts';
import { TAA_GAMMA, TAA_INVALID_VELOCITY, TAA_PARAMS } from '../src/render/taa-math.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

export default /* wgsl */ `
${fullscreen}

${TAA_PARAMS.wgsl}
@group(0) @binding(0) var<uniform> taa: TaaParams;
@group(0) @binding(1) var currentTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var velocityTex: texture_2d<f32>;
@group(0) @binding(4) var historyTex: texture_2d<f32>;
@group(0) @binding(5) var linearSampler: sampler;

const GAMMA: f32 = ${float(TAA_GAMMA)};
const INVALID: f32 = ${float(TAA_INVALID_VELOCITY)};

fn toYCoCg(c: vec3f) -> vec3f {
  return vec3f(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b);
}

fn fromYCoCg(y: vec3f) -> vec3f {
  return vec3f(y.x + y.y - y.z, y.x + y.z, y.x - y.y - y.z);
}

fn luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

@fragment
fn fs_taa(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let hi = vec2i(taa.rect.xy) - 1;
  let c = textureLoad(currentTex, p, 0);
  if (taa.prev.w > 0.5) {
    return c;
  }
  // 1–2: neighbourhood moments in YCoCg, alpha range, the nearest neighbour's velocity (reverse-Z: largest depth).
  var m1 = vec3f(0.0);
  var m2 = vec3f(0.0);
  var amin = 3.0e38;
  var amax = -3.0e38;
  var nearest = -1.0;
  var vel = vec2f(0.0);
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = clamp(p + vec2i(dx, dy), vec2i(0), hi);
      let s = textureLoad(currentTex, q, 0);
      let y = toYCoCg(s.rgb);
      m1 += y;
      m2 += y * y;
      amin = min(amin, s.a);
      amax = max(amax, s.a);
      let d = textureLoad(depthTex, q, 0);
      if (d > nearest) {
        nearest = d;
        vel = textureLoad(velocityTex, q, 0).xy;
      }
    }
  }
  if (nearest <= 0.0) {
    // Background: the point at infinity this pixel shows, through the camera's own motion.
    let ndc = vec2f(v.position.x / taa.rect.x * 2.0 - 1.0, 1.0 - v.position.y / taa.rect.y * 2.0);
    let clip = taa.reproject * vec4f(ndc, 0.0, 1.0);
    if (clip.w <= 0.0) {
      vel = vec2f(INVALID, 0.0);
    } else {
      let prevPixel = vec2f((clip.x / clip.w * 0.5 + 0.5) * taa.rect.x, (0.5 - clip.y / clip.w * 0.5) * taa.rect.y);
      vel = v.position.xy - prevPixel;
    }
  }
  // 3: where the pixel was, and whether history holds it.
  let prev = v.position.xy - vel;
  if (vel.x >= INVALID || prev.x < 0.0 || prev.y < 0.0 || prev.x > taa.prev.x || prev.y > taa.prev.y) {
    return c;
  }
  let lo = vec2f(0.5) / taa.rect.zw;
  let uvHi = (taa.prev.xy - 0.5) / taa.rect.zw;
  let h = textureSampleLevel(historyTex, linearSampler, clamp(prev / taa.rect.zw, lo, uvHi), 0.0);
  // 4: clip toward the pixel's own colour, into mean ± GAMMA · deviation widened to hold it (taa-math.ts step 4).
  let mean = m1 / 9.0;
  let dev = sqrt(max(m2 / 9.0 - mean * mean, vec3f(0.0)));
  let cy = toYCoCg(c.rgb);
  let boxLo = min(mean - GAMMA * dev, cy) - 1.0e-6;
  let boxHi = max(mean + GAMMA * dev, cy) + 1.0e-6;
  let hy = toYCoCg(h.rgb);
  let d = hy - cy;
  var t = 1.0;
  for (var k = 0; k < 3; k++) {
    if (d[k] > 0.0 && hy[k] > boxHi[k]) {
      t = min(t, (boxHi[k] - cy[k]) / d[k]);
    } else if (d[k] < 0.0 && hy[k] < boxLo[k]) {
      t = min(t, (boxLo[k] - cy[k]) / d[k]);
    }
  }
  let hc = fromYCoCg(cy + d * t);
  let ha = clamp(h.a, amin, amax);
  // 5: blend, each side weighted by 1 / (1 + luma).
  let alpha = taa.prev.z;
  let wc = alpha / (1.0 + luma(c.rgb));
  let wh = (1.0 - alpha) / (1.0 + luma(hc));
  return vec4f(c.rgb * wc + hc * wh, c.a * wc + ha * wh) / (wc + wh);
}
` as string;
