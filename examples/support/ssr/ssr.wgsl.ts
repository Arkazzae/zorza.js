// Screen-space reflections (examples/support/ssr/ssr.ts), two fullscreen passes: the trace at the trace resolution, then the
// composite at full resolution into a copy of the scene colour. Step for step the CPU twin in examples/support/ssr/ssr-math.ts
// (ssrTrace, ssrComposite), which says what each step is for; the constants are generated from it.

import fullscreen from '../../../shaders/fullscreen.wgsl.ts';
import { SSR_EDGE_FADE, SSR_MAX_ROUGHNESS, SSR_PARAMS, SSR_REFINE } from './ssr-math.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

export default /* wgsl */ `
${fullscreen}

${SSR_PARAMS.wgsl}
@group(0) @binding(0) var<uniform> ssr: SsrParams;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var surfaceTex: texture_2d<f32>;
@group(0) @binding(3) var opaqueTex: texture_2d<f32>;
@group(0) @binding(4) var linearSampler: sampler;
@group(0) @binding(5) var sceneTex: texture_2d<f32>;
@group(0) @binding(6) var envTex: texture_2d<f32>;
@group(0) @binding(7) var traceTex: texture_2d<f32>;

const MAX_ROUGHNESS: f32 = ${float(SSR_MAX_ROUGHNESS)};
const REFINE: i32 = ${SSR_REFINE};
const EDGE: f32 = ${float(SSR_EDGE_FADE)};

fn decodeOctahedral(e: vec2f) -> vec3f {
  let u = e.x * 2.0 - 1.0;
  let v = e.y * 2.0 - 1.0;
  let z = 1.0 - abs(u) - abs(v);
  let t = max(-z, 0.0);
  let x = u + select(t, -t, u >= 0.0);
  let y = v + select(t, -t, v >= 0.0);
  return normalize(vec3f(x, y, z));
}

fn viewPosition(uv: vec2f, d: f32) -> vec3f {
  let p = ssr.invProj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  return p.xyz / p.w;
}

// uv of a view-space point, or a negative x when it is behind the camera.
fn projectView(q: vec3f) -> vec2f {
  let c = ssr.proj * vec4f(q, 1.0);
  if (c.w <= 0.0) {
    return vec2f(-1.0, -1.0);
  }
  return vec2f(c.x / c.w * 0.5 + 0.5, 0.5 - c.y / c.w * 0.5);
}

fn depthAt(uv: vec2f) -> f32 {
  let hi = vec2i(ssr.rect.xy) - 1;
  return textureLoad(depthTex, clamp(vec2i(floor(uv * ssr.rect.xy)), vec2i(0), hi), 0);
}

// At ray length t: -1 when the point leaves the screen or passes the camera; 1 behind the surface there within
// thickness and out of the start pixel; 0 otherwise.
fn probe(p: vec3f, r: vec3f, t: f32, start: vec2i) -> i32 {
  let q = p + r * t;
  let uv = projectView(q);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return -1;
  }
  if (all(vec2i(floor(uv * ssr.rect.xy)) == start)) {
    return 0;
  }
  let d = depthAt(uv);
  if (d <= 0.0) {
    return 0;
  }
  let behind = viewPosition(uv, d).z - q.z;
  return select(0, 1, behind > 0.0 && behind < ssr.trace.z * -q.z);
}

@fragment
fn fs_ssr_trace(v: FullscreenOut) -> @location(0) vec4f {
  // The full-resolution pixel this trace pixel reads, in integers (at half resolution the bottom-right of its 2 × 2
  // block, whose centre is a corner), and the ray's start at that pixel's centre.
  let k = i32(round(1.0 / ssr.trace.w));
  let start = min(vec2i(v.position.xy) * k + k / 2, vec2i(ssr.rect.xy) - 1);
  let uv = (vec2f(start) + 0.5) / ssr.rect.xy;
  let d = textureLoad(depthTex, start, 0);
  let surface = textureLoad(surfaceTex, start, 0);
  let rough = surface.z;
  if (d <= 0.0 || surface.w <= 0.0 || rough >= MAX_ROUGHNESS) {
    return vec4f(0.0);
  }
  let p = viewPosition(uv, d);
  let n = decodeOctahedral(surface.xy);
  let persp = ssr.proj[2][3] != 0.0;
  let view = select(vec3f(0.0, 0.0, -1.0), normalize(p), persp);
  let r = reflect(view, n);
  let steps = i32(ssr.trace.x);
  let maxDistance = ssr.trace.y;
  var prev = 0.0;
  var hitT = -1.0;
  for (var s = 1; s <= steps; s++) {
    let t = maxDistance * f32(s) / f32(steps);
    let k = probe(p, r, t, start);
    if (k < 0) {
      break;
    }
    if (k > 0) {
      var lo = prev;
      var hi = t;
      for (var j = 0; j < REFINE; j++) {
        let mid = 0.5 * (lo + hi);
        if (probe(p, r, mid, start) > 0) {
          hi = mid;
        } else {
          lo = mid;
        }
      }
      hitT = hi;
      break;
    }
    prev = t;
  }
  if (hitT < 0.0) {
    return vec4f(0.0);
  }
  let huv = projectView(p + r * hitT);
  if (huv.x < 0.0) {
    return vec4f(0.0);
  }
  let edge = min(min(smoothstep(0.0, EDGE, huv.x), smoothstep(0.0, EDGE, 1.0 - huv.x)), min(smoothstep(0.0, EDGE, huv.y), smoothstep(0.0, EDGE, 1.0 - huv.y)));
  let conf = edge * (1.0 - smoothstep(0.5 * MAX_ROUGHNESS, MAX_ROUGHNESS, rough)) * (1.0 - smoothstep(0.5, 1.0, hitT / maxDistance))
    * (1.0 - smoothstep(0.0, 0.5, r.z));
  // Clamped to the render rectangle's texel centres, as the twin's image ends there.
  let c = textureSampleLevel(opaqueTex, linearSampler, clamp(huv * ssr.rect.xy, vec2f(0.5), ssr.rect.xy - 0.5) / ssr.rect.zw, 0.0);
  return vec4f(c.rgb * conf, conf);
}

@fragment
fn fs_ssr_composite(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let color = textureLoad(sceneTex, p, 0);
  let surface = textureLoad(surfaceTex, p, 0);
  // Only a pixel that takes a reflection itself: a matte pixel beside a polished one keeps its own lighting.
  if (textureLoad(depthTex, p, 0) <= 0.0 || surface.w <= 0.0 || surface.z >= MAX_ROUGHNESS) {
    return color;
  }
  let env = textureLoad(envTex, p, 0).rgb;
  // The trace holds colour × confidence, so its bilinear upsample keeps a reflection's edges. The scene colour is
  // premultiplied by its coverage (a transparent canvas); what is added is scaled by it too.
  let r = textureSampleLevel(traceTex, linearSampler, clamp(v.position.xy * ssr.trace.w, vec2f(0.5), ssr.traceSize.zw - 0.5) / ssr.traceSize.xy, 0.0);
  return vec4f(max(color.rgb + color.a * (surface.w * r.rgb - r.a * env), vec3f(0.0)), color.a);
}
` as string;
