import { FRAME_GLSL, TABLE_GLSL } from './common.glsl.ts';
import { LIGHT_POINT, LightStruct } from '../../src/render/lights.ts';
import { glslBlock, glslStruct, glslTableReader } from '../../src/render/gl/struct-glsl.ts';
import { CompositeStruct, HistoryStruct, VolumeStruct } from '../../src/render/volume-layout.ts';
import { SHADOW_SAMPLE_GLSL } from './shadow-sample.glsl.ts';
import { froxelGlsl } from './froxel.glsl.ts';

export const VOLUME_VERTEX_GLSL: string = /* glsl */ `#version 300 es

void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(2.0 * p - 1.0, 0.0, 1.0);
}
`;

// As the WGSL volumeLocalShadow (volume.wgsl.ts).
const localShadow = /* glsl */ `float volumeLocalShadow(uvec4 info, vec3 world, vec3 L, float distance) {
  if (info.z == 0u) return 1.0;
  uint view = (info.z & 63u) - 1u;
  if ((info.x & 255u) == ${LIGHT_POINT}u) view += cubeFaceOf(-L);
  vec4 par = frame.shadowParams[view];
  vec4 clip = frame.shadowMatrices[view] * vec4(world + L * (par.w * par.y * distance), 1.0);
  vec3 coord = clip.xyz / clip.w;
  return mix(shadowTap(coord.xy, frame.shadowRects[view], par.x, coord.z), 1.0, float(info.z >> 8u) / 255.0);
}
`;

export function volumeMarchGlsl(sdr: boolean, shadows = false, localLights = false, sampledLocal = false, localShadows = false, masked = false, faded = false, sized = false): string {
  const updateShadow = shadows ? /* glsl */ `
    if (volume.sunColor.w > 0.0 && i % shadowInterval == 0) {
      // As the WGSL march: one read for the interval's steps, anywhere among them by the pixel's dither.
      float at = t + ds * dither * float(min(shadowInterval, count - i) - 1);
      float depth = originDepth + at * dot(rayDirection, volume.cameraForward.xyz);
      uint view = uint(volume.sunColor.w) - 1u;
      sceneShadow = cascadeShadow(view, origin + rayDirection * at, volume.sunDirection.xyz, volume.sunDirection.xyz, depth);
    }
` : '';
  // Same integer overlap weights as volume.wgsl.ts. Sample each light interval only once.
  const localState = !localLights ? '' : sampledLocal ? /* glsl */ `
    int lightCount = int(volume.ambient.x);
    float lightStep = (exit - entry) / float(lightCount);
    int nextLight = 0, left = 0;
    vec3 incident = vec3(0.0);` : 'vec3 local = vec3(0.0); int lightInterval = max(1, count / max(1, int(volume.march.y)));';
  const updateLocal = !localLights ? '' : sampledLocal ? /* glsl */ `
      vec3 local = vec3(0.0);
      int need = lightCount;
      while (need > 0) {
        if (left == 0) {
          float at = entry + (float(nextLight) + 0.5) * lightStep;
          incident = volumeLocalLights(origin + rayDirection * at, rayDirection, originDepth + at * dot(rayDirection, volume.cameraForward.xyz), g);
          nextLight++;
          left = count;
        }
        int overlap = min(left, need);
        local += incident * (float(overlap) / float(lightCount));
        left -= overlap;
        need -= overlap;
      }
` : 'if (i % lightInterval == 0) local = volumeLocalLights(worldPoint, rayDirection, originDepth + t * dot(rayDirection, volume.cameraForward.xyz), g);';
  const localCode = localLights ? TABLE_GLSL + glslStruct(LightStruct) + /* glsl */ `
uniform highp usampler2D localLightRecords;
${glslTableReader(LightStruct, 'readVolumeLight', 'localLightRecords', 'uint')}${sized ? '\nuniform highp usampler2D localLightRadius;' : ''}
${localShadows ? localShadow : ''}${masked ? '// Set by main from the Volume block, which is declared below.\nuint volumeLightMask;\n' : ''}${froxelGlsl('localLightRecords')}// The pixel whose depth the march read, rows from the top (main).
vec2 marchedPixel;
vec3 volumeLocalLights(vec3 world, vec3 viewRay, float depth, float g) {
  vec3 sum = vec3(0.0);
  uvec2 lamps = froxelLamps(frame.counts.x, marchedPixel * frame.viewport.zw, depth);
  for (uint k = 0u; k < lamps.y; k++) {
    uint i = lampIndex(lamps.x, k);
    // The range before the lamp's other texels: most lamps of a froxel miss the sample.
    vec4 posRange = uintBitsToFloat(texelFetch(localLightRecords, tableCoord(i * ${LightStruct.size >> 4}u), 0));
    vec3 delta = posRange.xyz - world;
    float d2 = max(dot(delta, delta), 1e-4);
    float r2 = posRange.w * posRange.w;
    if (d2 >= r2) continue;
    Light light = readVolumeLight(i);${masked ? '\n    if ((light.info.w & volumeLightMask) == 0u) continue;' : ''}
    vec3 L = delta * inversesqrt(d2);
    float spot = clamp(dot(-L, light.dir.xyz) * light.dir.w + light.color.w, 0.0, 1.0);
    if (spot <= 0.0) continue;
    float attenuation = 1.0 - (d2 / r2) * (d2 / r2);
    float phase = (1.0 - g * g) * 0.0795774715 / pow(max(1e-6, 1.0 + g * g - 2.0 * g * dot(viewRay, L)), 1.5);
    float layer = frame.layers[light.info.y >> 2u][light.info.y & 3u];
    sum += light.color.rgb * (phase * attenuation * attenuation * spot * spot * layer / ${sized ? 'max(d2, uintBitsToFloat(texelFetch(localLightRadius, ivec2(int(i & 1023u), int(i >> 10u)), 0).r))' : 'd2'})${localShadows ? '\n      * volumeLocalShadow(light.info, world, L, sqrt(d2))' : ''};
  }
  return sum;
}
` : '';
  return /* glsl */ `#version 300 es
precision highp float;
precision highp int;

${shadows || localLights ? FRAME_GLSL : ''}${shadows || localShadows ? SHADOW_SAMPLE_GLSL : ''}${localCode}
${glslBlock(VolumeStruct, 'volume')}float originDepth;
uniform mediump sampler3D density;
uniform highp sampler2D opaqueDepth;
uniform mediump samplerCube ambientCube;
uniform mediump sampler3D detailDensity;
layout(location = 0) out vec4 scattered;
layout(location = 1) out vec4 depths;

vec3 unproject(vec2 uv, float depth) {
  vec4 p = volume.inverseViewProjection * vec4(uv * 2.0 - 1.0, depth, 1.0);
  return p.xyz / p.w;
}
// As the WGSL viewRayDirection.
vec3 viewRayDirection(vec2 uv) {
  vec4 far = volume.inverseViewProjection * vec4(uv * 2.0 - 1.0, 0.0, 1.0);
  vec4 depth = volume.inverseViewProjection[2];
  return normalize(far.xyz * depth.w - depth.xyz * far.w);
}
vec2 interval(vec3 origin, vec3 direction) {
  vec2 bounds = vec2(-1e30, 1e30);
  for (int axis = 0; axis < 3; axis++) {
    float v = direction[axis], p = origin[axis];
    if (abs(v) < 1e-12) {
      if (abs(p) > 1.0) return vec2(1.0, -1.0);
    } else {
      float a = (-1.0 - p) / v, b = (1.0 - p) / v;
      bounds = vec2(max(bounds.x, min(a, b)), min(bounds.y, max(a, b)));
    }
  }
  return bounds;
}
float sampleDensity(vec3 p, vec3 world) {
  float d = textureLod(density, p * 0.5 + 0.5, 0.0).r;
  if (volume.detail.w > 0.0) d *= textureLod(detailDensity, world * volume.detail.w + volume.detail.xyz, 0.0).r;
  return d;
}
float sunTransmission(vec3 p, vec3 direction, vec3 world) {
  int count = int(volume.march.y);
  if (count == 0) return 1.0;
  float ds = max(0.0, interval(p, direction).y) / float(count), sum = 0.0;
  for (int j = 0; j < count; j++) {
    float t = ds * (float(j) + 0.5);
    sum += sampleDensity(p + direction * t, world + volume.sunDirection.xyz * t);
  }
  return exp(-sum * ds * volume.scattering.w);
}
${sdr ? `// Store 16-bit depth in the two 8-bit channels read by the composite.
vec2 packDepth(float depth) {
  float bits = floor(clamp(depth, 0.0, 1.0) * 65535.0 + 0.5);
  return vec2(floor(bits / 256.0), mod(bits, 256.0)) / 255.0;
}` : ''}

void main() {${masked ? '\n  volumeLightMask = uint(volume.ambient.y) | (uint(volume.ambient.z) << 16);' : ''}
  vec2 uv = gl_FragCoord.xy / volume.size.zw;
  // Select in top-down coordinates like WebGPU, then flip the selected depth texel to GL's rows.
  vec2 marchPixel = vec2(gl_FragCoord.x, volume.size.w - gl_FragCoord.y);
  ivec2 fullPixel = (ivec2(marchPixel * 2.0) * ivec2(volume.size.xy) - 1) / ivec2(volume.size.zw * 2.0);
${localLights ? '  marchedPixel = vec2(fullPixel) + 0.5;\n' : ''}  fullPixel.y = int(volume.size.y) - 1 - fullPixel.y;
  float stopDepth = texelFetch(opaqueDepth, fullPixel, 0).r;
  vec3 origin = unproject(uv, 1.0);
  vec3 rayDirection = viewRayDirection(uv);
  // As the WGSL march: a clipped view's rays start on its tilted near plane.
  originDepth = volume.march.w;
  if (originDepth < 0.0) originDepth = dot(origin, volume.cameraForward.xyz) + volume.cameraForward.w;
  vec3 boxOrigin = (volume.worldToBox * vec4(origin, 1.0)).xyz;
  vec3 boxDirection = (volume.worldToBox * vec4(rayDirection, 0.0)).xyz;
  vec2 hit = interval(boxOrigin, boxDirection);
  ${faded ? `// As the WGSL march: nearFade counts from the eye, and the ray starts where the medium does.
  float toNear = originDepth / dot(rayDirection, volume.cameraForward.xyz);
  vec2 fade = vec2(volume.worldToBox[0].w, volume.worldToBox[1].w);
  float entry = max(max(0.0, hit.x), fade.x - toNear), exit = hit.y;` : 'float entry = max(0.0, hit.x), exit = hit.y;'}
  if (stopDepth > 0.0) {
    float toStop = dot(unproject(uv, stopDepth) - origin, rayDirection);
    // As the WGSL march: a tilted near plane's depth belongs to the ray it was taken on.
    if (volume.march.w < 0.0) {
      // march.w is -2 where that depth is the first of several samples (volume-parameters.ts).
      vec3 stop = unproject((vec2(fullPixel) + (volume.march.w < -1.5 ? vec2(0.375, 0.125) : vec2(0.5))) / volume.size.xy, stopDepth);
      toStop = (dot(stop, volume.cameraForward.xyz) + volume.cameraForward.w - originDepth) / dot(rayDirection, volume.cameraForward.xyz);
    }
    exit = min(exit, toStop);
  }
  // A clipped view's ray that does not meet the plane ahead of the eye has its near point behind it: it sees nothing.
  if (originDepth <= 0.0) exit = entry;
  if (exit <= entry) {
    scattered = vec4(0.0);
    depths = ${sdr ? 'vec4(packDepth(stopDepth), 0.0, 0.0)' : 'vec4(stopDepth, 0.0, 0.0, 0.0)'};
    return;
  }
  // As the WGSL march: the tier's count on the grid's diagonal, fewer steps on a box chord crossing fewer texels.
  int count = int(volume.march.x);
  if (volume.chord.w > 0.0) count = int(clamp(ceil(length(boxDirection * volume.chord.xyz) * (hit.y - entry)), volume.chord.w, volume.march.x));
  float ds = (exit - entry) / float(count);
  float dither = fract(52.9829189 * fract(dot(marchPixel, vec2(0.06711056, 0.00583715)) + volume.march.z));
  vec3 scatter = vec3(0.0);
  float transmittance = 1.0;
  // The emissive-only integral telescopes while keeping the general path's sample positions.
  // Small nonzero extinction keeps the general loop's near-transparent step approximation.
  if (all(equal(volume.scattering.xyz, vec3(0.0))) && volume.fog.w == 0.0
      && (volume.scattering.w == 0.0 || volume.scattering.w >= 0.01)) {
    float densityDistance = 0.0;
    for (int i = 0; i < count; i++) {
      float t = entry + ds * (float(i) + dither);
      densityDistance += sampleDensity(boxOrigin + boxDirection * t, origin + rayDirection * t)${faded ? ' * smoothstep(fade.x, fade.y, t + toNear)' : ''} * ds;
      if (densityDistance * volume.scattering.w > 6.907755) break;
    }
    transmittance = exp(-densityDistance * volume.scattering.w);
    scatter = volume.emission.xyz * (volume.scattering.w > 0.0 ? (1.0 - transmittance) / volume.scattering.w : densityDistance);
  } else {
    float g = volume.emission.w, mu = dot(rayDirection, volume.sunDirection.xyz);
    float phase = (1.0 - g * g) * 0.0795774715 / pow(max(1e-6, 1.0 + g * g - 2.0 * g * mu), 1.5);
    vec3 sun = volume.sunColor.xyz * phase;
    vec3 sunBox = (volume.worldToBox * vec4(volume.sunDirection.xyz, 0.0)).xyz;
    vec3 ambientLight = volume.ambient.w > 0.0 ? textureLod(ambientCube, -rayDirection, 0.0).rgb : vec3(0.0);
    ${shadows ? 'float sceneShadow = 1.0; int shadowInterval = max(1, count / 8);' : ''}
    ${localState}
    for (int i = 0; i < count; i++) {
      float t = entry + ds * (float(i) + dither);
      vec3 boxPoint = boxOrigin + boxDirection * t;
      vec3 worldPoint = origin + rayDirection * t;
      ${updateShadow}
      ${updateLocal}
      float densitySample = sampleDensity(boxPoint, worldPoint)${faded ? ' * smoothstep(fade.x, fade.y, t + toNear)' : ''};
      if (densitySample <= 0.0) continue;
      float sigma = densitySample * volume.scattering.w;
      float stepTransmittance = exp(-sigma * ds);
      vec3 illumination = ambientLight${localLights ? ' + local' : ''};
      if (volume.sunDirection.w > 0.0) illumination += sun * sunTransmission(boxPoint, sunBox, worldPoint)${shadows ? " * sceneShadow" : ""};
      vec3 source = volume.scattering.xyz * illumination * sigma + volume.emission.xyz * densitySample;
      float integral = sigma > 1e-5 ? (1.0 - stepTransmittance) / sigma : ds;
      float fogDistance = (originDepth + t * dot(rayDirection, volume.cameraForward.xyz)) * volume.fog.w;
      float fogWeight = 1.0 - exp(-fogDistance * fogDistance);
      scatter += transmittance * mix(source * integral, volume.fog.xyz * (1.0 - stepTransmittance), fogWeight);
      transmittance *= stepTransmittance;
      if (transmittance < 0.001) break;
    }
  }
  ${sdr ? 'scatter /= 1.0 + max(scatter.r, max(scatter.g, scatter.b));' : ''}
  scattered = vec4(scatter, 1.0 - transmittance);
  // As the WGSL march: w turns metres along the ray into view depth (near + metres * w), and is never 0 here.
  float scale = dot(rayDirection, volume.cameraForward.xyz);
  // Keep opaque depth in 16 bits even on the guaranteed RGBA8 path, and there the entry's view depth as near / depth
  // in the other two channels (0 where the ray misses the medium, as the early return writes).
  depths = ${sdr ? 'vec4(packDepth(stopDepth), packDepth(originDepth / (originDepth + entry * scale)))' : 'vec4(stopDepth, entry, exit, scale)'};
}
`;
}

export function volumeCompositeGlsl(sdr: boolean, temporal = false): string {
  const history = temporal ? /* glsl */ `
${glslBlock(HistoryStruct, 'history')}uniform highp sampler2D lastVolume;

vec3 volumeWorld(vec2 uv, float d) {
  vec4 p = history.inverse * vec4(uv * 2.0 - 1.0, d, 1.0);
  return p.xyz / p.w;
}
// As the march's viewRayDirection.
vec3 historyRayDirection(vec2 uv) {
  vec4 far = history.inverse * vec4(uv * 2.0 - 1.0, 0.0, 1.0);
  vec4 depth = history.inverse[2];
  return normalize(far.xyz * depth.w - depth.xyz * far.w);
}
vec4 stabilize(vec4 current, vec2 pixel, ivec2 center, ivec2 high) {
  if (history.options.x == 0.0) return current;
  vec4 metadata = texelFetch(volumeDepth, center, 0);
  if (metadata.w == 0.0) return current;
  vec2 uv = pixel / composite.size.xy;
  vec3 begin = volumeWorld(uv, 1.0);
  vec3 rayDirection = historyRayDirection(uv);
  vec3 world = begin + rayDirection * ((metadata.y + metadata.z) * 0.5);
  vec4 projected = history.previous * vec4(world, 1.0);
  if (projected.w <= 0.0) return current;
  vec2 lastUv = projected.xy / projected.w * 0.5 + 0.5;
  if (any(lessThan(lastUv, vec2(0.0))) || any(greaterThan(lastUv, vec2(1.0)))) return current;
  vec4 lo = current, hi = current;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec4 value = texelFetch(volumeColor, clamp(center + ivec2(x, y), ivec2(0), high), 0);
      lo = min(lo, value);
      hi = max(hi, value);
    }
  }
  vec2 sampleUv = clamp(lastUv * composite.size.zw, vec2(0.5), composite.size.zw - 0.5) / vec2(textureSize(lastVolume, 0));
  return mix(current, clamp(textureLod(lastVolume, sampleUv, 0.0), lo, hi), 0.8);
}
` : '';
  return /* glsl */ `#version 300 es
precision highp float;
precision highp int;
${glslBlock(CompositeStruct, 'composite')}uniform highp sampler2D volumeColor;
uniform highp sampler2D volumeDepth;
uniform highp sampler2D opaqueDepth;
out vec4 outColor;
${history}
// As the WGSL composite's, \`at\` counted from the bottom here.
float viewDepth(float z, vec2 at) {
  vec4 p = composite.projectionDepth;
  vec2 ray = (at / composite.size.xy * 2.0 - 1.0 + composite.tilt.zw) * composite.tilt.xy;
  return (p.x - z * p.y) / max(p.z - z * p.w - (ray.x + ray.y), 1e-6);
}
void main() {
  vec2 p = gl_FragCoord.xy * composite.size.zw / composite.size.xy - 0.5;
  ivec2 origin = ivec2(floor(p)), high = ivec2(composite.size.zw) - 1;
  vec2 fraction = fract(p);
  float depth = viewDepth(texelFetch(opaqueDepth, ivec2(gl_FragCoord.xy), 0).r, gl_FragCoord.xy);
  vec4 sum = vec4(0.0);
  float normalizer = 0.0;
  // As the WGSL composite: a pixel no tap shares a surface with takes the tap nearest it in depth, or nothing in front
  // of that tap's entry into the medium.
  vec4 nearest = vec4(0.0);
  float nearestGap = 1e30, nearestEntry = 0.0, near = viewDepth(1.0, gl_FragCoord.xy);
  for (int y = 0; y < 2; y++) {
    for (int x = 0; x < 2; x++) {
      ivec2 coord = clamp(origin + ivec2(x, y), ivec2(0), high);
      vec4 stored = texelFetch(volumeDepth, coord, 0);
      // The full-resolution texel the march read for this one (its rows count from the top).
      ivec2 top = ivec2(coord.x, int(composite.size.w) - 1 - coord.y);
      ivec2 read = ((top * 2 + 1) * ivec2(composite.size.xy) - 1) / ivec2(composite.size.zw * 2.0);
      float coarse = viewDepth(${sdr ? 'dot(stored.rg, vec2(65280.0, 255.0)) / 65535.0' : 'stored.r'},
        vec2(float(read.x) + 0.5, composite.size.y - float(read.y) - 0.5));
      float gap = abs(coarse - depth);
      float limit = max(0.005 * min(depth, coarse), 0.02);
      float weight = (1.0 - abs(float(x) - fraction.x)) * (1.0 - abs(float(y) - fraction.y)) * exp(-gap / limit);
      vec4 tap = texelFetch(volumeColor, coord, 0);
      sum += tap * weight;
      normalizer += weight;
      if (gap < nearestGap) {
        nearest = tap;
        nearestGap = gap;
        nearestEntry = ${sdr ? 'near / max(dot(stored.ba, vec2(65280.0, 255.0)) / 65535.0, 1e-6)' : 'near + stored.g * stored.a'};
      }
    }
  }
  vec4 current = normalizer >= 1e-5 ? sum / max(normalizer, 1e-5) : depth < nearestEntry ? vec4(0.0) : nearest;
  outColor = ${temporal ? 'stabilize(current, gl_FragCoord.xy, clamp(ivec2(p + 0.5), ivec2(0), high), high)' : 'current'};
}
`;
}


/** Accumulates one marched field into the low-resolution transport buffers. */
export const VOLUME_COVERAGE_GLSL: string = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D volumeColor;
uniform highp sampler2D volumeDepth;
uniform float nearDepth;
// A clipped view's: 1 / the view depth its ray starts at is dot(nearPlane, (pixel, 1)). Zero otherwise.
uniform vec3 nearPlane;
layout(location = 0) out vec4 radiance;
layout(location = 1) out vec4 interval;
void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  vec4 meta = texelFetch(volumeDepth, pixel, 0);
  radiance = texelFetch(volumeColor, pixel, 0);
  float near = nearPlane.z == 0.0 ? nearDepth : 1.0 / dot(nearPlane, vec3(gl_FragCoord.xy, 1.0));
  interval = meta.w == 0.0 ? vec4(-65504.0, 0.0, 0.0, 0.0)
    : vec4(-(near + meta.y * meta.w), near + meta.z * meta.w, 0.0, 0.0);
}
`;
