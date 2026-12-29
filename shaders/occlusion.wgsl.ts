// GPU occlusion culling of static instances (zorzajs/occlusion, plan 0.9.0 V2), written from the WGSL
// specification. Four kinds of compute shader:
//
// - the boxes, once when the culling is made: each record's mesh box moved by the record's transform into the world.
// - the pyramid: level 0 holds, per 2 × 2 pixels of the render rectangle, the farthest depth of every sample, and each
//   level above the farthest of its 2 × 2 cells. Depth is reverse-Z, so the farthest is the smallest, and a sample
//   nothing covered is 0: a cell with a hole never hides anything.
// - the early cull: the candidates that occlude and were visible to this view last frame.
// - the late cull: every other candidate of an admitted chunk is tested against the pyramid of this frame's early
//   depth. What it decides is only who draws; nothing is hidden on the strength of an earlier frame.

import { defineStruct } from '../src/render/struct-layout.ts';

/** Levels the cull shader's uniform has room for (a 32768-pixel render side). */
export const PYRAMID_LEVELS = 16;

/** One static instance record the cull tests: its world box, its indirect draw, and its chunk with two flags. */
export const CandidateStruct = defineStruct('Candidate', [['lo', 'vec3f'], ['group', 'u32'], ['hi', 'vec3f'], ['flags', 'u32']]);

/**
 * The cull uniform. size: render width, render height, pyramid levels, candidates. limit.x: most instances a group may
 * emit (fault injection; all ones otherwise). levels: offset, width, height, 0 of each pyramid level.
 */
export const UniformStruct = defineStruct('Uniforms', [
  ['viewProj', 'mat4x4f'], ['planes', 'vec4f', 6], ['size', 'vec4f'], ['limit', 'vec4u'], ['levels', 'vec4u', PYRAMID_LEVELS],
]);

/** Bytes of the cull uniform. */
export const CULL_UNIFORM_BYTES = UniformStruct.size;

export const occlusionCullWgsl: string = /* wgsl */ `
${CandidateStruct.wgsl}
${UniformStruct.wgsl}
const NONE = 0xffffffffu;
const CHUNK_MASK = 0xffffffu;
const OCCLUDER = 0x1000000u;

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var<storage, read> candidates: array<Candidate>;
/** Per group: where its instances start in the order list, and where its records start among the candidates. */
@group(0) @binding(2) var<storage, read> starts: array<vec2u>;
@group(0) @binding(3) var<storage, read> admitted: array<u32>;
@group(0) @binding(4) var<storage, read_write> visible: array<u32>;
@group(0) @binding(5) var<storage, read_write> args: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> order: array<u32>;
@group(0) @binding(7) var<storage, read_write> counters: array<atomic<u32>, 8>;
@group(1) @binding(0) var<storage, read> pyramid: array<f32>;

// visible: 1 visible to this view in the last late cull, 2 found hidden by it, 0 neither.
// counters: 0 admitted, 1 outside the view, 2 hidden, 3 drawn early, 4 drawn late, 5 kept at the near plane,
// 6 and 7 unused.

fn emit(i: u32, group: u32) {
  let at = atomicAdd(&args[group * 5u + 1u], 1u);
  if (at >= u.limit.x) { atomicSub(&args[group * 5u + 1u], 1u); return; }
  let start = starts[group];
  order[start.x + at] = i - start.y;
}

fn inFrustum(c: Candidate) -> bool {
  for (var p = 0u; p < 5u; p++) {
    let plane = u.planes[p];
    let corner = select(c.lo, c.hi, plane.xyz >= vec3f(0.0));
    if (dot(plane.xyz, corner) + plane.w < 0.0) { return false; }
  }
  return true;
}

/** Whether the box's nearest depth lies behind the farthest occluder across its whole screen rectangle. */
fn hidden(c: Candidate) -> bool {
  var lo = vec2f(1e30);
  var hi = vec2f(-1e30);
  var nearest = 0.0;
  for (var k = 0u; k < 8u; k++) {
    let corner = select(c.lo, c.hi, vec3<bool>((k & 1u) != 0u, (k & 2u) != 0u, (k & 4u) != 0u));
    let clip = u.viewProj * vec4f(corner, 1.0);
    // A corner at or behind the eye, or nearer than the near plane, has no usable rectangle.
    if (!(clip.w > 1e-6) || !(clip.z <= clip.w)) {
      atomicAdd(&counters[5], 1u);
      return false;
    }
    let ndc = clip.xyz / clip.w;
    lo = min(lo, ndc.xy);
    hi = max(hi, ndc.xy);
    nearest = max(nearest, ndc.z);
  }
  let size = u.size.xy;
  // Pixel rectangle, a pixel wider on each side for rounding, kept inside the render rectangle. NDC y is up.
  let a = vec2f(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5) * size;
  let b = vec2f(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5) * size;
  let top = vec2i(size) - 1;
  let p0 = vec2u(clamp(vec2i(floor(a)) - 1, vec2i(0), top));
  let p1 = vec2u(clamp(vec2i(floor(b)) + 1, vec2i(0), top));
  // The finest level whose cells cover the rectangle with at most 4 on each axis.
  let levels = u32(u.size.z);
  var level = 0u;
  loop {
    let span = (p1 >> vec2u(level + 1u)) - (p0 >> vec2u(level + 1u));
    if ((span.x <= 3u && span.y <= 3u) || level + 1u >= levels) { break; }
    level++;
  }
  let info = u.levels[level];
  let c0 = p0 >> vec2u(level + 1u);
  let c1 = min(p1 >> vec2u(level + 1u), info.yz - 1u);
  var farthest = 1e30;
  for (var y = c0.y; y <= c1.y; y++) {
    for (var x = c0.x; x <= c1.x; x++) { farthest = min(farthest, pyramid[info.x + y * info.y + x]); }
  }
  // Biased towards visible: a relative margin for the depth's rounding.
  return nearest * 1.0001 + 1e-7 < farthest;
}

@compute @workgroup_size(64)
fn cs_early(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) rows: vec3u) {
  let i = id.x + id.y * rows.x * 64u;
  if (i >= u32(u.size.w)) { return; }
  let c = candidates[i];
  if (c.group == NONE || (c.flags & OCCLUDER) == 0u || visible[i] != 1u || admitted[c.flags & CHUNK_MASK] == 0u || !inFrustum(c)) { return; }
  atomicAdd(&counters[3], 1u);
  emit(i, c.group);
}

@compute @workgroup_size(64)
fn cs_late(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) rows: vec3u) {
  let i = id.x + id.y * rows.x * 64u;
  if (i >= u32(u.size.w)) { return; }
  let c = candidates[i];
  if (c.group == NONE) { return; }
  if (admitted[c.flags & CHUNK_MASK] == 0u) { visible[i] = 0u; return; }
  atomicAdd(&counters[0], 1u);
  if (!inFrustum(c)) { atomicAdd(&counters[1], 1u); visible[i] = 0u; return; }
  // The same condition as cs_early, on the bit it read: what this holds for has been drawn.
  let early = (c.flags & OCCLUDER) != 0u && visible[i] == 1u;
  if (hidden(c)) { atomicAdd(&counters[2], 1u); visible[i] = 2u; return; }
  visible[i] = 1u;
  if (!early) {
    atomicAdd(&counters[4], 1u);
    emit(i, c.group);
  }
}
`;

/** Level 0 from the main pass's depth, over the render rectangle: group(0) depth, group(1) pyramid and level. */
export function occlusionDepthWgsl(multisampled: boolean): string {
  return /* wgsl */ `
@group(0) @binding(0) var depth: ${multisampled ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};
@group(1) @binding(0) var<storage, read_write> pyramid: array<f32>;
/** render width, render height, level 0 width, level 0 height */
@group(1) @binding(1) var<uniform> level: vec4u;

fn farthest(p: vec2u) -> f32 {
  ${multisampled
    ? 'var d = textureLoad(depth, p, 0);\n  for (var s = 1u; s < textureNumSamples(depth); s++) { d = min(d, textureLoad(depth, p, s)); }\n  return d;'
    : 'return textureLoad(depth, p, 0);'}
}

@compute @workgroup_size(8, 8)
fn cs_depth(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= level.z || id.y >= level.w) { return; }
  let top = level.xy - 1u;
  let a = min(id.xy * 2u, top);
  let b = min(id.xy * 2u + 1u, top);
  pyramid[id.y * level.z + id.x] = min(min(farthest(a), farthest(vec2u(b.x, a.y))), min(farthest(vec2u(a.x, b.y)), farthest(b)));
}
`;
}

/** A level from the one below. */
export const occlusionReduceWgsl: string = /* wgsl */ `
@group(1) @binding(0) var<storage, read_write> pyramid: array<f32>;
/** source offset, width, height, 0; destination offset, width, height, 0 */
@group(1) @binding(1) var<uniform> level: array<vec4u, 2>;

@compute @workgroup_size(8, 8)
fn cs_reduce(@builtin(global_invocation_id) id: vec3u) {
  let src = level[0];
  let dst = level[1];
  if (id.x >= dst.y || id.y >= dst.z) { return; }
  // An odd source side repeats its last cell, so no cell is left out.
  let a = min(id.xy * 2u, src.yz - 1u);
  let b = min(id.xy * 2u + 1u, src.yz - 1u);
  let row0 = src.x + a.y * src.y;
  let row1 = src.x + b.y * src.y;
  pyramid[dst.x + id.y * dst.y + id.x] = min(min(pyramid[row0 + a.x], pyramid[row0 + b.x]), min(pyramid[row1 + a.x], pyramid[row1 + b.x]));
}
`;

/**
 * Writes each candidate's world box over its mesh box, from the record's transform slot (the math of the vertex shader).
 * One dispatch writes the candidates of one set of record buffers, from span.x of the pool, span.y of them.
 * A candidate flagged SYMMETRIC is a mesh that may be stretched or mirrored: its box is first made symmetric, which holds
 * every per-axis ratio up to the slot's scale.
 */
export function occlusionBoxWgsl(recordWords: number, transformWord: number): string {
  return /* wgsl */ `
${CandidateStruct.wgsl}
const NONE = 0xffffffffu;
const SYMMETRIC = 0x2000000u;

@group(0) @binding(0) var<storage, read_write> candidates: array<Candidate>;
@group(0) @binding(1) var<storage, read> records: array<u32>;
@group(0) @binding(2) var<storage, read> transforms: array<vec4f>;
/** First candidate, candidates. */
@group(0) @binding(3) var<uniform> span: vec4u;

fn turn(q: vec4f, v: vec3f) -> vec3f { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }

@compute @workgroup_size(64)
fn cs_box(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) rows: vec3u) {
  let i = id.x + id.y * rows.x * 64u;
  if (i >= span.y) { return; }
  var c = candidates[span.x + i];
  if (c.group == NONE) { return; }
  let slot = records[i * ${recordWords}u + ${transformWord}u];
  let place = transforms[slot * 2u];
  let q = transforms[slot * 2u + 1u];
  if ((c.flags & SYMMETRIC) != 0u) {
    let reach = max(abs(c.lo), abs(c.hi));
    c.lo = -reach;
    c.hi = reach;
  }
  let centre = place.xyz + turn(q, (c.lo + c.hi) * (0.5 * place.w));
  let extent = (c.hi - c.lo) * (0.5 * abs(place.w));
  let half = abs(turn(q, vec3f(extent.x, 0.0, 0.0))) + abs(turn(q, vec3f(0.0, extent.y, 0.0))) + abs(turn(q, vec3f(0.0, 0.0, extent.z)));
  // Wider than the rounding of the vertex shader's f32 arithmetic.
  let pad = (abs(centre) + half) * 2e-6 + 1e-5;
  c.lo = centre - half - pad;
  c.hi = centre + half + pad;
  candidates[span.x + i] = c;
}
`;
}
