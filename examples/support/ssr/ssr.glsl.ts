// Screen-space reflections on WebGL 2: examples/support/ssr/ssr.wgsl.ts fs_ssr_trace and fs_ssr_composite step for step (their CPU
// twin, examples/support/ssr/ssr-math.ts ssrTrace and ssrComposite, says what each step is for). Both drawn with
// OUTPUT_VERTEX_GLSL: the trace over the trace rectangle of the trace target, the composite over the render rectangle.
//
// Rows: GL counts them from the bottom, and a GL target holds its rendered rectangle in rows [0, height). The trace
// draws the trace rectangle (traceSize.zw, traceSize.w rows), the composite the render rectangle (rect.y rows); the
// top-down pixel of a fragment is (gl_FragCoord.x, height − gl_FragCoord.y) with the height of what the pass draws.
// The texel of top-down full-resolution pixel p is (p.x, rect.y − 1 − p.y); a filtered sample at top-down texel
// position (x, y) of an image of H rows is taken at (x, H − y) over the allocated size. Every value is WebGPU's:
// depth is reverse-Z z / w, and proj / invProj map NDC with y up, so the twin and the WebGPU fixtures serve both.
//
// Inputs: the SsrParams block (SSR_PARAMS, the bytes WebGPU's uniform holds); sceneDepth (texelFetch .r); surfaceTex
// (target A, RGBA8: the octahedral view-space normal in rg, roughness in b, specular weight in a); the trace also
// reads opaqueTex (the opaque colour capture, LINEAR filtering), the composite sceneTex (scene colour, premultiplied
// by coverage), envTex (target B: the environment's specular term in rgb) and traceTex (the trace, LINEAR
// filtering). Every filtered input is clamped to the edge.

import { glslBlock } from '../../../src/render/gl/struct-glsl.ts';
import { SSR_EDGE_FADE, SSR_MAX_ROUGHNESS, SSR_PARAMS, SSR_REFINE } from './ssr-math.ts';
import { GLSL_HEADER } from '../../../shaders/gl/common.glsl.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** The samplers each pass reads, by uniform name. */
export const SSR_TRACE_GL_SAMPLERS = ['sceneDepth', 'surfaceTex', 'opaqueTex'] as const;
export const SSR_COMPOSITE_GL_SAMPLERS = ['sceneDepth', 'surfaceTex', 'sceneTex', 'envTex', 'traceTex'] as const;

const COMMON = `${GLSL_HEADER}
${glslBlock(SSR_PARAMS, 'ssr')}
uniform highp sampler2D sceneDepth;
uniform highp sampler2D surfaceTex;
layout(location = 0) out vec4 fragColor;

const float MAX_ROUGHNESS = ${float(SSR_MAX_ROUGHNESS)};

// The texel of top-down full-resolution pixel p.
ivec2 texel(ivec2 p) {
  return ivec2(p.x, int(ssr.rect.y) - 1 - p.y);
}
`;

export const SSR_TRACE_FRAGMENT_GLSL: string = `${COMMON}
uniform highp sampler2D opaqueTex;

const int REFINE = ${SSR_REFINE};
const float EDGE = ${float(SSR_EDGE_FADE)};

vec3 decodeOctahedral(vec2 e) {
  float u = e.x * 2.0 - 1.0;
  float v = e.y * 2.0 - 1.0;
  float z = 1.0 - abs(u) - abs(v);
  float t = max(-z, 0.0);
  float x = u + (u >= 0.0 ? -t : t);
  float y = v + (v >= 0.0 ? -t : t);
  return normalize(vec3(x, y, z));
}

vec3 viewPosition(vec2 uv, float d) {
  vec4 p = ssr.invProj * vec4(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  return p.xyz / p.w;
}

// uv of a view-space point, or a negative x when it is behind the camera.
vec2 projectView(vec3 q) {
  vec4 c = ssr.proj * vec4(q, 1.0);
  if (c.w <= 0.0) {
    return vec2(-1.0, -1.0);
  }
  return vec2(c.x / c.w * 0.5 + 0.5, 0.5 - c.y / c.w * 0.5);
}

float depthAt(vec2 uv) {
  ivec2 hi = ivec2(ssr.rect.xy) - 1;
  return texelFetch(sceneDepth, texel(clamp(ivec2(floor(uv * ssr.rect.xy)), ivec2(0), hi)), 0).r;
}

// At ray length t: -1 when the point leaves the screen or passes the camera; 1 behind the surface there within
// thickness and out of the start pixel; 0 otherwise.
int probe(vec3 p, vec3 r, float t, ivec2 start) {
  vec3 q = p + r * t;
  vec2 uv = projectView(q);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return -1;
  }
  if (ivec2(floor(uv * ssr.rect.xy)) == start) {
    return 0;
  }
  float d = depthAt(uv);
  if (d <= 0.0) {
    return 0;
  }
  float behind = viewPosition(uv, d).z - q.z;
  return behind > 0.0 && behind < ssr.trace.z * -q.z ? 1 : 0;
}

void main() {
  // The full-resolution pixel this trace pixel reads, in integers (at half resolution the bottom-right of its 2 × 2
  // block, whose centre is a corner), and the ray's start at that pixel's centre.
  vec2 pos = vec2(gl_FragCoord.x, ssr.traceSize.w - gl_FragCoord.y);
  int k = int(round(1.0 / ssr.trace.w));
  ivec2 start = min(ivec2(pos) * k + k / 2, ivec2(ssr.rect.xy) - 1);
  vec2 uv = (vec2(start) + 0.5) / ssr.rect.xy;
  float d = texelFetch(sceneDepth, texel(start), 0).r;
  vec4 surface = texelFetch(surfaceTex, texel(start), 0);
  float rough = surface.z;
  if (d <= 0.0 || surface.w <= 0.0 || rough >= MAX_ROUGHNESS) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 p = viewPosition(uv, d);
  vec3 n = decodeOctahedral(surface.xy);
  bool persp = ssr.proj[2][3] != 0.0;
  vec3 view = persp ? normalize(p) : vec3(0.0, 0.0, -1.0);
  vec3 r = reflect(view, n);
  int steps = int(ssr.trace.x);
  float maxDistance = ssr.trace.y;
  float prev = 0.0;
  float hitT = -1.0;
  for (int s = 1; s <= steps; s++) {
    float t = maxDistance * float(s) / float(steps);
    int k = probe(p, r, t, start);
    if (k < 0) {
      break;
    }
    if (k > 0) {
      float lo = prev;
      float hi = t;
      for (int j = 0; j < REFINE; j++) {
        float mid = 0.5 * (lo + hi);
        if (probe(p, r, mid, start) > 0) {
          hi = mid;
        } else {
          lo = mid;
        }
      }
      hitT = hi;
      break;
    }
    prev = t;
  }
  if (hitT < 0.0) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 huv = projectView(p + r * hitT);
  if (huv.x < 0.0) {
    fragColor = vec4(0.0);
    return;
  }
  float edge = min(min(smoothstep(0.0, EDGE, huv.x), smoothstep(0.0, EDGE, 1.0 - huv.x)), min(smoothstep(0.0, EDGE, huv.y), smoothstep(0.0, EDGE, 1.0 - huv.y)));
  float conf = edge * (1.0 - smoothstep(0.5 * MAX_ROUGHNESS, MAX_ROUGHNESS, rough)) * (1.0 - smoothstep(0.5, 1.0, hitT / maxDistance))
    * (1.0 - smoothstep(0.0, 0.5, r.z));
  // Clamped to the render rectangle's texel centres, as the twin's image ends there.
  vec2 at = clamp(huv * ssr.rect.xy, vec2(0.5), ssr.rect.xy - 0.5);
  vec4 c = textureLod(opaqueTex, vec2(at.x, ssr.rect.y - at.y) / ssr.rect.zw, 0.0);
  fragColor = vec4(c.rgb * conf, conf);
}
`;

export const SSR_COMPOSITE_FRAGMENT_GLSL: string = `${COMMON}
uniform highp sampler2D sceneTex;
uniform highp sampler2D envTex;
uniform highp sampler2D traceTex;

void main() {
  vec2 pos = vec2(gl_FragCoord.x, ssr.rect.y - gl_FragCoord.y);
  ivec2 p = texel(ivec2(pos));
  vec4 color = texelFetch(sceneTex, p, 0);
  vec4 surface = texelFetch(surfaceTex, p, 0);
  // Only a pixel that takes a reflection itself: a matte pixel beside a polished one keeps its own lighting.
  if (texelFetch(sceneDepth, p, 0).r <= 0.0 || surface.w <= 0.0 || surface.z >= MAX_ROUGHNESS) {
    fragColor = color;
    return;
  }
  vec3 env = texelFetch(envTex, p, 0).rgb;
  // The trace holds colour × confidence, so its bilinear upsample keeps a reflection's edges. The scene colour is
  // premultiplied by its coverage (a transparent canvas); what is added is scaled by it too.
  vec2 at = clamp(pos * ssr.trace.w, vec2(0.5), ssr.traceSize.zw - 0.5);
  vec4 r = textureLod(traceTex, vec2(at.x, ssr.traceSize.w - at.y) / ssr.traceSize.xy, 0.0);
  fragColor = vec4(max(color.rgb + color.a * (surface.w * r.rgb - r.a * env), vec3(0.0)), color.a);
}
`;
