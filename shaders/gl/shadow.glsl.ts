// Shadow depth programs of the WebGL 2 renderer: the GLSL ES 3.00 text of shaders/shadow.wgsl.ts's depth module.
// The vertex stage is the forward one's fetch (FETCH_GLSL: the instance's record, transform, joints and per-axis
// ratios) projected with the view's matrix instead of the camera's, as vs_depth_static, vs_depth_skinned and their
// stretch twins (shaders/stretch.wgsl.ts) do. Opaque casters write depth only (an empty fragment stage); masked ones
// alpha-test as fs_depth_mask does. Blended surfaces cast no shadow. One program per key (src/render/gl/programs.ts
// depthKey): skinned × per-axis scale × mask.
//
// Clip y is negated after glClip. A tile is drawn under the same viewport numbers WebGPU uses; GL counts window rows
// bottom-up and WebGPU top-down, both from the texture's first row, so the negation puts every caster in the texels
// WebGPU puts it in, and the forward programs sample with WebGPU's matrices unchanged (shadow-sample.glsl.ts). It also
// mirrors the winding, which no depth program culls.

import { MaterialStruct } from '../../src/render/material-layout.ts';
import { glslStruct, glslTableReader } from '../../src/render/gl/struct-glsl.ts';
import { CLIP_GLSL, GLSL_HEADER, TABLE_GLSL, VECTOR_GLSL } from './common.glsl.ts';
import { FETCH_DECLARATIONS_GLSL, FETCH_GLSL } from './forward.glsl.ts';
import { MORPH_DECLARATIONS_GLSL, MORPH_POSITION_GLSL } from './morph.glsl.ts';

/** Where src/render/gl/hooks.ts composes a casting vertex hook: before the entry, and after skinning. */
export const GL_DEPTH_MAIN_ANCHOR: string = '\nvoid main() {\n  Fetched f = fetchInstance(firstInstance + uint(gl_InstanceID));';
export const GL_DEPTH_HOOK_ANCHOR: string = '#ifdef STRETCH\n';

/** What a depth program is specialised for. */
export interface ShadowDepthGlslOptions {
  readonly skinned: boolean;
  /** Per-axis instance scale (FEATURE_STRETCH). */
  readonly stretch: boolean;
  /** Alpha-masked material (ALPHA_MASK): the alpha test of fs_depth_mask. */
  readonly mask: boolean;
  /** Morph targets (FEATURE_MORPH): shadow.wgsl.ts vs_depth_*_morph. */
  readonly morph: boolean;
}

function defines(o: ShadowDepthGlslOptions): string {
  const d: string[] = [];
  if (o.skinned) d.push('#define SKINNED');
  if (o.stretch) d.push('#define STRETCH');
  if (o.mask) d.push('#define MASK');
  if (o.morph) d.push('#define MORPH');
  return d.join('\n');
}

/** The vertex stage; `attributes` as for forwardVertexGlsl. */
export function shadowDepthVertexGlsl(o: ShadowDepthGlslOptions, attributes: string): string {
  return `${GLSL_HEADER}${defines(o)}
${FETCH_DECLARATIONS_GLSL}
// shadow.wgsl.ts ShadowView: the view's matrix, world to WebGPU clip space of its tile.
uniform mat4 shadowViewProj;
${attributes}
${VECTOR_GLSL}
${CLIP_GLSL}
#ifdef MASK
out vec2 v_uv;
flat out uint v_material;
flat out float v_alpha;
#endif
${FETCH_GLSL}
#ifdef MORPH
${MORPH_DECLARATIONS_GLSL}
${MORPH_POSITION_GLSL}
#endif
void main() {
  Fetched f = fetchInstance(firstInstance + uint(gl_InstanceID));
  vec3 local = f.inst.posOffset.xyz + a_position.xyz * f.inst.posScale.xyz;
#ifdef MORPH
  // shadow.wgsl.ts vs_depth_static_morph and vs_depth_skinned_morph: before skinning.
  local = morphPosition(f, morphVertexIndex(), local);
#endif
#ifdef SKINNED
  vec4 r0, r1, r2;
  skinRows(f, a_joints, a_weights, r0, r1, r2);
  vec4 bind = vec4(local, 1.0);
  local = vec3(dot(r0, bind), dot(r1, bind), dot(r2, bind));
#endif
#ifdef STRETCH
  // stretch.wgsl.ts stretchRatios.
  uint sv = max(uint(f.inst.posOffset.w), 1u);
  local = local * texelFetch(transforms, tableCoord(stretchBase + f.inst.transform * sv + sv - 1u), 0).xyz;
#endif
  // shadow.wgsl.ts depthVertex.
  vec3 world = f.ps.xyz + quatRotate(f.q, local * f.ps.w);
  vec4 c = glClip(shadowViewProj * vec4(world, 1.0));
  gl_Position = vec4(c.x, -c.y, c.z, c.w);
#ifdef MASK
  v_uv = a_uv.xy * f.inst.uv0.xy + f.inst.uv0.zw;
  v_material = f.inst.material;
  v_alpha = f.inst.tint.a;
#endif
}
`;
}

/** The fragment stage: nothing for opaque casters, fs_depth_mask's coverage test for masked ones. */
export function shadowDepthFragmentGlsl(o: ShadowDepthGlslOptions): string {
  return `${GLSL_HEADER}${defines(o)}
#ifdef MASK
${glslStruct(MaterialStruct)}
uniform highp sampler2D materials;
uniform sampler2D baseColorTex;
${TABLE_GLSL}
${glslTableReader(MaterialStruct, 'readMaterial', 'materials', 'float')}
in vec2 v_uv;
flat in uint v_material;
flat in float v_alpha;
#endif
void main() {
#ifdef MASK
  // Same coverage rule as the forward mask.
  MaterialParams m = readMaterial(v_material);
  float a = texture(baseColorTex, v_uv).a * m.baseColor.a * v_alpha;
  if (a < m.emissive.w) { discard; }
#endif
}
`;
}
