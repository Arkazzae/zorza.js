// Shadow lookups for the forward shader (needs common.wgsl.ts: frame,
// shadowAtlas, shadowSampler). Every view's matrix maps world positions to
// (u, v, depth) of its atlas page with the tile placement baked in; taps are
// clamped to the tile so a kernel never reads a neighbouring tile.
//
// Receivers are offset before the lookup, in world units scaled by the
// texel size at the receiver: along the geometric normal (normal offset) and
// towards the light, by depthBias texels times the surface's depth slope
// towards the light, from 1 to 4 (offsetLookup). Casters take no bias
// (shadow-pipelines.ts): a slope bias on the caster grows without bound on a
// caster seen nearly edge-on from the light, such as a foliage card under a
// high sun, and pushed it so far that it shadowed nothing near it, while
// one on the receiver is in texels of its own view and bounded.
// textureSampleCompareLevel because the light loops are non-uniform control
// flow.

export default /* wgsl */ `
fn shadowTap(uv: vec2f, rect: vec4f, page: i32, depth: f32) -> f32 {
  return textureSampleCompareLevel(shadowAtlas, shadowSampler, clamp(uv, rect.xy, rect.zw), page, depth);
}

// A separable three-texel tent [1, 2, 1], as wide as the other engines' filters: a wider kernel spreads a
// thin caster's shadow (a foliage card's on its neighbour) under half its darkness. Subtexel translation splits
// each coefficient over neighbouring texels; two adjacent weights pack into the position and weight of one
// linear tap, so the kernel is 2 × 2 compare taps.
fn shadowPair(pair: u32, fraction: vec2f) -> vec4f {
  let kernel = array<f32, 5>(0.0, 1.0, 2.0, 1.0, 0.0);
  let i = pair * 2u;
  let left = mix(vec2f(kernel[i + 1u]), vec2f(kernel[i]), fraction);
  let right = mix(vec2f(kernel[i + 2u]), vec2f(kernel[i + 1u]), fraction);
  let weight = left + right;
  return vec4f(vec2f(f32(i) - 1.0) + right / weight, weight);
}

fn shadowPcf(view: u32, P: vec3f) -> f32 {
  let clip = frame.shadowMatrices[view] * vec4f(P, 1.0);
  let coord = clip.xyz / clip.w;
  let grid = coord.xy * frame.shadowAtlas.x + 0.5;
  let origin = floor(grid) - 0.5;
  let phase = fract(grid);
  let taps = array<vec4f, 2>(shadowPair(0u, phase), shadowPair(1u, phase));
  var result = 0.0;
  for (var y = 0u; y < 2u; y++) {
    for (var x = 0u; x < 2u; x++) {
      let uv = (origin + vec2f(taps[x].x, taps[y].y)) * frame.shadowAtlas.y;
      result += taps[x].z * taps[y].w * shadowTap(uv, frame.shadowRects[view], i32(frame.shadowParams[view].x), coord.z);
    }
  }
  return result / 16.0;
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
  let nol = clamp(dot(ng, L), 0.05, 1.0);
  let slope = clamp(sqrt(1.0 - nol * nol) / nol, 1.0, 4.0);
  return shadowPcf(view, P + ng * (par.z * texel) + L * (par.w * texel * slope));
}

// Spot and point lights: texel size grows with the distance from the light.
fn localShadow(info: vec4u, P: vec3f, ng: vec3f, L: vec3f, toLight: vec3f, dist: f32) -> f32 {
  var view = (info.z & 63u) - 1u;
  if (info.x == LIGHT_POINT) { view += cubeFaceOf(-toLight); }
  return mix(offsetLookup(view, P, ng, L, frame.shadowParams[view].y * dist), 1.0, f32(info.z >> 8u) / 255.0);
}

// Cascaded directional light: cascade by view depth, the last part of each
// cascade cross-faded into the next, the last cascade fading out to lit. The
// first cascade starts at cascadeInfo.z (0 under perspective).
fn cascadeShadow(first: u32, P: vec3f, ng: vec3f, L: vec3f, viewDepth: f32) -> f32 {
  let count = u32(frame.cascadeInfo.x);
  var i = 0u;
  loop {
    if (i >= count) { return 1.0; }
    if (viewDepth < frame.cascadeSplits[i]) { break; }
    i++;
  }
  var s = offsetLookup(first + i, P, ng, L, frame.shadowParams[first + i].y);
  var start = frame.cascadeInfo.z;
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
