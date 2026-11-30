// Shadow depth passes. Two modules:
//
// shadowDepthWgsl — casters into an atlas tile: vs_depth_static and
// vs_depth_skinned share the forward vertex fetch (groups 1 and 2 unchanged)
// and project with the view's matrix from group 0; opaque pipelines are
// vertex-only, mask pipelines add fs_depth_mask (alpha test, no output).
//
// shadowTileWgsl — vs_tile, one triangle at depth 0 under a viewport and
// scissor: clears a single tile of a page (reverse-Z far) without clearing
// the page.

import { MATERIAL_DRAW_WGSL, VERTEX_FETCH_WGSL } from './common.wgsl.ts';

export const shadowDepthWgsl = /* wgsl */ `
${MATERIAL_DRAW_WGSL}

struct ShadowView {
  viewProj: mat4x4f,
}
@group(0) @binding(0) var<uniform> shadowView: ShadowView;

${VERTEX_FETCH_WGSL}

struct DepthOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) material: u32,
  @location(2) @interpolate(flat) alpha: f32,
}

fn depthVertex(f: Fetched, local: vec3f, uv: vec4f) -> DepthOut {
  let world = f.ps.xyz + quatRotate(f.q, local * f.ps.w);
  var o: DepthOut;
  o.clip = shadowView.viewProj * vec4f(world, 1.0);
  o.uv = uv.xy * f.inst.uv0.xy + f.inst.uv0.zw;
  o.material = f.inst.material;
  o.alpha = f.inst.tint.a;
  return o;
}

@vertex
fn vs_depth_static(v: StaticIn, @builtin(instance_index) ii: u32) -> DepthOut {
  let f = fetchInstance(ii);
  return depthVertex(f, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, v.uv);
}

@vertex
fn vs_depth_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32) -> DepthOut {
  let f = fetchInstance(ii);
  let s = skinRows(f, v.joints, v.weights);
  let bind = vec4f(f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, 1.0);
  return depthVertex(f, vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), v.uv);
}

// Same coverage rule as fs_mask in the forward shader.
@fragment
fn fs_depth_mask(in: DepthOut) {
  let m = materials[in.material];
  let a = textureSample(baseColorTex, materialSampler, in.uv).a * m.baseColor.a * in.alpha;
  if (a < m.emissive.w) { discard; }
}
`;

export const shadowTileWgsl = /* wgsl */ `
@vertex
fn vs_tile(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}
`;
