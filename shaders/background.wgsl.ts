// The background pass (src/render/background.ts): one full-screen triangle drawn in the main pass after the solids, at
// far depth (0 under reverse-Z), with a greater-equal test and no depth write, so it shades only the pixels nothing
// covered. The direction of a pixel lies between two points unprojected on its ray, at depths 0 and 1, which holds for a
// perspective camera with an infinite far plane, an off-axis one and an orthographic one (all rays parallel there).

import { FRAME_GROUP, bindingsWgsl } from '../src/render/bindings.ts';
import { FRAME_WGSL } from '../src/render/material-layout.ts';

/** Where a hook's parameter lies in the block (hook-core.ts HookParam). */
interface ParamSlot { readonly name: string; readonly type: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'; readonly width: number; readonly offset: number }

const HEAD = /* wgsl */ `
${FRAME_WGSL}
struct BackgroundUniform {
  // intensity, cos yaw, sin yaw, mode (0 image, 1 panorama, 2 cube)
  a: vec4f,
  // image aspect, fit (0 cover, 1 contain, 2 stretch), unused (WebGL 2: range compression), 0
  b: vec4f,
  p: array<vec4f, 4>,
}
${bindingsWgsl(0, FRAME_GROUP.filter(b => b.binding === 0))}
@group(0) @binding(1) var<uniform> bg: BackgroundUniform;

struct BgOut {
  @builtin(position) position: vec4f,
  @location(0) ndc: vec2f,
}

@vertex
fn vs_background(@builtin(vertex_index) i: u32) -> BgOut {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  return BgOut(vec4f(ndc, 0.0, 1.0), ndc);
}

// The unit world direction of the ray through \`ndc\`, turned by the background's yaw.
fn worldDir(ndc: vec2f) -> vec3f {
  // With F the point at depth 0 and C column 2, the point at depth 1 is F + C, and their difference times both w is
  // F.xyz·C.w − C.xyz·F.w. Subtracting the points themselves would cancel the camera's position in f32.
  let far = frame.invViewProj * vec4f(ndc, 0.0, 1.0);
  let depth = frame.invViewProj[2];
  let d = normalize(far.xyz * depth.w - depth.xyz * far.w);
  return vec3f(bg.a.y * d.x - bg.a.z * d.z, d.y, bg.a.z * d.x + bg.a.y * d.z);
}
`;

/** The image, panorama and cube background: one pipeline for the three, so replacing one by another compiles nothing. */
export const BACKGROUND_TEXTURE_WGSL: string = /* wgsl */ `${HEAD}
@group(0) @binding(2) var imageTex: texture_2d<f32>;
@group(0) @binding(3) var cubeTex: texture_cube<f32>;
@group(0) @binding(4) var repeatSampler: sampler;
@group(0) @binding(5) var clampSampler: sampler;

@fragment
fn fs_background(v: BgOut) -> @location(0) vec4f {
  var color = vec3f(0.0);
  if (bg.a.w < 0.5) {
    let uv = v.position.xy * frame.viewport.zw;
    let view = frame.output.x * frame.output.w;
    let ratio = view / bg.b.x;
    var s = vec2f(1.0);
    if (bg.b.y < 0.5) {
      s = select(vec2f(ratio, 1.0), vec2f(1.0, 1.0 / ratio), ratio > 1.0);
    } else if (bg.b.y < 1.5) {
      s = select(vec2f(1.0, 1.0 / ratio), vec2f(ratio, 1.0), ratio > 1.0);
    }
    let at = (uv - 0.5) * s + 0.5;
    // Bars keep the clear colour.
    if (any(at < vec2f(0.0)) || any(at > vec2f(1.0))) { discard; }
    color = textureSampleLevel(imageTex, clampSampler, at, 0.0).rgb;
  } else {
    let d = worldDir(v.ndc);
    if (bg.a.w < 1.5) {
      let uv = vec2f(atan2(d.z, d.x) * 0.15915494309189535 + 0.5, acos(clamp(d.y, -1.0, 1.0)) * 0.3183098861837907);
      color = textureSampleLevel(imageTex, repeatSampler, uv, 0.0).rgb;
    } else {
      color = textureSampleLevel(cubeTex, clampSampler, d, 0.0).rgb;
    }
  }
  return vec4f(color * bg.a.x, 1.0);
}
`;

/** A hook's module: the hook's code first (its line numbers are its own), then the engine's part. */
export function backgroundHookWgsl(code: string, structs: string, params: readonly ParamSlot[]): string {
  const values = params.map((q) => `bg.p[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`);
  return `${code}
${structs}${HEAD}
@fragment
fn fs_background(v: BgOut) -> @location(0) vec4f {
  let c = BackgroundHookIn(worldDir(v.ndc), v.position.xy * frame.viewport.zw, frame.time.x${params.length > 0 ? `, BackgroundHookParams(${values.join(', ')})` : ''});
  // Radiance is never negative: rg11b10ufloat holds none, and tone mapping would grade it wrongly.
  return vec4f(max(background(c), vec3f(0.0)) * bg.a.x, 1.0);
}
`;
}
