// Forward programs of the WebGL 2 renderer (src/render/gl): the GLSL ES 3.00 text of shaders/forward.wgsl.ts for
// the materials that renderer draws so far: metallic-roughness materials with base colour, normal, ORM and emissive
// textures (each at the material's own placement when it has one: the WGSL placed text), and unlit ones
// (KHR_materials_unlit), with vertex colours, on static and skinned meshes, with per-axis instance scale and mirrors
// (shaders/stretch.wgsl.ts), opaque, alpha-masked and blended. Lit surfaces take every light of the scene through
// the flat light walk, point, spot and directional, with their shadow maps (shadow-sample.glsl.ts), and the default
// studio environment: its prefiltered cube for specular and the scene's ambient cube (the environment's irradiance
// and the hemisphere) for diffuse. Glass (GLASS) refracts the frame's opaqueColor as the WGSL glass text does.
// Each function below names the WGSL function whose arithmetic it repeats.
//
// Per-draw data comes as on WebGPU from the instance records, read from tables (src/render/gl/tables.ts): the
// draw's first instance is a uniform (WebGL 2 has no first-instance draw), gl_InstanceID counts from it through
// the draw order to the record and its transform slot. One program per key (forwardKey): a WGSL pipeline's
// overridable constants are #defines here.

import { ENVIRONMENT_BRDF_SIZE, MIN_ROUGHNESS } from '../../src/render/brdf.ts';
import { INSTANCE_FLAG_ATLAS_SHIFT, INSTANCE_FLAG_LIGHTMAP, InstanceStruct } from '../../src/render/instance-layout.ts';
import { LightStruct } from '../../src/render/lights.ts';
import {
  MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET, MB_NORMAL_FRAME,
  MB_NORMAL_HANDED, MG_DISPERSION, MG_THICKNESS_LINEAR, MG_THICKNESS_OFFSET, MG_TRANSMISSION_LINEAR, MG_TRANSMISSION_OFFSET, M_SECONDARY_SLOTS, MP_BASE_LINEAR, MP_BASE_OFFSET, MS_COLOR_UV_LINEAR, MS_COLOR_UV_OFFSET, MS_FACTOR, MS_UV_LINEAR,
  MS_UV_OFFSET, MaterialStruct, materialFloatsWgsl, REGION_BASE_PLACEMENT, REGION_GLASS, REGION_GLASS_PLACEMENT, REGION_SECONDARY_UV,
  REGION_SPECULAR, UV1_EMISSIVE, UV1_NORMAL,
  UV1_ORM, UV1_SPECULAR, UV1_SPECULAR_COLOR,
} from '../../src/render/material-layout.ts';
import { MC_FACTORS, MC_UV_LINEAR, MC_UV_OFFSET, REGION_CLEARCOAT } from '../../src/render/material-layout.ts';
import { glslStruct, glslTableReader } from '../../src/render/struct-layout.ts';
import { CLIP_GLSL, FOG_GLSL, FRAME_FOG_GLSL, FRAME_GLSL, GLSL_HEADER, TABLE_GLSL, VECTOR_GLSL, VIEW_GLSL } from './common.glsl.ts';
import { PBR_GLSL, PBR_SPECULAR_GLSL } from './pbr.glsl.ts';
import TONEMAP_GLSL from './tonemap.glsl.ts';
import { MORPH_DECLARATIONS_GLSL, MORPH_VERTEX_GLSL } from './morph.glsl.ts';
import { SHADOW_SAMPLE_GLSL } from './shadow-sample.glsl.ts';

/** What a forward program is specialised for (src/render/gl/programs.ts forwardKey). */
export interface ForwardGlslOptions {
  readonly skinned: boolean;
  /** Per-axis instance scale: the stretch twin rows (FEATURE_STRETCH). */
  readonly stretch: boolean;
  /** ALPHA_OPAQUE, ALPHA_MASK or ALPHA_BLEND (materials.ts): 0, 1, 2. */
  readonly alpha: number;
  /** KHR_materials_unlit (UNLIT): base colour × texture × vertex colour × tint, nothing else. */
  readonly unlit: boolean;
  /** The material's texture set (TEX_BASE, TEX_NORMAL, TEX_ORM, TEX_EMISSIVE). */
  readonly mapBase: boolean;
  readonly mapNormal: boolean;
  readonly mapOrm: boolean;
  readonly mapEmissive: boolean;
  /** Textures sampled at a placement of their own (UVX_NORMAL, UVX_ORM, UVX_EMISSIVE). */
  readonly uvxNormal: boolean;
  readonly uvxOrm: boolean;
  readonly uvxEmissive: boolean;
  /** Vertex colours in uv.zw (FEATURE_COLORS). */
  readonly vertexColor: boolean;
  /** Morph targets (FEATURE_MORPH): the vertex moved by the instance's active targets (morph.glsl.ts). */
  readonly morph: boolean;
  /** Additive blending (FEATURE_ADDITIVE, a blended material): forward.wgsl.ts fs_additive's (rgb · alpha, 0). */
  readonly additive: boolean;
  /**
   * A secondary UV stream (FEATURE_SECONDARY_UV, MeshDesc.secondaryUv at attribute 5): the slots the material's region-7
   * block marks sample it, the normal map's frame taken from its gradients (forward.wgsl.ts forwardSecondaryUvWgsl).
   */
  readonly secondaryUv: boolean;
  /** An animated base colour placement (FEATURE_BASE_UV): the base colour sampled at the material's region-6 block. */
  readonly baseUv: boolean;
  /**
   * A custom environment (the scene's SceneOptions.environment, RFC 23): the energy-compensated split sum with its BRDF
   * table, where forward.wgsl.ts branches on frame.post.w. A program of its own, so the studio's text stays as it was.
   */
  readonly customEnvironment: boolean;
  readonly irradianceGrid?: boolean;
  /**
   * Display colour (FEATURE_DISPLAY_COLOR, a scene's 'srgb' fog): the surface exposed and tone-mapped in the fragment
   * (forward.wgsl.ts forwardDisplayWgsl), the fog mixed in display RGB, and the output pass told not to map it again.
   */
  readonly displayColor: boolean;
  /** Fog (FEATURE_FOG, a scene's 'hdr' fog): fog.wgsl.ts applyFog on the colour, unlit ones included. */
  readonly fog: boolean;
  /** KHR_materials_specular (a lit material with the extension: materials.ts materialSpecular not 0). */
  readonly specular: boolean;
  /** Which specular textures it samples: the weight (A) and the colour (RGB); one image may be both. */
  readonly mapSpecular: boolean;
  readonly mapSpecularColor: boolean;
  /**
   * The engine's glass (FEATURE_GLASS, ARCHITECTURE §20): KHR_materials_transmission and _volume refracting the frame's
   * opaqueColor, as forward.wgsl.ts forwardGlassWgsl's exact text does (specular on); with its transmission and
   * thickness maps (FEATURE_TRANSMISSION_MAP, FEATURE_THICKNESS_MAP).
   */
  readonly glass: boolean;
  readonly mapTransmission: boolean;
  readonly mapThickness: boolean;
  /** Glass with dispersion (FEATURE_DISPERSION): three taps, one an ior per channel (forward.wgsl.ts DISPERSION_TAP). */
  readonly dispersion: boolean;
  /**
   * The glass fallback (FEATURE_GLASS_FALLBACK: the 8-bit profile, knobs.opaqueColor 'previous'): no refraction, a
   * blended surface whose alpha is the light it does not let through (forward.wgsl.ts forwardGlassWgsl's fallback).
   */
  readonly glassFallback: boolean;
  readonly volumeGlass?: boolean;
  readonly volumeFade?: boolean;
  /**
   * KHR_materials_clearcoat (FEATURE_CLEARCOAT, never with glass): a clear dielectric layer over the surface, as
   * forward.wgsl.ts's coat text draws it; with its strength (R), roughness (G) and normal maps (FEATURE_CLEARCOAT_MAP,
   * _ROUGHNESS_MAP, _NORMAL_MAP).
   */
  readonly clearcoat?: boolean;
  readonly mapClearcoat?: boolean;
  readonly mapClearcoatRoughness?: boolean;
  readonly mapClearcoatNormal?: boolean;
  /**
   * A baked impostor (FEATURE_IMPOSTOR): these texts edited by shaders/gl/impostor-draw.glsl.ts, which src/render/gl/
   * programs.ts applies; static, without a hook, skin, morph targets or a per-axis scale.
   */
  readonly impostor?: boolean;
}

/**
 * Where src/render/gl/hooks.ts composes a portable hook into these texts (hooks.ts's anchors in the WGSL): the varyings'
 * ids line (both stages), the vertex stage's line that writes it, and the fragment stage's entry, which samples the
 * surface. Each must occur once in its stage's text.
 */
export const GL_VARYING_ANCHOR = (q: 'in' | 'out'): string => `flat ${q} uvec4 v_ids;      // x material slot, y flags, z light mask`;
export const GL_IDS_ANCHOR: string = '  v_ids = uvec4(f.inst.material, f.inst.flags, f.inst.lightMask, 0u);';
export const GL_SURFACE_ANCHOR: string = '\nvoid main() {\n  Surface s = sampleSurface(gl_FrontFacing);';
/** shadeSurface's line before its light loops, where the surface a light hook sees is built (gl/hooks.ts). */
export const GL_LIGHTS_ANCHOR: string = '  uint count = frame.counts.x;\n';
/**
 * The end of each light loop of shadeSurface (point and spot lights, then directional lights): the shadow lookup and
 * the line adding the BRDF term × radiance. A light hook takes the term's place, with the shadow apart from the radiance
 * (hooks.ts FORWARD_LIGHT_TERM).
 */
export const GL_LIGHT_TERM: RegExp = /    if \(light\.info\.z != 0u\) \{ radiance \*= (.+?); \}\n    direct \+= LIGHT_BRDF\(L, NoL\) \* radiance;/g;
/** The vertex stage's entry (a vertex hook's text goes before it) and its line after skinning (the hook goes there). */
export const GL_VERTEX_MAIN_ANCHOR: string = '\nvoid main() {\n  Fetched f = fetchInstance(firstInstance + uint(gl_InstanceID));';
export const GL_VERTEX_HOOK_ANCHOR: string = '  // forward.wgsl.ts finishVertex.\n';

/** The vertex input location of the secondary UV stream (after the layout tables' five; vertex.ts points it). */
export const SECONDARY_UV_LOCATION = 5;

/** Texture units of the forward programs: the vertex stage's tables, then the fragment stage's. */
export const UNIT_INSTANCES = 0;
export const UNIT_TRANSFORMS = 1;
export const UNIT_ORDER = 2;
export const UNIT_JOINTS = 3;
export const UNIT_MATERIALS = 4;
export const UNIT_BASE = 5;
export const UNIT_NORMAL = 6;
export const UNIT_ORM = 7;
export const UNIT_EMISSIVE = 8;
export const UNIT_LIGHTS = 9;
export const UNIT_ENVIRONMENT = 10;
export const UNIT_AMBIENT = 11;
export const UNIT_SHADOW = 12;
/** The baked lightmaps (one RGBA16F 2D array; an empty one in a scene without them). */
export const UNIT_LIGHTMAPS = 13;
/** The vertex stage's morph target tables (morph.glsl.ts), in a scene with morph targets. */
export const UNIT_MORPH_DELTAS = 14;
export const UNIT_MORPH_BLOCKS = 15;
/** KHR_materials_specular's weight (A) and colour (RGB) textures; one image that holds both is bound to both. */
export const UNIT_SPECULAR = 16;
export const UNIT_SPECULAR_COLOR = 17;
/** A custom environment's split-sum BRDF table (environment-bake.ts), sampled when frame.post.w says one is bound. */
export const UNIT_ENV_BRDF = 18;
/** Glass: its transmission (R) and thickness (G) maps, and the frame's opaqueColor, which its transmission refracts. */
export const UNIT_TRANSMISSION = 19;
export const UNIT_THICKNESS = 20;
export const UNIT_OPAQUE_COLOR = 21;
// Exact glass cannot name a hook or a clear coat, so these units can share their numbers.
export const UNIT_VOLUME_COLOR = 22;
export const UNIT_VOLUME_INTERVAL = 31;
/**
 * KHR_materials_clearcoat's strength (R), roughness (G) and normal (XY) maps. A coat is never glass (materials.ts
 * checkClearcoat), so the first two take the glass maps' units, which each material group binds again for itself.
 */
export const UNIT_CLEARCOAT = UNIT_TRANSMISSION;
export const UNIT_CLEARCOAT_ROUGHNESS = UNIT_THICKNESS;
export const UNIT_CLEARCOAT_NORMAL = 22;
/** Units the forward programs use. */
export const FORWARD_UNITS = 23;
/**
 * The most samplers one forward fragment stage declares: a lit glass program with every map, a custom environment,
 * lightmaps and shadows. WebGL 2 promises 16 (MAX_TEXTURE_IMAGE_UNITS); gl-glass.test.ts counts them.
 */
export const FRAGMENT_SAMPLERS = 16;

/**
 * A hook's textures (HookDesc.textures, at most 8): the output pass's units and the particle programs' after it, which
 * their owners bind again at every use, so a hooked draw may leave its textures there. No forward program declares them.
 */
export const UNIT_HOOK_TEXTURES = FORWARD_UNITS;

/**
 * The samplers the fragment stage of a program with options `o` declares (the text's #ifdef'd uniforms; gl-hooks.test.ts
 * counts them in the text): what a hook's textures add to, within the stage's limit.
 */
export function forwardFragmentSamplers(o: ForwardGlslOptions): number {
  const lit = !o.unlit;
  return 1 + (o.mapBase ? 1 : 0) + (o.mapNormal ? 1 : 0) + (o.mapOrm ? 1 : 0) + (o.mapEmissive ? 1 : 0)
    + (o.mapSpecular ? 1 : 0) + (o.mapSpecularColor ? 1 : 0) + (o.mapTransmission ? 1 : 0) + (o.mapThickness ? 1 : 0)
    + (o.mapClearcoat ? 1 : 0) + (o.mapClearcoatRoughness ? 1 : 0) + (o.mapClearcoatNormal ? 1 : 0)
    // lights, the environment and ambient cubes, the lightmaps and the shadow atlas; a custom environment's BRDF table.
    + (lit ? 5 + (o.customEnvironment ? 1 : 0) : 0)
    + (o.glass && !o.glassFallback ? 1 : 0) + (o.volumeGlass || o.volumeFade ? 2 : 0);
}

/** The uniform name of each unit, as linkForward points the program's samplers at them. */
export const FORWARD_SAMPLERS: readonly (readonly [string, number])[] = [
  ['instances', UNIT_INSTANCES], ['transforms', UNIT_TRANSFORMS], ['drawOrder', UNIT_ORDER], ['joints', UNIT_JOINTS],
  ['materials', UNIT_MATERIALS], ['baseColorTex', UNIT_BASE], ['normalTex', UNIT_NORMAL], ['ormTex', UNIT_ORM],
  ['emissiveTex', UNIT_EMISSIVE], ['lights', UNIT_LIGHTS], ['envCube', UNIT_ENVIRONMENT], ['ambientCube', UNIT_AMBIENT],
  ['shadowAtlas', UNIT_SHADOW], ['lightmaps', UNIT_LIGHTMAPS], ['morphDeltas', UNIT_MORPH_DELTAS], ['morphBlocks', UNIT_MORPH_BLOCKS],
  ['specularTex', UNIT_SPECULAR], ['specularColorTex', UNIT_SPECULAR_COLOR], ['envBrdf', UNIT_ENV_BRDF],
  ['transmissionTex', UNIT_TRANSMISSION], ['thicknessTex', UNIT_THICKNESS], ['opaqueColor', UNIT_OPAQUE_COLOR],
  ['clearcoatTex', UNIT_CLEARCOAT], ['clearcoatRoughnessTex', UNIT_CLEARCOAT_ROUGHNESS], ['clearcoatNormalTex', UNIT_CLEARCOAT_NORMAL],
];

function defines(o: ForwardGlslOptions): string {
  const d: string[] = [];
  if (o.skinned) d.push('#define SKINNED');
  if (o.stretch) d.push('#define STRETCH');
  if (o.unlit) d.push('#define UNLIT');
  if (o.mapBase) d.push('#define MAP_BASE');
  if (o.mapNormal) d.push('#define MAP_NORMAL');
  if (o.mapOrm) d.push('#define MAP_ORM');
  if (o.mapEmissive) d.push('#define MAP_EMISSIVE');
  if (o.uvxNormal) d.push('#define UVX_NORMAL');
  if (o.uvxOrm) d.push('#define UVX_ORM');
  if (o.uvxEmissive) d.push('#define UVX_EMISSIVE');
  if (o.vertexColor) d.push('#define VERTEX_COLOR');
  if (o.morph) d.push('#define MORPH');
  if (o.additive) d.push('#define ADDITIVE');
  if (o.baseUv) d.push('#define BASE_UV');
  if (o.secondaryUv) d.push('#define SECONDARY_UV');
  if (o.fog) d.push('#define FOG');
  if (o.displayColor) d.push('#define DISPLAY_COLOR');
  if (o.customEnvironment) d.push('#define CUSTOM_ENV');
  if (o.specular) d.push('#define SPECULAR');
  if (o.mapSpecular) d.push('#define MAP_SPECULAR');
  if (o.mapSpecularColor) d.push('#define MAP_SPECULAR_COLOR');
  if (o.glass) d.push('#define GLASS');
  if (o.mapTransmission) d.push('#define MAP_TRANSMISSION');
  if (o.mapThickness) d.push('#define MAP_THICKNESS');
  if (o.dispersion) d.push('#define DISPERSION');
  if (o.glassFallback) d.push('#define GLASS_FALLBACK');
  if (o.clearcoat) d.push('#define CLEARCOAT');
  if (o.mapClearcoat) d.push('#define MAP_CLEARCOAT');
  if (o.mapClearcoatRoughness) d.push('#define MAP_CLEARCOAT_ROUGHNESS');
  if (o.mapClearcoatNormal) d.push('#define MAP_CLEARCOAT_NORMAL');
  // Glass that refracts the frame's opaqueColor: every glass but the fallback.
  if (o.glass && !o.glassFallback) d.push('#define GLASS_EXACT');
  d.push(`#define ALPHA ${o.alpha}`);
  return d.join('\n');
}

/**
 * The vertex stage's tables and uniforms (common.wgsl.ts's draw bindings): the instance records, transforms, draw
 * order and joints, the draw's first instance and the stretch region's first texel. Shared with the shadow depth
 * programs (shadow.glsl.ts).
 */
export const FETCH_DECLARATIONS_GLSL: string = `${glslStruct(InstanceStruct)}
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
`;

/** fetchInstance and, under SKINNED, skinRows: the instance's record and transform, and the joint blend. */
export const FETCH_GLSL: string = `struct Fetched {
  Instance inst;
  uint record; // the record's index in the instances table
  vec4 ps;   // position xyz, uniform scale w
  vec4 q;    // rotation quaternion xyzw
};

// common.wgsl.ts fetchInstance: instance index → draw order → record → transform slot.
Fetched fetchInstance(uint ii) {
  Fetched f;
  f.record = texelFetch(drawOrder, tableCoord(ii), 0).x;
  f.inst = readInstance(f.record);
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
`;

const VARYINGS = (q: 'in' | 'out'): string => `
${q} vec3 v_world;
${q} vec3 v_normal;
${q} vec4 v_tangent;
${q} vec4 v_uv;             // xy uv0, zw lightmap uv
${q} vec4 v_tint;
flat ${q} uvec4 v_ids;      // x material slot, y flags, z light mask
#ifdef SECONDARY_UV
${q} vec2 v_secondaryUv;
#endif
#ifdef GLASS_EXACT
flat ${q} vec3 v_modelScale;  // the instance's scale on each axis: the volume's thickness in world units
#endif
`;

/**
 * The vertex stage. `attributes` declares the vertex inputs (src/render/gl/vertex.ts, from the vertex layout
 * tables): a_position, a_normalTangent, a_uv and, skinned, a_joints and a_weights.
 */
export function forwardVertexGlsl(o: ForwardGlslOptions, attributes: string): string {
  return `${GLSL_HEADER}${defines(o)}
${o.fog ? FRAME_FOG_GLSL : FRAME_GLSL}
${FETCH_DECLARATIONS_GLSL}${attributes}
#ifdef SECONDARY_UV
layout(location = ${SECONDARY_UV_LOCATION}) in vec2 a_secondaryUv;
#endif
${VECTOR_GLSL}
${CLIP_GLSL}
${VARYINGS('out')}
${FETCH_GLSL}
#ifdef MORPH
${MORPH_DECLARATIONS_GLSL}
${MORPH_VERTEX_GLSL}
#endif
void main() {
  Fetched f = fetchInstance(firstInstance + uint(gl_InstanceID));
  vec3 local = f.inst.posOffset.xyz + a_position.xyz * f.inst.posScale.xyz;
  vec3 n = octDecode(a_normalTangent.xy);
  vec3 t = octDecode(a_normalTangent.zw);
  float bitangentSign = a_position.w > 0.5 ? 1.0 : -1.0;
#ifdef MORPH
  // forward.wgsl.ts vs_static_morph and vs_skinned_morph: the bind-space vertex, before skinning (glTF order).
  morphVertex(f, morphVertexIndex(), local, n, t);
#endif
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
#ifdef GLASS_EXACT
  // forward.wgsl.ts forwardGlassWgsl: three.js's model axis lengths, the uniform scale and any per-axis ratios.
  v_modelScale = vec3(abs(f.ps.w));
#endif
#ifdef STRETCH
  // stretch.wgsl.ts stretchFrame: position r ⊙ p, normal n ⊙ cofactor(r) · m, tangent r ⊙ t, sign × m.
  vec3 r = texelFetch(transforms, tableCoord(stretchBase + f.inst.transform), 0).xyz;
#ifdef GLASS_EXACT
  v_modelScale *= abs(r);
#endif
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
#ifdef SECONDARY_UV
  v_secondaryUv = a_secondaryUv;
#endif
}
`;
}

const m = (v: string, at: number, count: 1 | 2 | 4): string => materialFloatsWgsl(v, at, count);
const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/**
 * The fragment stage: forward.wgsl.ts sampleSurface (with the placed text's coordinates and normal frame) and
 * shadeSurface for the studio environment and the flat light walk, or the unlit shadeSurface, and fs_opaque, fs_mask
 * or fs_blend.
 */
export function forwardFragmentGlsl(o: ForwardGlslOptions, rangeCompressed = false): string {
  return `${GLSL_HEADER}${defines(o)}${rangeCompressed ? '\n#define RANGE_COMPRESSED' : ''}
${o.fog ? FRAME_FOG_GLSL : FRAME_GLSL}
${glslStruct(MaterialStruct)}
uniform highp sampler2D materials;
#ifdef MAP_BASE
uniform sampler2D baseColorTex;
#endif
#ifdef MAP_NORMAL
uniform sampler2D normalTex;
#endif
#ifdef MAP_ORM
uniform sampler2D ormTex;
#endif
#ifdef MAP_EMISSIVE
uniform sampler2D emissiveTex;
#endif
#ifdef MAP_SPECULAR
uniform sampler2D specularTex;
#endif
#ifdef MAP_SPECULAR_COLOR
uniform sampler2D specularColorTex;
#endif
#ifdef MAP_TRANSMISSION
uniform sampler2D transmissionTex;
#endif
#ifdef MAP_THICKNESS
uniform sampler2D thicknessTex;
#endif
#ifdef MAP_CLEARCOAT
uniform sampler2D clearcoatTex;
#endif
#ifdef MAP_CLEARCOAT_ROUGHNESS
uniform sampler2D clearcoatRoughnessTex;
#endif
#ifdef MAP_CLEARCOAT_NORMAL
uniform sampler2D clearcoatNormalTex;
#endif
${TABLE_GLSL}
${glslTableReader(MaterialStruct, 'readMaterial', 'materials', 'float')}
#if !defined(UNLIT) || defined(FOG)
${VIEW_GLSL}
#endif
#ifdef FOG
${FOG_GLSL}
#endif
#ifdef DISPLAY_COLOR
${TONEMAP_GLSL}
// post-tonemap.wgsl.ts displaySurface: the scene's exposure and tone mapping, here, before the fog.
vec3 displaySurface(vec3 hdr) {
  return sceneToDisplay(hdr, frame.exposure.x, uint(frame.post.z));
}
#endif
#ifndef UNLIT
${glslStruct(LightStruct)}
uniform highp usampler2D lights;
uniform samplerCube envCube;
uniform samplerCube ambientCube;
uniform highp sampler2DArray lightmaps;
#ifdef CUSTOM_ENV
uniform sampler2D envBrdf;
#endif
${glslTableReader(LightStruct, 'readLight', 'lights', 'uint')}
${PBR_GLSL}
#ifdef SPECULAR
${PBR_SPECULAR_GLSL}
#endif
${SHADOW_SAMPLE_GLSL}
#endif
${VARYINGS('in')}
layout(location = 0) out vec4 fragColor;

struct Surface {
  vec3 base;
  float alpha;
  vec3 n;
  float roughness;
  float footprint;
  vec3 ng;
  float metallic;
  float occlusion;
  vec3 emissive;
#ifdef SPECULAR
  // KHR_materials_specular: the dielectric's f0 (rgb) and f90, its specular weight (a)
  vec4 specular;
#endif
#ifdef GLASS
  vec4 glass;  // transmission, thickness, 1 / attenuation distance, ior
  float transmissionRoughness;
  vec3 attenuation;
  vec3 thicknessScale;
#ifdef DISPERSION
  float dispersion;
#endif
#endif
#ifdef CLEARCOAT
  // KHR_materials_clearcoat: x strength, y roughness; the coat's normal
  vec2 coat;
  vec3 coatN;
#endif
};

#if defined(UVX_NORMAL) || defined(UVX_ORM) || defined(UVX_EMISSIVE)
vec2 placeUv(vec4 linear, vec2 offset, vec2 uv) {
  return vec2(dot(linear.xy, uv), dot(linear.zw, uv)) + offset;
}
#endif

// forward.wgsl.ts sampleSurface: every texture read and derivative before any discard.
Surface sampleSurface(bool front) {
  MaterialParams mp = readMaterial(v_ids.x);
  vec2 uv = v_uv.xy;
  // Placement blocks of this material (the placed text): N + slot and 2·N + slot, N = frame.counts.w.
  uint blocks = frame.counts.w;
#ifdef SECONDARY_UV
  // forward.wgsl.ts forwardSecondaryUvWgsl: the slots the material's region-${REGION_SECONDARY_UV} block marks read the secondary stream.
  MaterialParams alt = readMaterial(${REGION_SECONDARY_UV}u * blocks + v_ids.x);
  uint uvSlots = uint(${m('alt', M_SECONDARY_SLOTS, 1)});
  vec2 normalInput = (uvSlots & ${UV1_NORMAL}u) != 0u ? v_secondaryUv : uv;
  vec2 ormInput = (uvSlots & ${UV1_ORM}u) != 0u ? v_secondaryUv : uv;
  vec2 emissiveInput = (uvSlots & ${UV1_EMISSIVE}u) != 0u ? v_secondaryUv : uv;
#else
  vec2 normalInput = uv;
  vec2 ormInput = uv;
  vec2 emissiveInput = uv;
#endif
  vec2 uvNormal = normalInput;
  vec2 uvOrm = ormInput;
  vec2 uvEmissive = emissiveInput;
#ifdef UVX_NORMAL
  { MaterialParams p = readMaterial(blocks + v_ids.x); uvNormal = placeUv(${m('p', MA_NORMAL_LINEAR, 4)}, ${m('p', MA_NORMAL_OFFSET, 2)}, normalInput); }
#endif
#ifdef UVX_ORM
  { MaterialParams p = readMaterial(blocks + v_ids.x); uvOrm = placeUv(${m('p', MA_ORM_LINEAR, 4)}, ${m('p', MA_ORM_OFFSET, 2)}, ormInput); }
#endif
#ifdef UVX_EMISSIVE
  { MaterialParams p = readMaterial(2u * blocks + v_ids.x); uvEmissive = placeUv(${m('p', MB_EMISSIVE_LINEAR, 4)}, ${m('p', MB_EMISSIVE_OFFSET, 2)}, emissiveInput); }
#endif
  vec4 baseTex = vec4(1.0);
#ifdef MAP_BASE
#ifdef BASE_UV
  {
    // forward.wgsl.ts FORWARD_BASE_UV_EDITS: the base colour at the material's animated placement, region
    // ${REGION_BASE_PLACEMENT}·N + slot, which Scene.setTextureTransform writes.
    MaterialParams bp = readMaterial(${REGION_BASE_PLACEMENT}u * blocks + v_ids.x);
    vec4 bl = ${m('bp', MP_BASE_LINEAR, 4)};
    baseTex = texture(baseColorTex, vec2(dot(bl.xy, uv), dot(bl.zw, uv)) + ${m('bp', MP_BASE_OFFSET, 2)});
  }
#else
  baseTex = texture(baseColorTex, uv);
#endif
#endif
  vec3 orm = vec3(1.0);
#ifdef MAP_ORM
  orm = texture(ormTex, uvOrm).rgb;
#endif
  vec3 emissiveTexel = vec3(1.0);
#ifdef MAP_EMISSIVE
  emissiveTexel = texture(emissiveTex, uvEmissive).rgb;
#endif

  Surface s;
  vec4 base = baseTex * mp.baseColor * v_tint;
  s.base = base.rgb;
  s.alpha = base.a;

  vec3 ng = normalize(v_normal);
#ifdef MAP_NORMAL
  vec2 nTex = texture(normalTex, uvNormal).xy;
  vec3 t = v_tangent.xyz;
  t = normalize(t - ng * dot(ng, t));
  vec3 b = v_tangent.w * cross(ng, t);
#ifdef UVX_NORMAL
  {
    // The normal map's own U direction on the surface and its handedness (the placed text's PLACED_FRAME).
    MaterialParams p = readMaterial(2u * blocks + v_ids.x);
    vec2 nf = ${m('p', MB_NORMAL_FRAME, 2)};
    t = nf.x * t + nf.y * b;
    b = v_tangent.w * ${m('p', MB_NORMAL_HANDED, 1)} * cross(ng, t);
  }
#endif
  if (!front) { ng = -ng; t = -t; b = -b; }
#ifdef SECONDARY_UV
  {
    // The packed tangent frame belongs to the primary UVs: recover the secondary stream's frame from its own gradients.
    // GL's window y points up, which turns dFdy of both the position and the UV over: the frame is the same.
    vec3 dpX = dFdx(v_world);
    vec3 dpY = dFdy(v_world);
    vec2 duvX = dFdx(uvNormal);
    vec2 duvY = dFdy(uvNormal);
    if ((uvSlots & ${UV1_NORMAL}u) != 0u) {
      float det = duvX.x * duvY.y - duvX.y * duvY.x;
      vec3 u = (dpX * duvY.y - dpY * duvX.y) * sign(det);
      vec3 v = (dpY * duvX.x - dpX * duvY.x) * sign(det);
      vec3 planeU = u - ng * dot(ng, u);
      if (dot(planeU, planeU) > 0.0) {
        t = normalize(planeU);
        vec3 side = cross(ng, t);
        b = dot(side, v) < 0.0 ? -side : side;
      }
    }
  }
#endif
  // Two-channel normal map (+Y green up, glTF); z reconstructed.
  vec2 tn = nTex * 2.0 - 1.0;
  float tz = sqrt(clamp(1.0 - dot(tn, tn), 0.0, 1.0));
  tn *= mp.pbr.z;
  s.n = normalize(t * tn.x + b * tn.y + ng * tz);
#else
  if (!front) { ng = -ng; }
  s.n = ng;
#endif
  s.ng = ng;
#ifdef UNLIT
  s.roughness = 1.0;
  s.footprint = 0.0;
#else
  s.roughness = clamp(mp.pbr.x * orm.g, MIN_ROUGHNESS, 1.0);
  s.footprint = specularFootprint(ng);
#endif
  s.metallic = clamp(mp.pbr.y * orm.b, 0.0, 1.0);
  s.occlusion = 1.0 + mp.pbr.w * (orm.r - 1.0);
  s.emissive = mp.emissive.rgb * emissiveTexel;
#ifdef CLEARCOAT
  {
    // forward.wgsl.ts COAT_SAMPLE: the factors and the coat textures' one placement are the material's coat block,
    // region ${REGION_CLEARCOAT}: ${REGION_CLEARCOAT}·N + slot.
    MaterialParams cc = readMaterial(${REGION_CLEARCOAT}u * blocks + v_ids.x);
    vec4 coatLinear = ${m('cc', MC_UV_LINEAR, 4)};
    vec2 coatUv = vec2(dot(coatLinear.xy, uv), dot(coatLinear.zw, uv)) + ${m('cc', MC_UV_OFFSET, 2)};
    float coatStrength = ${m('cc', MC_FACTORS, 1)};
    float coatRoughness = ${m('cc', MC_FACTORS + 1, 1)};
#ifdef MAP_CLEARCOAT
    coatStrength *= texture(clearcoatTex, coatUv).r;
#endif
#ifdef MAP_CLEARCOAT_ROUGHNESS
    coatRoughness *= texture(clearcoatRoughnessTex, coatUv).g;
#endif
    s.coat = vec2(clamp(coatStrength, 0.0, 1.0), clamp(coatRoughness, ${f(MIN_ROUGHNESS)}, 1.0));
    // Without a normal map of its own the coat follows the geometry, not the material's normal map (the extension's rule).
    s.coatN = s.ng;
#ifdef MAP_CLEARCOAT_NORMAL
    {
      vec2 coatTexel = texture(clearcoatNormalTex, coatUv).xy;
      // The frame the material's normal map takes (the vertex tangents), turned with the face as it is.
      float side = front ? 1.0 : -1.0;
      vec3 n0 = s.ng * side;
      vec3 t0 = normalize(v_tangent.xyz - n0 * dot(n0, v_tangent.xyz));
      vec3 ct = t0 * side;
      vec3 cb = v_tangent.w * cross(n0, t0) * side;
      vec2 cn = coatTexel * 2.0 - 1.0;
      float cz = sqrt(clamp(1.0 - dot(cn, cn), 0.0, 1.0));
      cn *= ${m('cc', MC_FACTORS + 2, 1)};
      s.coatN = normalize(ct * cn.x + cb * cn.y + s.ng * cz);
    }
#endif
  }
#endif
#ifdef SPECULAR
  {
    // forward.wgsl.ts SPECULAR_SAMPLE: the factors and the textures' placement are the material's specular block,
    // region ${REGION_SPECULAR}: ${REGION_SPECULAR}·N + slot; the clamp is the extension's, before the weight.
    MaterialParams sp = readMaterial(${REGION_SPECULAR}u * blocks + v_ids.x);
    vec4 linear = ${m('sp', MS_UV_LINEAR, 4)};
#ifdef SECONDARY_UV
    vec2 specularInput = (uvSlots & ${UV1_SPECULAR}u) != 0u ? v_secondaryUv : uv;
    vec2 colorInput = (uvSlots & ${UV1_SPECULAR_COLOR}u) != 0u ? v_secondaryUv : uv;
    vec4 colorLinear = ${m('alt', MS_COLOR_UV_LINEAR, 4)};
    vec2 colorUv = vec2(dot(colorLinear.xy, colorInput), dot(colorLinear.zw, colorInput)) + ${m('alt', MS_COLOR_UV_OFFSET, 2)};
#else
    vec2 specularInput = uv;
#endif
    vec2 specularUv = vec2(dot(linear.xy, specularInput), dot(linear.zw, specularInput)) + ${m('sp', MS_UV_OFFSET, 2)};
#ifndef SECONDARY_UV
    vec2 colorUv = specularUv;
#endif
    vec4 factor = ${m('sp', MS_FACTOR, 4)};
    vec3 specularColor = vec3(1.0);
    float specularWeight = factor.w;
#ifdef MAP_SPECULAR_COLOR
    specularColor = texture(specularColorTex, colorUv).rgb;
#endif
#ifdef MAP_SPECULAR
    specularWeight *= texture(specularTex, specularUv).a;
#endif
    s.specular = vec4(min(factor.rgb * specularColor, vec3(1.0)) * specularWeight, specularWeight);
  }
#endif
#ifdef GLASS
  {
    // forward.wgsl.ts GLASS_SAMPLE: the material's glass block, region ${REGION_GLASS}·N + slot, and its maps' placements,
    // region ${REGION_GLASS_PLACEMENT}·N + slot, sampled before the mask test.
    MaterialParams g = readMaterial(${REGION_GLASS}u * blocks + v_ids.x);
    s.glass = g.baseColor;
    s.transmissionRoughness = clamp(mp.pbr.x * orm.g, 0.0, 1.0);
    s.attenuation = g.emissive.rgb;
    s.thicknessScale = g.pbr.xyz;
#ifdef DISPERSION
    s.dispersion = ${m('g', MG_DISPERSION, 1)};
#endif
#if defined(MAP_TRANSMISSION) || defined(MAP_THICKNESS)
    MaterialParams gp = readMaterial(${REGION_GLASS_PLACEMENT}u * blocks + v_ids.x);
#endif
#ifdef MAP_TRANSMISSION
    {
      vec4 l = ${m('gp', MG_TRANSMISSION_LINEAR, 4)};
      s.glass.x *= texture(transmissionTex, vec2(dot(l.xy, uv), dot(l.zw, uv)) + ${m('gp', MG_TRANSMISSION_OFFSET, 2)}).r;
    }
#endif
#ifdef MAP_THICKNESS
    {
      vec4 l = ${m('gp', MG_THICKNESS_LINEAR, 4)};
      s.glass.y *= texture(thicknessTex, vec2(dot(l.xy, uv), dot(l.zw, uv)) + ${m('gp', MG_THICKNESS_OFFSET, 2)}).g;
    }
#endif
#ifdef GLASS_FALLBACK
    // A blended surface whose alpha is what it does not let through, from the alpha its own mode gives (the glass
    // block's w: materials.ts writes the material's alpha class there under the fallback).
    if (g.emissive.w == 0.0) { s.alpha = 1.0; }
    if (g.emissive.w == 1.0) { s.alpha = s.alpha >= mp.emissive.w ? 1.0 : 0.0; }
    float through = s.glass.x * (1.0 - s.metallic) * (1.0 - s.specular.r);
    s.alpha *= 1.0 - through * max(s.attenuation.r, max(s.attenuation.g, s.attenuation.b));
#endif
  }
#endif
  return s;
}

#ifndef UNLIT
#ifdef CUSTOM_ENV
// forward.wgsl.ts environmentScatter and customEnvironment (frame.post.w 1: a custom environment, RFC 23): the
// energy-compensated split sum (Fdez-Agüera 2019), the table giving E and the grazing Fresnel share B.
struct EnvironmentScatter {
  vec3 single;
  vec3 multiple;
};

EnvironmentScatter environmentScatter(vec3 f0, float f90, float e, float b) {
  vec3 single = f0 * (e - b) + f90 * b;
  vec3 fAvg = f0 + (vec3(f90) - f0) * (1.0 / 21.0);
  vec3 bounce = (1.0 - e) * fAvg;
  return EnvironmentScatter(single, single * bounce / max(vec3(1.0) - bounce, vec3(1e-4)));
}

vec3 customEnvironment(Surface s, vec3 N, vec3 V, float NoV, float alpha, float maxMip, vec3 indirectDiffuse, vec3 d0, float d90) {
  vec2 coords = vec2(sqrt(NoV), (s.roughness - ${f(MIN_ROUGHNESS)}) / (1.0 - ${f(MIN_ROUGHNESS)}));
  vec2 tuv = (coords * ${f(ENVIRONMENT_BRDF_SIZE - 1)} + vec2(0.5)) / ${f(ENVIRONMENT_BRDF_SIZE)};
  vec2 dfg = textureLod(envBrdf, tuv, 0.0).rg;
  float e = clamp(dfg.x, 0.0, 1.0);
  float b = clamp(dfg.y, 0.0, e);
  EnvironmentScatter dielectric = environmentScatter(d0, d90, e, b);
  vec3 reflected = dielectric.single + dielectric.multiple;
  float diffuseWeight = max(0.0, 1.0 - max(reflected.x, max(reflected.y, reflected.z)));
  vec3 indirect = s.base * (1.0 - s.metallic) * diffuseWeight * indirectDiffuse;
  if (frame.exposure.y > 0.0) {
    EnvironmentScatter metal = environmentScatter(clamp(s.base, vec3(0.0), vec3(1.0)), 1.0, e, b);
    float roughness = footprintRoughness(alpha, s.footprint);
    float lod = max(0.0, maxMip + log2(roughness));
    // At high roughness the visible reflection lobe leans towards the normal.
    vec3 reflection = mix(reflect(-V, N), N, alpha * alpha);
    vec3 direction = normalize(dot(reflection, reflection) > 1e-8 ? reflection : N);
    vec3 sharp = textureLod(envCube, direction, lod).rgb;
    // At roughness 1 the GGX prefilter is the environment's cosine-weighted irradiance / π.
    vec3 broad = textureLod(envCube, N, maxMip).rgb;
    vec3 single = sharp * mix(dielectric.single, metal.single, s.metallic);
    vec3 multiple = broad * mix(dielectric.multiple, metal.multiple, s.metallic);
    indirect += (single + multiple) * frame.exposure.y;
  }
  return indirect;
}
#endif

#ifdef GLASS_EXACT
uniform sampler2D opaqueColor;

#ifdef DISPLAY_COLOR
// forward.wgsl.ts linearizeGlassColor: opaqueColor holds display RGB under display-space fog.
vec3 linearizeGlassColor(vec3 srgb) {
  vec3 c = max(srgb, vec3(0.0));
  return mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, lessThanEqual(c, vec3(0.04045)));
}
#endif

// forward.wgsl.ts glassRay and GLASS_ATTENUATION: refract at the front interface with ior, travel the declared
// thickness to the far side and read opaqueColor where that point lands, attenuated over the distance. GL's window
// rows count up from the bottom, as do opaqueColor's (a blit of the scene target) and gl_FragCoord's, so the exit
// pixel is NDC · ½ + ½ without WebGPU's turned-over y.
vec3 transmissionTap(Surface s, vec3 V, float ior) {
  vec3 direction = refract(-V, s.n, 1.0 / ior);
  vec3 ray = direction * (s.glass.y * v_modelScale * s.thicknessScale);
  vec4 exitClip = frame.viewProj * vec4(v_world + ray, 1.0);
  vec2 pixel = gl_FragCoord.xy;
  if (s.glass.y > 0.0 && exitClip.w > 0.0) {
    pixel = (exitClip.xy / exitClip.w * 0.5 + 0.5) * frame.viewport.xy;
  }
  // With dynamic resolution only the viewport-sized rectangle of the allocation holds this frame.
  vec2 uv = clamp(pixel, vec2(0.5), frame.viewport.xy - 0.5) / vec2(textureSize(opaqueColor, 0));
  float lod = log2(frame.viewport.x) * s.transmissionRoughness * clamp(2.0 * ior - 2.0, 0.0, 1.0);
  vec3 background = textureLod(opaqueColor, uv, lod).rgb;
#ifdef DISPLAY_COLOR
  background = linearizeGlassColor(background);
#endif
  vec3 attenuation = vec3(1.0);
  float distance = length(ray);
  if (distance > 0.0 && s.glass.z > 0.0) {
    attenuation = pow(s.attenuation, vec3(min(distance * s.glass.z, 1e20)));
  }
  return background * attenuation;
}

#ifdef DISPERSION
// forward.wgsl.ts dispersedTransmission: red, green and blue each through its own ior.
vec3 dispersedTransmission(Surface s, vec3 V) {
  float ior = s.glass.w;
  // A thickness map can reduce an otherwise dispersive material to a thin surface.
  if (s.glass.y <= 0.0 || s.dispersion <= 0.0 || ior <= 1.0) { return transmissionTap(s, V, ior); }
  float spread = s.dispersion * 0.025;
  // Red clamps at one. Use the spread relative to (IOR - 1) to avoid subtracting two overflowing IORs.
  float redIor = spread < 1.0 ? 1.0 + (ior - 1.0) * (1.0 - spread) : 1.0;
  float red = transmissionTap(s, V, redIor).r;
  float green = transmissionTap(s, V, ior).g;
  float blue = transmissionTap(s, V, ior + (ior - 1.0) * spread).b;
  return vec3(red, green, blue);
}
#endif

// forward.wgsl.ts glassRefraction refractedColor: the light the glass lets through.
vec3 refractedColor(Surface s, vec3 V, float NoV) {
  float weight = s.glass.x * (1.0 - s.metallic);
  if (weight <= 0.0 || s.glass.w == 0.0) { return vec3(0.0); }
#ifdef DISPERSION
  vec3 transmitted = dispersedTransmission(s, V);
#else
  vec3 transmitted = transmissionTap(s, V, s.glass.w);
#endif
  // The integrated Fresnel share reflected by the dielectric is unavailable for transmission.
  vec3 reflection = clamp(envBRDFApproxSpecular(s.specular.rgb, s.specular.a, s.roughness, NoV), vec3(0.0), vec3(1.0));
  return transmitted * s.base * (vec3(1.0) - reflection) * weight;
}

#ifdef DISPLAY_COLOR
// forward.wgsl.ts composeDisplayGlass: the transmitted light is added to the display colour in linear light.
vec3 composeDisplayGlass(Surface s, vec3 surface) {
  vec3 V = viewDirection(v_world);
  vec3 transmitted = refractedColor(s, V, max(dot(s.n, V), 1e-4));
  return linearToSrgb(clamp(linearizeGlassColor(surface) + transmitted, vec3(0.0), vec3(1.0)));
}
#endif
#endif

#ifdef CLEARCOAT
// forward.wgsl.ts COAT_DECLARATIONS: the coat's GGX highlight for one light, f · N·L, with the Fresnel term of the
// coat's IOR 1.5 (f0 = DIELECTRIC_F0).
float coatSpecular(vec3 N, vec3 V, vec3 L, float NoV, float a, float k) {
  float NoL = dot(N, L);
  if (NoL <= 0.0) { return 0.0; }
  vec3 H = normalize(L + V);
  float F = DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(clamp(dot(V, H), 0.0, 1.0));
  return F * D_GGXFiltered(clamp(dot(N, H), 0.0, 1.0), a, k) * V_SmithGGXCorrelated(NoV, NoL, a) * NoL;
}

// The coat's reflection of the environment: the prefiltered cube at the coat's roughness along its normal's reflection,
// read as the material's own is (a custom environment's GGX levels, customEnvironment), weighted by the split-sum
// response of f0 = DIELECTRIC_F0. Nothing when the environment is off.
vec3 coatEnvironment(Surface s, vec3 V, float NoV, float a, float maxMip) {
  if (frame.exposure.y <= 0.0) { return vec3(0.0); }
  vec3 N = s.coatN;
  float roughness = footprintRoughness(a, s.footprint);
#ifdef CUSTOM_ENV
  float lod = max(0.0, maxMip + log2(roughness));
  vec3 leaned = mix(reflect(-V, N), N, a * a);
  vec3 direction = normalize(dot(leaned, leaned) > 1e-8 ? leaned : N);
#else
  float lod = roughness * maxMip;
  vec3 direction = reflect(-V, N);
#endif
  vec3 prefiltered = textureLod(envCube, direction, lod).rgb * frame.exposure.y;
  return prefiltered * envBRDFApprox(vec3(DIELECTRIC_F0), s.coat.y, NoV).x;
}

// What lies under the coat, dimmed by the coat's Fresnel at the view, and the coat's own light, each by its strength.
vec3 coatLayer(Surface s, float NoV, vec3 under, vec3 coat) {
  float fc = s.coat.x * (DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(NoV));
  return under * (1.0 - fc) + coat * s.coat.x;
}
#define COAT_LAYER(under, coat) coatLayer(s, coatNoV, under, coat)
#else
#define COAT_LAYER(under, coat) (under)
#endif

// forward.wgsl.ts shadeSurface for the studio environment (frame.post.w 0), without clusters: the flat walk of the
// local lights, which visits every light in index order as the clustered walk does, with their shadows.
vec3 shadeSurface(Surface s) {
  vec3 P = v_world;
  vec3 V = viewDirection(P);
  vec3 N = s.n;
  float NoV = max(dot(N, V), 1e-4);
  float a = s.roughness * s.roughness;
#ifdef SPECULAR
  // KHR_materials_specular (forward.wgsl.ts SPECULAR_F0): the dielectric's f0 and f90, mixed with the metal's by
  // metallic; the largest channel of the dielectric's f0 weights the diffuse part.
  vec3 f0 = mix(s.specular.rgb, s.base, s.metallic);
  float f90 = mix(s.specular.a, 1.0, s.metallic);
  float d0Max = max(s.specular.r, max(s.specular.g, s.specular.b));
#define LIGHT_BRDF(L, NoL) brdfSpecular(N, V, L, NoV, NoL, a, s.footprint, f0, f90, d0Max, s.specular.a, diffuseColor, ms)
#else
  vec3 f0 = mix(vec3(DIELECTRIC_F0), s.base, s.metallic);
#define LIGHT_BRDF(L, NoL) brdf(N, V, L, NoV, NoL, a, s.footprint, f0, diffuseColor, ms)
#endif
#ifdef GLASS_EXACT
  // Transmitted light is not diffused: the glass's diffuse share is what it does not transmit.
  float diffuseShare = 1.0 - s.glass.x;
#else
  float diffuseShare = 1.0;
#endif
  vec3 diffuseColor = s.base * (1.0 - s.metallic) * diffuseShare;
  vec3 ms = energyCompensation(f0, specularAlbedo(NoV, s.roughness));

#if defined(GLASS_EXACT) && !defined(DISPLAY_COLOR)
  vec3 direct = refractedColor(s, V, NoV);
#else
  // Under display-space fog the transmitted light joins in display RGB instead (composeDisplayGlass).
  vec3 direct = vec3(0.0);
#endif
#ifdef CLEARCOAT
  // forward.wgsl.ts COAT_SHADE: the coat's light, gathered beside the material's in the light loops (coatSpecular).
  float coatA = s.coat.y * s.coat.y;
  float coatNoV = max(dot(s.coatN, V), 1e-4);
  vec3 coatDirect = vec3(0.0);
#endif
  uint count = frame.counts.x;
  for (uint li = 0u; li < count; li++) {
    vec4 posRange = uintBitsToFloat(texelFetch(lights, tableCoord(li * 4u), 0));
    vec3 toLight = posRange.xyz - P;
    float d2 = max(dot(toLight, toLight), 1e-4);
    float r2 = posRange.w * posRange.w;
    if (d2 >= r2) { continue; }
    Light light = readLight(li);
    if ((light.info.w & v_ids.z) == 0u) { continue; }
    float invDist = inversesqrt(d2);
    vec3 L = toLight * invDist;
    float NoL = dot(N, L);
    if (NoL <= 0.0) { continue; }
    float x = d2 / r2;
    float window = clamp(1.0 - x * x, 0.0, 1.0);
    float spot = clamp(dot(-L, light.dir.xyz) * light.dir.w + light.color.w, 0.0, 1.0);
    if (spot <= 0.0) { continue; }
    spot *= spot;
    vec3 radiance = light.color.rgb * (window * window * spot * layerIntensity(light.info.y) / d2);
    if (light.info.z != 0u) { radiance *= localShadow(light.info, P, s.ng, L, toLight, d2 * invDist); }
    direct += LIGHT_BRDF(L, NoL) * radiance;
#ifdef CLEARCOAT
    coatDirect += coatSpecular(s.coatN, V, L, coatNoV, coatA, s.footprint) * radiance;
#endif
  }

  uint directionalCount = frame.directional.x;
  for (uint k = 0u; k < directionalCount; k++) {
    Light light = readLight(frame.directional[k + 1u]);
    if ((light.info.w & v_ids.z) == 0u) { continue; }
    vec3 L = -light.dir.xyz;
    float NoL = dot(N, L);
    if (NoL <= 0.0) { continue; }
    vec3 radiance = light.color.rgb * layerIntensity(light.info.y);
    // The first directional light with shadows uses cascades.
    if (light.info.z != 0u) { radiance *= cascadeShadow(light.info.z - 1u, P, s.ng, L, eyeDepth(gl_FragCoord.z)); }
    direct += LIGHT_BRDF(L, NoL) * radiance;
#ifdef CLEARCOAT
    coatDirect += coatSpecular(s.coatN, V, L, coatNoV, coatA, s.footprint) * radiance;
#endif
  }

  // Indirect: baked per-layer lightmaps when the instance has them (its flags), else the scene's ambient cube
  // (frame.time.w 1 when it holds light), and the studio's prefiltered cube.
  bool lightmapped = (v_ids.y & ${INSTANCE_FLAG_LIGHTMAP}u) != 0u;
  if (!lightmapped && frame.time.w == 0.0) { return COAT_LAYER(direct + s.emissive, coatDirect); }
  float maxMip = frame.exposure.z;
  vec3 indirectDiffuse;
  if (lightmapped) {
    // Layer atlas × layers + light layer (forward.wgsl.ts), each scaled by its light layer's intensity.
    uint layers = frame.counts.y;
    uint base = ((v_ids.y >> ${INSTANCE_FLAG_ATLAS_SHIFT}u) & 0xffu) * layers;
    vec3 lm = vec3(0.0);
    for (uint l = 0u; l < layers; l++) lm += textureLod(lightmaps, vec3(v_uv.zw, float(base + l)), 0.0).rgb * layerIntensity(l);
    indirectDiffuse = lm;
  } else {
    indirectDiffuse = textureLod(ambientCube, N, 0.0).rgb;
  }
#ifdef CUSTOM_ENV
  {
#ifdef SPECULAR
    vec3 indirect = customEnvironment(s, N, V, NoV, a, maxMip, indirectDiffuse * diffuseShare, s.specular.rgb, s.specular.a);
#else
    vec3 indirect = customEnvironment(s, N, V, NoV, a, maxMip, indirectDiffuse, vec3(DIELECTRIC_F0), 1.0);
#endif
    return COAT_LAYER(direct + indirect * s.occlusion + s.emissive, coatDirect + coatEnvironment(s, V, coatNoV, coatA, maxMip) * s.occlusion);
  }
#endif
  vec3 prefiltered = vec3(0.0);
  if (frame.exposure.y > 0.0) {
    vec3 R = reflect(-V, N);
    prefiltered = textureLod(envCube, R, footprintRoughness(a, s.footprint) * maxMip).rgb * frame.exposure.y;
  }
#ifdef SPECULAR
  vec3 indirect = (diffuseColor * indirectDiffuse + prefiltered * envBRDFApproxSpecular(f0, f90, s.roughness, NoV)) * s.occlusion;
#else
  vec3 indirect = (diffuseColor * indirectDiffuse + prefiltered * envBRDFApprox(f0, s.roughness, NoV)) * s.occlusion;
#endif
  return COAT_LAYER(direct + indirect + s.emissive, coatDirect + coatEnvironment(s, V, coatNoV, coatA, maxMip) * s.occlusion);
}
#endif

void main() {
  Surface s = sampleSurface(gl_FrontFacing);
#if ALPHA == 1
  if (s.alpha < readMaterial(v_ids.x).emissive.w) { discard; }
#endif
#ifdef UNLIT
  // Unlit: base colour × texture × vertex colour × tint; no light, shadow, environment or emissive.
  vec3 color = s.base;
#else
  vec3 color = shadeSurface(s);
#endif
#if defined(DISPLAY_COLOR)
  // forward.wgsl.ts forwardDisplayWgsl: display RGB, the fog mixed there (into additive light too, as there).
  color = displaySurface(color);
#if defined(FOG) && defined(GLASS_EXACT)
  // The glass's own surface takes the fog by what it does not transmit; the light through it was fogged behind it.
  color = mix(color, frame.fog.rgb, fogFactor() * (1.0 - s.glass.x * (1.0 - s.metallic)));
#elif defined(FOG)
  color = mix(color, frame.fog.rgb, fogFactor());
#endif
#ifdef GLASS_EXACT
  color = composeDisplayGlass(s, color);
#endif
#elif defined(FOG)
  // fog.wgsl.ts applyFog over the premultiplied colour (rgb · alpha, alpha): rgb · (1 − f) + fog · alpha · f, which is
  // alpha times the colour mixed with the fog; additive light (alpha 0 there) only fades.
  float fogF = fogFactor();
#ifdef ADDITIVE
  color *= 1.0 - fogF;
#else
  color = mix(color, frame.fog.rgb, fogF);
#endif
#endif
#if ALPHA == 2 && defined(ADDITIVE) && defined(RANGE_COMPRESSED)
  // The light the surface adds, alpha applied before the range is compressed, so one layer over a dark background
  // restores to exactly that light (weighting the compressed colour instead dims its faint edges).
  color *= s.alpha;
#endif
#ifdef RANGE_COMPRESSED
  // An 8-bit scene target (no EXT_color_buffer_float) holds c / (1 + max(c)) (Karis's reversible tone map), which
  // keeps values above 1 for the output pass to restore; blending and the MSAA resolve then act on that range.
  color /= 1.0 + max(color.r, max(color.g, color.b));
#endif
#if ALPHA == 2 && defined(ADDITIVE) && defined(RANGE_COMPRESSED)
  fragColor = vec4(color, 0.0);
#elif ALPHA == 2 && defined(ADDITIVE)
  // forward.wgsl.ts fs_additive: the light added under the same blend state, alpha 0, so nothing behind is hidden
  // and the coverage stays as it was.
  fragColor = vec4(color * s.alpha, 0.0);
#elif ALPHA == 2
  // Premultiplied alpha: blend state is (one, one-minus-src-alpha).
  fragColor = vec4(color * s.alpha, s.alpha);
#else
  fragColor = vec4(color, 1.0);
#endif
}
`;
}
