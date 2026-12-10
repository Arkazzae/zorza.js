import { FRAME_WGSL } from '../src/render/frame-uniforms.ts';
import { LIGHTS_WGSL } from '../src/render/lights.ts';
import shadowSample from './shadow-sample.wgsl.ts';

// Fixed-step Beer-Lambert transport. Distances along the normalised world ray
// are in metres even after transforming the ray into the density box.
export function volumeMarchWgsl(multisampled: boolean, shadows = false): string {
  const opaque = multisampled ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depth = multisampled ? /* wgsl */ `
  var depth = 0.0;
  let samples = textureNumSamples(opaqueDepth);
  for (var i = 0u; i < samples; i++) {
    depth = max(depth, textureLoad(opaqueDepth, pixel, i32(i)));
  }
  return depth;` : 'return textureLoad(opaqueDepth, pixel, 0);';
  const cascadeCode = shadows ? FRAME_WGSL + LIGHTS_WGSL + /* wgsl */ `
@group(0) @binding(7) var<uniform> frame: Frame;
@group(0) @binding(8) var shadowAtlas: texture_depth_2d_array;
@group(0) @binding(9) var shadowSampler: sampler_comparison;
` + shadowSample : '';
  const updateShadow = shadows ? /* wgsl */ `
    if (volume.sunColor.w > 0.0 && i % shadowInterval == 0u) {
      let depth = volume.march.w + t * dot(rayDirection, volume.cameraForward.xyz);
      let view = u32(volume.sunColor.w) - 1u;
      sceneShadow = cascadeShadow(view, worldPoint, volume.sunDirection.xyz, volume.sunDirection.xyz, depth);
    }
` : '';
  return /* wgsl */ `
${cascadeCode}
struct Volume {
  inverseViewProjection: mat4x4f,
  worldToBox: mat4x4f,
  scattering: vec4f,
  emission: vec4f,
  sunDirection: vec4f,
  sunColor: vec4f,
  ambient: vec4f,
  fog: vec4f,
  cameraForward: vec4f,
  // full target size, low-resolution rendered size
  size: vec4f,
  // transport steps, sun-shadow steps, dither seed, near distance
  march: vec4f,
  detail: vec4f,
}

@group(0) @binding(0) var<uniform> volume: Volume;
@group(0) @binding(1) var density: texture_3d<f32>;
@group(0) @binding(2) var linearClamp: sampler;
@group(0) @binding(3) var opaqueDepth: ${opaque};
@group(0) @binding(4) var ambientCube: texture_cube<f32>;
@group(0) @binding(5) var detailDensity: texture_3d<f32>;
@group(0) @binding(6) var detailSampler: sampler;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let x = f32((i << 1) & 2u);
  let y = f32(i & 2u);
  return vec4f(2.0 * x - 1.0, 1.0 - 2.0 * y, 0.0, 1.0);
}

fn sceneDepth(pixel: vec2i) -> f32 {
  ${depth}
}
fn unproject(uv: vec2f, depth: f32) -> vec3f {
  let p = volume.inverseViewProjection * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), depth, 1.0);
  return p.xyz / p.w;
}

// Slab clipping with an explicit parallel-axis test. The box spans [-1, 1].
fn interval(origin: vec3f, direction: vec3f) -> vec2f {
  var bounds = vec2f(-1.0e30, 1.0e30);
  for (var axis = 0; axis < 3; axis++) {
    let v = direction[axis];
    let p = origin[axis];
    if (abs(v) < 1e-12) {
      if (abs(p) > 1.0) { return vec2f(1.0, -1.0); }
    } else {
      let a = (-1.0 - p) / v;
      let b = (1.0 - p) / v;
      bounds = vec2f(max(bounds.x, min(a, b)), min(bounds.y, max(a, b)));
    }
  }
  return bounds;
}

fn sampleDensity(p: vec3f, world: vec3f) -> f32 {
  var d = textureSampleLevel(density, linearClamp, p * 0.5 + 0.5, 0.0).r;
  if (volume.detail.w > 0.0) {
    d *= textureSampleLevel(detailDensity, detailSampler, world * volume.detail.w + volume.detail.xyz, 0.0).r;
  }
  return d;
}

fn sunTransmission(p: vec3f, direction: vec3f, world: vec3f) -> f32 {
  let count = u32(volume.march.y);
  if (count == 0u) { return 1.0; }
  let ds = max(0.0, interval(p, direction).y) / f32(count);
  var sum = 0.0;
  for (var j = 0u; j < count; j++) {
    let t = ds * (f32(j) + 0.5);
    sum += sampleDensity(p + direction * t, world + volume.sunDirection.xyz * t);
  }
  return exp(-sum * ds * volume.scattering.w);
}

struct Result {
  @location(0) color: vec4f,
  // Device depth, entry and exit metres along the view ray, populated flag.
  @location(1) depth: vec4f,
}

@fragment fn march(@builtin(position) pixel: vec4f) -> Result {
  let uv = pixel.xy / volume.size.zw;
  let fullPixel = vec2i(uv * volume.size.xy);
  let stopDepth = sceneDepth(fullPixel);
  let origin = unproject(uv, 1.0);
  let rayDirection = normalize(unproject(uv, 0.5) - origin);
  let boxOrigin = (volume.worldToBox * vec4f(origin, 1.0)).xyz;
  let boxDirection = (volume.worldToBox * vec4f(rayDirection, 0.0)).xyz;
  let hit = interval(boxOrigin, boxDirection);
  let entry = max(0.0, hit.x);
  var exit = hit.y;
  if (stopDepth > 0.0) {
    exit = min(exit, dot(unproject(uv, stopDepth) - origin, rayDirection));
  }
  if (exit <= entry) {
    return Result(vec4f(0.0), vec4f(stopDepth, 0.0, 0.0, 0.0));
  }
  let count = u32(volume.march.x);
  let ds = (exit - entry) / f32(count);
  let dither = fract(52.9829189 * fract(dot(pixel.xy, vec2f(0.06711056, 0.00583715)) + volume.march.z));
  let g = volume.emission.w;
  let mu = dot(rayDirection, volume.sunDirection.xyz);
  let phase = (1.0 - g * g) * 0.0795774715 / pow(max(1e-6, 1.0 + g * g - 2.0 * g * mu), 1.5);
  let sun = volume.sunColor.xyz * phase;
  let sunBox = (volume.worldToBox * vec4f(volume.sunDirection.xyz, 0.0)).xyz;
  var ambient = vec3f(0.0);
  if (volume.ambient.w > 0.0) { ambient = textureSampleLevel(ambientCube, linearClamp, -rayDirection, 0.0).rgb; }
  var scatter = vec3f(0.0);
  var transmittance = 1.0;
  ${shadows ? 'var sceneShadow = 1.0; let shadowInterval = max(1u, count / 8u);' : ''}
  for (var i = 0u; i < count; i++) {
    let t = entry + ds * (f32(i) + dither);
    let boxPoint = boxOrigin + boxDirection * t;
    let worldPoint = origin + rayDirection * t;
    ${updateShadow}
    let densitySample = sampleDensity(boxPoint, worldPoint);
    if (densitySample <= 0.0) { continue; }
    let sigma = densitySample * volume.scattering.w;
    let stepTransmittance = exp(-sigma * ds);
    var illumination = ambient;
    if (volume.sunDirection.w > 0.0) {
      illumination += sun * sunTransmission(boxPoint, sunBox, worldPoint)${shadows ? " * sceneShadow" : ""};
    }
    let source = volume.scattering.xyz * illumination * sigma + volume.emission.xyz * densitySample;
    var integral = ds;
    if (sigma > 1e-5) { integral = (1.0 - stepTransmittance) / sigma; }
    let viewDepth = volume.march.w + t * dot(rayDirection, volume.cameraForward.xyz);
    let fogDepth = viewDepth * volume.fog.w;
    let fogWeight = 1.0 - exp(-fogDepth * fogDepth);
    scatter += transmittance * mix(source * integral, volume.fog.xyz * (1.0 - stepTransmittance), fogWeight);
    transmittance *= stepTransmittance;
    if (transmittance < 0.001) { break; }
  }
  return Result(vec4f(scatter, 1.0 - transmittance), vec4f(stopDepth, entry, exit, 1.0));
}
`;
}

export function volumeCompositeWgsl(multisampled: boolean, temporal = false): string {
  const opaque = multisampled ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depth = multisampled ? /* wgsl */ `
  var depth = 0.0;
  let samples = textureNumSamples(opaqueDepth);
  for (var i = 0u; i < samples; i++) {
    depth = max(depth, textureLoad(opaqueDepth, pixel, i32(i)));
  }
  return depth;` : 'return textureLoad(opaqueDepth, pixel, 0);';
  const historyBlock = temporal ? /* wgsl */ `
struct History {
  previous: mat4x4f,
  inverse: mat4x4f,
  options: vec4f,
}
@group(0) @binding(4) var<uniform> history: History;
@group(0) @binding(5) var lastVolume: texture_2d<f32>;
@group(0) @binding(6) var historySampler: sampler;

fn volumeWorld(uv: vec2f, d: f32) -> vec3f {
  let p = history.inverse * vec4f(2.0 * uv.x - 1.0, 1.0 - 2.0 * uv.y, d, 1.0);
  return p.xyz / p.w;
}

fn stabilize(current: vec4f, pixel: vec2f, center: vec2i, high: vec2i) -> vec4f {
  if (history.options.x == 0.0) { return current; }
  let metadata = textureLoad(depths, center, 0);
  if (metadata.w == 0.0) { return current; }
  let uv = pixel / composite.size.xy;
  let begin = volumeWorld(uv, 1.0);
  let rayDirection = normalize(volumeWorld(uv, 0.5) - begin);
  let world = begin + rayDirection * ((metadata.y + metadata.z) * 0.5);
  let projected = history.previous * vec4f(world, 1.0);
  if (projected.w <= 0.0) { return current; }
  let lastUv = (projected.xy / projected.w) * vec2f(0.5, -0.5) + 0.5;
  if (any(lastUv < vec2f(0.0)) || any(lastUv > vec2f(1.0))) { return current; }
  var lo = current;
  var hi = current;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let value = textureLoad(scattered, clamp(center + vec2i(x, y), vec2i(0), high), 0);
      lo = min(lo, value);
      hi = max(hi, value);
    }
  }
  let extent = vec2f(textureDimensions(lastVolume));
  let sampleUv = clamp(lastUv * composite.size.zw, vec2f(0.5), composite.size.zw - 0.5) / extent;
  return mix(current, clamp(textureSampleLevel(lastVolume, historySampler, sampleUv, 0.0), lo, hi), 0.8);
}
` : '';
  return /* wgsl */ `
struct Composite {
  size: vec4f,
  // projection depth coefficients: 14, 15, 10, 11 (column-major).
  projectionDepth: vec4f,
}

@group(0) @binding(0) var<uniform> composite: Composite;
@group(0) @binding(1) var scattered: texture_2d<f32>;
@group(0) @binding(2) var depths: texture_2d<f32>;
@group(0) @binding(3) var opaqueDepth: ${opaque};
${historyBlock}
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let x = f32((i << 1) & 2u);
  let y = f32(i & 2u);
  return vec4f(2.0 * x - 1.0, 1.0 - 2.0 * y, 0.0, 1.0);
}

fn sceneDepth(pixel: vec2i) -> f32 {
  ${depth}
}
fn viewDepth(z: f32) -> f32 {
  let p = composite.projectionDepth;
  return (p.x - z * p.y) / max(p.z - z * p.w, 1e-6);
}

@fragment fn blend(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let p = pixel.xy * composite.size.zw / composite.size.xy - 0.5;
  let origin = vec2i(floor(p));
  let fraction = fract(p);
  let depth = viewDepth(sceneDepth(vec2i(pixel.xy)));
  let high = vec2i(composite.size.zw) - 1;
  var sum = vec4f(0.0);
  var normalization = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let coord = clamp(origin + vec2i(x, y), vec2i(0), high);
      let coarseDepth = viewDepth(textureLoad(depths, coord, 0).r);
      let distance = abs(coarseDepth - depth);
      let rel = max(0.005 * min(depth, coarseDepth), 0.02);
      let weight = (1.0 - abs(f32(x) - fraction.x)) * (1.0 - abs(f32(y) - fraction.y)) * exp(-distance / rel);
      sum += textureLoad(scattered, coord, 0) * weight;
      normalization += weight;
    }
  }
  let current = sum / max(normalization, 1e-5);
  return ${temporal ? 'stabilize(current, pixel.xy, clamp(vec2i(p + 0.5), vec2i(0), high), high)' : 'current'};
}
`;
}
