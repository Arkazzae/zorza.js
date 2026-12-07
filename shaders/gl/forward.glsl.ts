// Forward programs of the WebGL 2 renderer (src/render/gl): the GLSL ES 3.00 text of shaders/forward.wgsl.ts for
// the materials that renderer draws so far, unlit ones (KHR_materials_unlit: base colour × texture × vertex
// colour × tint), on static and skinned meshes, with per-axis instance scale and mirrors (shaders/stretch.wgsl.ts),
// opaque, alpha-masked and blended. Each function below names the WGSL function whose arithmetic it repeats.
//
// Per-draw data comes as on WebGPU from the instance records, read from tables (src/render/gl/tables.ts): the
// draw's first instance is a uniform (WebGL 2 has no first-instance draw), gl_InstanceID counts from it through
// the draw order to the record and its transform slot. One program per key (forwardKey): a WGSL pipeline's
// overridable constants are #defines here.

import { InstanceStruct } from '../../src/render/instance-layout.ts';
import { MaterialStruct } from '../../src/render/material-layout.ts';
import { glslStruct, glslTableReader } from '../../src/render/struct-layout.ts';
import { CLIP_GLSL, FRAME_GLSL, GLSL_HEADER, TABLE_GLSL, VECTOR_GLSL } from './common.glsl.ts';

/** What a forward program is specialised for (src/render/gl/programs.ts forwardKey). */
export interface ForwardGlslOptions {
  readonly skinned: boolean;
  /** Per-axis instance scale: the stretch twin rows (FEATURE_STRETCH). */
  readonly stretch: boolean;
  /** ALPHA_OPAQUE, ALPHA_MASK or ALPHA_BLEND (materials.ts): 0, 1, 2. */
  readonly alpha: number;
  /** The material samples a base colour texture (TEX_BASE). */
  readonly mapBase: boolean;
  /** Vertex colours in uv.zw (FEATURE_COLORS). */
  readonly vertexColor: boolean;
}

/** Texture units of the forward programs. */
export const UNIT_INSTANCES = 0;
export const UNIT_TRANSFORMS = 1;
export const UNIT_ORDER = 2;
export const UNIT_JOINTS = 3;
export const UNIT_MATERIALS = 4;
export const UNIT_BASE = 5;

function defines(o: ForwardGlslOptions): string {
  const d: string[] = [];
  if (o.skinned) d.push('#define SKINNED');
  if (o.stretch) d.push('#define STRETCH');
  if (o.mapBase) d.push('#define MAP_BASE');
  if (o.vertexColor) d.push('#define VERTEX_COLOR');
  d.push(`#define ALPHA ${o.alpha}`);
  return d.join('\n');
}

const VARYINGS = (q: 'in' | 'out'): string => `
${q} vec3 v_world;
${q} vec3 v_normal;
${q} vec4 v_tangent;
${q} vec4 v_uv;             // xy uv0, zw lightmap uv
${q} vec4 v_tint;
flat ${q} uvec4 v_ids;      // x material slot, y flags, z light mask
`;

/**
 * The vertex stage. `attributes` declares the vertex inputs (src/render/gl/vertex.ts, from the vertex layout
 * tables): a_position, a_normalTangent, a_uv and, skinned, a_joints and a_weights.
 */
export function forwardVertexGlsl(o: ForwardGlslOptions, attributes: string): string {
  return `${GLSL_HEADER}${defines(o)}
${FRAME_GLSL}
${glslStruct(InstanceStruct)}
uniform highp usampler2D instances;
uniform highp sampler2D transforms;
uniform highp usampler2D drawOrder;
uniform highp sampler2D joints;
// The draw's first instance: the WebGPU draw's firstInstance.
uniform uint firstInstance;
// Texel of slot 0's ratios in a set with a stretch region: 2·N for N slots (arrayLength / 3 · 2 in stretch.wgsl.ts).
uniform uint stretchBase;
${TABLE_GLSL}
${glslTableReader(InstanceStruct, 'readInstance', 'instances')}
${attributes}
${VECTOR_GLSL}
${CLIP_GLSL}
${VARYINGS('out')}
struct Fetched {
  Instance inst;
  vec4 ps;   // position xyz, uniform scale w
  vec4 q;    // rotation quaternion xyzw
};

// common.wgsl.ts fetchInstance: instance index → draw order → record → transform slot.
Fetched fetchInstance(uint ii) {
  Fetched f;
  f.inst = readInstance(texelFetch(drawOrder, tableCoord(ii), 0).x);
  uint t = f.inst.transform * 2u;
  f.ps = texelFetch(transforms, tableCoord(t), 0);
  f.q = texelFetch(transforms, tableCoord(t + 1u), 0);
  return f;
}

#ifdef SKINNED
vec4 jointRow(uint j, uint r) {
  return texelFetch(joints, tableCoord(j * 3u + r), 0);
}

// common.wgsl.ts skinRows: rows of the linear blend of the four 3×4 joint matrices.
void skinRows(Fetched f, uvec4 jointIds, vec4 w, out vec4 r0, out vec4 r1, out vec4 r2) {
  uvec4 j = uvec4(f.inst.jointOffset) + jointIds;
  r0 = jointRow(j.x, 0u) * w.x + jointRow(j.y, 0u) * w.y + jointRow(j.z, 0u) * w.z + jointRow(j.w, 0u) * w.w;
  r1 = jointRow(j.x, 1u) * w.x + jointRow(j.y, 1u) * w.y + jointRow(j.z, 1u) * w.z + jointRow(j.w, 1u) * w.w;
  r2 = jointRow(j.x, 2u) * w.x + jointRow(j.y, 2u) * w.y + jointRow(j.z, 2u) * w.z + jointRow(j.w, 2u) * w.w;
}
#endif

void main() {
  Fetched f = fetchInstance(firstInstance + uint(gl_InstanceID));
  vec3 local = f.inst.posOffset.xyz + a_position.xyz * f.inst.posScale.xyz;
  vec3 n = octDecode(a_normalTangent.xy);
  vec3 t = octDecode(a_normalTangent.zw);
  float bitangentSign = a_position.w > 0.5 ? 1.0 : -1.0;
#ifdef SKINNED
  // forward.wgsl.ts vs_skinned.
  vec4 r0, r1, r2;
  skinRows(f, a_joints, a_weights, r0, r1, r2);
  vec4 bind = vec4(local, 1.0);
  local = vec3(dot(r0, bind), dot(r1, bind), dot(r2, bind));
  mat3 s3 = mat3(r0.xyz, r1.xyz, r2.xyz);
  n = n * s3;
  t = t * s3;
#endif
#ifdef STRETCH
  // stretch.wgsl.ts stretchFrame: position r ⊙ p, normal n ⊙ cofactor(r) · m, tangent r ⊙ t, sign × m.
  vec3 r = texelFetch(transforms, tableCoord(stretchBase + f.inst.transform), 0).xyz;
  float m = ((r.x < 0.0) != (r.y < 0.0)) != (r.z < 0.0) ? -1.0 : 1.0;
  local = local * r;
  n = n * vec3(r.y * r.z, r.x * r.z, r.x * r.y) * m;
  t = t * r;
  bitangentSign = bitangentSign * m;
#endif
  // forward.wgsl.ts finishVertex.
  vec3 world = f.ps.xyz + quatRotate(f.q, local * f.ps.w);
  gl_Position = glClip(frame.viewProj * vec4(world, 1.0));
  v_world = world;
  v_normal = normalize(quatRotate(f.q, n));
  v_tangent = vec4(normalize(quatRotate(f.q, t)), bitangentSign);
  v_uv = vec4(a_uv.xy * f.inst.uv0.xy + f.inst.uv0.zw, a_uv.zw * f.inst.lightmap.xy + f.inst.lightmap.zw);
  v_tint = f.inst.tint;
#ifdef VERTEX_COLOR
  // The two unorm16 of uv.zw read back as the four bytes the packer wrote there (unpack4x8unorm(pack2x16unorm)).
  uint p = packUnorm2x16(a_uv.zw);
  v_tint *= vec4(uvec4(p, p >> 8u, p >> 16u, p >> 24u) & 0xffu) / 255.0;
#endif
  v_ids = uvec4(f.inst.material, f.inst.flags, f.inst.lightMask, 0u);
}
`;
}

/** The fragment stage: forward.wgsl.ts sampleSurface (base colour only), the unlit shadeSurface and fs_opaque, fs_mask or fs_blend. */
export function forwardFragmentGlsl(o: ForwardGlslOptions): string {
  return `${GLSL_HEADER}${defines(o)}
${FRAME_GLSL}
${glslStruct(MaterialStruct)}
uniform highp sampler2D materials;
uniform sampler2D baseColorTex;
${TABLE_GLSL}
${glslTableReader(MaterialStruct, 'readMaterial', 'materials', 'float')}
${VARYINGS('in')}
layout(location = 0) out vec4 fragColor;

void main() {
  MaterialParams m = readMaterial(v_ids.x);
  vec4 baseTex = vec4(1.0);
#ifdef MAP_BASE
  baseTex = texture(baseColorTex, v_uv.xy);
#endif
  vec4 base = baseTex * m.baseColor * v_tint;
#if ALPHA == 1
  if (base.a < m.emissive.w) { discard; }
#endif
  // Unlit: base colour × texture × vertex colour × tint; no light, shadow, environment or emissive.
  vec3 color = base.rgb;
#if ALPHA == 2
  // Premultiplied alpha: blend state is (one, one-minus-src-alpha).
  fragColor = vec4(color * base.a, base.a);
#else
  fragColor = vec4(color, 1.0);
#endif
}
`;
}
