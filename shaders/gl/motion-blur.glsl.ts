// Motion blur on WebGL 2: shaders/motion-blur.wgsl.ts line for line, after the declarations of
// src/render/gl/screen-chain.ts composeGlEffectPass. It works in gl_FragCoord texels, rows from the bottom, so a velocity
// (y down) turns its y over.

import { TAA_INVALID_VELOCITY } from '../../src/render/taa-math.ts';

const motion = (at: number): string => `
vec2 ratio() { return frame.viewport.xy / screenRects[1].xy; }
ivec2 rendered(ivec2 p) { return ivec2((vec2(p) + vec2(0.5)) * ratio()); }
vec2 motionAt(ivec2 p) {
  vec2 size = screenRects[1].xy;
  ivec2 q = rendered(p);
  if (texelFetch(screenDepth, q, 0).r <= 0.0) {
    vec2 ndc = (vec2(p) + vec2(0.5)) / size * 2.0 - vec2(1.0);
    vec4 was = mat4(screenRects[${at}], screenRects[${at + 1}], screenRects[${at + 2}], screenRects[${at + 3}]) * vec4(ndc, 0.0, 1.0);
    if (was.w <= 0.0) return vec2(0.0);
    return (ndc - was.xy / was.w) * size * 0.5;
  }
  vec2 v = texelFetch(velocityTex, q, 0).xy;
  if (v.x >= ${TAA_INVALID_VELOCITY}.0) return vec2(0.0);
  return vec2(v.x, -v.y) / ratio();
}
`;

export const tiles = (tile: number): string => `
${motion(2)}
void main() {
  ivec2 origin = ivec2(gl_FragCoord.xy) * ${tile};
  ivec2 end = min(origin + ivec2(${tile}), ivec2(screenRects[1].xy));
  vec2 longest = vec2(0.0);
  for (int y = origin.y; y < end.y; y++) {
    for (int x = origin.x; x < end.x; x++) {
      vec2 m = motionAt(ivec2(x, y));
      if (dot(m, m) > dot(longest, longest)) longest = m;
    }
  }
  fragColor = vec4(longest, 0.0, 1.0);
}
`;

export const neighbours = (_tile: number): string => `
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 last = ivec2(screenRects[2].xy) - ivec2(1);
  vec2 longest = vec2(0.0);
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 m = texelFetch(screenInput0, clamp(p + ivec2(x, y), ivec2(0), last), 0).xy;
      if (dot(m, m) > dot(longest, longest)) longest = m;
    }
  }
  fragColor = vec4(longest, 0.0, 1.0);
}
`;

export const gather = (tile: number): string => `
${motion(3)}
const int TAPS = 24;
vec2 spread(vec2 m) {
  vec2 v = m * (0.5 * screenParams[0].x);
  float len = length(v);
  if (len <= screenParams[0].y) return v;
  return v * (screenParams[0].y / len);
}
float distanceAt(ivec2 p) {
  float d = max(texelFetch(screenDepth, rendered(p), 0).r, 1e-7);
  return -(frame.proj[3][2] - d * frame.proj[3][3]) / (d * frame.proj[2][3] - frame.proj[2][2]);
}
float inFront(float a, float b) { return clamp(1.0 - (b - a) / screenParams[0].z, 0.0, 1.0); }
float cone(float d, float v) { return clamp(1.0 - d / v, 0.0, 1.0); }
float cylinder(float d, float v) { return 1.0 - smoothstep(0.95 * v, 1.05 * v, d); }

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = texelFetch(sceneColor, p, 0);
  vec2 longest = spread(texelFetch(screenInput0, p / ${tile}, 0).xy);
  if (length(longest) <= 0.5) {
    fragColor = c;
    return;
  }
  ivec2 last = ivec2(screenRects[1].xy) - ivec2(1);
  float here = max(length(spread(motionAt(p))), 0.5);
  float depth = distanceAt(p);
  // Interleaved gradient noise (J. Jimenez, 2014).
  float jitter = fract(52.9829189 * fract(dot(vec2(p), vec2(0.06711056, 0.00583715)))) - 0.5;
  float total = 1.0 / here;
  vec4 sum = vec4(0.0); // of the taps' differences from c, as in the WGSL twin
  for (int i = 0; i < TAPS; i++) {
    float t = (float(i) + 0.5 + jitter) / float(TAPS) * 2.0 - 1.0;
    ivec2 q = clamp(p + ivec2(round(longest * t)), ivec2(0), last);
    float d = length(vec2(q - p));
    float there = max(length(spread(motionAt(q))), 0.5);
    float other = distanceAt(q);
    float w = inFront(depth, other) * cone(d, there) + inFront(other, depth) * cone(d, here)
      + 2.0 * cylinder(d, there) * cylinder(d, here);
    total += w;
    sum += (texelFetch(sceneColor, q, 0) - c) * w;
  }
  fragColor = c + sum / total;
}
`;
