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
//
// shadowDepthMorphWgsl — the depth module plus entry points for casters with
// morph targets, created only by a scene that has such a mesh.
//
// shadowDepthStretchWgsl, shadowDepthMorphStretchWgsl — the depth and morph
// depth modules plus entry points for stretched casters (shaders/stretch.wgsl.ts),
// created only by a scene that has stretched instances.

import { ShadowViewStruct } from '../src/render/lighting-layout.ts';
import { MATERIAL_DRAW_WGSL, VERTEX_FETCH_WGSL } from './common.wgsl.ts';
import { MORPH_DECLARATIONS_WGSL, MORPH_POSITION_WGSL } from './morph.wgsl.ts';
import { depthStretchPiece } from './stretch.wgsl.ts';

export const shadowDepthWgsl: string = /* wgsl */ `
${MATERIAL_DRAW_WGSL}

${ShadowViewStruct.wgsl}@group(0) @binding(0) var<uniform> shadowView: ShadowView;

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

// Casters with morph targets (shaders/morph.wgsl.ts): the depth module plus two vertex entry points that move
// the bind-space position by the instance's active targets, before skinning. Only a scene with such a mesh
// creates this module (shadow.depth.morph); fs_depth_mask serves it unchanged.
const SHADOW_MORPH_PIECE = /* wgsl */ `
${MORPH_DECLARATIONS_WGSL}
${MORPH_POSITION_WGSL}
@vertex
fn vs_depth_static_morph(v: StaticIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> DepthOut {
  let f = fetchInstance(ii);
  return depthVertex(f, morphPosition(f, vi, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz), v.uv);
}

@vertex
fn vs_depth_skinned_morph(v: SkinnedIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> DepthOut {
  let f = fetchInstance(ii);
  let s = skinRows(f, v.joints, v.weights);
  let bind = vec4f(morphPosition(f, vi, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz), 1.0);
  return depthVertex(f, vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), v.uv);
}
`;

/** The piece the morph depth module adds, for the test that it is the depth text with this appended. */
export const SHADOW_MORPH_PIECE_TEXT: string = SHADOW_MORPH_PIECE;

/** The depth module plus the morph target entry points (vs_depth_static_morph, vs_depth_skinned_morph). */
export const shadowDepthMorphWgsl: string = shadowDepthWgsl + SHADOW_MORPH_PIECE;

/** The depth module plus the stretched caster entry points (vs_depth_static_stretch, vs_depth_skinned_stretch). */
export const shadowDepthStretchWgsl: string = shadowDepthWgsl + depthStretchPiece(false);

/** The morph depth module plus the stretched caster entry points, morph ones included. */
export const shadowDepthMorphStretchWgsl: string = shadowDepthMorphWgsl + depthStretchPiece(true);

export const shadowTileWgsl: string = /* wgsl */ `
@vertex
fn vs_tile(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}
`;
