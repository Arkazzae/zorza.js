// Temporal antialiasing resolve on WebGL 2: shaders/taa.wgsl.ts fs_taa step for step (its CPU twin, src/render/taa-math.ts
// taaResolve, says what each step is for). Drawn with OUTPUT_VERTEX_GLSL over the render rectangle.
//
// Rows: GL counts them from the bottom, and a GL target holds its rendered rectangle in rows [0, height). This pass
// draws the rectangle of rect.y rows; the top-down pixel of a fragment is (gl_FragCoord.x, rect.y − gl_FragCoord.y),
// and the texel of top-down pixel p in an image of that rectangle is (p.x, rect.y − 1 − p.y). The history holds last
// frame's rectangle, prev.y rows, and is flipped with that height; filtered samples are divided by the allocated size.
// Every value is WebGPU's: velocities are pixels counted from the top (current minus previous, y down), depth is
// reverse-Z z / w, and `reproject` maps NDC with y up, so the twin and the WebGPU fixtures serve both backends.
//
// Inputs: the TaaParams block (TAA_PARAMS, the bytes WebGPU's uniform holds), currentTex (scene colour, RGBA16F, LINEAR),
// sceneDepth (texelFetch .r), velocityTex (rg), historyTex (RGBA16F, LINEAR filtering, clamped to the edge). Output:
// the resolved colour, which is next frame's history.

import { glslBlock } from '../../src/render/gl/struct-glsl.ts';
import { HALF_BITS, HALF_MAX, HALF_ROUND, TAA_GAMMA, TAA_INVALID_VELOCITY, TAA_PANEL, TAA_PARAMS } from '../../src/render/taa-math.ts';
import { GLSL_HEADER } from './common.glsl.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** The samplers the resolve reads, by uniform name. */
export const TAA_GL_SAMPLERS = ['currentTex', 'sceneDepth', 'velocityTex', 'historyTex', 'previousDepth'] as const;

export const TAA_FRAGMENT_GLSL: string = `${GLSL_HEADER}
${glslBlock(TAA_PARAMS, 'taa')}
uniform highp sampler2D currentTex;
uniform highp sampler2D sceneDepth;
uniform highp sampler2D velocityTex;
uniform highp sampler2D historyTex;
uniform highp sampler2D previousDepth;
layout(location = 0) out vec4 fragColor;

const float GAMMA = ${float(TAA_GAMMA)};
const float INVALID = ${float(TAA_INVALID_VELOCITY)};
const float PANEL = ${float(TAA_PANEL)};

vec3 toYCoCg(vec3 c) {
  return vec3(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b);
}

vec3 fromYCoCg(vec3 y) {
  return vec3(y.x + y.y - y.z, y.x + y.z, y.x - y.y - y.z);
}

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Made a half float here, so that the device's conversion, whichever way it rounds, keeps it (taa-math.ts HALF_ROUND).
vec4 storable(vec4 v) {
  vec4 held = clamp(v, vec4(-${HALF_MAX}.0), vec4(${HALF_MAX}.0));
  return uintBitsToFloat((floatBitsToUint(held) + uvec4(${HALF_ROUND}u)) & uvec4(${HALF_BITS}u));
}
// taa.wgsl.ts: NaN or infinity, by the bits.
bool sound(vec4 v) { return all(notEqual(floatBitsToUint(v) & 0x7f800000u, uvec4(0x7f800000u))); }
vec4 kept(vec4 v) { return sound(v) ? v : vec4(0.0); }
// Several texels are read as they are and their sum is tested once (shaders/taa.wgsl.ts).

// The texel of top-down pixel p in an image of this frame's rectangle.
ivec2 texel(ivec2 p) {
  return ivec2(p.x, int(taa.source.x > 0.0 ? taa.source.y : taa.rect.y) - 1 - p.y);
}

// Step 4 for one channel: how far from the current colour toward the history stays inside [lo, hi].
float clipChannel(float t, float h, float m, float d, float lo, float hi) {
  if (d > 0.0 && h > hi) {
    return min(t, (hi - m) / d);
  } else if (d < 0.0 && h < lo) {
    return min(t, (lo - m) / d);
  }
  return t;
}

void main() {
  vec2 pos = vec2(gl_FragCoord.x, taa.rect.y - gl_FragCoord.y);
  // Keep the output in display pixels. Source jitter and filtering use the input raster.
  bool view = taa.source.x > 0.0;
  vec2 size = view ? taa.source.xy : taa.rect.xy;
  vec2 scale = size / taa.rect.xy;
  vec2 sourcePos = pos * scale + taa.source.zw;
  ivec2 hi = ivec2(size) - 1;
  ivec2 p = clamp(ivec2(sourcePos), ivec2(0), hi);
  vec4 c = texelFetch(currentTex, texel(p), 0);
  if (any(notEqual(size, taa.rect.xy))) {
    // taa.wgsl.ts: Catmull-Rom in nine bilinear taps held to the raster's texel centres, kept to the range of the four
    // texels around the point. currentTex is filtered through the LINEAR sampler bound with it; a tap at top-down
    // position y reads GL row position size.y − y.
    ivec2 a = ivec2(floor(sourcePos - 0.5));
    ivec2 b = clamp(a + 1, ivec2(0), hi);
    ivec2 l = clamp(a, ivec2(0), hi);
    vec2 f = fract(sourcePos - 0.5);
    vec4 q0 = texelFetch(currentTex, texel(l), 0);
    vec4 q1 = texelFetch(currentTex, texel(ivec2(b.x, l.y)), 0);
    vec4 q2 = texelFetch(currentTex, texel(ivec2(l.x, b.y)), 0);
    vec4 q3 = texelFetch(currentTex, texel(b), 0);
    if (!sound(q0 + q1 + q2 + q3)) { q0 = kept(q0); q1 = kept(q1); q2 = kept(q2); q3 = kept(q3); }
    vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    vec2 w3 = f * f * (-0.5 + 0.5 * f);
    vec2 w12 = w1 + w2;
    vec2 ta = vec2(a) + 0.5;
    vec2 edge = size - 0.5;
    vec2 inv = 1.0 / vec2(textureSize(currentTex, 0));
    vec3 tx = vec3(clamp(ta.x - 1.0, 0.5, edge.x), clamp(ta.x + w2.x / w12.x, 0.5, edge.x), clamp(ta.x + 2.0, 0.5, edge.x)) * inv.x;
    vec3 ty = (size.y - vec3(clamp(ta.y - 1.0, 0.5, edge.y), clamp(ta.y + w2.y / w12.y, 0.5, edge.y), clamp(ta.y + 2.0, 0.5, edge.y))) * inv.y;
    vec3 wx = vec3(w0.x, w12.x, w3.x);
    vec3 wy = vec3(w0.y, w12.y, w3.y);
    vec4 cr = vec4(0.0);
    for (int j = 0; j < 3; j++) {
      for (int i = 0; i < 3; i++) {
        cr += textureLod(currentTex, vec2(tx[i], ty[j]), 0.0) * (wx[i] * wy[j]);
      }
    }
    if (sound(cr)) c = clamp(cr, min(min(q0, q1), min(q2, q3)), max(max(q0, q1), max(q2, q3)));
  }
  bool lost = !sound(c);
  c = kept(c);
  if (taa.prev.w > 0.5) {
    fragColor = c;
    return;
  }
  // 1–2: neighbourhood moments in YCoCg, alpha range, the nearest neighbour's velocity (reverse-Z: largest depth), and
  // the depths of the centre and its four neighbours (a view's depth test).
  vec3 m1 = vec3(0.0);
  vec3 m2 = vec3(0.0);
  float amin = 3.0e38;
  float amax = -3.0e38;
  float asum = 0.0;
  float nearest = -1.0;
  float farthest = 1.0;
  vec2 vel = vec2(0.0);
  float dc = 0.0;
  vec2 dx0 = vec2(0.0);
  vec2 dy0 = vec2(0.0);
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      ivec2 q = texel(clamp(p + ivec2(dx, dy), ivec2(0), hi));
      vec4 s = texelFetch(currentTex, q, 0);
      vec3 y = toYCoCg(s.rgb);
      asum += s.a;
      m1 += y;
      m2 += y * y;
      amin = min(amin, s.a);
      amax = max(amax, s.a);
      float d = texelFetch(sceneDepth, q, 0).r;
      farthest = min(farthest, d);
      if (dy == 0) {
        if (dx == 0) dc = d; else if (dx < 0) dx0.x = d; else dx0.y = d;
      } else if (dx == 0) {
        if (dy < 0) dy0.x = d; else dy0.y = d;
      }
      if (d > nearest) {
        nearest = d;
        vel = texelFetch(velocityTex, q, 0).xy;
      }
    }
  }
  // Each of r, g and b adds to the first of YCoCg.
  if (!sound(vec4(m1, asum))) {
    m1 = vec3(0.0);
    m2 = vec3(0.0);
    amin = 3.0e38;
    amax = -3.0e38;
    for (int dy = -1; dy <= 1; dy++) {
      for (int dx = -1; dx <= 1; dx++) {
        vec4 s = kept(texelFetch(currentTex, texel(clamp(p + ivec2(dx, dy), ivec2(0), hi)), 0));
        vec3 y = toYCoCg(s.rgb);
        m1 += y;
        m2 += y * y;
        amin = min(amin, s.a);
        amax = max(amax, s.a);
      }
    }
  }
  bool panel = view && vel.x == PANEL;
  if (panel) vel = vec2(0.0);
  vel /= scale;
  if (nearest <= 0.0) {
    // Background: the point at infinity this pixel shows, through the camera's own motion.
    vec2 ndc = vec2(pos.x / taa.rect.x * 2.0 - 1.0, 1.0 - pos.y / taa.rect.y * 2.0);
    vec4 clip = taa.reproject * vec4(ndc, 0.0, 1.0);
    if (clip.w <= 0.0) {
      vel = vec2(INVALID, 0.0);
    } else {
      vec2 prevPixel = vec2((clip.x / clip.w * 0.5 + 0.5) * taa.rect.x, (0.5 - clip.y / clip.w * 0.5) * taa.rect.y);
      vel = pos - prevPixel;
    }
  }
  // 3: where the pixel was, and whether history holds it.
  vec2 prev = pos - vel;
  if (vel.x >= INVALID || prev.x < 0.0 || prev.y < 0.0 || prev.x > taa.prev.x || prev.y > taa.prev.y) {
    fragColor = c;
    return;
  }
  float alpha = taa.prev.z;
  if (view) {
    vec2 ndc = pos / taa.rect.xy * vec2(2.0, -2.0) + vec2(-1.0, 1.0);
    vec4 clip = taa.reproject * vec4(ndc, dc, 1.0);
    float old = texelFetch(previousDepth, texel(clamp(ivec2(prev * scale), ivec2(0), hi)), 0).r;
    // Last frame sampled the surface under another jitter, up to a raster pixel away on each axis, so its depth may
    // differ by the surface's own step to a neighbour on each axis: the smaller step where depth runs through the
    // centre (a slope), none at a ridge or a silhouette, whose far side is another surface.
    vec2 sx = dx0 - dc;
    vec2 sy = dy0 - dc;
    float slope = (sx.x * sx.y < 0.0 ? min(abs(sx.x), abs(sx.y)) : 0.0) + (sy.x * sy.y < 0.0 ? min(abs(sy.x), abs(sy.y)) : 0.0);
    // The jitter also moves a silhouette by up to a pixel over the centre, so the depth kept there may be the other
    // side's. It has to be a depth that is there, not any between the nearest and the farthest.
    float was = old + dc - clip.z / clip.w;
    float room = max(1.0e-6, 0.01 * max(dc, old)) + slope;
    bool side = abs(was - dc) <= room;
    if (!side) {
      // The other side is here now, and this side was there before: what has just appeared or gone is neither.
      ivec2 at = ivec2(prev * scale);
      float here = clip.z / clip.w;
      bool now = false;
      bool before = false;
      for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
          now = now || abs(texelFetch(sceneDepth, texel(clamp(p + ivec2(x, y), ivec2(0), hi)), 0).r - was) <= room;
          before = before || abs(texelFetch(previousDepth, texel(clamp(at + ivec2(x, y), ivec2(0), hi)), 0).r - here) <= room;
        }
      }
      side = now && before;
    }
    if (clip.w <= 0.0 || !side) {
      fragColor = c;
      return;
    }
    // The neighbourhood's depth range beyond what that slope spans across it. Where nothing moves, nothing trails, and
    // the edge is averaged as any other pixel.
    if (nearest - farthest - 2.0 * slope > max(1.0e-6, 0.01 * nearest)) {
      alpha = max(alpha, 0.35 * min(1.0, 4.0 * max(abs(vel.x), abs(vel.y))));
      panel = false;
    }
  }
  vec2 at = clamp(prev, vec2(0.5), taa.prev.xy - 0.5);
  vec4 h = textureLod(historyTex, vec2(at.x, taa.prev.y - at.y) / taa.rect.zw, 0.0);
  if (!sound(h)) h = c;
  // 4: clip toward the pixel's own colour, into mean ± GAMMA · deviation widened to hold it (taa-math.ts step 4). The
  // chroma allowance of taa.wgsl.ts is 0 here: WebGL 2's colour formats round every channel alike, so a grey stays grey.
  vec3 mean = m1 / 9.0;
  vec3 dev = sqrt(max(m2 / 9.0 - mean * mean, vec3(0.0)));
  vec3 cy = toYCoCg(c.rgb);
  vec3 hy = toYCoCg(h.rgb);
  // taa.wgsl.ts: a coherent change inside a stationary panel, four bilinear taps
  // for the previous 3x3 mean. Both taps on each axis are symmetric about at.
  vec2 hue = cy.yz * hy.x - hy.yz * cy.x;
  float slack = 0.02 * cy.x * hy.x;
  if (panel && abs(cy.x - hy.x) > 0.02 * (cy.x + hy.x + 0.1) &&
      dot(hue, hue) <= slack * slack && max(dev.y, dev.z) <= 0.02 * mean.x) {
    float before = 0.0;
    bool inside = texelFetch(velocityTex, texel(p), 0).x == PANEL;
    for (int y = -1; y <= 1; y += 2) {
      for (int x = -1; x <= 1; x += 2) {
        ivec2 q = texel(clamp(p + ivec2(x, y), ivec2(0), hi));
        inside = inside && texelFetch(velocityTex, q, 0).x == PANEL;
        vec2 uv = clamp(at + vec2(x, y) * (2.0 / 3.0), vec2(0.5), taa.prev.xy - 0.5);
        before += toYCoCg(kept(textureLod(historyTex, vec2(uv.x, taa.prev.y - uv.y) / taa.rect.zw, 0.0)).rgb).x;
      }
    }
    before *= 0.25;
    if (inside) alpha = max(alpha, 0.8 * smoothstep(0.1, 0.3, abs(before - mean.x) / (before + mean.x + 0.1)));
  }
  vec3 boxLo = min(mean - GAMMA * dev, cy) - 1.0e-6;
  vec3 boxHi = max(mean + GAMMA * dev, cy) + 1.0e-6;
  vec3 d = hy - cy;
  float t = 1.0;
  t = clipChannel(t, hy.x, cy.x, d.x, boxLo.x, boxHi.x);
  t = clipChannel(t, hy.y, cy.y, d.y, boxLo.y, boxHi.y);
  t = clipChannel(t, hy.z, cy.z, d.z, boxLo.z, boxHi.z);
  vec3 hc = fromYCoCg(cy + d * t);
  float ha = clamp(h.a, amin, amax);
  if (lost) alpha = 0.0;
  // 5: blend, each side weighted by 1 / (1 + luma).
  float wc = alpha / (1.0 + luma(c.rgb));
  float wh = (1.0 - alpha) / (1.0 + luma(hc));
  fragColor = storable(vec4(c.rgb * wc + hc * wh, c.a * wc + ha * wh) / (wc + wh));
}
`;
