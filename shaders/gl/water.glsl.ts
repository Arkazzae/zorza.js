// The waters of a scene on WebGL 2 (src/render/gl/water.ts): shaders/water.wgsl.ts's text in GLSL ES 3.00, step for
// step, so both backends compute the same picture; that file says what each step is for. Positions from the top left
// as there: GL's rows count from the bottom, so the scene and its depth are read at 1 − uv.y. A view target is sampled
// as its materials sample it, without a turn.

import { editText } from '../edit-text.ts';
import { CLIP_GLSL, FOG_GLSL, FRAME_FOG_GLSL, FRAME_GLSL, GLSL_HEADER, VIEW_GLSL } from './common.glsl.ts';

const BLOCK = `${FRAME_GLSL}
layout(std140) uniform Water {
  vec4 bounds;
  vec4 plane;       // height, reach, refraction, reflectance
  vec4 extinction;  // absorption, foam
  vec4 sky;         // rgb, waves
  vec4 scatter;     // rgb, depth
  vec4 count;       // outline points, rings, flags
  vec4 ringLook;    // speed, wave number, wavelength, life
  mat4 mirror;
  vec4 points[16];
  vec4 rings[32];   // x, z, start, strength
} water;
`;

export const WATER_VERTEX_GLSL: string = `${GLSL_HEADER}
${BLOCK}${CLIP_GLSL}
layout(location = 0) in vec2 corner;
void main() {
  gl_Position = glClip(frame.viewProj * vec4(corner.x, water.plane.x, corner.y, 1.0));
}
`;

const COMMON = `${BLOCK}
uniform highp sampler2D opaqueColor;
uniform highp sampler2D opaqueDepth;
uniform highp samplerCube envCube;
uniform highp sampler2D mirrorColor;
out vec4 fragColor;

vec3 sceneColorAt(vec2 uv) {
  vec2 size = vec2(textureSize(opaqueColor, 0));
  return textureLod(opaqueColor, min(vec2(uv.x, 1.0 - uv.y) * frame.viewport.xy, frame.viewport.xy - 0.5) / size, 0.0).rgb;
}
float sceneDepthAt(vec2 uv) {
  ivec2 pixel = clamp(ivec2(uv * frame.viewport.xy), ivec2(0), ivec2(frame.viewport.xy) - ivec2(1));
  return texelFetch(opaqueDepth, ivec2(pixel.x, int(frame.viewport.y) - 1 - pixel.y), 0).r;
}
vec3 sceneWorldAt(vec2 uv, float depth) {
  vec4 p = frame.invViewProj * vec4(uv * vec2(2.0, -2.0) + vec2(-1.0, 1.0), depth, 1.0);
  return p.xyz / max(p.w, 1e-8);
}
vec4 sceneProject(vec3 world) {
  vec4 p = frame.viewProj * vec4(world, 1.0);
  return vec4(p.xy * vec2(0.5, -0.5) + vec2(0.5 * p.w), p.zw);
}

float waterEdge(vec2 uv) {
  vec2 border = min(uv, vec2(1.0) - uv);
  return min(border.x, border.y);
}
float waterBound(float limit, float value, float rate) {
  if (rate < 0.0) { return min(limit, value / -rate); }
  return limit;
}
vec3 waterSurround(vec3 ray) {
  if ((uint(water.count.z) & 2u) != 0u) { return water.sky.xyz; }
  vec3 up = vec3(ray.x, max(ray.y, 0.0), ray.z);
  return textureLod(envCube, up, 0.0).rgb * frame.exposure.y;
}
vec2 waterPoint(uint i) {
  vec4 pair = water.points[i >> 1u];
  return (i & 1u) == 1u ? pair.zw : pair.xy;
}
`;

const RAY = `
struct WaterRay { vec3 start; vec3 direction; };
WaterRay waterViewRay(vec2 uv) {
  vec3 start = sceneWorldAt(uv, 1.0);
  vec3 span = frame.proj[2][2] < 0.0 ? start - frame.camera.xyz : sceneWorldAt(uv, 0.000001) - start;
  float squared = dot(span, span);
  if (!(squared > 1e-12 && squared < 1e30)) { return WaterRay(start, vec3(0.0)); }
  return WaterRay(start, span * inversesqrt(squared));
}
vec3 waterSceneAt(WaterRay view, vec2 uv, float depth) {
  if (depth <= 0.0 && frame.proj[2][2] < 0.0) { return view.start + view.direction * 1000000.0; }
  return sceneWorldAt(uv, max(depth, 0.000001));
}
vec2 pixelUv() {
  return vec2(gl_FragCoord.x, frame.viewport.y - gl_FragCoord.y) * frame.viewport.zw;
}
`;

export const WATER_FRAGMENT_GLSL: string = `${GLSL_HEADER}
${COMMON}
vec3 waterMirrored(vec3 start, vec3 ray) {
  vec3 around = waterSurround(ray);
  if ((uint(water.count.z) & 1u) == 0u) { return around; }
  vec4 clip = water.mirror * vec4(start + 2.0 * ray, 1.0);
  if (clip.w <= 0.0) { return around; }
  vec2 uv = clip.xy / clip.w * vec2(0.5, -0.5) + vec2(0.5);
  float weight = smoothstep(0.0, 0.02, waterEdge(uv));
  return mix(around, textureLod(mirrorColor, uv, 0.0).rgb, weight);
}

vec3 waterReflection(vec3 start, vec3 ray, float reach, vec3 sky, vec2 texel) {
  if (ray.y <= 0.001) { return sky; }
  vec4 origin = sceneProject(start);
  vec4 delta = sceneProject(start + ray) - origin;
  if (origin.w <= 0.0) { return sky; }
  float limit = waterBound(reach, origin.w - origin.z, delta.w - delta.z);
  limit = waterBound(limit, origin.z, delta.z);
  limit = waterBound(limit, origin.x, delta.x);
  limit = waterBound(limit, origin.w - origin.x, delta.w - delta.x);
  limit = waterBound(limit, origin.y, delta.y);
  limit = waterBound(limit, origin.w - origin.y, delta.w - delta.y);
  if (limit <= 0.0) { return sky; }
  vec3 first = origin.xyz / origin.w;
  vec4 last = origin + limit * delta;
  vec3 span = last.xyz / last.w - first;
  float pixels = length(span.xy / texel);
  if (pixels < 0.5) { return sky; }
  float rate = length(vec2(1.0) / texel) / (576.0 * pixels);
  float slack = abs(span.z) / pixels;
  float lead = 0.0, leadDepth = first.z, leadSurface = 0.0, prior = 0.0, priorSurface = 0.0;
  bool open = true;
  for (int k = 1; k <= 24; k++) {
    float s = min(float(k * k) * rate, 1.0);
    vec3 p = first + s * span;
    float depth = sceneDepthAt(p.xy);
    float ahead = lead;
    float behind = -1.0;
    if (depth >= p.z) {
      if (open) {
        behind = s;
      } else {
        float thickness = abs(p.z - leadDepth) + slack + 0.0000001;
        float gap = depth - p.z;
        if (gap <= thickness) {
          float weight = smoothstep(0.002, 0.045, waterEdge(p.xy)) * (1.0 - smoothstep(0.5, 1.0, gap / thickness));
          return mix(sky, sceneColorAt(p.xy), weight);
        }
      }
    } else if (open && k > 2) {
      float slope = (leadSurface - priorSurface) / (lead - prior);
      float known = leadSurface;
      for (int j = 0; j < 2; j++) {
        if (p.z >= known + (s - ahead) * slope) { break; }
        float meet = clamp((known - ahead * slope - first.z) / (span.z - slope) + 0.5 / pixels, ahead, s);
        vec3 q = first + meet * span;
        float seen = sceneDepthAt(q.xy);
        if (seen >= q.z) { behind = meet; break; }
        slope = (seen - known) / (meet - ahead);
        known = seen;
        ahead = meet;
      }
    }
    if (behind >= 0.0) {
      for (int j = 0; j < 6; j++) {
        if ((behind - ahead) * pixels <= 0.25) { break; }
        float mid = 0.5 * (ahead + behind);
        vec3 q = first + mid * span;
        if (sceneDepthAt(q.xy) >= q.z) { behind = mid; } else { ahead = mid; }
      }
      vec3 h = first + behind * span;
      float surface = sceneDepthAt(h.xy);
      float interval = max((behind - ahead) * pixels, 1.0);
      float gap = surface - h.z;
      float tolerance = slack * interval + 0.0000001;
      if (gap > tolerance) {
        vec2 dx = vec2(texel.x, 0.0);
        vec2 dy = vec2(0.0, texel.y);
        float acrossX = min(abs(sceneDepthAt(h.xy + dx) - surface), abs(sceneDepthAt(h.xy - dx) - surface));
        float acrossY = min(abs(sceneDepthAt(h.xy + dy) - surface), abs(sceneDepthAt(h.xy - dy) - surface));
        tolerance = tolerance + (acrossX + acrossY) * interval;
      }
      if (gap <= 2.0 * tolerance) {
        float weight = smoothstep(0.002, 0.045, waterEdge(h.xy)) * (1.0 - smoothstep(1.0, 2.0, gap / tolerance));
        return mix(sky, sceneColorAt(h.xy), weight);
      }
    }
    open = depth < p.z;
    if (s >= 1.0) { break; }
    prior = lead;
    priorSurface = leadSurface;
    lead = s;
    leadDepth = p.z;
    leadSurface = depth;
  }
  return sky;
}

bool waterBedAt(vec2 uv, float limit) {
  if (waterEdge(uv) <= 0.002) { return false; }
  float depth = sceneDepthAt(uv);
  return depth > 0.0 && sceneWorldAt(uv, depth).y < limit;
}
vec2 waterOffset(vec2 uv, vec2 delta, vec2 texel, float limit) {
  float pixels = length(delta / texel);
  if (pixels < 0.5) { return delta; }
  float clear = 0.0;
  for (int i = 1; i <= 6; i++) {
    float end = float(i) / 3.0;
    if (!waterBedAt(uv + end * delta, limit)) {
      for (int j = 0; j < 6; j++) {
        if ((end - clear) * pixels < 0.5) { break; }
        float mid = 0.5 * (clear + end);
        if (waterBedAt(uv + mid * delta, limit)) { clear = mid; } else { end = mid; }
      }
      return delta * smoothstep(0.0, 2.0, clear - 1.0 / max(pixels, 1.0));
    }
    clear = end;
  }
  return delta;
}
float waterNearest(vec2 uv, vec2 texel, float centre) {
  vec2 diagonal = vec2(texel.x, -texel.y);
  float a = max(sceneDepthAt(uv - texel), sceneDepthAt(uv + texel));
  float b = max(sceneDepthAt(uv - diagonal), sceneDepthAt(uv + diagonal));
  return max(centre, max(a, b));
}

vec2 waterRings(vec2 p) {
  vec2 tilt = vec2(0.0);
  int n = int(water.count.y);
  float length0 = water.ringLook.z;
  for (int i = 0; i < n; i++) {
    vec4 ring = water.rings[i];
    float age = frame.time.x - ring.z;
    if (age < 0.0 || age >= water.ringLook.w) { continue; }
    vec2 from = p - ring.xy;
    float distance = length(from);
    float x = distance - water.ringLook.x * age;
    if (abs(x) >= 2.0 * length0 || distance <= 0.0001) { continue; }
    float fade = 1.0 - age / water.ringLook.w;
    float q = x / length0;
    float slope = 0.35 * ring.w * fade * fade / sqrt(1.0 + distance / length0) * exp(-q * q) * cos(water.ringLook.y * x);
    tilt += from * (slope / distance);
  }
  return tilt;
}
${RAY}
void main() {
  vec2 uv = pixelUv();
  vec2 texel = frame.viewport.zw;
  float height = water.plane.x;
  WaterRay view = waterViewRay(uv);
  vec3 viewRay = view.direction;
  if (!(viewRay.y < -0.0001) || view.start.y < height) { discard; }
  vec3 surface = view.start + viewRay * ((height - view.start.y) / viewRay.y);
  vec4 waterClip = sceneProject(surface);
  float depth = sceneDepthAt(uv);
  vec3 floorPoint = waterSceneAt(view, uv, depth);
  bool nearer = waterClip.z <= depth * waterClip.w;

  float waves = water.sky.w;
  float time = frame.time.x;
  vec2 ripple = vec2(
    sin(dot(surface.xz, vec2(2.4, 1.35)) + time * 1.7) + 0.4 * cos(5.3 * surface.z - time),
    cos(dot(surface.xz, vec2(-1.6, 3.2)) - time * 1.3) + 0.35 * sin(7.5 * surface.x + time * 2.2)
  ) * waves + waterRings(surface.xz);
  vec3 normal = normalize(vec3(ripple.x, 1.0, ripple.y));
  float contact = max(0.0, height - floorPoint.y);
  vec3 absorption = water.extinction.xyz;
  float opaque = 6.93 / max(min(absorption.x, min(absorption.y, absorption.z)), 0.0001);
  vec3 bent = refract(viewRay, normal, 0.75019);
  float told = water.scatter.w / max(-bent.y, 0.05);
  float deepest = min(opaque, told);
  float path = min(deepest, length(floorPoint - surface));
  bool bedMissing = depth <= 0.0 && water.scatter.w < 1e29;
  vec3 bottom = bedMissing ? vec3(0.0) : sceneColorAt(uv);
  float thickness = nearer ? 0.0 : path;
  vec4 bedClip = sceneProject(surface + bent * path);
  if (!nearer && !bedMissing && water.plane.z > 0.0 && bedClip.w > 0.0) {
    float limit = height - 0.5 * contact;
    vec2 delta = (bedClip.xy / bedClip.w - uv) * water.plane.z;
    vec2 tap = uv + waterOffset(uv, delta, texel, limit);
    float sampleDepth = sceneDepthAt(tap);
    vec3 bed = sceneWorldAt(tap, sampleDepth);
    if (waterEdge(tap) > 0.002 && sampleDepth > 0.0 && sceneWorldAt(tap, waterNearest(tap, texel, sampleDepth)).y < limit) {
      bottom = sceneColorAt(tap);
      thickness = min(deepest, length(bed - surface));
    }
  }
  vec3 transmittance = exp(-absorption * thickness);
  vec3 body = bottom * transmittance + water.scatter.xyz * (vec3(1.0) - transmittance);
  float incidence = clamp(dot(-viewRay, normal), 0.0, 1.0);
  float f0 = water.plane.w;
  float fresnel = f0 + (1.0 - f0) * pow(1.0 - incidence, 5.0);
  float foamWidth = water.extinction.w;
  float foam = 0.0;
  if (foamWidth > 0.0 && depth > 0.0 && !nearer) {
    foam = 1.0 - smoothstep(0.0, foamWidth * (1.0 + 0.2 * sin(surface.x * 17.0 + time)), contact);
  }
  float share = fresnel * (1.0 - foam);
  vec3 ray = reflect(viewRay, normal);
  vec3 reflected = waterMirrored(surface, ray);
  if (share > 0.03125 && water.plane.y > 0.0) {
    vec3 marched = waterReflection(surface, ray, water.plane.y, reflected, texel);
    reflected = mix(reflected, marched, smoothstep(0.03125, 0.0625, share));
  }
  fragColor = vec4(mix(mix(body, reflected, fresnel), vec3(0.87, 0.94, 0.96), foam), 1.0);
}
`;

/** The two underwater draws: \`haze\` false multiplies the scene by what gets through, true adds the scattered light. */
export const waterUnderGlsl = (haze: boolean): string => `${GLSL_HEADER}
${COMMON}${RAY}
bool waterInside(vec2 p) {
  uint n = uint(water.count.x);
  bool inside = false;
  vec2 a = waterPoint(n - 1u);
  for (uint i = 0u; i < n; i++) {
    vec2 b = waterPoint(i);
    if ((a.y > p.y) != (b.y > p.y)) {
      if (p.x < a.x + (p.y - a.y) / (b.y - a.y) * (b.x - a.x)) { inside = !inside; }
    }
    a = b;
  }
  return inside;
}
float waterExit(vec2 p, vec2 d, float limit) {
  uint n = uint(water.count.x);
  float nearest = limit;
  vec2 a = waterPoint(n - 1u);
  for (uint i = 0u; i < n; i++) {
    vec2 b = waterPoint(i);
    vec2 e = b - a;
    float denominator = d.x * e.y - d.y * e.x;
    if (abs(denominator) > 1e-9) {
      vec2 to = a - p;
      float t = (to.x * e.y - to.y * e.x) / denominator;
      float s = (to.x * d.y - to.y * d.x) / denominator;
      if (t > 0.0 && s >= 0.0 && s <= 1.0) { nearest = min(nearest, t); }
    }
    a = b;
  }
  return nearest;
}
vec3 waterBehind(vec2 uv) {
  WaterRay view = waterViewRay(uv);
  vec3 start = view.start;
  vec3 viewRay = view.direction;
  float height = water.plane.x;
  if (!(start.y < height) || !(dot(viewRay, viewRay) > 0.0) || !waterInside(start.xz)) { return vec3(1.0); }
  vec3 hit = waterSceneAt(view, uv, sceneDepthAt(uv));
  float submerged = waterBound(length(hit - start), height - start.y, -viewRay.y);
  submerged = waterExit(start.xz, viewRay.xz, submerged);
  return exp(-water.extinction.xyz * submerged);
}
void main() {
  vec3 through = waterBehind(pixelUv());
  fragColor = ${haze ? 'vec4(water.scatter.xyz * (vec3(1.0) - through), 0.0)' : 'vec4(through, 1.0)'};
}
`;

const HAZE = `${VIEW_GLSL}${FOG_GLSL}
float waterFog;
vec3 waterHazed(vec3 light) { return mix(light, frame.fog.rgb, waterFog); }
vec3 waterSurround(`;

/** shaders/water.wgsl.ts foggedWaterWgsl: the surface's two stages in a scene with linear fog. */
export const foggedWaterGlsl = (): [vertex: string, fragment: string] => [
  editText(WATER_VERTEX_GLSL, [[FRAME_GLSL, FRAME_FOG_GLSL, 1]], 'water fog vertex'),
  editText(WATER_FRAGMENT_GLSL, [
    [FRAME_GLSL, FRAME_FOG_GLSL, 1],
    ['vec3 waterSurround(', HAZE, 1],
    ['return water.sky.xyz; }', 'return waterHazed(water.sky.xyz); }', 1],
    ['return textureLod(envCube, up, 0.0).rgb * frame.exposure.y;', 'return waterHazed(textureLod(envCube, up, 0.0).rgb * frame.exposure.y);', 1],
    ['vec4 waterClip = ', 'waterFog = fogFactor();\n  vec4 waterClip = ', 1],
    ['vec3 bottom = bedMissing ? vec3(0.0) : sceneColorAt(uv);', 'vec3 bottom = bedMissing ? vec3(0.0) : sceneColorAt(uv);\n  if (depth <= 0.0) { bottom = waterHazed(bottom); }', 1],
    ['bottom * transmittance + water.scatter.xyz *', 'bottom * transmittance + waterHazed(water.scatter.xyz) *', 1],
    ['vec3(0.87, 0.94, 0.96), foam)', 'waterHazed(vec3(0.87, 0.94, 0.96)), foam)', 1],
  ], 'water fog'),
];
