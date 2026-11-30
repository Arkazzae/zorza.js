// Forward HDR shading. One module, all variants as entry points:
// vertex {vs_static, vs_skinned} × fragment {fs_opaque, fs_mask, fs_blend}.
// Per-draw data comes from instances[instance_index]; there are no
// per-object uniforms. The material texture set specialises the fragment
// stage through pipeline-overridable constants (MAP_*, forward-pipelines.ts
// TEX_*): a slot without a texture is not sampled and costs nothing.

import common from './common.wgsl.ts';
import pbr from './pbr.wgsl.ts';
import shadowSample from './shadow-sample.wgsl.ts';

export default /* wgsl */ `
${common}
${pbr}
${shadowSample}

// Which material textures the pipeline samples (the material's texture set; forward-pipelines.ts).
override MAP_BASE: bool = true;
override MAP_NORMAL: bool = true;
override MAP_ORM: bool = true;
override MAP_EMISSIVE: bool = true;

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
  o.tint = inst.tint;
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
  let uv = in.uv.xy;
  var baseTex = vec4f(1.0);
  if (MAP_BASE) { baseTex = textureSample(baseColorTex, materialSampler, uv); }
  var orm = vec3f(1.0);
  if (MAP_ORM) { orm = textureSample(ormTex, materialSampler, uv).rgb; }
  var emissiveTexel = vec3f(1.0);
  if (MAP_EMISSIVE) { emissiveTexel = textureSample(emissiveTex, materialSampler, uv).rgb; }

  var s: Surface;
  let base = baseTex * m.baseColor * in.tint;
  s.base = base.rgb;
  s.alpha = base.a;

  var ng = normalize(in.normal);
  if (MAP_NORMAL) {
    let nTex = textureSample(normalTex, materialSampler, uv).xy;
    var t = in.tangent.xyz;
    t = normalize(t - ng * dot(ng, t));
    var b = in.tangent.w * cross(ng, t);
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

  s.roughness = specularAA(ng, clamp(m.pbr.x * orm.g, MIN_ROUGHNESS, 1.0));
  s.metallic = clamp(m.pbr.y * orm.b, 0.0, 1.0);
  s.occlusion = 1.0 + m.pbr.w * (orm.r - 1.0);
  s.emissive = m.emissive.rgb * emissiveTexel;
  return s;
}

// Local light walk: the flat list, or, when frame.clusterDims.w is set, the
// froxel of this fragment (cluster-grid.ts): tile from the pixel position,
// slice from the view depth (near / z with the infinite reverse-Z projection).
// Both walks visit lights in ascending index order, so they sum identically.
fn lightRange(clip: vec4f) -> vec2u {
  if (frame.clusterDims.w == 0u) { return vec2u(0u, frame.counts.x); }
  let dims = frame.clusterDims.xyz;
  let tile = min(vec2u(clip.xy * vec2f(dims.xy) * frame.viewport.zw), dims.xy - 1u);
  let depth = frame.camera.w / clip.z;
  let slice = u32(clamp(floor(log2(depth) * frame.clusterDepth.y + frame.clusterDepth.z), 0.0, f32(dims.z - 1u)));
  return clusterGrid[(slice * dims.y + tile.y) * dims.x + tile.x];
}

fn lightIndex(first: u32, k: u32) -> u32 {
  if (frame.clusterDims.w == 0u) { return first + k; }
  return clusterLights[first + k];
}

fn brdf(N: vec3f, V: vec3f, L: vec3f, NoV: f32, NoL: f32, a: f32, f0: vec3f, diffuseColor: vec3f) -> vec3f {
  let H = normalize(L + V);
  let NoH = clamp(dot(N, H), 0.0, 1.0);
  let VoH = clamp(dot(V, H), 0.0, 1.0);
  let F = F_Schlick(f0, VoH);
  let spec = F * (D_GGX(NoH, a) * V_SmithGGXCorrelated(NoV, NoL, a));
  let diff = (vec3f(1.0) - F) * diffuseColor * (1.0 / PI);
  return (diff + spec) * NoL;
}

fn shadeSurface(in: VsOut, s: Surface) -> vec3f {
  let P = in.world;
  let V = normalize(frame.camera.xyz - P);
  let N = s.n;
  let NoV = max(dot(N, V), 1e-4);
  let a = s.roughness * s.roughness;
  let f0 = mix(vec3f(0.04), s.base, s.metallic);
  let diffuseColor = s.base * (1.0 - s.metallic);

  var direct = vec3f(0.0);
  let range = lightRange(in.clip);
  for (var k = 0u; k < range.y; k++) {
    let li = lightIndex(range.x, k);
    // Range test first, from one vec4: most lights of a flat list are out of range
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
    direct += brdf(N, V, L, NoV, NoL, a, f0, diffuseColor) * radiance;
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
    if (light.info.z != 0u) { radiance *= cascadeShadow(light.info.z - 1u, P, s.ng, L, frame.camera.w / in.clip.z); }
    direct += brdf(N, V, L, NoV, NoL, a, f0, diffuseColor) * radiance;
  }

  // Indirect: baked per-layer lightmaps when present, else the environment cube. An environment
  // at intensity 0 contributes exactly nothing, so it is not sampled (a uniform branch).
  let lightmapped = (in.ids.y & INSTANCE_FLAG_LIGHTMAP) != 0u;
  let envOn = frame.exposure.y > 0.0;
  if (!lightmapped && !envOn) { return direct + s.emissive; }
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
    indirectDiffuse = textureSampleLevel(envCube, envSampler, N, maxMip).rgb * frame.exposure.y;
  }
  var prefiltered = vec3f(0.0);
  if (envOn) {
    let R = reflect(-V, N);
    prefiltered = textureSampleLevel(envCube, envSampler, R, s.roughness * maxMip).rgb * frame.exposure.y;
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
