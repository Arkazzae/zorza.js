import { FACE_DIRECTION_WGSL } from './ambient.wgsl.ts';
import { ENVIRONMENT_BRDF_SIZE, MIN_ROUGHNESS } from '../src/render/material-layout.ts';

export const ENV_GRID_SIZE = 32;

/** Face renders for reprojecting linear radiance and building the GGX and irradiance cubes. */
export default /* wgsl */ `
const PI: f32 = 3.141592653589793;
const GRID_SIZE: u32 = ${ENV_GRID_SIZE}u;
const SAMPLE_COUNT: u32 = 512u;

@group(0) @binding(0) var sourceSampler: sampler;
@group(0) @binding(1) var panorama: texture_2d<f32>;
@group(0) @binding(2) var sourceCube: texture_cube<f32>;
// Reprojection: cos(yaw), sin(yaw), source LOD, radiance limit.
// Filtering: perceptual roughness, average source texel solid angle, unused, unused.
@group(0) @binding(3) var<uniform> params: vec4f;
@group(0) @binding(4) var<storage, read> sourceDirections: array<vec4f>;
@group(0) @binding(5) var sourceGrid: texture_2d_array<f32>;

struct FaceOut {
  @builtin(position) position: vec4f,
  @location(0) dir: vec3f,
}

${FACE_DIRECTION_WGSL}

@vertex
fn vs_face(@builtin(vertex_index) i: u32, @builtin(instance_index) face: u32) -> FaceOut {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: FaceOut;
  out.position = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
  out.dir = faceDirection(face, uv.x * 2.0 - 1.0, uv.y * 2.0 - 1.0);
  return out;
}

fn sourceDirection(dir: vec3f) -> vec3f {
  let d = normalize(dir);
  return vec3f(params.x * d.x - params.y * d.z, d.y, params.y * d.x + params.x * d.z);
}

@fragment
fn fs_panorama(in: FaceOut) -> @location(0) vec4f {
  let d = sourceDirection(in.dir);
  let uv = vec2f(atan2(d.z, d.x) / (2.0 * PI) + 0.5, acos(clamp(d.y, -1.0, 1.0)) / PI);
  return vec4f(min(textureSampleLevel(panorama, sourceSampler, uv, params.z).rgb, vec3f(params.w)), 1.0);
}

@fragment
fn fs_cube(in: FaceOut) -> @location(0) vec4f {
  let rgb = textureSampleLevel(sourceCube, sourceSampler, sourceDirection(in.dir), params.z).rgb;
  return vec4f(min(rgb, vec3f(params.w)), 1.0);
}

// N = V in the split-sum approximation. At roughness 1 the GGX term is constant, so this
// same integral gives cosine-weighted irradiance / π. Normalise by the measured weight to
// preserve constant radiance exactly even at the finite integration resolution.
fn integrateGrid(n: vec3f, alpha2: f32) -> vec3f {
  var sum = vec3f(0.0);
  var weights = 0.0;
  for (var face = 0u; face < 6u; face++) {
    for (var i = 0u; i < GRID_SIZE * GRID_SIZE; i++) {
      let sampleDirection = sourceDirections[face * GRID_SIZE * GRID_SIZE + i];
      let NoL = dot(n, sampleDirection.xyz);
      if (NoL > 0.0) {
        let NoH2 = (1.0 + NoL) * 0.5;
        let denom = NoH2 * (alpha2 - 1.0) + 1.0;
        let weight = NoL * sampleDirection.w / (denom * denom);
        let cell = vec2i(i32(i % GRID_SIZE), i32(i / GRID_SIZE));
        sum += weight * textureLoad(sourceGrid, cell, i32(face), 0).rgb;
        weights += weight;
      }
    }
  }
  return sum / weights;
}

// Filtered GGX importance sampling for sharp lobes. Read a lower-resolution source mip
// where a sample represents a wider solid angle, avoiding isolated hot texel artifacts.
fn integrateSamples(n: vec3f, alpha2: f32) -> vec3f {
  let up = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(n.z) > 0.99);
  let tangent = normalize(cross(up, n));
  let bitangent = cross(n, tangent);
  var sum = vec3f(0.0);
  var weights = 0.0;
  for (var i = 0u; i < SAMPLE_COUNT; i++) {
    let xi = f32(reverseBits(i)) * 2.3283064365386963e-10;
    let phi = 2.0 * PI * (f32(i) + 0.5) / f32(SAMPLE_COUNT);
    let cosTheta = sqrt((1.0 - xi) / (1.0 + (alpha2 - 1.0) * xi));
    let sinTheta = sqrt(max(1.0 - cosTheta * cosTheta, 0.0));
    let h = cosTheta * n + sinTheta * (cos(phi) * tangent + sin(phi) * bitangent);
    let l = 2.0 * cosTheta * h - n;
    let NoL = dot(n, l);
    if (NoL > 0.0) {
      let denom = cosTheta * cosTheta * (alpha2 - 1.0) + 1.0;
      let pdf = alpha2 / (4.0 * PI * denom * denom);
      let sampleArea = 1.0 / (f32(SAMPLE_COUNT) * pdf);
      let lod = max(0.0, 0.5 * log2(sampleArea / params.y));
      sum += NoL * textureSampleLevel(sourceCube, sourceSampler, l, lod).rgb;
      weights += NoL;
    }
  }
  return sum / weights;
}

@fragment
fn fs_prefilter(in: FaceOut) -> @location(0) vec4f {
  let n = normalize(in.dir);
  let alpha = params.x * params.x;
  let alpha2 = alpha * alpha;
  if (params.x >= 0.2) { return vec4f(integrateGrid(n, alpha2), 1.0); }
  return vec4f(integrateSamples(n, alpha2), 1.0);
}

// Numerical split-sum DFG for height-correlated Smith GGX, shared by every custom environment.
// Sample visible GGX normals (Heitz 2018). In those coordinates the weight of an outgoing ray
// above the horizon is G2 / G1(V), or (1 + Λ(V)) / (1 + Λ(V) + Λ(L)).
fn smithLambda(mu: f32, alpha2: f32) -> f32 {
  return 0.5 * (sqrt(alpha2 + (1.0 - alpha2) * mu * mu) / mu - 1.0);
}

@fragment
fn fs_environment_brdf(in: FaceOut) -> @location(0) vec4f {
  let uv = (in.position.xy - vec2f(0.5)) / ${ENVIRONMENT_BRDF_SIZE - 1}.0;
  let NoV = max(uv.x * uv.x, 1e-4);
  let roughness = mix(${MIN_ROUGHNESS}, 1.0, uv.y);
  let alpha = roughness * roughness;
  let alpha2 = alpha * alpha;
  let v = vec3f(sqrt(1.0 - NoV * NoV), 0.0, NoV);
  let vh = normalize(vec3f(alpha * v.x, 0.0, v.z));
  let tangent = vec3f(0.0, 1.0, 0.0);
  let bitangent = vec3f(-vh.z, 0.0, vh.x);
  let projected = 0.5 * (1.0 + vh.z);
  let viewWeight = 1.0 + smithLambda(NoV, alpha2);
  const N: u32 = 2048u;
  var total = vec2f(0.0);
  for (var i = 0u; i < N; i++) {
    let radius = sqrt((f32(i) + 0.5) / f32(N));
    let phi = 2.0 * PI * f32(reverseBits(i)) * 2.3283064365386963e-10;
    let t = radius * cos(phi);
    let s = mix(sqrt(max(0.0, 1.0 - t * t)), radius * sin(phi), projected);
    let nh = t * tangent + s * bitangent + sqrt(max(0.0, 1.0 - t * t - s * s)) * vh;
    let h = normalize(vec3f(alpha * nh.xy, max(0.0, nh.z)));
    let VoH = clamp(dot(v, h), 0.0, 1.0);
    let NoL = 2.0 * VoH * h.z - NoV;
    if (NoL > 0.0) {
      let weight = viewWeight / (viewWeight + smithLambda(NoL, alpha2));
      let w = 1.0 - VoH;
      total += weight * vec2f(1.0, w * w * w * w * w);
    }
  }
  return vec4f(total / f32(N), 0.0, 1.0);
}
` as string;
