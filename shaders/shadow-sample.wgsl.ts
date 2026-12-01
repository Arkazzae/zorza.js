// Shadow lookups for the forward shader (needs common.wgsl.ts: frame,
// shadowAtlas, shadowSampler). Every view's matrix maps world positions to
// (u, v, depth) of its atlas page with the tile placement baked in; taps are
// clamped to the tile so a kernel never reads a neighbouring tile.
//
// Receivers are offset before the lookup, in world units scaled by the
// texel size at the receiver: along the geometric normal (normal offset) and
// towards the light (constant bias). Casters add a slope-scaled bias in the
// depth pipeline (shadow-pipelines.ts). textureSampleCompareLevel because the
// light loops are non-uniform control flow.
//
// shadowPcf follows SampleShadowMapOptimizedPCF (the 5×5 case) of MJP's
// Shadows sample, Shadows/Mesh.hlsl, MIT License, Copyright (c) 2016 MJP; full
// notice in THIRD_PARTY_NOTICES.md.

export default /* wgsl */ `
fn shadowTap(uv: vec2f, rect: vec4f, page: i32, depth: f32) -> f32 {
  return textureSampleCompareLevel(shadowAtlas, shadowSampler, clamp(uv, rect.xy, rect.zw), page, depth);
}

// 5×5 tent-weighted PCF from 9 bilinear comparison taps (Castaño 2013, the
// filter of The Witness): smooth, so edges do not flicker as texels move.
fn shadowPcf(view: u32, P: vec3f) -> f32 {
  let h = frame.shadowMatrices[view] * vec4f(P, 1.0);
  let p = h.xyz / h.w;
  let rect = frame.shadowRects[view];
  let page = i32(frame.shadowParams[view].x);
  let size = frame.shadowAtlas.x;
  let inv = frame.shadowAtlas.y;
  let uv = p.xy * size;
  let base = floor(uv + 0.5);
  let s = uv.x + 0.5 - base.x;
  let t = uv.y + 0.5 - base.y;
  let b = (base - 0.5) * inv;
  let uw0 = 4.0 - 3.0 * s;
  let uw2 = 1.0 + 3.0 * s;
  let u0 = (3.0 - 2.0 * s) / uw0 - 2.0;
  let u1 = (3.0 + s) / 7.0;
  let u2 = s / uw2 + 2.0;
  let vw0 = 4.0 - 3.0 * t;
  let vw2 = 1.0 + 3.0 * t;
  let v0 = (3.0 - 2.0 * t) / vw0 - 2.0;
  let v1 = (3.0 + t) / 7.0;
  let v2 = t / vw2 + 2.0;
  var sum = uw0 * vw0 * shadowTap(b + vec2f(u0, v0) * inv, rect, page, p.z);
  sum += 7.0 * vw0 * shadowTap(b + vec2f(u1, v0) * inv, rect, page, p.z);
  sum += uw2 * vw0 * shadowTap(b + vec2f(u2, v0) * inv, rect, page, p.z);
  sum += uw0 * 7.0 * shadowTap(b + vec2f(u0, v1) * inv, rect, page, p.z);
  sum += 49.0 * shadowTap(b + vec2f(u1, v1) * inv, rect, page, p.z);
  sum += uw2 * 7.0 * shadowTap(b + vec2f(u2, v1) * inv, rect, page, p.z);
  sum += uw0 * vw2 * shadowTap(b + vec2f(u0, v2) * inv, rect, page, p.z);
  sum += 7.0 * vw2 * shadowTap(b + vec2f(u1, v2) * inv, rect, page, p.z);
  sum += uw2 * vw2 * shadowTap(b + vec2f(u2, v2) * inv, rect, page, p.z);
  return sum * (1.0 / 144.0);
}

// Cube face of a direction from a point light: +X −X +Y −Y +Z −Z (shadow-math.ts cubeFace).
fn cubeFaceOf(d: vec3f) -> u32 {
  let a = abs(d);
  if (a.x >= a.y && a.x >= a.z) { return select(1u, 0u, d.x >= 0.0); }
  if (a.y >= a.z) { return select(3u, 2u, d.y >= 0.0); }
  return select(5u, 4u, d.z >= 0.0);
}

fn offsetLookup(view: u32, P: vec3f, ng: vec3f, L: vec3f, texel: f32) -> f32 {
  let par = frame.shadowParams[view];
  return shadowPcf(view, P + ng * (par.z * texel) + L * (par.w * texel));
}

// Spot and point lights: texel size grows with the distance from the light.
fn localShadow(info: vec4u, P: vec3f, ng: vec3f, L: vec3f, toLight: vec3f, dist: f32) -> f32 {
  var view = info.z - 1u;
  if (info.x == LIGHT_POINT) { view += cubeFaceOf(-toLight); }
  return offsetLookup(view, P, ng, L, frame.shadowParams[view].y * dist);
}

// Cascaded directional light: cascade by view depth, the last part of each
// cascade cross-faded into the next, the last cascade fading out to lit.
fn cascadeShadow(first: u32, P: vec3f, ng: vec3f, L: vec3f, viewDepth: f32) -> f32 {
  let count = u32(frame.cascadeInfo.x);
  var i = 0u;
  loop {
    if (i >= count) { return 1.0; }
    if (viewDepth < frame.cascadeSplits[i]) { break; }
    i++;
  }
  var s = offsetLookup(first + i, P, ng, L, frame.shadowParams[first + i].y);
  var start = 0.0;
  if (i > 0u) { start = frame.cascadeSplits[i - 1u]; }
  let end = frame.cascadeSplits[i];
  let band = max((end - start) * frame.cascadeInfo.y, 1e-4);
  let w = (viewDepth - (end - band)) / band;
  if (w > 0.0) {
    var next = 1.0;
    if (i + 1u < count) { next = offsetLookup(first + i + 1u, P, ng, L, frame.shadowParams[first + i + 1u].y); }
    s = mix(s, next, w);
  }
  return s;
}
` as string;
