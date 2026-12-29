// Temporal antialiasing resolve (src/render/taa.ts), one fullscreen pass over the render rectangle: the current
// jittered scene colour and last frame's resolved history give this frame's resolved colour, which is also next
// frame's history. Step for step the CPU twin in src/render/taa-math.ts (taaResolve), which says what each step is
// for; the constants are generated from it.

import fullscreen from './fullscreen.wgsl.ts';
import { HALF_BITS, HALF_MAX, HALF_ROUND, TAA_GAMMA, TAA_INVALID_VELOCITY, TAA_PANEL, TAA_PARAMS } from '../src/render/taa-math.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

export default /* wgsl */ `
${fullscreen}

${TAA_PARAMS.wgsl}
@group(0) @binding(0) var<uniform> taa: TaaParams;
@group(0) @binding(1) var currentTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var velocityTex: texture_2d<f32>;
@group(0) @binding(4) var historyTex: texture_2d<f32>;
@group(0) @binding(5) var linearSampler: sampler;
@group(0) @binding(6) var previousDepth: texture_depth_2d;

const GAMMA: f32 = ${float(TAA_GAMMA)};
const INVALID: f32 = ${float(TAA_INVALID_VELOCITY)};
const PANEL: f32 = ${float(TAA_PANEL)};
// The scene colour format's rounding of blue, per unit of luma (taa-math.ts TAA_RG11B10_CHROMA for rg11b10ufloat, else 0).
override CHROMA: f32 = 0.0;

fn toYCoCg(c: vec3f) -> vec3f {
  return vec3f(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b);
}

fn fromYCoCg(y: vec3f) -> vec3f {
  return vec3f(y.x + y.y - y.z, y.x + y.z, y.x - y.y - y.z);
}

fn luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

// NaN or infinity, by the bits: a compiler may take comparisons to mean there is none. Such a texel is read as 0.
fn sound(v: vec4f) -> bool { return all((bitcast<vec4u>(v) & vec4u(0x7f800000u)) != vec4u(0x7f800000u)); }
fn kept(v: vec4f) -> vec4f { return select(vec4f(0.0), v, sound(v)); }
// Several texels are read as they are and their sum is tested once: one that is not finite makes the sum not finite, and
// only then are they guarded one by one. A sum of finite texels that overflows takes that way too, with the same result.

// Made a half float here, so that the device's conversion, whichever way it rounds, keeps it (taa-math.ts HALF_ROUND).
fn storable(v: vec4f) -> vec4f {
  let held = clamp(v, vec4f(-${HALF_MAX}.0), vec4f(${HALF_MAX}.0));
  return bitcast<vec4f>((bitcast<vec4u>(held) + vec4u(${HALF_ROUND}u)) & vec4u(${HALF_BITS}u));
}

@fragment
fn fs_taa(v: FullscreenOut) -> @location(0) vec4f {
  // A low-resolution raster is jittered in source pixels. Gather at the output pixel's
  // projected centre, clamping the footprint to the active raster, including odd widths.
  let view = taa.source.x > 0.0;
  let size = select(taa.rect.xy, taa.source.xy, view);
  let scale = size / taa.rect.xy;
  let pos = v.position.xy * scale + taa.source.zw;
  let hi = vec2i(size) - 1;
  let p = clamp(vec2i(pos), vec2i(0), hi);
  var c = textureLoad(currentTex, p, 0);
  if (any(size != taa.rect.xy)) {
    // A view below full scale: Catmull-Rom at the projected centre, in nine bilinear taps (the two inner texels of each
    // axis share one tap at w2 / (w1 + w2), as their weights have one sign), each tap held to the raster's texel centres
    // (clamp to edge). Its negative lobes would ring around a highlight and take scene-linear colour below zero, so the
    // result keeps to the range of the four texels around the point.
    let a = vec2i(floor(pos - 0.5));
    let b = clamp(a + 1, vec2i(0), hi);
    let l = clamp(a, vec2i(0), hi);
    let f = fract(pos - 0.5);
    var q0 = textureLoad(currentTex, l, 0);
    var q1 = textureLoad(currentTex, vec2i(b.x, l.y), 0);
    var q2 = textureLoad(currentTex, vec2i(l.x, b.y), 0);
    var q3 = textureLoad(currentTex, b, 0);
    if (!sound(q0 + q1 + q2 + q3)) { q0 = kept(q0); q1 = kept(q1); q2 = kept(q2); q3 = kept(q3); }
    let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    let w3 = f * f * (-0.5 + 0.5 * f);
    let w12 = w1 + w2;
    let ta = vec2f(a) + 0.5;
    let edge = size - 0.5;
    let inv = 1.0 / vec2f(textureDimensions(currentTex));
    let tx = vec3f(clamp(ta.x - 1.0, 0.5, edge.x), clamp(ta.x + w2.x / w12.x, 0.5, edge.x), clamp(ta.x + 2.0, 0.5, edge.x)) * inv.x;
    let ty = vec3f(clamp(ta.y - 1.0, 0.5, edge.y), clamp(ta.y + w2.y / w12.y, 0.5, edge.y), clamp(ta.y + 2.0, 0.5, edge.y)) * inv.y;
    let wx = vec3f(w0.x, w12.x, w3.x);
    let wy = vec3f(w0.y, w12.y, w3.y);
    var cr = vec4f(0.0);
    for (var j = 0; j < 3; j++) {
      for (var i = 0; i < 3; i++) {
        cr += textureSampleLevel(currentTex, linearSampler, vec2f(tx[i], ty[j]), 0.0) * (wx[i] * wy[j]);
      }
    }
    c = select(c, clamp(cr, min(min(q0, q1), min(q2, q3)), max(max(q0, q1), max(q2, q3))), sound(cr));
  }
  // A colour that is not finite does not enter the history: what the history holds is shown instead.
  let lost = !sound(c);
  c = kept(c);
  if (taa.prev.w > 0.5) {
    return c;
  }
  // 1–2: neighbourhood moments in YCoCg, alpha range, the nearest neighbour's velocity (reverse-Z: largest depth), and
  // the depths of the centre and its four neighbours (a view's depth test).
  var m1 = vec3f(0.0);
  var m2 = vec3f(0.0);
  var amin = 3.0e38;
  var amax = -3.0e38;
  var asum = 0.0;
  var nearest = -1.0;
  var farthest = 1.0;
  var vel = vec2f(0.0);
  var dc = 0.0;
  var dx0 = vec2f(0.0);
  var dy0 = vec2f(0.0);
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = clamp(p + vec2i(dx, dy), vec2i(0), hi);
      let s = textureLoad(currentTex, q, 0);
      let y = toYCoCg(s.rgb);
      asum += s.a;
      m1 += y;
      m2 += y * y;
      amin = min(amin, s.a);
      amax = max(amax, s.a);
      let d = textureLoad(depthTex, q, 0);
      farthest = min(farthest, d);
      if (dy == 0) {
        if (dx == 0) { dc = d; } else if (dx < 0) { dx0.x = d; } else { dx0.y = d; }
      } else if (dx == 0) {
        if (dy < 0) { dy0.x = d; } else { dy0.y = d; }
      }
      if (d > nearest) {
        nearest = d;
        vel = textureLoad(velocityTex, q, 0).xy;
      }
    }
  }
  // Each of r, g and b adds to the first of YCoCg.
  if (!sound(vec4f(m1, asum))) {
    m1 = vec3f(0.0);
    m2 = vec3f(0.0);
    amin = 3.0e38;
    amax = -3.0e38;
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let s = kept(textureLoad(currentTex, clamp(p + vec2i(dx, dy), vec2i(0), hi), 0));
        let y = toYCoCg(s.rgb);
        m1 += y;
        m2 += y * y;
        amin = min(amin, s.a);
        amax = max(amax, s.a);
      }
    }
  }
  var panel = view && vel.x == PANEL;
  if (panel) { vel = vec2f(0.0); }
  vel /= scale; // History and background reprojection use output pixels.
  if (nearest <= 0.0) {
    // Background: the point at infinity this pixel shows, through the camera's own motion.
    let ndc = vec2f(v.position.x / taa.rect.x * 2.0 - 1.0, 1.0 - v.position.y / taa.rect.y * 2.0);
    let clip = taa.reproject * vec4f(ndc, 0.0, 1.0);
    if (clip.w <= 0.0) {
      vel = vec2f(INVALID, 0.0);
    } else {
      let prevPixel = vec2f((clip.x / clip.w * 0.5 + 0.5) * taa.rect.x, (0.5 - clip.y / clip.w * 0.5) * taa.rect.y);
      vel = v.position.xy - prevPixel;
    }
  }
  // 3: where the pixel was, and whether history holds it.
  let prev = v.position.xy - vel;
  if (vel.x >= INVALID || prev.x < 0.0 || prev.y < 0.0 || prev.x > taa.prev.x || prev.y > taa.prev.y) {
    return c;
  }
  var alpha = taa.prev.z;
  if (view) {
    // Reproject centre depth through the previous lens. XY motion includes movers.
    // Reject mismatched surfaces, and trust thin silhouettes less at depth discontinuities.
    let ndc = v.position.xy / taa.rect.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
    let clip = taa.reproject * vec4f(ndc, dc, 1.0);
    let old = textureLoad(previousDepth, clamp(vec2i(prev * scale), vec2i(0), hi), 0);
    // Last frame sampled the surface under another jitter, up to a raster pixel away on each axis, so its depth may
    // differ by the surface's own step to a neighbour on each axis: the smaller step where depth runs through the
    // centre (a slope), none at a ridge or a silhouette, whose far side is another surface.
    let sx = dx0 - dc;
    let sy = dy0 - dc;
    let slope = select(0.0, min(abs(sx.x), abs(sx.y)), sx.x * sx.y < 0.0) + select(0.0, min(abs(sy.x), abs(sy.y)), sy.x * sy.y < 0.0);
    // The jitter also moves a silhouette by up to a pixel over the centre, so the depth kept there may be the other
    // side's. It has to be a depth that is there, not any between the nearest and the farthest.
    let was = old + dc - clip.z / clip.w;
    let room = max(1.0e-6, 0.01 * max(dc, old)) + slope;
    var side = abs(was - dc) <= room;
    if (!side) {
      // The other side is here now, and this side was there before: what has just appeared or gone is neither.
      let at = vec2i(prev * scale);
      let here = clip.z / clip.w;
      var now = false;
      var before = false;
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          now = now || abs(textureLoad(depthTex, clamp(p + vec2i(x, y), vec2i(0), hi), 0) - was) <= room;
          before = before || abs(textureLoad(previousDepth, clamp(at + vec2i(x, y), vec2i(0), hi), 0) - here) <= room;
        }
      }
      side = now && before;
    }
    if (clip.w <= 0.0 || !side) { return c; }
    // The neighbourhood's depth range beyond what that slope spans across it. Where nothing moves, nothing trails, and
    // the edge is averaged as any other pixel.
    if (nearest - farthest - 2.0 * slope > max(1.0e-6, 0.01 * nearest)) {
      alpha = max(alpha, 0.35 * min(1.0, 4.0 * max(abs(vel.x), abs(vel.y))));
      panel = false;
    }
  }
  let lo = vec2f(0.5) / taa.rect.zw;
  let uvHi = (taa.prev.xy - 0.5) / taa.rect.zw;
  var h = textureSampleLevel(historyTex, linearSampler, clamp(prev / taa.rect.zw, lo, uvHi), 0.0);
  // A history that is not finite is not used: it would never leave.
  if (!sound(h)) { h = c; }
  // 4: clip toward the pixel's own colour, into mean ± GAMMA · deviation widened to hold it, after taking back what the
  // scene colour format's rounding of blue can explain of the history's chroma past the box (taa-math.ts step 4).
  let mean = m1 / 9.0;
  let dev = sqrt(max(m2 / 9.0 - mean * mean, vec3f(0.0)));
  let cy = toYCoCg(c.rgb);
  var hy = toYCoCg(h.rgb);
  // The receiving surface stayed still. Its contents can still change. Require a
  // difference at the centre, then compare the two 3x3 means. Four bilinear taps
  // at ±2/3 weight all nine texels equally. The centre, corners and depth range
  // keep silhouettes, including thin foreground geometry, on the ordinary path.
  // Only react to a brightness change. A different hue or a chromatic edge
  // is already handled by the YCoCg clip. Allow for the packed colour's rounding.
  let hue = cy.yz * hy.x - hy.yz * cy.x;
  let slack = 0.02 * cy.x * hy.x;
  if (panel && abs(cy.x - hy.x) > 0.02 * (cy.x + hy.x + 0.1) &&
      dot(hue, hue) <= slack * slack && max(dev.y, dev.z) <= 0.02 * mean.x) {
    var before = 0.0;
    var inside = textureLoad(velocityTex, p, 0).x == PANEL;
    for (var y = -1; y <= 1; y += 2) {
      for (var x = -1; x <= 1; x += 2) {
        let q = clamp(p + vec2i(x, y), vec2i(0), hi);
        inside = inside && textureLoad(velocityTex, q, 0).x == PANEL;
        let uv = (prev + vec2f(f32(x), f32(y)) * (2.0 / 3.0)) / taa.rect.zw;
        before += toYCoCg(kept(textureSampleLevel(historyTex, linearSampler, clamp(uv, lo, uvHi), 0.0)).rgb).x;
      }
    }
    before *= 0.25;
    if (inside) { alpha = max(alpha, 0.8 * smoothstep(0.1, 0.3, abs(before - mean.x) / (before + mean.x + 0.1))); }
  }
  let rangeLo = min(mean - GAMMA * dev, cy);
  let rangeHi = max(mean + GAMMA * dev, cy);
  let boxLo = rangeLo - 1.0e-6;
  let boxHi = rangeHi + 1.0e-6;
  let past = hy.yz - clamp(hy.yz, rangeLo.yz, rangeHi.yz);
  let spare = CHROMA * max(hy.x, 0.0);
  hy = vec3f(hy.x, hy.yz - clamp(dot(past, vec2f(0.8, 0.4)), -spare, spare) * vec2f(1.0, 0.5));
  let d = hy - cy;
  var t = 1.0;
  for (var k = 0; k < 3; k++) {
    if (d[k] > 0.0 && hy[k] > boxHi[k]) {
      t = min(t, (boxHi[k] - cy[k]) / d[k]);
    } else if (d[k] < 0.0 && hy[k] < boxLo[k]) {
      t = min(t, (boxLo[k] - cy[k]) / d[k]);
    }
  }
  let hc = fromYCoCg(cy + d * t);
  let ha = clamp(h.a, amin, amax);
  if (lost) { alpha = 0.0; }
  // 5: blend, each side weighted by 1 / (1 + luma).
  let wc = alpha / (1.0 + luma(c.rgb));
  let wh = (1.0 - alpha) / (1.0 + luma(hc));
  return storable(vec4f(c.rgb * wc + hc * wh, c.a * wc + ha * wh) / (wc + wh));
}
` as string;
