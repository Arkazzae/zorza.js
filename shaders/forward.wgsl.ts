// Forward HDR shading. One module, all variants as entry points:
// vertex {vs_static, vs_skinned} × fragment {fs_opaque, fs_mask, fs_blend}.
// Per-draw data comes from instances[instance_index]; there are no
// per-object uniforms. The material texture set specialises the fragment
// stage through pipeline-overridable constants (MAP_*, forward-pipelines.ts
// TEX_*): a slot without a texture is not sampled and costs nothing.
//
// Four module texts come from this one source. The default export is the
// forward shader. forwardPlacedWgsl() is the same text plus the code that
// samples the normal, ORM or emissive texture at a placement of its own
// (MaterialDesc.normalUv, ormUv, emissiveUv; materials.ts UVX_*), again
// selected per pipeline through overridable constants. Only a scene with such
// a material creates that module, so everything else compiles and runs the
// default text, which the placement code does not touch
// (test/render/texture-placement.test.ts). forwardExtendedWgsl(placed) is
// either of the two plus the code for unlit materials and for meshes with
// vertex colours (UNLIT, VERTEX_COLOR), created likewise only by a scene that
// has one (test/render/unlit-colors.test.ts). forwardMorphWgsl(placed) is the
// extended text plus vertex entry points for meshes with morph targets, created
// only by a scene that has such a mesh (test/render/morph.test.ts).
// forwardSpecularWgsl(placed, extended, morph) is any of these with the code
// for KHR_materials_specular, made from it by the edits at the end of this file
// (test/render/specular.test.ts). forwardFogWgsl(features) is any of these with
// the fog of ARCHITECTURE §17 (shaders/fog.wgsl.ts), made likewise by edits
// (test/render/fog.test.ts). forwardModuleWgsl(features) and
// forwardModuleName(features) are the one entry the pipelines use: the text and
// the name of the module with the given module-level features (MODULE_*), the
// default text without any; MODULE_STRETCH appends the per-axis scale entry
// points of shaders/stretch.wgsl.ts to the text it would otherwise be,
// MODULE_FOG makes its edits on the text with every other feature but additive,
// and MODULE_ADDITIVE appends the fs_additive entry point (FORWARD_ADDITIVE_PIECE,
// its fog form with fog) to the text with every other feature. MODULE_BASE_UV
// samples the base colour texture at the material's animated placement
// (FORWARD_BASE_UV_EDITS, on the text with every other feature but additive).

import { CLEARCOAT_TEXTURES, GLASS_TEXTURES, SPECULAR_TEXTURES, TARGETS_GROUP, bindingsWgsl } from '../src/render/bindings.ts';
import {
  MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET, MB_NORMAL_FRAME,
  MB_NORMAL_HANDED, MP_BASE_LINEAR, MP_BASE_OFFSET, MS_FACTOR, MS_UV_LINEAR, MS_UV_OFFSET, REGION_BASE_PLACEMENT, REGION_PLACEMENT_A,
  REGION_PLACEMENT_B, REGION_SPECULAR, materialFloatsWgsl,
} from '../src/render/material-layout.ts';
import { FrameFogStruct, FrameStruct } from '../src/render/frame-uniforms.ts';
import common from './common.wgsl.ts';
import { FOG_WGSL } from './fog.wgsl.ts';
import { DISPLAY_SURFACE_WGSL } from './post-tonemap.wgsl.ts';
import { MORPH_DECLARATIONS_WGSL, MORPH_VERTEX_WGSL } from './morph.wgsl.ts';
import pbr, { PBR_SPECULAR_WGSL } from './pbr.wgsl.ts';
import { MIN_ROUGHNESS, ENVIRONMENT_BRDF_SIZE } from '../src/render/brdf.ts';
import shadowSample from './shadow-sample.wgsl.ts';
import { forwardStretchPiece } from './stretch.wgsl.ts';
import {
  M_SECONDARY_SLOTS, MS_COLOR_UV_LINEAR, MS_COLOR_UV_OFFSET, REGION_SECONDARY_UV, UV1_EMISSIVE, UV1_NORMAL, UV1_ORM,
  UV1_SPECULAR, UV1_SPECULAR_COLOR, UV1_THICKNESS, UV1_TRANSMISSION,
} from '../src/render/material-layout.ts';
import { MG_DISPERSION, MG_THICKNESS_LINEAR, MG_THICKNESS_OFFSET, MG_TRANSMISSION_LINEAR, MG_TRANSMISSION_OFFSET, REGION_GLASS, REGION_GLASS_PLACEMENT } from '../src/render/material-layout.ts';
import { MC_FACTORS, MC_UV_LINEAR, MC_UV_OFFSET, REGION_CLEARCOAT } from '../src/render/material-layout.ts';

// The three pieces the placed module adds. Each starts with a line break and is spliced in at the
// end of a line, so leaving them out gives back the default text byte for byte.
/** One local light's term, added to `direct` for light `li` (shadeSurface's flat and clustered walks). */
const LOCAL_LIGHT = /* wgsl */ `    // Range test first, from one vec4: most lights of a flat list are out of range
    // (directional lights have range 0 and are always skipped here).
    let posRange = lights[li].posRange;
    let toLight = posRange.xyz - P;
    let d2 = max(dot(toLight, toLight), 1e-4);
    let r2 = posRange.w * posRange.w;
    if (d2 >= r2) { continue; }
    let light = lights[li];
    if ((light.info.w & in.ids.z) == 0u) { continue; }
    let invDist = inverseSqrt(d2);
    let L = toLight * invDist;
    let NoL = dot(N, L);
    if (NoL <= 0.0) { continue; }
    let x = d2 / r2;
    let window = clamp(1.0 - x * x, 0.0, 1.0);
    var spot = clamp(dot(-L, light.dir.xyz) * light.dir.w + light.color.w, 0.0, 1.0);
    if (spot <= 0.0) { continue; }
    spot *= spot;
    var radiance = light.color.rgb * (window * window * spot * layerIntensity(light.info.y) / d2);
    if (light.info.z != 0u) { radiance *= localShadow(light.info, P, s.ng, L, toLight, d2 * invDist); }
    direct += brdf(N, V, L, NoV, NoL, a, s.footprint, f0, diffuseColor, ms) * radiance;
`;

const PLACED_DECLARATIONS = /* wgsl */ `

// Which textures are sampled at a placement of their own (materials.ts UVX_*). The placements are two
// more blocks per material behind the parameter blocks (material-layout.ts), read through MaterialParams.
override UVX_NORMAL: bool = false;
override UVX_ORM: bool = false;
override UVX_EMISSIVE: bool = false;

fn placeUv(linear: vec4f, offset: vec2f, uv: vec2f) -> vec2f {
  return vec2f(dot(linear.xy, uv), dot(linear.zw, uv)) + offset;
}`;

const PLACED_COORDINATES = /* wgsl */ `
  // Placement blocks of this material: regions ${REGION_PLACEMENT_A} and ${REGION_PLACEMENT_B}, N + slot and 2·N + slot, N = frame.counts.w (material-layout.ts).
  let blocks = frame.counts.w;
  var uvNormal = uv;
  var uvOrm = uv;
  var uvEmissive = uv;
  if (UVX_NORMAL) {
    let p = materials[blocks + in.ids.x];
    uvNormal = placeUv(${materialFloatsWgsl('p', MA_NORMAL_LINEAR, 4)}, ${materialFloatsWgsl('p', MA_NORMAL_OFFSET, 2)}, uv);
  }
  if (UVX_ORM) {
    let p = materials[blocks + in.ids.x];
    uvOrm = placeUv(${materialFloatsWgsl('p', MA_ORM_LINEAR, 4)}, ${materialFloatsWgsl('p', MA_ORM_OFFSET, 2)}, uv);
  }
  if (UVX_EMISSIVE) {
    let p = materials[2u * blocks + in.ids.x];
    uvEmissive = placeUv(${materialFloatsWgsl('p', MB_EMISSIVE_LINEAR, 4)}, ${materialFloatsWgsl('p', MB_EMISSIVE_OFFSET, 2)}, uv);
  }`;

const PLACED_FRAME = /* wgsl */ `
    if (UVX_NORMAL) {
      // The normal map's own U direction on the surface and its handedness: a placement that turns or
      // mirrors the map turns or mirrors the frame its texels are expressed in.
      let p = materials[2u * blocks + in.ids.x];
      let frame = ${materialFloatsWgsl('p', MB_NORMAL_FRAME, 2)};
      t = frame.x * t + frame.y * b;
      b = in.tangent.w * ${materialFloatsWgsl('p', MB_NORMAL_HANDED, 1)} * cross(ng, t);
    }`;

/** The pieces, for the test that the default text is the placed text without them. */
export const FORWARD_PLACED_PIECES: readonly string[] = [PLACED_DECLARATIONS, PLACED_COORDINATES, PLACED_FRAME];

// The three pieces the extended module adds, spliced in the same way.
const EXTENDED_DECLARATIONS = /* wgsl */ `

// KHR_materials_unlit (materials.ts UNLIT) and vertex colours in uv.zw (MeshDesc.vertexColors), per pipeline
// (forward-pipelines.ts). The vertex colour multiplies the instance tint before interpolation: the tint is the
// same at every vertex of an instance, so the product interpolates to tint × the interpolated colour, and the
// fragment stage, which multiplies base colour and alpha by the tint, needs nothing more.
override UNLIT: bool = false;
override VERTEX_COLOR: bool = false;`;

const EXTENDED_VERTEX = /* wgsl */ `
  // The two unorm16 of uv.zw read back as the four bytes the packer wrote there: R, G, B, A, linear.
  if (VERTEX_COLOR) { o.tint *= unpack4x8unorm(pack2x16unorm(uv.zw)); }`;

const EXTENDED_UNLIT = /* wgsl */ `
  // Unlit: base colour × texture × vertex colour × tint; no light, shadow, environment or emissive.
  if (UNLIT) { return s.base; }`;

/** The pieces, for the test that each extended text is its base text without them. */
export const FORWARD_EXTENDED_PIECES: readonly string[] = [EXTENDED_DECLARATIONS, EXTENDED_VERTEX, EXTENDED_UNLIT];

function forwardWgsl(placed: boolean, extended = false): string {
  return /* wgsl */ `
${common}
${pbr}
${shadowSample}

// Which material textures the pipeline samples (the material's texture set; forward-pipelines.ts).
override MAP_BASE: bool = true;
override MAP_NORMAL: bool = true;
override MAP_ORM: bool = true;
override MAP_EMISSIVE: bool = true;${placed ? PLACED_DECLARATIONS : ''}${extended ? EXTENDED_DECLARATIONS : ''}

struct VsOut {
  @builtin(position) clip: vec4f,
  @location(0) world: vec3f,
  @location(1) normal: vec3f,
  @location(2) tangent: vec4f,
  @location(3) uv: vec4f,             // xy uv0, zw lightmap uv
  @location(4) tint: vec4f,
  @location(5) @interpolate(flat) ids: vec4u, // x material slot, y flags, z light mask
}

fn finishVertex(f: Fetched, local: vec3f, n: vec3f, t: vec3f, bitangentSign: f32, uv: vec4f) -> VsOut {
  let inst = f.inst;
  let world = f.ps.xyz + quatRotate(f.q, local * f.ps.w);
  var o: VsOut;
  o.clip = frame.viewProj * vec4f(world, 1.0);
  o.world = world;
  // Uniform scale: rotating is enough for normals and tangents.
  o.normal = normalize(quatRotate(f.q, n));
  o.tangent = vec4f(normalize(quatRotate(f.q, t)), bitangentSign);
  o.uv = vec4f(uv.xy * inst.uv0.xy + inst.uv0.zw, uv.zw * inst.lightmap.xy + inst.lightmap.zw);
  o.tint = inst.tint;${extended ? EXTENDED_VERTEX : ''}
  o.ids = vec4u(inst.material, inst.flags, inst.lightMask, 0u);
  return o;
}

@vertex
fn vs_static(v: StaticIn, @builtin(instance_index) ii: u32) -> VsOut {
  let f = fetchInstance(ii);
  let local = f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz;
  let n = octDecode(v.normalTangent.xy);
  let t = octDecode(v.normalTangent.zw);
  return finishVertex(f, local, n, t, select(-1.0, 1.0, v.position.w > 0.5), v.uv);
}

@vertex
fn vs_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32) -> VsOut {
  let f = fetchInstance(ii);
  let s = skinRows(f, v.joints, v.weights);
  let bind = vec4f(f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, 1.0);
  let local = vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind));
  let s3 = mat3x3f(s.r0.xyz, s.r1.xyz, s.r2.xyz);
  let n = octDecode(v.normalTangent.xy) * s3;
  let t = octDecode(v.normalTangent.zw) * s3;
  return finishVertex(f, local, n, t, select(-1.0, 1.0, v.position.w > 0.5), v.uv);
}

struct Surface {
  base: vec3f,
  alpha: f32,
  n: vec3f,
  roughness: f32,
  // squared radius of the pixel's specular kernel (pbr: specularFootprint)
  footprint: f32,
  // geometric normal, facing the viewer (shadow normal offset)
  ng: vec3f,
  metallic: f32,
  occlusion: f32,
  emissive: vec3f,
}

// All texture sampling and derivatives happen here, in uniform control flow,
// before any discard. A slot the pipeline does not sample reads as the neutral
// texel its default texture holds (white), and without a normal map the shading
// normal is the interpolated one.
fn sampleSurface(in: VsOut, front: bool) -> Surface {
  let m = materials[in.ids.x];
  let uv = in.uv.xy;${placed ? PLACED_COORDINATES : ''}
  var baseTex = vec4f(1.0);
  if (MAP_BASE) { baseTex = textureSample(baseColorTex, materialSampler, uv); }
  var orm = vec3f(1.0);
  if (MAP_ORM) { orm = textureSample(ormTex, materialSampler, ${placed ? 'uvOrm' : 'uv'}).rgb; }
  var emissiveTexel = vec3f(1.0);
  if (MAP_EMISSIVE) { emissiveTexel = textureSample(emissiveTex, materialSampler, ${placed ? 'uvEmissive' : 'uv'}).rgb; }

  var s: Surface;
  let base = baseTex * m.baseColor * in.tint;
  s.base = base.rgb;
  s.alpha = base.a;

  var ng = normalize(in.normal);
  if (MAP_NORMAL) {
    let nTex = textureSample(normalTex, materialSampler, ${placed ? 'uvNormal' : 'uv'}).xy;
    var t = in.tangent.xyz;
    t = normalize(t - ng * dot(ng, t));
    var b = in.tangent.w * cross(ng, t);${placed ? PLACED_FRAME : ''}
    if (!front) { ng = -ng; t = -t; b = -b; }
    // Two-channel normal map (+Y green up, glTF); z reconstructed.
    var tn = nTex * 2.0 - 1.0;
    let tz = sqrt(clamp(1.0 - dot(tn, tn), 0.0, 1.0));
    tn *= m.pbr.z;
    s.n = normalize(t * tn.x + b * tn.y + ng * tz);
  } else {
    if (!front) { ng = -ng; }
    s.n = ng;
  }
  s.ng = ng;

  s.roughness = clamp(m.pbr.x * orm.g, MIN_ROUGHNESS, 1.0);
  s.footprint = specularFootprint(ng);
  s.metallic = clamp(m.pbr.y * orm.b, 0.0, 1.0);
  s.occlusion = 1.0 + m.pbr.w * (orm.r - 1.0);
  s.emissive = m.emissive.rgb * emissiveTexel;
  return s;
}

// Local light walk: the flat list, or, when frame.clusterDims.w is set, the
// froxel of this fragment (cluster-grid.ts): tile from the pixel position,
// slice from the view depth (eyeDepth: near / z under perspective).
// Both walks visit lights in ascending index order, so they sum identically.
fn lightRange(clip: vec4f) -> vec2u {
  if (frame.clusterDims.w == 0u) { return vec2u(0u, frame.counts.x); }
  let dims = frame.clusterDims.xyz;
  let tile = min(vec2u(clip.xy * vec2f(dims.xy) * frame.viewport.zw), dims.xy - 1u);
  let depth = eyeDepth(clip.z);
  let slice = u32(clamp(floor(log2(depth) * frame.clusterDepth.y + frame.clusterDepth.z), 0.0, f32(dims.z - 1u)));
  return clusterGrid[(slice * dims.y + tile.y) * dims.x + tile.x];
}

fn lightIndex(first: u32, k: u32) -> u32 {
  if (frame.clusterDims.w == 0u) { return first + k; }
  return clusterLights[first + k];
}

struct EnvironmentScatter {
  single: vec3f,
  multiple: vec3f,
}

// Fdez-Agüera 2019, JCGT 8(1). The BRDF table supplies E and the grazing Fresnel share B.
// Single scattering is premultiplied by the sharp lobe; repeated scattering uses irradiance.
fn environmentScatter(f0: vec3f, f90: f32, e: f32, b: f32) -> EnvironmentScatter {
  let single = f0 * (e - b) + f90 * b;
  let fAvg = f0 + (vec3f(f90) - f0) * (1.0 / 21.0);
  let bounce = (1.0 - e) * fAvg;
  return EnvironmentScatter(single, single * bounce / max(vec3f(1.0) - bounce, vec3f(1e-4)));
}

fn customEnvironment(
  s: Surface, N: vec3f, V: vec3f, NoV: f32, alpha: f32, maxMip: f32, indirectDiffuse: vec3f, d0: vec3f, d90: f32,
) -> vec3f {
  let coords = vec2f(sqrt(NoV), (s.roughness - ${MIN_ROUGHNESS}) / (1.0 - ${MIN_ROUGHNESS}));
  let uv = (coords * ${ENVIRONMENT_BRDF_SIZE - 1}.0 + vec2f(0.5)) / ${ENVIRONMENT_BRDF_SIZE}.0;
  let dfg = textureSampleLevel(envBrdf, envSampler, uv, 0.0).rg;
  let e = clamp(dfg.x, 0.0, 1.0);
  let b = clamp(dfg.y, 0.0, e);
  let dielectric = environmentScatter(d0, d90, e, b);
  let reflected = dielectric.single + dielectric.multiple;
  let diffuseWeight = max(0.0, 1.0 - max(reflected.x, max(reflected.y, reflected.z)));
  var indirect = s.base * (1.0 - s.metallic) * diffuseWeight * indirectDiffuse;
  if (frame.exposure.y > 0.0) {
    let metal = environmentScatter(clamp(s.base, vec3f(0.0), vec3f(1.0)), 1.0, e, b);
    let roughness = footprintRoughness(alpha, s.footprint);
    let lod = max(0.0, maxMip + log2(roughness));
    // At high roughness the visible reflection lobe leans towards the normal.
    // Use material roughness here; the filter footprint widens only the sampled mip.
    let reflection = mix(reflect(-V, N), N, alpha * alpha);
    let direction = normalize(select(N, reflection, dot(reflection, reflection) > 1e-8));
    let sharp = textureSampleLevel(envCube, envSampler, direction, lod).rgb;
    // At roughness 1 the GGX prefilter is the environment's cosine-weighted irradiance / π.
    // It excludes hemisphere lights and lightmaps, which should not contribute to specular scattering.
    let broad = textureSampleLevel(envCube, envSampler, N, maxMip).rgb;
    let single = sharp * mix(dielectric.single, metal.single, s.metallic);
    let multiple = broad * mix(dielectric.multiple, metal.multiple, s.metallic);
    indirect += (single + multiple) * frame.exposure.y;
  }
  return indirect;
}

fn shadeSurface(in: VsOut, s: Surface) -> vec3f {${extended ? EXTENDED_UNLIT : ''}
  let P = in.world;
  let V = viewDirection(P);
  let N = s.n;
  let NoV = max(dot(N, V), 1e-4);
  let a = s.roughness * s.roughness;
  let f0 = mix(vec3f(DIELECTRIC_F0), s.base, s.metallic);
  let diffuseColor = s.base * (1.0 - s.metallic);
  // Multiple-scattering compensation of the specular lobe: depends on the view only, so once per fragment.
  let ms = energyCompensation(f0, specularAlbedo(NoV, s.roughness));

  var direct = vec3f(0.0);
  // The local lights: in the flat walk every invocation takes the same index, uniform across the wave, so the GPU
  // loads each light's record once per wave instead of once per invocation; the clustered walk takes this fragment's
  // froxel's. Both visit lights in ascending index order, so they sum identically (LOCAL_LIGHT is the one body).
  if (frame.clusterDims.w == 0u) {
  for (var li = 0u; li < frame.counts.x; li++) {
${LOCAL_LIGHT}  }
  } else {
  let range = lightRange(in.clip);
  for (var k = 0u; k < range.y; k++) {
    let li = lightIndex(range.x, k);
${LOCAL_LIGHT}  }
  }

  // Directional lights: no range or attenuation; the first one with shadows uses cascades.
  let directionalCount = frame.directional.x;
  for (var k = 0u; k < directionalCount; k++) {
    let light = lights[frame.directional[k + 1u]];
    if ((light.info.w & in.ids.z) == 0u) { continue; }
    let L = -light.dir.xyz;
    let NoL = dot(N, L);
    if (NoL <= 0.0) { continue; }
    var radiance = light.color.rgb * layerIntensity(light.info.y);
    if (light.info.z != 0u) { radiance *= cascadeShadow(light.info.z - 1u, P, s.ng, L, eyeDepth(in.clip.z)); }
    direct += brdf(N, V, L, NoV, NoL, a, s.footprint, f0, diffuseColor, ms) * radiance;
  }

  // Indirect: baked per-layer lightmaps when present, else the scene's ambient cube (the environment's
  // irradiance × envIntensity and the hemisphere, E/π; ARCHITECTURE §23). A black cube (frame.time.w 0)
  // and an environment at intensity 0 contribute exactly nothing, so they are not sampled (uniform branches).
  let lightmapped = (in.ids.y & INSTANCE_FLAG_LIGHTMAP) != 0u;
  let envOn = frame.exposure.y > 0.0;
  if (!lightmapped && frame.time.w == 0.0) { return direct + s.emissive; }
  let maxMip = frame.exposure.z;
  var indirectDiffuse = vec3f(0.0);
  if (lightmapped) {
    let layers = frame.counts.y;
    let base = ((in.ids.y >> INSTANCE_FLAG_ATLAS_SHIFT) & 0xffu) * layers;
    var lm = vec3f(0.0);
    for (var l = 0u; l < layers; l++) {
      lm += textureSampleLevel(lightmaps, envSampler, in.uv.zw, base + l, 0.0).rgb * layerIntensity(l);
    }
    indirectDiffuse = lm;
  } else {
    indirectDiffuse = textureSampleLevel(ambientCube, envSampler, N, 0.0).rgb;
  }
  if (frame.post.w > 0.0) {
    let indirect = customEnvironment(s, N, V, NoV, a, maxMip, indirectDiffuse, vec3f(DIELECTRIC_F0), 1.0);
    return direct + indirect * s.occlusion + s.emissive;
  }
  var prefiltered = vec3f(0.0);
  if (envOn) {
    let R = reflect(-V, N);
    prefiltered = textureSampleLevel(envCube, envSampler, R, footprintRoughness(a, s.footprint) * maxMip).rgb * frame.exposure.y;
  }
  let indirect = (diffuseColor * indirectDiffuse + prefiltered * envBRDFApprox(f0, s.roughness, NoV)) * s.occlusion;

  return direct + indirect + s.emissive;
}

@fragment
fn fs_opaque(in: VsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let s = sampleSurface(in, front);
  return vec4f(shadeSurface(in, s), 1.0);
}

@fragment
fn fs_mask(in: VsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let s = sampleSurface(in, front);
  if (s.alpha < materials[in.ids.x].emissive.w) { discard; }
  return vec4f(shadeSurface(in, s), 1.0);
}

// Premultiplied alpha: blend state is (one, one-minus-src-alpha).
@fragment
fn fs_blend(in: VsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let s = sampleSurface(in, front);
  return vec4f(shadeSurface(in, s) * s.alpha, s.alpha);
}
`;
}

const FORWARD_TEXT = forwardWgsl(false);

export default FORWARD_TEXT;

let placedText: string | null = null;

/** The forward module for materials that place a texture on its own; built when first asked for. */
export function forwardPlacedWgsl(): string {
  if (placedText === null) placedText = forwardWgsl(true);
  return placedText;
}

const extendedText: (string | null)[] = [null, null];

/**
 * The default (or, with `placed`, the placed) forward module plus the code for unlit materials and for meshes
 * with vertex colours; built when first asked for.
 */
export function forwardExtendedWgsl(placed: boolean): string {
  const k = placed ? 1 : 0;
  return extendedText[k] ??= forwardWgsl(placed, true);
}

// Meshes with morph targets (shaders/morph.wgsl.ts): two more vertex entry points that move the bind-space
// vertex by the instance's active targets before the instance transform, or before skinning (glTF order: morph,
// then skin), and the same fragment entry points. Appended to the extended text, so every material and vertex
// colour variant has a morph variant (its feature word with the morph bit, ARCHITECTURE §6); only a scene with such a
// mesh creates the module (test/render/morph.test.ts).
const MORPH_PIECE = /* wgsl */ `
// Morph targets (ARCHITECTURE §6): only in the modules of scenes with morphed meshes.
${MORPH_DECLARATIONS_WGSL}
${MORPH_VERTEX_WGSL}
@vertex
fn vs_static_morph(v: StaticIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> VsOut {
  let f = fetchInstance(ii);
  let m = morphVertex(f, vi, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, octDecode(v.normalTangent.xy), octDecode(v.normalTangent.zw));
  return finishVertex(f, m.position, m.normal, m.tangent, select(-1.0, 1.0, v.position.w > 0.5), v.uv);
}

@vertex
fn vs_skinned_morph(v: SkinnedIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> VsOut {
  let f = fetchInstance(ii);
  let m = morphVertex(f, vi, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, octDecode(v.normalTangent.xy), octDecode(v.normalTangent.zw));
  let s = skinRows(f, v.joints, v.weights);
  let bind = vec4f(m.position, 1.0);
  let local = vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind));
  let s3 = mat3x3f(s.r0.xyz, s.r1.xyz, s.r2.xyz);
  return finishVertex(f, local, m.normal * s3, m.tangent * s3, select(-1.0, 1.0, v.position.w > 0.5), v.uv);
}
`;

/** The piece the morph module adds, for the test that it is the extended text with this appended. */
export const FORWARD_MORPH_PIECE: string = MORPH_PIECE;

const morphText: (string | null)[] = [null, null];

/** The extended module (placed or not) plus the morph target vertex entry points; built when first asked for. */
export function forwardMorphWgsl(placed: boolean): string {
  const k = placed ? 1 : 0;
  return morphText[k] ??= forwardExtendedWgsl(placed) + MORPH_PIECE;
}

// KHR_materials_specular (materials.ts SPECULAR_*). The specular module is one of the texts above (default,
// placed, extended, placed extended, morph, placed morph) with the edits below, made by replacing text rather
// than by splicing it into forwardWgsl, so that function and the texts it makes stay as they are; each edit's
// anchor must occur exactly as often as it says, or building the text fails. Four of the edits add text; three
// replace the dielectric's constant f0 and the calls that take it (test/render/specular.test.ts undoes them and
// compares with the text they started from).
const SPECULAR_DECLARATIONS = /* wgsl */ `

// KHR_materials_specular: which of the specular textures the pipeline samples (forward-pipelines.ts); without
// them the material's specular factors alone change the dielectric. One image that holds both, the colour in
// RGB and the weight in A, is one texture bound to both.
override MAP_SPECULAR: bool = false;
override MAP_SPECULAR_COLOR: bool = false;
${bindingsWgsl(1, SPECULAR_TEXTURES).trimEnd()}
${PBR_SPECULAR_WGSL.trimEnd()}`;

const SPECULAR_SURFACE = /* wgsl */ `
  // KHR_materials_specular: the dielectric's f0 (rgb) and f90, its specular weight (a)
  specular: vec4f,`;

const SPECULAR_SAMPLE = /* wgsl */ `
  // KHR_materials_specular: the factors and the textures' placement are the material's specular block,
  // region ${REGION_SPECULAR}: ${REGION_SPECULAR}·N + slot, N = frame.counts.w (material-layout.ts); the clamp is the extension's, before the weight.
  let sp = materials[${REGION_SPECULAR}u * frame.counts.w + in.ids.x];
  let specularUv = vec2f(dot(${materialFloatsWgsl('sp', MS_UV_LINEAR, 4)}.xy, uv), dot(${materialFloatsWgsl('sp', MS_UV_LINEAR, 4)}.zw, uv)) + ${materialFloatsWgsl('sp', MS_UV_OFFSET, 2)};
  var specularColor = vec3f(1.0);
  var specularWeight = ${materialFloatsWgsl('sp', MS_FACTOR, 4)}.w;
  if (MAP_SPECULAR_COLOR) { specularColor = textureSample(specularColorTex, materialSampler, specularUv).rgb; }
  if (MAP_SPECULAR) { specularWeight *= textureSample(specularTex, materialSampler, specularUv).a; }
  s.specular = vec4f(min(${materialFloatsWgsl('sp', MS_FACTOR, 4)}.rgb * specularColor, vec3f(1.0)) * specularWeight, specularWeight);`;

const SPECULAR_F0 = /* wgsl */ `  // KHR_materials_specular: the dielectric's f0 and f90 (sampleSurface), mixed with the metal's by metallic; the
  // largest channel of the dielectric's f0 weights the diffuse part (brdfTermsSpecular).
  let f0 = mix(s.specular.rgb, s.base, s.metallic);
  let f90 = mix(s.specular.a, 1.0, s.metallic);
  let d0Max = max(s.specular.r, max(s.specular.g, s.specular.b));
`;

/** [anchor, replacement, occurrences]: what turns a forward text into its specular text. */
export const FORWARD_SPECULAR_EDITS: readonly (readonly [string, string, number])[] = [
  ['override MAP_EMISSIVE: bool = true;', `override MAP_EMISSIVE: bool = true;${SPECULAR_DECLARATIONS}`, 1],
  ['  emissive: vec3f,\n}', `  emissive: vec3f,${SPECULAR_SURFACE}\n}`, 1],
  ['  s.emissive = m.emissive.rgb * emissiveTexel;', `  s.emissive = m.emissive.rgb * emissiveTexel;${SPECULAR_SAMPLE}`, 1],
  ['  let f0 = mix(vec3f(DIELECTRIC_F0), s.base, s.metallic);\n', SPECULAR_F0, 1],
  [
    'brdf(N, V, L, NoV, NoL, a, s.footprint, f0, diffuseColor, ms)',
    'brdfSpecular(N, V, L, NoV, NoL, a, s.footprint, f0, f90, d0Max, s.specular.a, diffuseColor, ms)', 3,
  ],
  ['customEnvironment(s, N, V, NoV, a, maxMip, indirectDiffuse, vec3f(DIELECTRIC_F0), 1.0)',
    'customEnvironment(s, N, V, NoV, a, maxMip, indirectDiffuse, s.specular.rgb, s.specular.a)', 1],
  ['envBRDFApprox(f0, s.roughness, NoV)', 'envBRDFApproxSpecular(f0, f90, s.roughness, NoV)', 1],
];

const specularText: (string | null)[] = [null, null, null, null, null, null];

/** `text` with each [anchor, replacement, occurrences] of `edits` made; fails unless every anchor occurs as listed. */
function editText(text: string, edits: readonly (readonly [string, string, number])[], what: string): string {
  for (const [anchor, replacement, count] of edits) {
    const parts = text.split(anchor);
    if (parts.length !== count + 1) {
      throw new Error(`forward.wgsl.ts: the ${what} edit expects ${count} of ${JSON.stringify(anchor)}, the text has ${parts.length - 1}`);
    }
    text = parts.join(replacement);
  }
  return text;
}

/**
 * The forward module for KHR_materials_specular materials: the default, placed, extended, placed extended, morph
 * or placed morph text (morph implies extended) with FORWARD_SPECULAR_EDITS; built when first asked for.
 */
export function forwardSpecularWgsl(placed: boolean, extended: boolean, morph = false): string {
  const k = (placed ? 1 : 0) + (morph ? 4 : extended ? 2 : 0);
  const cached = specularText[k];
  if (cached !== null) return cached;
  const text = morph ? forwardMorphWgsl(placed) : extended ? forwardExtendedWgsl(placed) : placed ? forwardPlacedWgsl() : forwardWgsl(false);
  return specularText[k] = editText(text, FORWARD_SPECULAR_EDITS, 'specular');
}

// Glass samples its own material textures before the mask test. The resolved background is sampled explicitly
// at an explicit level, so it can also be read after the mask test and at a divergent projected coordinate.
const GLASS_SAMPLE = /* wgsl */ `
  let g = materials[${REGION_GLASS}u * frame.counts.w + in.ids.x];
  s.glass = g.baseColor;
  s.transmissionRoughness = clamp(m.pbr.x * orm.g, 0.0, 1.0);
  s.attenuation = g.emissive.rgb;
  s.thicknessScale = g.pbr.xyz;
  if (MAP_TRANSMISSION || MAP_THICKNESS) {
    let gp = materials[${REGION_GLASS_PLACEMENT}u * frame.counts.w + in.ids.x];
    if (MAP_TRANSMISSION) {
      let m = ${materialFloatsWgsl('gp', MG_TRANSMISSION_LINEAR, 4)};
      let coord = vec2f(dot(m.xy, uv), dot(m.zw, uv)) + ${materialFloatsWgsl('gp', MG_TRANSMISSION_OFFSET, 2)};
      s.glass.x *= textureSample(transmissionTex, materialSampler, coord).r;
    }
    if (MAP_THICKNESS) {
      let m = ${materialFloatsWgsl('gp', MG_THICKNESS_LINEAR, 4)};
      let coord = vec2f(dot(m.xy, uv), dot(m.zw, uv)) + ${materialFloatsWgsl('gp', MG_THICKNESS_OFFSET, 2)};
      s.glass.y *= textureSample(thicknessTex, materialSampler, coord).g;
    }
  }`;

const glassRay = (ior: string): string => /* wgsl */ `  // Refract from the front interface and approximate travel to the far side by the declared thickness.
  // Three.js uses the model's axis lengths to turn that mesh-space distance into world units.
  let direction = refract(-V, s.n, 1.0 / ${ior});
  let ray = direction * (s.glass.y * in.modelScale * s.thicknessScale);
  let exitClip = frame.viewProj * vec4f(in.world + ray, 1.0);
  var pixel = in.clip.xy;
  if (s.glass.y > 0.0 && exitClip.w > 0.0) {
    pixel = (exitClip.xy / exitClip.w * vec2f(0.5, -0.5) + 0.5) * frame.viewport.xy;
  }
  // With dynamic resolution only the viewport-sized rectangle of the allocation holds this frame.
  let uv = clamp(pixel, vec2f(0.5), frame.viewport.xy - 0.5) / vec2f(textureDimensions(opaqueColor, 0));
  let lod = log2(frame.viewport.x) * s.transmissionRoughness * clamp(2.0 * ${ior} - 2.0, 0.0, 1.0);
  var background = textureSampleLevel(opaqueColor, opaqueSampler, uv, lod).rgb;
  if (display) { background = linearizeGlassColor(background); }`;

const GLASS_ATTENUATION = /* wgsl */ `  var attenuation = vec3f(1.0);
  let distance = length(ray);
  if (distance > 0.0 && s.glass.z > 0.0) {
    attenuation = pow(s.attenuation, vec3f(min(distance * s.glass.z, 1e20)));
  }`;

const DISPERSION_TAP = /* wgsl */ `
fn transmissionTap(in: VsOut, s: Surface, V: vec3f, ior: f32, display: bool) -> vec3f {
${glassRay('ior')}

${GLASS_ATTENUATION}
  return background * attenuation;
}

fn dispersedTransmission(in: VsOut, s: Surface, V: vec3f, display: bool) -> vec3f {
  let ior = s.glass.w;
  // A thickness map can reduce an otherwise dispersive material to a thin surface.
  if (s.glass.y <= 0.0 || s.dispersion <= 0.0 || ior <= 1.0) { return transmissionTap(in, s, V, ior, display); }
  let spread = s.dispersion * 0.025;
  // Red clamps at one. Use the spread relative to (IOR - 1) to avoid subtracting two overflowing IORs.
  let redIor = select(1.0, 1.0 + (ior - 1.0) * (1.0 - spread), spread < 1.0);
  let red = transmissionTap(in, s, V, redIor, display).r;
  let green = transmissionTap(in, s, V, ior, display).g;
  let blue = transmissionTap(in, s, V, ior + (ior - 1.0) * spread, display).b;
  return vec3f(red, green, blue);
}
`;

function glassRefraction(dispersion: boolean): string {
  return /* wgsl */ `
${bindingsWgsl(3, TARGETS_GROUP)}${dispersion ? DISPERSION_TAP : ''}
fn refractedColor(in: VsOut, s: Surface, V: vec3f, NoV: f32, display: bool) -> vec3f {
  let weight = s.glass.x * (1.0 - s.metallic);
  if (weight <= 0.0 || s.glass.w == 0.0) { return vec3f(0.0); }

${dispersion ? '  let transmitted = dispersedTransmission(in, s, V, display);' : `${glassRay('s.glass.w')}

${GLASS_ATTENUATION}`}
  // The integrated Fresnel share reflected by the dielectric is unavailable for transmission.
  let reflection = clamp(envBRDFApproxSpecular(s.specular.rgb, s.specular.a, s.roughness, NoV), vec3f(0.0), vec3f(1.0));
  return ${dispersion ? 'transmitted' : 'background * attenuation'} * s.base * (vec3f(1.0) - reflection) * weight;
}

fn linearizeGlassColor(srgb: vec3f) -> vec3f {
  let c = max(srgb, vec3f(0.0));
  return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
}
`;
}

const glassText = new Map<number, string>();

function forwardGlassWgsl(features: number): string {
  const cached = glassText.get(features);
  if (cached !== undefined) return cached;
  const fallback = (features & MODULE_GLASS_FALLBACK) !== 0;
  const display = (features & MODULE_GLASS_DISPLAY) !== 0;
  const dispersion = (features & MODULE_DISPERSION) !== 0;
  const base = forwardModuleWgsl((features & ~(MODULE_GLASS | MODULE_GLASS_FALLBACK | MODULE_GLASS_DISPLAY | MODULE_DISPERSION)) | MODULE_SPECULAR);
  const helpers = fallback ? '' : glassRefraction(dispersion);
  const alpha = fallback ? /* wgsl */ `
  if (g.emissive.w == 0.0) { s.alpha = 1.0; }
  if (g.emissive.w == 1.0) { s.alpha = select(0.0, 1.0, s.alpha >= m.emissive.w); }
  let through = s.glass.x * (1.0 - s.metallic) * (1.0 - s.specular.r);
  s.alpha *= 1.0 - through * max(s.attenuation.r, max(s.attenuation.g, s.attenuation.b));` : '';
  const diffuse = fallback ? '1.0' : '(1.0 - s.glass.x)';
  const transmitted = fallback || display ? '' : ' + refractedColor(in, s, V, NoV, false)';
  const dispersionField = dispersion ? '\n  dispersion: f32,' : '';
  const dispersionSample = dispersion ? `\n  s.dispersion = ${materialFloatsWgsl('g', MG_DISPERSION, 1)};` : '';
  const edits: (readonly [string, string, number])[] = [
    ['override MAP_EMISSIVE: bool = true;', `override MAP_EMISSIVE: bool = true;
override MAP_TRANSMISSION: bool = false;
override MAP_THICKNESS: bool = false;
${bindingsWgsl(1, GLASS_TEXTURES)}`, 1],
    ['  emissive: vec3f,', `  emissive: vec3f,\n  glass: vec4f,\n  transmissionRoughness: f32,\n  attenuation: vec3f,\n  thicknessScale: vec3f,${dispersionField}`, 1],
    [' * specularWeight, specularWeight);', ` * specularWeight, specularWeight);${GLASS_SAMPLE}${dispersionSample}${alpha}`, 1],
    ['let diffuseColor = s.base * (1.0 - s.metallic);', `let diffuseColor = s.base * (1.0 - s.metallic) * ${diffuse};`, 1],
    ['a, maxMip, indirectDiffuse, s.specular.rgb,', `a, maxMip, indirectDiffuse * ${diffuse}, s.specular.rgb,`, 1],
    ['  var direct = vec3f(0.0);', `  var direct = vec3f(0.0)${transmitted};`, 1],
  ];
  if (!fallback) edits.push(
    ['  @location(5) @interpolate(flat) ids:', '  @location(6) @interpolate(flat) modelScale: vec3f,\n  @location(5) @interpolate(flat) ids:', 1],
    ['  o.ids = ', '  o.modelScale = vec3f(abs(f.ps.w));\n  o.ids = ', 1],
    ['\nfn shadeSurface(', `${helpers}
fn shadeSurface(`, 1],
  );
  if (!fallback && (features & MODULE_STRETCH)) {
    edits.push(['  return finishVertex(f, s.local, s.normal, s.tangent, s.sign, v.uv);', `  var out = finishVertex(f, s.local, s.normal, s.tangent, s.sign, v.uv);
  out.modelScale *= abs(stretchRatios(f));
  return out;`, features & MODULE_MORPH ? 4 : 2]);
  }
  const text = editText(base, edits, 'glass');
  glassText.set(features, text);
  return text;
}

// KHR_materials_clearcoat (materials.ts FEATURE_CLEARCOAT, MODULE_CLEARCOAT): a clear dielectric layer over the
// surface. Its text is made by the edits below on the text with every other feature but fog, display colour, base
// placement, additive and the secondary UV set (which edit it in turn), so every text without a coat stays as it is
// (test/render/clearcoat.test.ts). sampleSurface reads the coat block (region ${REGION_CLEARCOAT}) and the coat's textures;
// each light loop adds the coat's highlight on a line after the material's, whose own line stays as it is; and each
// lit return of shadeSurface passes through coatLayer, which dims what it returns by the coat's Fresnel at the view and
// adds the coat's light and its reflection of the environment, as KHR_materials_clearcoat's layering does.
const COAT_DECLARATIONS = /* wgsl */ `

// KHR_materials_clearcoat: which of the coat's textures the pipeline samples (forward-pipelines.ts).
override MAP_CLEARCOAT: bool = false;
override MAP_CLEARCOAT_ROUGHNESS: bool = false;
override MAP_CLEARCOAT_NORMAL: bool = false;
${bindingsWgsl(1, CLEARCOAT_TEXTURES).trimEnd()}

// The coat's GGX highlight for one light, f · N·L, with the Fresnel term of the coat's IOR 1.5 (f0 = DIELECTRIC_F0).
fn coatSpecular(N: vec3f, V: vec3f, L: vec3f, NoV: f32, a: f32, k: f32) -> f32 {
  let NoL = dot(N, L);
  if (NoL <= 0.0) { return 0.0; }
  let H = normalize(L + V);
  let F = DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(clamp(dot(V, H), 0.0, 1.0));
  return F * D_GGXFiltered(clamp(dot(N, H), 0.0, 1.0), a, k) * V_SmithGGXCorrelated(NoV, NoL, a) * NoL;
}

// The coat's reflection of the environment: the prefiltered cube at the coat's roughness along its normal's reflection,
// read as the material's own is (the GGX levels of a custom environment, customEnvironment), weighted by the split-sum
// response of f0 = DIELECTRIC_F0. Nothing when the environment is off.
fn coatEnvironment(s: Surface, V: vec3f, NoV: f32, a: f32, maxMip: f32) -> vec3f {
  if (frame.exposure.y <= 0.0) { return vec3f(0.0); }
  let N = s.coatN;
  let roughness = footprintRoughness(a, s.footprint);
  var lod = roughness * maxMip;
  var direction = reflect(-V, N);
  if (frame.post.w > 0.0) {
    lod = max(0.0, maxMip + log2(roughness));
    let leaned = mix(direction, N, a * a);
    direction = normalize(select(N, leaned, dot(leaned, leaned) > 1e-8));
  }
  let prefiltered = textureSampleLevel(envCube, envSampler, direction, lod).rgb * frame.exposure.y;
  return prefiltered * envBRDFApprox(vec3f(DIELECTRIC_F0), s.coat.y, NoV).x;
}

// What lies under the coat, dimmed by the coat's Fresnel at the view, and the coat's own light, each by its strength.
fn coatLayer(s: Surface, NoV: f32, under: vec3f, coat: vec3f) -> vec3f {
  let fc = s.coat.x * (DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(NoV));
  return under * (1.0 - fc) + coat * s.coat.x;
}`;

const COAT_SURFACE = /* wgsl */ `
  // KHR_materials_clearcoat: x strength, y roughness; the coat's normal
  coat: vec2f,
  coatN: vec3f,`;

const COAT_SAMPLE = /* wgsl */ `
  // KHR_materials_clearcoat: the factors and the coat textures' placement are the material's coat block, region
  // ${REGION_CLEARCOAT}: ${REGION_CLEARCOAT}·N + slot, N = frame.counts.w (material-layout.ts).
  let cc = materials[${REGION_CLEARCOAT}u * frame.counts.w + in.ids.x];
  let coatUv = vec2f(dot(${materialFloatsWgsl('cc', MC_UV_LINEAR, 4)}.xy, uv), dot(${materialFloatsWgsl('cc', MC_UV_LINEAR, 4)}.zw, uv)) + ${materialFloatsWgsl('cc', MC_UV_OFFSET, 2)};
  var coatStrength = ${materialFloatsWgsl('cc', MC_FACTORS, 1)};
  var coatRoughness = ${materialFloatsWgsl('cc', MC_FACTORS + 1, 1)};
  if (MAP_CLEARCOAT) { coatStrength *= textureSample(clearcoatTex, materialSampler, coatUv).r; }
  if (MAP_CLEARCOAT_ROUGHNESS) { coatRoughness *= textureSample(clearcoatRoughnessTex, materialSampler, coatUv).g; }
  s.coat = vec2f(clamp(coatStrength, 0.0, 1.0), clamp(coatRoughness, MIN_ROUGHNESS, 1.0));
  // Without a normal map of its own the coat follows the geometry, not the material's normal map (the extension's rule).
  s.coatN = s.ng;
  if (MAP_CLEARCOAT_NORMAL) {
    let coatTexel = textureSample(clearcoatNormalTex, materialSampler, coatUv).xy;
    // The frame the material's normal map takes (the vertex tangents), turned with the face as it is.
    let side = select(-1.0, 1.0, front);
    let n0 = s.ng * side;
    let t0 = normalize(in.tangent.xyz - n0 * dot(n0, in.tangent.xyz));
    let ct = t0 * side;
    let cb = in.tangent.w * cross(n0, t0) * side;
    var cn = coatTexel * 2.0 - 1.0;
    let cz = sqrt(clamp(1.0 - dot(cn, cn), 0.0, 1.0));
    cn *= ${materialFloatsWgsl('cc', MC_FACTORS + 2, 1)};
    s.coatN = normalize(ct * cn.x + cb * cn.y + s.ng * cz);
  }`;

const COAT_SHADE = /* wgsl */ `  // KHR_materials_clearcoat: the coat's light, gathered beside the material's in the light loops (coatSpecular).
  let coatA = s.coat.y * s.coat.y;
  let coatNoV = max(dot(s.coatN, V), 1e-4);
  var coatDirect = vec3f(0.0);
  var direct = vec3f(0.0)`;

/** The light loops' lines that add a light to the material, specular or not: the coat's line follows each. */
const DIRECT_LINE = /^( {4}direct \+= brdf\w*\(.*\) \* radiance;)$/gm;

/** [anchor, replacement, occurrences]: what turns a forward text into its coat text (and the light loops' lines). */
export const FORWARD_CLEARCOAT_EDITS: readonly (readonly [string, string, number])[] = [
  ['override MAP_EMISSIVE: bool = true;', `override MAP_EMISSIVE: bool = true;${COAT_DECLARATIONS}`, 1],
  ['  emissive: vec3f,', `  emissive: vec3f,${COAT_SURFACE}`, 1],
  ['  s.emissive = m.emissive.rgb * emissiveTexel;', `  s.emissive = m.emissive.rgb * emissiveTexel;${COAT_SAMPLE}`, 1],
  ['  var direct = vec3f(0.0)', COAT_SHADE, 1],
  ['{ return direct + s.emissive; }', '{ return coatLayer(s, coatNoV, direct + s.emissive, coatDirect); }', 1],
  [
    '    return direct + indirect * s.occlusion + s.emissive;',
    '    return coatLayer(s, coatNoV, direct + indirect * s.occlusion + s.emissive, coatDirect + coatEnvironment(s, V, coatNoV, coatA, maxMip) * s.occlusion);', 1,
  ],
  [
    '  return direct + indirect + s.emissive;',
    '  return coatLayer(s, coatNoV, direct + indirect + s.emissive, coatDirect + coatEnvironment(s, V, coatNoV, coatA, maxMip) * s.occlusion);', 1,
  ],
];

const clearcoatText = new Map<number, string>();

/** The text of the module with `features` (MODULE_*, MODULE_CLEARCOAT among them): the coat edits on the text without it. */
function forwardClearcoatWgsl(features: number): string {
  const cached = clearcoatText.get(features);
  if (cached !== undefined) return cached;
  let text = editText(forwardModuleWgsl(features & ~MODULE_CLEARCOAT), FORWARD_CLEARCOAT_EDITS, 'clear coat');
  const lines = text.match(DIRECT_LINE)?.length ?? 0;
  if (lines !== 3) throw new Error(`forward.wgsl.ts: the clear coat edit expects 3 light loop lines adding to direct (flat, clustered, directional), the text has ${lines}`);
  text = text.replace(DIRECT_LINE, '$1\n    coatDirect += coatSpecular(s.coatN, V, L, coatNoV, coatA, s.footprint) * radiance;');
  clearcoatText.set(features, text);
  return text;
}

// Fog (ARCHITECTURE §17; shaders/fog.wgsl.ts). The fog module of a text is that text with the edits below, made by
// replacing text as the specular edits are, so every text without fog stays as it is: the frame block gains the fog
// field after its last one (FrameFogStruct, from the same field list as FrameStruct), the fog functions go
// before the fragment entry points, and each entry point passes what shadeSurface returns through applyFog. Unlit
// materials return early from shadeSurface and are fogged there like any other; a blended fragment is fogged as a
// premultiplied colour. A material that opts out (MaterialDesc.fog false) draws with the text without fog.
/** [anchor, replacement, occurrences]: what turns a forward text into its fog text. */
export const FORWARD_FOG_EDITS: readonly (readonly [string, string, number])[] = [
  [FrameStruct.wgsl, FrameFogStruct.wgsl, 1],
  ['\n@fragment\nfn fs_opaque(', `\n${FOG_WGSL}\n@fragment\nfn fs_opaque(`, 1],
  ['  return vec4f(shadeSurface(in, s), 1.0);', '  return applyFog(vec4f(shadeSurface(in, s), 1.0), in.clip);', 2],
  [
    '  return vec4f(shadeSurface(in, s) * s.alpha, s.alpha);',
    '  return applyFog(vec4f(shadeSurface(in, s) * s.alpha, s.alpha), in.clip);', 1,
  ],
];

const fogText = new Map<number, string>();

/** The text of the module with `features` (MODULE_*, without MODULE_FOG) and the fog; built when first asked for. */
export function forwardFogWgsl(features: number): string {
  // The additive piece goes on the fog text, in its fog form (forwardModuleWgsl).
  if (features & MODULE_ADDITIVE) return forwardModuleWgsl(features | MODULE_FOG);
  const base = features & ~MODULE_FOG;
  let text = fogText.get(base);
  if (text === undefined) fogText.set(base, text = editText(forwardModuleWgsl(base), FORWARD_FOG_EDITS, 'fog'));
  return text;
}

/**
 * Module-level features (forward-pipelines.ts moduleFeatures): the pieces a forward module has. MODULE_MORPH implies
 * MODULE_EXTENDED (the morph text is the extended text with the morph entry points), and so does MODULE_STRETCH (the
 * stretch text is the extended, morph or specular text it would otherwise be with the stretch entry points appended,
 * shaders/stretch.wgsl.ts).
 */
export const MODULE_PLACED = 1;
export const MODULE_EXTENDED = 2;
export const MODULE_MORPH = 4;
export const MODULE_SPECULAR = 8;
export const MODULE_FOG = 16;
export const MODULE_STRETCH = 32;
export const MODULE_ADDITIVE = 64;
export const MODULE_BASE_UV = 128;
export const MODULE_DISPLAY_COLOR = 256;
export const MODULE_GLASS = 512;
export const MODULE_GLASS_FALLBACK = 1024;
// Internal to the display module: compose refraction after tone mapping the reflected light.
const MODULE_GLASS_DISPLAY = 2048;
export const MODULE_SECONDARY_UV = 4096;
export const MODULE_DISPERSION = 8192;
export const MODULE_CLEARCOAT = 16384;
/** A baked impostor (shaders/impostor-draw.wgsl.ts): the text with every other feature, the impostor composed in. */
export const MODULE_IMPOSTOR = 32768;

/** The cache name of the forward module with `features` (MODULE_*): 'forward' without any, then one suffix per feature. */
export function forwardModuleName(features: number): string {
  const morph = (features & MODULE_MORPH) !== 0, extended = morph || (features & MODULE_EXTENDED) !== 0;
  // The stretch text is always an extended one, so its name leaves '.extended' out, as the morph text's does.
  const stretch = (features & MODULE_STRETCH) !== 0;
  return `forward${features & MODULE_PLACED ? '.placed' : ''}${morph ? '.morph' : extended && !stretch ? '.extended' : ''}${stretch ? '.stretch' : ''}${features & MODULE_SPECULAR ? '.specular' : ''}${features & MODULE_FOG ? '.fog' : ''}${features & MODULE_ADDITIVE ? '.additive' : ''}${features & MODULE_BASE_UV ? '.baseuv' : ''}${features & MODULE_DISPLAY_COLOR ? '.srgb' : ''}${features & MODULE_GLASS ? '.glass' : ''}${features & MODULE_GLASS_FALLBACK ? '.fallback' : ''}${features & MODULE_SECONDARY_UV ? '.uv1' : ''}${features & MODULE_DISPERSION ? '.dispersion' : ''}${features & MODULE_CLEARCOAT ? '.clearcoat' : ''}${features & MODULE_IMPOSTOR ? '.impostor' : ''}`;
}

// An animated base-colour placement (materials.ts FEATURE_BASE_UV; ARCHITECTURE §8, Material animation): the base colour
// texture is sampled at the 2×3 placement in the material's block of region ${REGION_BASE_PLACEMENT}, which Scene.setTextureTransform
// writes, instead of at uv0 itself. One edit of the sampling line, made on the text with every other feature but
// additive, so no other text changes (test/render/material-animation.test.ts). The shadow pass is not edited: a mask
// material with an animated base colour alpha-tests its shadow at uv0 as the records carry it, without the placement.
const BASE_UV_SAMPLE = /* wgsl */ `  // Animated base colour placement: region ${REGION_BASE_PLACEMENT}, ${REGION_BASE_PLACEMENT}·N + slot, N = frame.counts.w (material-layout.ts).
  let bp = materials[${REGION_BASE_PLACEMENT}u * frame.counts.w + in.ids.x];
  let uvBase = vec2f(dot(${materialFloatsWgsl('bp', MP_BASE_LINEAR, 4)}.xy, uv), dot(${materialFloatsWgsl('bp', MP_BASE_LINEAR, 4)}.zw, uv)) + ${materialFloatsWgsl('bp', MP_BASE_OFFSET, 2)};
  if (MAP_BASE) { baseTex = textureSample(baseColorTex, materialSampler, uvBase); }`;

/** [anchor, replacement, occurrences]: what turns a forward text into its animated base placement text. */
export const FORWARD_BASE_UV_EDITS: readonly (readonly [string, string, number])[] = [
  ['  if (MAP_BASE) { baseTex = textureSample(baseColorTex, materialSampler, uv); }', BASE_UV_SAMPLE, 1],
];

const baseUvText = new Map<number, string>();

// Additive blending (materials.ts FEATURE_ADDITIVE, ARCHITECTURE §7): a fragment entry point that returns the light the
// surface adds, colour × alpha, with alpha 0. Under the engine's one blend state (one, one-minus-src-alpha) that adds it
// to what lies behind and hides nothing, so overlapping additive surfaces sum in any order, and additive items sort
// with the other blended ones in the one far-to-near list. Alpha (factor × texture × tint × vertex colour) scales the
// light. The piece is appended to the text the word would otherwise use, fog included, so no other text changes
// (test/render/additive.test.ts); with fog it passes its colour through applyFog like the other entry points, and with
// alpha 0 that is rgb · (1 − f): fogged additive light fades to nothing, it does not turn into fog.
const ADDITIVE_PIECE = /* wgsl */ `
// Additive blending (ARCHITECTURE §7): only in the modules of scenes with additive materials.
@fragment
fn fs_additive(in: VsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let s = sampleSurface(in, front);
  return vec4f(shadeSurface(in, s) * s.alpha, 0.0);
}
`;

/** The piece the additive module appends: [without fog, with fog]. */
export const FORWARD_ADDITIVE_PIECE: readonly [string, string] = [
  ADDITIVE_PIECE,
  ADDITIVE_PIECE.replace('  return vec4f(shadeSurface(in, s) * s.alpha, 0.0);', '  return applyFog(vec4f(shadeSurface(in, s) * s.alpha, 0.0), in.clip);'),
];

const stretchText = new Map<number, string>();
const additiveText = new Map<number, string>();
const displayText = new Map<number, string>();

function forwardDisplayWgsl(features: number): string {
  const cached = displayText.get(features);
  if (cached !== undefined) return cached;

  const fog = (features & MODULE_FOG) !== 0;
  const exactGlass = (features & (MODULE_GLASS | MODULE_GLASS_FALLBACK)) === MODULE_GLASS;
  const base = forwardModuleWgsl((features & ~(MODULE_DISPLAY_COLOR | MODULE_FOG)) | (exactGlass ? MODULE_GLASS_DISPLAY : 0));
  const display = 'displaySurface(shadeSurface(in, s))';
  const fogMix = exactGlass ? 'fogFactor(in.clip) * (1.0 - s.glass.x * (1.0 - s.metallic))' : 'fogFactor(in.clip)';
  const surface = fog ? `mix(${display}, frame.fog.rgb, ${fogMix})` : display;
  const color = exactGlass ? `composeDisplayGlass(in, s, ${surface})` : surface;
  const glass = exactGlass ? /* wgsl */ `
fn composeDisplayGlass(in: VsOut, s: Surface, surface: vec3f) -> vec3f {
  let V = viewDirection(in.world);
  let transmitted = refractedColor(in, s, V, max(dot(s.n, V), 1e-4), true);
  return linearToSrgb(clamp(linearizeGlassColor(surface) + transmitted, vec3f(0.0), vec3f(1.0)));
}` : '';
  const helpers = DISPLAY_SURFACE_WGSL + (fog ? FOG_WGSL : '') + glass;
  const edits: (readonly [string, string, number])[] = [
    ['\n@fragment\nfn fs_opaque(', `\n${helpers}\n@fragment\nfn fs_opaque(`, 1],
    ['  return vec4f(shadeSurface(in, s), 1.0);', `  return vec4f(${color}, 1.0);`, 2],
    ['  return vec4f(shadeSurface(in, s) * s.alpha, s.alpha);', `  return vec4f(${color} * s.alpha, s.alpha);`, 1],
  ];
  if (fog) edits.push([FrameStruct.wgsl, FrameFogStruct.wgsl, 1]);
  if (features & MODULE_ADDITIVE) {
    edits.push(['  return vec4f(shadeSurface(in, s) * s.alpha, 0.0);', `  return vec4f(${color} * s.alpha, 0.0);`, 1]);
  }
  const text = editText(base, edits, 'display colour');
  displayText.set(features, text);
  return text;
}

const secondaryUvText = new Map<number, string>();

function forwardSecondaryUvWgsl(features: number): string {
  const cached = secondaryUvText.get(features);
  if (cached !== undefined) return cached;
  const placed = (features & MODULE_PLACED) !== 0;
  let text = forwardModuleWgsl(features & ~MODULE_SECONDARY_UV);
  text = text.replace(/(struct (?:StaticIn|SkinnedIn) \{)/g, '$1\n  @location(5) secondaryUv: vec2f,');
  text = text.replace('struct VsOut {', 'struct VsOut {\n  @location(7) secondaryUv: vec2f,');
  text = text.replace('bitangentSign: f32, uv: vec4f) -> VsOut', 'bitangentSign: f32, uv: vec4f, secondaryUv: vec2f) -> VsOut');
  text = text.replace('  o.tint = inst.tint;', '  o.secondaryUv = secondaryUv;\n  o.tint = inst.tint;');
  text = text.replace(/(finishVertex\([^\n]*), v\.uv\)/g, '$1, v.uv, v.secondaryUv)');
  text = text.replace('  let uv = in.uv.xy;', /* wgsl */ `  let uv = in.uv.xy;
  let alt = materials[${REGION_SECONDARY_UV}u * frame.counts.w + in.ids.x];
  let uvSlots = u32(${materialFloatsWgsl('alt', M_SECONDARY_SLOTS, 1)});
  let normalInput = select(uv, in.secondaryUv, (uvSlots & ${UV1_NORMAL}u) != 0u);
  let ormInput = select(uv, in.secondaryUv, (uvSlots & ${UV1_ORM}u) != 0u);
  let emissiveInput = select(uv, in.secondaryUv, (uvSlots & ${UV1_EMISSIVE}u) != 0u);`);
  if (placed) {
    for (const [slot, input] of [['Normal', 'normalInput'], ['Orm', 'ormInput'], ['Emissive', 'emissiveInput']]) {
      text = text.replace(new RegExp(`var uv${slot} = uv;`), `var uv${slot} = ${input};`);
      text = text.replace(new RegExp(`(uv${slot} = placeUv[^\n]*), uv\\);`), `$1, ${input});`);
    }
  } else {
    text = text.replace('normalTex, materialSampler, uv)', 'normalTex, materialSampler, normalInput)');
    text = text.replace('ormTex, materialSampler, uv)', 'ormTex, materialSampler, ormInput)');
    text = text.replace('emissiveTex, materialSampler, uv)', 'emissiveTex, materialSampler, emissiveInput)');
  }
  text = text.replace('    // Two-channel normal map', /* wgsl */ `    // The packed tangent frame belongs to the primary UVs. Recover the alternate frame from its own gradients.
    let dpX = dpdx(in.world);
    let dpY = dpdy(in.world);
    let duvX = dpdx(${placed ? 'uvNormal' : 'normalInput'});
    let duvY = dpdy(${placed ? 'uvNormal' : 'normalInput'});
    if ((uvSlots & ${UV1_NORMAL}u) != 0u) {
      let det = duvX.x * duvY.y - duvX.y * duvY.x;
      let u = (dpX * duvY.y - dpY * duvX.y) * sign(det);
      let v = (dpY * duvX.x - dpX * duvY.x) * sign(det);
      let planeU = u - ng * dot(ng, u);
      if (dot(planeU, planeU) > 0.0) {
        t = normalize(planeU);
        let side = cross(ng, t);
        b = select(side, -side, dot(side, v) < 0.0);
      }
    }
    // Two-channel normal map`);
  text = text.replace('  let specularUv =', /* wgsl */ `  let specularInput = select(uv, in.secondaryUv, (uvSlots & ${UV1_SPECULAR}u) != 0u);
  let colorInput = select(uv, in.secondaryUv, (uvSlots & ${UV1_SPECULAR_COLOR}u) != 0u);
  let colorUv = vec2f(dot(${materialFloatsWgsl('alt', MS_COLOR_UV_LINEAR, 4)}.xy, colorInput),
    dot(${materialFloatsWgsl('alt', MS_COLOR_UV_LINEAR, 4)}.zw, colorInput)) + ${materialFloatsWgsl('alt', MS_COLOR_UV_OFFSET, 2)};
  let specularUv =`);
  text = text.replace(/(let specularUv = [^;]*);/, line => line.replace(/, uv\)/g, ', specularInput)'));
  text = text.replace('specularColorTex, materialSampler, specularUv)', 'specularColorTex, materialSampler, colorUv)');
  for (const [texture, bit] of [['transmissionTex', UV1_TRANSMISSION], ['thicknessTex', UV1_THICKNESS]] as const) {
    text = text.replace(new RegExp(String.raw`(let coord = vec2f[^\n]*;\n      s\.glass\.[xy] \*= textureSample\(${texture})`), line =>
      line.replaceAll(', uv)', `, select(uv, in.secondaryUv, (uvSlots & ${bit}u) != 0u))`));
  }
  secondaryUvText.set(features, text);
  return text;
}

const impostorText = new Map<number, string>();
/**
 * The impostor composer (shaders/impostor-draw.wgsl.ts impostorForwardWgsl), loaded by loadImpostorText: a page whose
 * scenes draw no impostor never fetches its text.
 */
let impostorCompose: ((text: string) => string) | null = null;

/** Loads the impostor text (a dynamic import), which forwardModuleWgsl needs for MODULE_IMPOSTOR. Idempotent. */
export async function loadImpostorText(): Promise<void> {
  impostorCompose ??= (await import('./impostor-draw.wgsl.ts')).impostorForwardWgsl;
}

/** The text of the forward module with `features` (MODULE_*): the default text without any; built when first asked for. */
export function forwardModuleWgsl(features: number): string {
  // An impostor is composed onto the text with every other feature it can have (fog and display colour included).
  if (features & MODULE_IMPOSTOR) {
    const base = features & ~MODULE_IMPOSTOR;
    let text = impostorText.get(base);
    if (text === undefined) {
      if (impostorCompose === null) throw new Error('forward.wgsl.ts: the impostor text is not loaded (await loadImpostorText first)');
      impostorText.set(base, text = impostorCompose(forwardModuleWgsl(base)));
    }
    return text;
  }
  if (features & MODULE_SECONDARY_UV) return forwardSecondaryUvWgsl(features);
  // Display fog mixes after colour conversion, while each fragment still has its own depth and straight alpha.
  if (features & MODULE_DISPLAY_COLOR) return forwardDisplayWgsl(features);
  // Additive is made last of all: its piece is appended to the text with every other feature, fog included.
  if (features & MODULE_ADDITIVE) {
    const base = features & ~MODULE_ADDITIVE;
    let text = additiveText.get(base);
    if (text === undefined) additiveText.set(base, text = forwardModuleWgsl(base) + FORWARD_ADDITIVE_PIECE[base & MODULE_FOG ? 1 : 0]);
    return text;
  }
  // The animated base placement edits the sampling line of the text with every other feature but additive (fog included).
  if (features & MODULE_BASE_UV) {
    const base = features & ~MODULE_BASE_UV;
    let text = baseUvText.get(base);
    if (text === undefined) baseUvText.set(base, text = editText(forwardModuleWgsl(base), FORWARD_BASE_UV_EDITS, 'base placement'));
    return text;
  }
  // Fog is made from the text with every other feature but additive: with MODULE_STRETCH that is the stretch text, whose
  // appended piece is vertex code only, so the fog edits find their anchors in the base text exactly as often as
  // without it, and the fog stretch text is the fog text of the base with the same piece appended.
  if (features & MODULE_FOG) return forwardFogWgsl(features);
  // The coat edits the text with everything below it (glass excepted, which a coat refuses).
  if (features & MODULE_CLEARCOAT) return forwardClearcoatWgsl(features);
  if (features & MODULE_GLASS) return forwardGlassWgsl(features);
  if (features & MODULE_STRETCH) {
    const base = (features & ~MODULE_STRETCH) | MODULE_EXTENDED;
    let text = stretchText.get(base);
    if (text === undefined) stretchText.set(base, text = forwardModuleWgsl(base) + forwardStretchPiece((features & MODULE_MORPH) !== 0));
    return text;
  }
  const placed = (features & MODULE_PLACED) !== 0, morph = (features & MODULE_MORPH) !== 0, extended = morph || (features & MODULE_EXTENDED) !== 0;
  if (features & MODULE_SPECULAR) return forwardSpecularWgsl(placed, extended, morph);
  if (morph) return forwardMorphWgsl(placed);
  if (extended) return forwardExtendedWgsl(placed);
  return placed ? forwardPlacedWgsl() : FORWARD_TEXT;
}
