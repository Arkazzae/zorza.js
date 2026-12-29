// Temporal upscaling's two compute passes (src/render/upscale-webgpu.ts), from the plan's prose and the concepts of AMD's
// FSR 2 documentation; src/render/upscale-math.ts is their CPU twin, says which coordinates they use and generates
// their constants.
//
//   cs_prepare (raster resolution): the nearest depth of each 3 × 3 (dilated, so a silhouette moves with its
//     foreground), that texel's motion, and whether the surface can be found in last frame's dilated depth.
//   cs_accumulate (output resolution): the jittered samples near each output pixel, weighted by how close they land,
//     added to the history reprojected into the same pixel.
//
// Outputs: dilated depth r32float; motion rgba16float (x, y motion in raster pixels, z disocclusion 0 or 1, w 1 on a
// reactive surface); history rgba16float (scene-linear colour, alpha); meta r32uint (packMeta).

import {
  UPSCALE_DEPTH_FLOOR, UPSCALE_DEPTH_TOLERANCE, UPSCALE_GAMMA, UPSCALE_KERNEL, UPSCALE_LOCK_RELEASE, UPSCALE_NEAR, UPSCALE_PARAMS,
  UPSCALE_SIMILAR, UPSCALE_SPEED_HALF, UPSCALE_STILL_GAMMA, UPSCALE_WEIGHT_RANGE,
} from '../src/render/upscale-math.ts';
import { HALF_BITS, HALF_MAX, HALF_ROUND, TAA_INVALID_VELOCITY } from '../src/render/taa-math.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

export const UPSCALE_PREPARE_WGSL: string = /* wgsl */ `
${UPSCALE_PARAMS.wgsl}
@group(0) @binding(0) var<uniform> up: UpscaleParams;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var velocityTex: texture_2d<f32>;
@group(0) @binding(3) var previousTex: texture_2d<f32>;
@group(0) @binding(4) var dilatedOut: texture_storage_2d<r32float, write>;
@group(0) @binding(5) var motionOut: texture_storage_2d<rgba16float, write>;

const INVALID: f32 = ${float(TAA_INVALID_VELOCITY)};

fn depthAt(p: vec2i) -> f32 {
  return textureLoad(depthTex, clamp(p, vec2i(0), vec2i(up.rect.xy) - 1), 0);
}

@compute @workgroup_size(8, 8)
fn cs_prepare(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy);
  let size = up.rect.xy;
  if (any(vec2f(id.xy) >= size)) { return; }
  let hi = vec2i(size) - 1;
  let dc = depthAt(p);
  var nearest = -1.0;
  var at = p;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = clamp(p + vec2i(dx, dy), vec2i(0), hi);
      let d = textureLoad(depthTex, q, 0);
      if (d > nearest) { nearest = d; at = q; }
    }
  }
  // The unjittered screen position of the surface this texel holds.
  let uv = (vec2f(p) + 0.5 - up.jitter.xy) / size;
  let v = textureLoad(velocityTex, at, 0);
  var vel = v.xy;
  var expected = v.z;
  if (nearest <= 0.0) {
    // Background: the point at infinity, through the camera's own motion.
    let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
    let clip = up.reproject * vec4f(ndc, 0.0, 1.0);
    expected = 0.0;
    if (clip.w <= 0.0) {
      vel = vec2f(INVALID, 0.0);
    } else {
      vel = (uv - vec2f(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5)) * size;
    }
  }
  var lost = vel.x >= INVALID || textureLoad(velocityTex, p, 0).x >= INVALID;
  if (lost) { vel = vec2f(INVALID, 0.0); }
  let before = uv - vel / size;
  if (!lost && (any(before < vec2f(0.0)) || any(before > vec2f(1.0)))) { lost = true; }
  if (!lost && up.blend.y < 0.5) {
    // A slope's own step across a pixel (upscale-math.ts depthSlope).
    let sx = vec2f(depthAt(p - vec2i(1, 0)), depthAt(p + vec2i(1, 0))) - dc;
    let sy = vec2f(depthAt(p - vec2i(0, 1)), depthAt(p + vec2i(0, 1))) - dc;
    let slope = select(0.0, min(abs(sx.x), abs(sx.y)), sx.x * sx.y < 0.0) + select(0.0, min(abs(sy.x), abs(sy.y)), sy.x * sy.y < 0.0);
    // Last frame's texel k holds the screen position k + 0.5 minus its jitter.
    let prevHi = vec2i(up.prev.xy) - 1;
    let a = vec2i(floor(before * up.prev.xy + up.jitter.zw - 0.5));
    var found = false;
    for (var y = 0; y <= 1; y++) {
      for (var x = 0; x <= 1; x++) {
        let d = textureLoad(previousTex, clamp(a + vec2i(x, y), vec2i(0), prevHi), 0).r;
        let tol = max(${float(UPSCALE_DEPTH_FLOOR)}, ${float(UPSCALE_DEPTH_TOLERANCE)} * max(d, expected)) + slope;
        found = found || abs(d - expected) <= tol;
      }
    }
    lost = !found;
  }
  textureStore(dilatedOut, p, vec4f(nearest, 0.0, 0.0, 0.0));
  textureStore(motionOut, p, vec4f(vel, select(0.0, 1.0, lost), textureLoad(velocityTex, p, 0).w));
}
`;

export const UPSCALE_ACCUMULATE_WGSL: string = /* wgsl */ `
${UPSCALE_PARAMS.wgsl}
@group(0) @binding(0) var<uniform> up: UpscaleParams;
@group(0) @binding(1) var currentTex: texture_2d<f32>;
@group(0) @binding(2) var motionTex: texture_2d<f32>;
@group(0) @binding(3) var historyTex: texture_2d<f32>;
@group(0) @binding(4) var metaTex: texture_2d<u32>;
@group(0) @binding(5) var linearSampler: sampler;
@group(0) @binding(6) var historyOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var metaOut: texture_storage_2d<r32uint, write>;

const INVALID: f32 = ${float(TAA_INVALID_VELOCITY)};
const GAMMA: f32 = ${float(UPSCALE_GAMMA)};
const RANGE: f32 = ${float(UPSCALE_WEIGHT_RANGE)};

fn toYCoCg(c: vec3f) -> vec3f {
  return vec3f(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b);
}

fn fromYCoCg(y: vec3f) -> vec3f {
  return vec3f(y.x + y.y - y.z, y.x + y.z, y.x - y.y - y.z);
}

fn luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

// NaN or infinity, by the bits (taa.wgsl.ts): a sample that has one is read as 0 and given no weight.
fn sound(v: vec4f) -> bool { return all((bitcast<vec4u>(v) & vec4u(0x7f800000u)) != vec4u(0x7f800000u)); }
fn kept(v: vec4f) -> vec4f { return select(vec4f(0.0), v, sound(v)); }

fn load(p: vec2i) -> vec4f {
  return textureLoad(currentTex, clamp(p, vec2i(0), vec2i(up.rect.xy) - 1), 0);
}

// Catmull-Rom weights of the four texels around a point f past the second.
fn cubic(f: f32) -> vec4f {
  return vec4f(f * (-0.5 + f * (1.0 - 0.5 * f)), 1.0 + f * f * (-2.5 + 1.5 * f), f * (0.5 + f * (2.0 - 1.5 * f)), f * f * (-0.5 + 0.5 * f));
}

// The current frame alone at raster position pos (texel centres at + 0.5): Catmull-Rom held to the range of the four
// texels around the point, so its negative lobes do not ring.
fn spatial(pos: vec2f) -> vec4f {
  let a = vec2i(floor(pos - 0.5));
  let f = fract(pos - 0.5);
  let wx = cubic(f.x);
  let wy = cubic(f.y);
  var c = vec4f(0.0);
  for (var y = 0; y < 4; y++) {
    for (var x = 0; x < 4; x++) {
      c += kept(load(a + vec2i(x - 1, y - 1))) * (wx[x] * wy[y]);
    }
  }
  let q0 = kept(load(a));
  let q1 = kept(load(a + vec2i(1, 0)));
  let q2 = kept(load(a + vec2i(0, 1)));
  let q3 = kept(load(a + vec2i(1, 1)));
  return clamp(c, min(min(q0, q1), min(q2, q3)), max(max(q0, q1), max(q2, q3)));
}

// The history at last frame's output position, Catmull-Rom in nine bilinear taps.
fn historyAt(pos: vec2f) -> vec4f {
  let size = vec2f(textureDimensions(historyTex));
  let base = floor(pos - 0.5) + 0.5;
  let f = pos - base;
  let wx = cubic(f.x);
  let wy = cubic(f.y);
  let w12 = vec2f(wx[1] + wx[2], wy[1] + wy[2]);
  let lo = vec2f(0.5);
  let hi = up.prev.zw - 0.5;
  let tx = vec3f(base.x - 1.0, base.x + wx[2] / w12.x, base.x + 2.0);
  let ty = vec3f(base.y - 1.0, base.y + wy[2] / w12.y, base.y + 2.0);
  let cx = vec3f(wx[0], w12.x, wx[3]);
  let cy = vec3f(wy[0], w12.y, wy[3]);
  var c = vec4f(0.0);
  for (var j = 0; j < 3; j++) {
    for (var i = 0; i < 3; i++) {
      c += textureSampleLevel(historyTex, linearSampler, clamp(vec2f(tx[i], ty[j]), lo, hi) / size, 0.0) * (cx[i] * cy[j]);
    }
  }
  // A history that is not finite says so with a negative alpha.
  return select(vec4f(-1.0), max(c, vec4f(0.0)), sound(c));
}

fn tone(y: f32) -> f32 { return y / (1.0 + y); }

// Made a half float here, so that the device's conversion, whichever way it rounds, keeps it (taa-math.ts HALF_ROUND).
fn storable(v: vec4f) -> vec4f {
  let held = clamp(v, vec4f(-${HALF_MAX}.0), vec4f(${HALF_MAX}.0));
  return bitcast<vec4f>((bitcast<vec4u>(held) + vec4u(${HALF_ROUND}u)) & vec4u(${HALF_BITS}u));
}

@compute @workgroup_size(8, 8)
fn cs_accumulate(@builtin(global_invocation_id) id: vec3u) {
  let size = up.rect.xy;
  let out = up.rect.zw;
  if (any(vec2f(id.xy) >= out)) { return; }
  let o = vec2i(id.xy);
  let uv = (vec2f(id.xy) + 0.5) / out;
  let p = uv * size;
  let ratio = out / size;
  let k = vec2i(floor(p + up.jitter.xy));
  var total = 0.0;
  var sum = vec4f(0.0);
  var m1 = vec3f(0.0);
  var m2 = vec3f(0.0);
  var amin = 3.0e38;
  var amax = -3.0e38;
  var lumas: array<f32, 9>;
  var n = 0;
  var nearWeight = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = k + vec2i(dx, dy);
      let raw = load(q);
      let s = kept(raw);
      // Where this texel's sample lies, in output pixels from the output pixel's centre.
      let d = (vec2f(q) + 0.5 - up.jitter.xy - p) * ratio;
      let inside = all(q >= vec2i(0)) && all(q < vec2i(size));
      let w = select(0.0, exp(-${float(UPSCALE_KERNEL)} * dot(d, d)), inside && sound(raw));
      total += w;
      sum += s * w;
      if (dx == 0 && dy == 0) { nearWeight = w; }
      let y = toYCoCg(s.rgb);
      m1 += y;
      m2 += y * y;
      amin = min(amin, s.a);
      amax = max(amax, s.a);
      lumas[n] = y.x;
      n++;
    }
  }
  let motion = textureLoad(motionTex, clamp(k, vec2i(0), vec2i(size) - 1), 0);
  let before = uv - motion.xy / size;
  let valid = up.blend.y < 0.5 && motion.z < 0.5 && motion.x < INVALID && all(before >= vec2f(0.0)) && all(before <= vec2f(1.0));
  // The thin feature at the nearest sample (upscale-math.ts thinFeature).
  let centre = lumas[4];
  var like = 0u;
  var above = true;
  var below = true;
  for (var i = 0; i < 9; i++) {
    let l = lumas[i];
    if (abs(l - centre) <= ${float(UPSCALE_SIMILAR)} * max(l, centre)) { like |= 1u << u32(i); }
    else if (l > centre) { above = false; }
    else { below = false; }
  }
  let thin = (above || below) && like != 511u && (like & 27u) != 27u && (like & 54u) != 54u && (like & 216u) != 216u && (like & 432u) != 432u;
  let phases = max(up.blend.z, 1.0);
  if (!valid) {
    // No history: the current frame alone, which the next frames' samples replace at once.
    let s = spatial(p + up.jitter.xy);
    let weight = clamp(total, 0.05, up.blend.x);
    textureStore(historyOut, o, storable(s));
    let life = select(0.0, 1.0, thin && nearWeight >= ${float(UPSCALE_NEAR)});
    textureStore(metaOut, o, vec4u(packMeta(weight, life, tone(centre)), 0u, 0u, 0u));
    return;
  }
  let current = select(kept(load(k)), sum / max(total, 1.0e-6), total > 1.0e-4);
  let prevPixel = before * up.prev.zw;
  var h = historyAt(prevPixel);
  if (h.a < 0.0) { h = current; }
  let word = textureLoad(metaTex, clamp(vec2i(prevPixel), vec2i(0), vec2i(up.prev.zw) - 1), 0).r;
  let stored = f32(word & 0xffffu) / 65535.0 * RANGE;
  var life = f32((word >> 16u) & 255u) / 255.0;
  var lockLuma = f32(word >> 24u) / 255.0;
  // A lock: a thin feature this frame's sample hit keeps its history past the neighbourhood clip for a jitter cycle.
  // A near sample that no longer finds it (light or visibility changed) releases it.
  life = max(life - 1.0 / phases, 0.0);
  if (nearWeight >= ${float(UPSCALE_NEAR)}) {
    if (thin) {
      life = 1.0;
      lockLuma = tone(centre);
    } else if (abs(tone(centre) - lockLuma) > ${float(UPSCALE_LOCK_RELEASE)}) {
      life = 0.0;
    }
  }
  let speed = length(motion.xy * ratio);
  // Rectification toward the current colour (upscale-math.ts clipHistory).
  let mean = m1 / 9.0;
  // A reactive surface: its picture can change while it stands still. The brightness of 3 × 3 samples against the
  // history over the same ground says how much of the history goes. Near native scale the samples stand two texels
  // apart, as 3 × 3 neighbouring ones miss too much of a change there; further below it that ground is so wide that
  // the difference of a still picture's aliasing reads as a change.
  var keep = 1.0;
  if (motion.w > 0.5) {
    let wide = ratio.x < 1.25;
    let apart = select(1, 2, wide);
    let middle = prevPixel + (vec2f(k) + 0.5 - up.jitter.xy - p) * ratio;
    let extent = vec2f(textureDimensions(historyTex));
    var now = 0.0;
    var then3 = 0.0;
    var nowLo = 1.0e4;
    var nowHi = -1.0e4;
    var thenLo = 1.0e4;
    var thenHi = -1.0e4;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let sampled = toYCoCg(kept(load(k + apart * vec2i(x, y))).rgb).x;
        now += sampled;
        nowLo = min(nowLo, sampled);
        nowHi = max(nowHi, sampled);
        let at = clamp(middle + vec2f(f32(x * apart), f32(y * apart)) * ratio, vec2f(0.5), up.prev.zw - 0.5);
        let held = toYCoCg(kept(textureSampleLevel(historyTex, linearSampler, at / extent, 0.0)).rgb).x;
        then3 += held;
        thenLo = min(thenLo, held);
        thenHi = max(thenHi, held);
      }
    }
    // A still feature about a pixel wide, hit by this frame's samples or missed by them, is no change. The ground
    // beside it is still there (the darkest or the brightest sample is the history's), and the samples are all alike (a
    // miss) or reach the brightest of the history (a hit). The history's own spread then explains a difference, and a
    // locked pixel is such a feature. Any other difference is taken whole.
    var differ = abs(then3 - now);
    let ground = min(abs(nowLo - thenLo), abs(nowHi - thenHi)) <= 0.1 * (thenHi - thenLo) + 0.01;
    if (ground && (nowHi - nowLo <= 0.2 * nowHi || nowHi >= mix(thenLo, thenHi, 0.75))) {
      differ = select(max(differ - 4.5 * (thenHi - thenLo), 0.0), 0.0, life > 0.0);
    }
    let change = differ / (then3 + now + 0.9);
    keep = 1.0 - smoothstep(select(0.1, 0.08, wide), select(0.3, 0.2, wide), change);
    life *= keep;
  }
  let lock = clamp(life * 2.0, 0.0, 1.0) * (1.0 - clamp(speed, 0.0, 1.0));
  let dev = sqrt(max(m2 / 9.0 - mean * mean, vec3f(0.0)));
  let cy = toYCoCg(current.rgb);
  var hy = toYCoCg(h.rgb);
  // Wider for a surface that stands still: its history holds detail that the 3 × 3 samples of one jittered frame do
  // not, and a box of those alone moves it with every frame. A reactive surface can change in place, so it keeps the
  // narrow box.
  let still = select(1.0 - clamp(speed, 0.0, 1.0), 0.0, motion.w > 0.5);
  let reach = (GAMMA + ${float(UPSCALE_STILL_GAMMA)} * still) * dev;
  let rangeLo = min(mean - reach, cy);
  let rangeHi = max(mean + reach, cy);
  let past = hy.yz - clamp(hy.yz, rangeLo.yz, rangeHi.yz);
  let spare = up.blend.w * max(hy.x, 0.0);
  hy = vec3f(hy.x, hy.yz - clamp(dot(past, vec2f(0.8, 0.4)), -spare, spare) * vec2f(1.0, 0.5));
  let dh = hy - cy;
  var t = 1.0;
  for (var c = 0; c < 3; c++) {
    if (dh[c] > 0.0 && hy[c] > rangeHi[c] + 1.0e-6) { t = min(t, (rangeHi[c] + 1.0e-6 - cy[c]) / dh[c]); }
    else if (dh[c] < 0.0 && hy[c] < rangeLo[c] - 1.0e-6) { t = min(t, (rangeLo[c] - 1.0e-6 - cy[c]) / dh[c]); }
  }
  let clippedY = cy + dh * t;
  // A lock holds brightness, never hue: what left in another colour of the same luma must not stay.
  let kept = vec3f(mix(clippedY.x, hy.x, lock), clippedY.yz);
  // How much of the history's brightness the clip took away lowers its weight.
  let clipped = abs(hy.x - kept.x) / max(max(hy.x, kept.x), 1.0e-4);
  let limit = up.blend.x / (1.0 + speed / ${float(UPSCALE_SPEED_HALF)});
  let weight = min(stored, limit) * (1.0 - clamp(clipped, 0.0, 1.0)) * keep;
  let hc = fromYCoCg(kept);
  let ha = clamp(h.a, amin, amax);
  // Each side also weighted by 1 / (1 + luma), so a lone bright sample cannot dominate.
  let wc = total / (1.0 + luma(current.rgb));
  let wh = weight / (1.0 + luma(hc));
  var result = current;
  if (wc + wh > 1.0e-6) { result = vec4f(current.rgb * wc + hc * wh, current.a * wc + ha * wh) / (wc + wh); }
  textureStore(historyOut, o, storable(max(result, vec4f(0.0))));
  textureStore(metaOut, o, vec4u(packMeta(weight + total, life, lockLuma), 0u, 0u, 0u));
}

fn packMeta(weight: f32, life: f32, luma: f32) -> u32 {
  return u32(round(clamp(weight / RANGE, 0.0, 1.0) * 65535.0)) | (u32(round(clamp(life, 0.0, 1.0) * 255.0)) << 16u)
    | (u32(round(clamp(luma, 0.0, 1.0) * 255.0)) << 24u);
}
`;
