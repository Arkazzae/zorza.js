import { FRAME_WGSL } from '../src/render/material-layout.ts';
import { LIGHTS_WGSL } from '../src/render/lights.ts';
import { CompositeStruct, HistoryStruct, VolumeStruct } from '../src/render/volume-layout.ts';
import shadowSample from './shadow-sample.wgsl.ts';

// A spot or point light's view at a point of the medium: one comparison tap, the point moved towards the light by the
// view's depth bias in texels, so that a lit surface's own texels do not darken the medium just above it.
const localShadow = /* wgsl */ `fn volumeLocalShadow(info: vec4u, world: vec3f, L: vec3f, distance: f32) -> f32 {
  if (info.z == 0u) { return 1.0; }
  var view = (info.z & 63u) - 1u;
  if ((info.x & 255u) == LIGHT_POINT) { view += cubeFaceOf(-L); }
  let par = frame.shadowParams[view];
  let clip = frame.shadowMatrices[view] * vec4f(world + L * (par.w * par.y * distance), 1.0);
  let coord = clip.xyz / clip.w;
  return mix(shadowTap(coord.xy, frame.shadowRects[view], i32(par.x), coord.z), 1.0, f32(info.z >> 8u) / 255.0);
}

`;

// Beer-Lambert transport in steps that follow the grid texels a ray crosses. Distances along the normalised world
// ray are in metres even after transforming the ray into the density box.
export function volumeMarchWgsl(multisampled: boolean, shadows = false, localLights = false, coverage = false, sampledLocal = false, localShadows = false, masked = false, faded = false, sized = false): string {
  const opaque = multisampled ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const lighting = shadows || localLights ? FRAME_WGSL + LIGHTS_WGSL + '@group(0) @binding(7) var<uniform> frame: Frame;\n' : '';
  const cascadeCode = shadows || localShadows ? /* wgsl */ `
@group(0) @binding(8) var shadowAtlas: texture_depth_2d_array;
@group(0) @binding(9) var shadowSampler: sampler_comparison;
` + shadowSample : '';
  const updateShadow = shadows ? /* wgsl */ `
    if (volume.sunColor.w > 0.0 && i % shadowInterval == 0u) {
      // One read for the interval's steps, anywhere among them by the pixel's dither: reads held from fixed places
      // drew a beam's edge as spots. An interval of one step reads at the step itself.
      let at = t + ds * dither * f32(min(shadowInterval, count - i) - 1u);
      let depth = originDepth + at * dot(rayDirection, volume.cameraForward.xyz);
      let view = u32(volume.sunColor.w) - 1u;
      sceneShadow = cascadeShadow(view, origin + rayDirection * at, volume.sunDirection.xyz, volume.sunDirection.xyz, depth);
    }
` : '';
  const localCode = localLights ? /* wgsl */ `
@group(0) @binding(10) var<storage, read> localLightRecords: array<Light>;
@group(0) @binding(11) var<storage, read> clusterGrid: array<vec2u>;
@group(0) @binding(12) var<storage, read> clusterLights: array<u32>;${sized ? '\n@group(0) @binding(13) var<storage, read> localLightRadius: array<f32>;' : ''}

fn localRange(pixel: vec2f, depth: f32) -> vec2u {
  if (frame.clusterDims.w == 0u) { return vec2u(0u, frame.counts.x); }
  let dims = frame.clusterDims.xyz;
  let tile = min(vec2u(pixel * vec2f(dims.xy) * frame.viewport.zw), dims.xy - 1u);
  let slice = u32(clamp(floor(log2(depth) * frame.clusterDepth.y + frame.clusterDepth.z), 0.0, f32(dims.z - 1u)));
  return clusterGrid[(slice * dims.y + tile.y) * dims.x + tile.x];
}

${localShadows ? localShadow : ''}fn volumeLocalLights(world: vec3f, viewRay: vec3f, pixel: vec2f, depth: f32, g: f32) -> vec3f {
  let range = localRange(pixel, depth);
  var sum = vec3f(0.0);
  for (var i = 0u; i < range.y; i++) {
    var index = range.x + i;
    if (frame.clusterDims.w != 0u) { index = clusterLights[index]; }
    let light = localLightRecords[index];${masked ? '\n    if ((light.info.w & (u32(volume.ambient.y) | (u32(volume.ambient.z) << 16u))) == 0u) { continue; }' : ''}
    let delta = light.posRange.xyz - world;
    let d2 = max(dot(delta, delta), 1e-4);
    let r2 = light.posRange.w * light.posRange.w;
    if (d2 >= r2) { continue; }
    let L = delta * inverseSqrt(d2);
    let spot = clamp(dot(-L, light.dir.xyz) * light.dir.w + light.color.w, 0.0, 1.0);
    if (spot <= 0.0) { continue; }
    let attenuation = 1.0 - (d2 / r2) * (d2 / r2);
    let phase = (1.0 - g * g) * 0.0795774715 / pow(max(1e-6, 1.0 + g * g - 2.0 * g * dot(viewRay, L)), 1.5);
    let layer = frame.layers[light.info.y >> 2u][light.info.y & 3u];
    sum += light.color.rgb * (phase * attenuation * attenuation * spot * spot * layer / ${sized ? 'max(d2, localLightRadius[index])' : 'd2'})${localShadows ? '\n      * volumeLocalShadow(light.info, world, L, sqrt(d2))' : ''};
  }
  return sum;
}
` : '';
  // Split the visible interval into N equal light cells and count transport cells. Each light cell lasts
  // count integer ticks, each transport cell N ticks. Weight the common part so neither grid has to round
  // to a multiple of the other. The cached midpoint crosses transport boundaries without another light walk.
  const localState = !localLights ? '' : sampledLocal ? /* wgsl */ `
    let lightCount = u32(volume.ambient.x);
    let lightStep = (exit - entry) / f32(lightCount);
    var nextLight = 0u;
    var left = 0u;
    var incident = vec3f(0.0);` : 'var local = vec3f(0.0); let lightInterval = max(1u, count / max(1u, u32(volume.march.y)));';
  const updateLocal = !localLights ? '' : sampledLocal ? /* wgsl */ `
      var local = vec3f(0.0);
      var need = lightCount;
      while (need > 0u) {
        if (left == 0u) {
          let at = entry + (f32(nextLight) + 0.5) * lightStep;
          let depth = originDepth + at * dot(rayDirection, volume.cameraForward.xyz);
          incident = volumeLocalLights(origin + rayDirection * at, rayDirection, vec2f(fullPixel) + 0.5, depth, g);
          nextLight += 1u;
          left = count;
        }
        let overlap = min(left, need);
        local += incident * (f32(overlap) / f32(lightCount));
        left -= overlap;
        need -= overlap;
      }
` : /* wgsl */ `
    if (i % lightInterval == 0u) {
      let depth = originDepth + t * dot(rayDirection, volume.cameraForward.xyz);
      local = volumeLocalLights(worldPoint, rayDirection, vec2f(fullPixel) + 0.5, depth, g);
    }
`;
  return /* wgsl */ `
${lighting}${cascadeCode}${localCode}
${VolumeStruct.wgsl}
@group(0) @binding(0) var<uniform> volume: Volume;
var<private> originDepth: f32;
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

// The first sample's depth, as the composite reads it (and as WebGL 2 reads the one sample its depth blit keeps).
fn sceneDepth(pixel: vec2i) -> f32 {
  return textureLoad(opaqueDepth, pixel, 0);
}
fn unproject(uv: vec2f, depth: f32) -> vec3f {
  let p = volume.inverseViewProjection * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), depth, 1.0);
  return p.xyz / p.w;
}
// The unit direction of the view ray through uv. From the points at depths 0 and 1 without subtracting them
// (background.wgsl.ts worldDir): a difference of two world points near the camera loses the ray far from the origin.
fn viewRayDirection(uv: vec2f) -> vec3f {
  let far = volume.inverseViewProjection * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0);
  let depth = volume.inverseViewProjection[2];
  return normalize(far.xyz * depth.w - depth.xyz * far.w);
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
  ${coverage ? '@location(2) total: vec4f, @location(3) interval: vec4f,' : ''}
}

@fragment fn march(@builtin(position) pixel: vec4f) -> Result {
  let uv = pixel.xy / volume.size.zw;
  // The integer ratio selects the nearest full-resolution texel, with ties towards the top left.
  let fullPixel = (vec2i(pixel.xy * 2.0) * vec2i(volume.size.xy) - 1) / vec2i(volume.size.zw * 2.0);
  let stopDepth = sceneDepth(fullPixel);
  let origin = unproject(uv, 1.0);
  let rayDirection = viewRayDirection(uv);
  // The view depth the ray starts at: the near distance, but for a clipped view's tilted near plane.
  originDepth = volume.march.w;
  if (originDepth < 0.0) { originDepth = dot(origin, volume.cameraForward.xyz) + volume.cameraForward.w; }
  let boxOrigin = (volume.worldToBox * vec4f(origin, 1.0)).xyz;
  let boxDirection = (volume.worldToBox * vec4f(rayDirection, 0.0)).xyz;
  let hit = interval(boxOrigin, boxDirection);
  ${faded ? `// Metres from the eye to the near plane, where the ray starts: nearFade counts from the eye. The ray starts where
  // the medium does.
  let toNear = originDepth / dot(rayDirection, volume.cameraForward.xyz);
  let fade = vec2f(volume.worldToBox[0].w, volume.worldToBox[1].w);
  let entry = max(max(0.0, hit.x), fade.x - toNear);` : 'let entry = max(0.0, hit.x);'}
  var exit = hit.y;
  if (stopDepth > 0.0) {
    var toStop = dot(unproject(uv, stopDepth) - origin, rayDirection);
    // A tilted near plane's depth belongs to the ray it was taken on: the texel read gives the view depth on its own ray.
    if (volume.march.w < 0.0) {
      let stop = unproject((vec2f(fullPixel) + ${multisampled ? 'vec2f(0.375, 0.125)' : '0.5'}) / volume.size.xy, stopDepth);
      toStop = (dot(stop, volume.cameraForward.xyz) + volume.cameraForward.w - originDepth) / dot(rayDirection, volume.cameraForward.xyz);
    }
    exit = min(exit, toStop);
  }
  // A clipped view's ray that does not meet the plane ahead of the eye has its near point behind it: it sees nothing.
  if (originDepth <= 0.0) { exit = entry; }
  if (exit <= entry) {
    return Result(vec4f(0.0), vec4f(stopDepth, 0.0, 0.0, 0.0)${coverage ? ", vec4f(0.0), vec4f(-65504.0, 0.0, 0.0, 0.0)" : ""});
  }
  // The tier's count marches the grid's diagonal: a ray crossing fewer texels takes proportionally fewer steps. Its
  // chord through the box, not the part an opaque surface leaves, so the count does not change across a silhouette.
  var count = u32(volume.march.x);
  if (volume.chord.w > 0.0) {
    count = u32(clamp(ceil(length(boxDirection * volume.chord.xyz) * (hit.y - entry)), volume.chord.w, volume.march.x));
  }
  let ds = (exit - entry) / f32(count);
  let dither = fract(52.9829189 * fract(dot(pixel.xy, vec2f(0.06711056, 0.00583715)) + volume.march.z));
  var scatter = vec3f(0.0);
  var transmittance = 1.0;
  // With constant emission-to-extinction ratio, Beer–Lambert contributions telescope.
  // Retain the same jittered samples and opacity cutoff as the general transport loop.
  // Small nonzero extinction keeps the general loop’s near-transparent step approximation.
  if (all(volume.scattering.xyz == vec3f(0.0)) && volume.fog.w == 0.0
      && (volume.scattering.w == 0.0 || volume.scattering.w >= 0.01)) {
    var densityDistance = 0.0;
    for (var i = 0u; i < count; i++) {
      let t = entry + ds * (f32(i) + dither);
      densityDistance += sampleDensity(boxOrigin + boxDirection * t, origin + rayDirection * t)${faded ? ' * smoothstep(fade.x, fade.y, t + toNear)' : ''} * ds;
      if (densityDistance * volume.scattering.w > 6.907755) { break; }
    }
    transmittance = exp(-densityDistance * volume.scattering.w);
    if (volume.scattering.w > 0.0) {
      scatter = volume.emission.xyz * ((1.0 - transmittance) / volume.scattering.w);
    } else {
      scatter = volume.emission.xyz * densityDistance;
    }
  } else {
    let g = volume.emission.w;
    let mu = dot(rayDirection, volume.sunDirection.xyz);
    let phase = (1.0 - g * g) * 0.0795774715 / pow(max(1e-6, 1.0 + g * g - 2.0 * g * mu), 1.5);
    let sun = volume.sunColor.xyz * phase;
    let sunBox = (volume.worldToBox * vec4f(volume.sunDirection.xyz, 0.0)).xyz;
    var ambient = vec3f(0.0);
    if (volume.ambient.w > 0.0) { ambient = textureSampleLevel(ambientCube, linearClamp, -rayDirection, 0.0).rgb; }
    ${shadows ? 'var sceneShadow = 1.0; let shadowInterval = max(1u, count / 8u);' : ''}
    ${localState}
    for (var i = 0u; i < count; i++) {
      let t = entry + ds * (f32(i) + dither);
      let boxPoint = boxOrigin + boxDirection * t;
      let worldPoint = origin + rayDirection * t;
      ${updateShadow}${updateLocal}
      let densitySample = sampleDensity(boxPoint, worldPoint)${faded ? ' * smoothstep(fade.x, fade.y, t + toNear)' : ''};
      if (densitySample <= 0.0) { continue; }
      let sigma = densitySample * volume.scattering.w;
      let stepTransmittance = exp(-sigma * ds);
      var illumination = ambient${localLights ? ' + local' : ''};
      if (volume.sunDirection.w > 0.0) {
        illumination += sun * sunTransmission(boxPoint, sunBox, worldPoint)${shadows ? " * sceneShadow" : ""};
      }
      let source = volume.scattering.xyz * illumination * sigma + volume.emission.xyz * densitySample;
      var integral = ds;
      if (sigma > 1e-5) { integral = (1.0 - stepTransmittance) / sigma; }
      let viewDepth = originDepth + t * dot(rayDirection, volume.cameraForward.xyz);
      let fogDepth = viewDepth * volume.fog.w;
      let fogWeight = 1.0 - exp(-fogDepth * fogDepth);
      scatter += transmittance * mix(source * integral, volume.fog.xyz * (1.0 - stepTransmittance), fogWeight);
      transmittance *= stepTransmittance;
      if (transmittance < 0.001) { break; }
    }
  }
  let color = vec4f(scatter, 1.0 - transmittance);
  // Metres along the ray to view depth: view depth = near + metres * scale. Never 0 here, so w also marks the texel
  // as one whose ray meets the medium (the composite's fallback reads the entry's view depth from it).
  let scale = dot(rayDirection, volume.cameraForward.xyz);
  ${coverage ? `let nearest = -(originDepth + entry * scale);
  let farthest = originDepth + exit * scale;` : ''}
  return Result(color, vec4f(stopDepth, entry, exit, scale)${coverage ? ', color, vec4f(nearest, farthest, 0.0, 0.0)' : ''});
}
`;
}

export function volumeCompositeWgsl(multisampled: boolean, temporal = false): string {
  const opaque = multisampled ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const historyBlock = temporal ? /* wgsl */ `
${HistoryStruct.wgsl}@group(0) @binding(4) var<uniform> history: History;
@group(0) @binding(5) var lastVolume: texture_2d<f32>;
@group(0) @binding(6) var historySampler: sampler;

fn volumeWorld(uv: vec2f, d: f32) -> vec3f {
  let p = history.inverse * vec4f(2.0 * uv.x - 1.0, 1.0 - 2.0 * uv.y, d, 1.0);
  return p.xyz / p.w;
}
// As the march's viewRayDirection.
fn historyRayDirection(uv: vec2f) -> vec3f {
  let far = history.inverse * vec4f(2.0 * uv.x - 1.0, 1.0 - 2.0 * uv.y, 0.0, 1.0);
  let depth = history.inverse[2];
  return normalize(far.xyz * depth.w - depth.xyz * far.w);
}

fn stabilize(current: vec4f, pixel: vec2f, center: vec2i, high: vec2i) -> vec4f {
  if (history.options.x == 0.0) { return current; }
  let metadata = textureLoad(depths, center, 0);
  if (metadata.w == 0.0) { return current; }
  let uv = pixel / composite.size.xy;
  let begin = volumeWorld(uv, 1.0);
  let rayDirection = historyRayDirection(uv);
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
${CompositeStruct.wgsl}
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

// The first sample's depth (as the WebGL 2 composite reads the one sample its depth blit keeps): one fragment covers
// every sample of the pixel, which the samples' nearest depth fits no better, and each further sample is a load.
fn sceneDepth(pixel: vec2i) -> f32 {
  return textureLoad(opaqueDepth, pixel, 0);
}
// \`at\` is the full-resolution position z was read at, which a clipped view's depth depends on.
fn viewDepth(z: f32, at: vec2f) -> f32 {
  let p = composite.projectionDepth;
  let ray = (at / composite.size.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0) + composite.tilt.zw) * composite.tilt.xy;
  return (p.x - z * p.y) / max(p.z - z * p.w - (ray.x + ray.y), 1e-6);
}

@fragment fn blend(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let p = pixel.xy * composite.size.zw / composite.size.xy - 0.5;
  let origin = vec2i(floor(p));
  let fraction = fract(p);
  let depth = viewDepth(sceneDepth(vec2i(pixel.xy)), pixel.xy);
  let high = vec2i(composite.size.zw) - 1;
  var sum = vec4f(0.0);
  var normalization = 0.0;
  // A pixel no tap shares a surface with (an opaque feature thinner than the march spacing) takes the tap nearest it
  // in depth: the depth weights alone would drop the medium in front of it. A pixel in front of that tap's entry
  // into the medium has none in front of it.
  var nearest = vec4f(0.0);
  var nearestDistance = 1.0e30;
  var nearestEntry = 0.0;
  let near = viewDepth(1.0, pixel.xy);
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let coord = clamp(origin + vec2i(x, y), vec2i(0), high);
      let metadata = textureLoad(depths, coord, 0);
      // The full-resolution texel the march read for this one.
      let read = ((coord * 2 + 1) * vec2i(composite.size.xy) - 1) / vec2i(composite.size.zw * 2.0);
      let coarseDepth = viewDepth(metadata.r, vec2f(read) + 0.5);
      let distance = abs(coarseDepth - depth);
      let rel = max(0.005 * min(depth, coarseDepth), 0.02);
      let weight = (1.0 - abs(f32(x) - fraction.x)) * (1.0 - abs(f32(y) - fraction.y)) * exp(-distance / rel);
      let tap = textureLoad(scattered, coord, 0);
      sum += tap * weight;
      normalization += weight;
      if (distance < nearestDistance) {
        nearest = tap;
        nearestDistance = distance;
        nearestEntry = near + metadata.g * metadata.w;
      }
    }
  }
  let fallback = select(nearest, vec4f(0.0), depth < nearestEntry);
  let current = select(fallback, sum / max(normalization, 1e-5), normalization >= 1e-5);
  return ${temporal ? 'stabilize(current, pixel.xy, clamp(vec2i(p + 0.5), vec2i(0), high), high)' : 'current'};
}
`;
}
