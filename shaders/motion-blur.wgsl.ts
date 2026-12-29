// The fragment stages of motion blur (src/screen-effects), after M. McGuire et al., "A Reconstruction Filter for
// Plausible Motion Blur" (2012): the longest motion of each tile, the longest of each tile and its eight neighbours, then
// a gather along it that weighs each tap by depth and by how far it and the pixel move. They follow the bindings of an
// effect pass that reads motion (src/render/screen-chain.ts composeEffectPass); the last four vec4f of `post` reproject
// the background. shaders/gl/motion-blur.glsl.ts is the GLSL twin, src/screen-effects/filter-math.ts the CPU one.

import { TAA_INVALID_VELOCITY } from '../src/render/taa-math.ts';

// A pixel's motion in the picture's pixels, current minus previous, y down; zero where the velocity is marked invalid.
// The background (depth 0, reverse-Z) is not in the velocity target: it is reprojected, `post[at]` the matrix's first
// column. The picture (post[1].xy) is larger than the depth and velocity (frame.viewport) in a view into a texture that
// the temporal resolve upscaled, and the same size everywhere else.
const motion = (at: number): string => /* wgsl */ `
fn ratio() -> vec2f { return vec2f(frame.viewport.xy) / post[1].xy; }
fn rendered(p: vec2i) -> vec2i { return vec2i((vec2f(p) + vec2f(0.5)) * ratio()); }
fn motionAt(p: vec2i) -> vec2f {
  let size = post[1].xy;
  let q = rendered(p);
  if (textureLoad(screenDepth, q, 0) <= 0.0) {
    let ndc = (vec2f(p) + vec2f(0.5)) / size * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
    let was = mat4x4f(post[${at}], post[${at + 1}], post[${at + 2}], post[${at + 3}]) * vec4f(ndc, 0.0, 1.0);
    if (was.w <= 0.0) { return vec2f(0.0); }
    return (ndc - was.xy / was.w) * size * vec2f(0.5, -0.5);
  }
  let v = textureLoad(velocityTex, q, 0).xy;
  if (v.x >= ${TAA_INVALID_VELOCITY}.0) { return vec2f(0.0); }
  return v / ratio();
}
`;

export const tiles = (tile: number): string => /* wgsl */ `
${motion(2)}
@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let origin = vec2i(v.position.xy) * ${tile};
  let end = min(origin + vec2i(${tile}), vec2i(post[1].xy));
  var longest = vec2f(0.0);
  for (var y = origin.y; y < end.y; y++) {
    for (var x = origin.x; x < end.x; x++) {
      let m = motionAt(vec2i(x, y));
      if (dot(m, m) > dot(longest, longest)) { longest = m; }
    }
  }
  return vec4f(longest, 0.0, 1.0);
}
`;

export const neighbours = (_tile: number): string => /* wgsl */ `
@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let last = vec2i(post[2].xy) - vec2i(1);
  var longest = vec2f(0.0);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let m = textureLoad(screenInput0, clamp(p + vec2i(x, y), vec2i(0), last), 0).xy;
      if (dot(m, m) > dot(longest, longest)) { longest = m; }
    }
  }
  return vec4f(longest, 0.0, 1.0);
}
`;

export const gather = (tile: number): string => /* wgsl */ `
${motion(3)}
const TAPS = 24;
// Half the blur's length: the shutter's share of the motion each way, no longer than the radius.
fn spread(m: vec2f) -> vec2f {
  let v = m * (0.5 * screenParams[0].x);
  let len = length(v);
  if (len <= screenParams[0].y) { return v; }
  return v * (screenParams[0].y / len);
}
fn distanceAt(p: vec2i) -> f32 {
  let d = max(textureLoad(screenDepth, rendered(p), 0), 1e-7);
  return -(frame.proj[3][2] - d * frame.proj[3][3]) / (d * frame.proj[2][3] - frame.proj[2][2]);
}
// 1 where b is at or in front of a, falling to 0 once b is depthRange behind it.
fn inFront(a: f32, b: f32) -> f32 { return clamp(1.0 - (b - a) / screenParams[0].z, 0.0, 1.0); }
fn cone(d: f32, v: f32) -> f32 { return clamp(1.0 - d / v, 0.0, 1.0); }
fn cylinder(d: f32, v: f32) -> f32 { return 1.0 - smoothstep(0.95 * v, 1.05 * v, d); }

@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let c = textureLoad(sceneColor, p, 0);
  let longest = spread(textureLoad(screenInput0, p / ${tile}, 0).xy);
  if (length(longest) <= 0.5) { return c; }
  let last = vec2i(post[1].xy) - vec2i(1);
  let here = max(length(spread(motionAt(p))), 0.5);
  let depth = distanceAt(p);
  // Interleaved gradient noise (J. Jimenez, "Next Generation Post Processing in Call of Duty: Advanced Warfare", 2014),
  // so neighbouring pixels tap at different places along the line.
  let jitter = fract(52.9829189 * fract(dot(vec2f(p), vec2f(0.06711056, 0.00583715)))) - 0.5;
  var total = 1.0 / here;
  // The taps' differences from the pixel are summed, so taps that all read it give it back to the bit: a weighted
  // mean a hair below it would lose a whole step on a device that cuts off at the write.
  var sum = vec4f(0.0);
  for (var i = 0; i < TAPS; i++) {
    let t = (f32(i) + 0.5 + jitter) / f32(TAPS) * 2.0 - 1.0;
    let q = clamp(p + vec2i(round(longest * t)), vec2i(0), last);
    let d = length(vec2f(q - p));
    let there = max(length(spread(motionAt(q))), 0.5);
    let other = distanceAt(q);
    let w = inFront(depth, other) * cone(d, there) + inFront(other, depth) * cone(d, here)
      + 2.0 * cylinder(d, there) * cylinder(d, here);
    total += w;
    sum += (textureLoad(sceneColor, q, 0) - c) * w;
  }
  return c + sum / total;
}
`;
