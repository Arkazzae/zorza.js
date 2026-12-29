// Moving instances' velocity for the temporal resolve (src/render/taa-frame.ts): the dynamic draws again, with the
// forward pass's vertex fetch (group 2) and material table (group 1), over the velocity target that already holds the
// camera's motion (taa-velocity.wgsl.ts), depth-tested against the scene depth. Each vertex is placed where the frame
// drew it (the jittered view-projection, so the coverage is the forward pass's) and carries where it is now and where
// it was last frame, both unjittered, from last frame's copies (group 3, one buffer of three regions, so that the
// morph variants stay within eight storage buffers in the vertex stage; taken before this frame's upload): its
// transform slot, for a skinned mesh its joint rows, for a stretched instance its axis ratios (stretch.wgsl.ts: behind
// the slots in the same buffer). Its morph targets move both positions alike, with this frame's weights; an instance
// whose morph block (its weights) differs from last frame's writes TAA_INVALID_VELOCITY, so the resolve takes the
// current sample there. An instance that did not move, whose weights and ratios did not change and which is not
// skinned is moved out of the view, so only moving ones are shaded; their pixels keep the camera's motion, which is
// theirs. A slot or joint row past last frame's copy (the buffers grew this frame) counts as not moved. Mask
// materials' cut-outs are drawn whole for now. A material's vertex hook gets entry points of its own (hooks.ts
// hookMoversWgsl): the hook's position, at the frame's time (hook), and TAA_INVALID_VELOCITY, having no position of
// last frame.
//
// One module serves every variant: an entry point uses only the bindings of its pipeline's layout (the morph ones are
// group 2's under the morph draw layout).

import { MATERIAL_DRAW_WGSL, VERTEX_FETCH_WGSL } from './common.wgsl.ts';
import { MORPH_DECLARATIONS_WGSL, MORPH_POSITION_WGSL } from './morph.wgsl.ts';
import { TAA_INVALID_VELOCITY, TAA_PANEL, TAA_VELOCITY_VIEW } from '../src/render/taa-math.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

export default /* wgsl */ `
${MATERIAL_DRAW_WGSL}

${TAA_VELOCITY_VIEW.wgsl}@group(0) @binding(0) var<uniform> velView: VelocityView;
@group(3) @binding(0) var<storage, read> prev: array<vec4f>;

${VERTEX_FETCH_WGSL}
${MORPH_DECLARATIONS_WGSL}
${MORPH_POSITION_WGSL}

struct VelocityOut {
  @builtin(position) clip: vec4f,
  @location(0) now: vec4f,
  @location(1) was: vec4f,
  @location(2) uv: vec2f,
  @location(3) @interpolate(flat) material: u32,
  @location(4) @interpolate(flat) alpha: f32,
  @location(5) @interpolate(flat) invalid: u32,
}

// Last frame's transform slot (position and scale, rotation). A rotation of zeros marks none: past the copy, or a slot
// that took a new instance (taa-math.ts findBornSlots).
fn prevSlot(f: Fetched) -> array<vec4f, 2> {
  let t = f.inst.transform * 2u;
  if (t + 1u >= velView.regions.x) { return array<vec4f, 2>(f.ps, vec4f(0.0)); }
  return array<vec4f, 2>(prev[t], prev[t + 1u]);
}

fn velocityVertex(f: Fetched, local: vec3f, prevLocal: vec3f, uv: vec4f, moving: bool, invalid: bool) -> VelocityOut {
  let prev = prevSlot(f);
  let pps = prev[0];
  let pq = prev[1];
  let world = vec4f(f.ps.xyz + quatRotate(f.q, local * f.ps.w), 1.0);
  let prevWorld = vec4f(pps.xyz + quatRotate(pq, prevLocal * pps.w), 1.0);
  // No previous transform. A panel of a static chunk (PANEL 2) has its current one in both frames and no slot in prev.
  let none = invalid || (PANEL != 2u && all(pq == vec4f(0.0)));
  var o: VelocityOut;
  // Not moving: outside the view, so nothing of it is rasterized.
  o.clip = select(vec4f(2.0, 2.0, 0.5, 1.0), velView.jittered * world, moving || none);
  o.now = velView.current * world;
  o.was = velView.previous * prevWorld;
  o.uv = uv.xy * f.inst.uv0.xy + f.inst.uv0.zw;
  o.material = f.inst.material;
  o.alpha = f.inst.tint.a;
  o.invalid = select(0u, 1u, none);
  return o;
}

fn moved(f: Fetched) -> bool {
  let prev = prevSlot(f);
  return any(prev[0] != f.ps) || any(prev[1] != f.q);
}

fn bindPosition(f: Fetched, p: vec4f) -> vec3f {
  return f.inst.posOffset.xyz + p.xyz * f.inst.posScale.xyz;
}

fn prevJointRow(j: u32, r: u32) -> vec4f {
  return prev[velView.regions.x + j * 3u + r];
}

// This and last frame's skinned position of bind (last frame's joint rows; this frame's past the copy).
fn skinnedPair(f: Fetched, joints: vec4u, w: vec4f, bind: vec4f) -> array<vec3f, 2> {
  let s = skinRows(f, joints, w);
  let local = vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind));
  let j = vec4u(f.inst.jointOffset) + joints;
  if (max(max(j.x, j.y), max(j.z, j.w)) * 3u + 2u >= velView.regions.y - velView.regions.x) { return array<vec3f, 2>(local, local); }
  let p0 = prevJointRow(j.x, 0u) * w.x + prevJointRow(j.y, 0u) * w.y + prevJointRow(j.z, 0u) * w.z + prevJointRow(j.w, 0u) * w.w;
  let p1 = prevJointRow(j.x, 1u) * w.x + prevJointRow(j.y, 1u) * w.y + prevJointRow(j.z, 1u) * w.z + prevJointRow(j.w, 1u) * w.w;
  let p2 = prevJointRow(j.x, 2u) * w.x + prevJointRow(j.y, 2u) * w.y + prevJointRow(j.z, 2u) * w.z + prevJointRow(j.w, 2u) * w.w;
  return array<vec3f, 2>(local, vec3f(dot(p0, bind), dot(p1, bind), dot(p2, bind)));
}

// A stretched instance's axis ratios now and last frame (now's when the buffer grew: its region moved).
// Where they are in a buffer of n vec4: stretch.wgsl.ts stretchRatios.
fn ratioAt(f: Fetched, n: u32) -> u32 {
  let v = max(u32(f.inst.posOffset.w), 1u);
  return n / (2u + v) * 2u + f.inst.transform * v + v - 1u;
}

fn ratiosNow(f: Fetched) -> vec3f {
  return transforms[ratioAt(f, arrayLength(&transforms))].xyz;
}

fn ratiosWas(f: Fetched) -> vec3f {
  let n = velView.regions.x;
  if (n != arrayLength(&transforms)) { return ratiosNow(f); }
  return prev[ratioAt(f, n)].xyz;
}

// Whether the instance's morph block (header and active targets with their weights) differs from last frame's.
fn morphChanged(f: Fetched) -> bool {
  let b = bitcast<u32>(f.inst.posScale.w);
  let h = morphBlocks[b];
  let at = velView.regions.y + b;
  if (b + 1u + h.x > velView.regions.z - velView.regions.y || any(bitcast<vec4u>(prev[at]) != h)) { return true; }
  for (var k = 0u; k < h.x; k++) {
    if (any(bitcast<vec4u>(prev[at + 1u + k]) != morphBlocks[b + 1u + k])) { return true; }
  }
  return false;
}

// An unjittered view target can move inside a stationary panel. A static placement uses the
// chunk's current transform in both frames: prev belongs to the dynamic draw list.
override PANEL: u32 = 0u;
@vertex
fn vs_velocity_static(v: StaticIn, @builtin(instance_index) ii: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let p = bindPosition(f, v.position);
  var o = velocityVertex(f, p, p, v.uv, PANEL != 0u || moved(f), false);
  if (PANEL == 2u) { o.was = velView.previous * vec4f(f.ps.xyz + quatRotate(f.q, p * f.ps.w), 1.0); }
  if (o.invalid == 0u && (PANEL == 2u || (PANEL == 1u && f.inst.transform * 2u + 1u < velView.regions.x))) { o.invalid = 2u; }
  return o;
}

@vertex
fn vs_velocity_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let q = skinnedPair(f, v.joints, v.weights, vec4f(bindPosition(f, v.position), 1.0));
  return velocityVertex(f, q[0], q[1], v.uv, true, false);
}

@vertex
fn vs_velocity_static_stretch(v: StaticIn, @builtin(instance_index) ii: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let p = bindPosition(f, v.position);
  let r = ratiosNow(f);
  let pr = ratiosWas(f);
  return velocityVertex(f, r * p, pr * p, v.uv, moved(f) || any(r != pr), false);
}

@vertex
fn vs_velocity_skinned_stretch(v: SkinnedIn, @builtin(instance_index) ii: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let q = skinnedPair(f, v.joints, v.weights, vec4f(bindPosition(f, v.position), 1.0));
  return velocityVertex(f, ratiosNow(f) * q[0], ratiosWas(f) * q[1], v.uv, true, false);
}

@vertex
fn vs_velocity_static_morph(v: StaticIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let p = morphPosition(f, vi, bindPosition(f, v.position));
  let c = morphChanged(f);
  return velocityVertex(f, p, p, v.uv, moved(f), c);
}

@vertex
fn vs_velocity_skinned_morph(v: SkinnedIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let q = skinnedPair(f, v.joints, v.weights, vec4f(morphPosition(f, vi, bindPosition(f, v.position)), 1.0));
  return velocityVertex(f, q[0], q[1], v.uv, true, morphChanged(f));
}

@vertex
fn vs_velocity_static_morph_stretch(v: StaticIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let p = morphPosition(f, vi, bindPosition(f, v.position));
  let r = ratiosNow(f);
  let pr = ratiosWas(f);
  return velocityVertex(f, r * p, pr * p, v.uv, moved(f) || any(r != pr), morphChanged(f));
}

@vertex
fn vs_velocity_skinned_morph_stretch(v: SkinnedIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let q = skinnedPair(f, v.joints, v.weights, vec4f(morphPosition(f, vi, bindPosition(f, v.position)), 1.0));
  return velocityVertex(f, ratiosNow(f) * q[0], ratiosWas(f) * q[1], v.uv, true, morphChanged(f));
}

// Pixels of the render rectangle, y down, of a clip position.
fn pixelOf(c: vec4f) -> vec2f {
  let q = c.xy / c.w;
  return vec2f((q.x * 0.5 + 0.5) * velView.rect.x, (0.5 - q.y * 0.5) * velView.rect.y);
}

@fragment
fn fs_velocity(in: VelocityOut) -> @location(0) vec4f {
  if (in.invalid == 1u || in.was.w <= 0.0 || in.now.w <= 0.0) { return vec4f(${float(TAA_INVALID_VELOCITY)}, 0.0, 0.0, 0.0); }
  if (in.invalid == 2u && all(in.now == in.was)) { return vec4f(${float(TAA_PANEL)}, 0.0, 0.0, 0.0); }
  let motion = pixelOf(in.now) - pixelOf(in.was);
  return vec4f(min(motion.x, ${float(TAA_INVALID_VELOCITY)}), motion.y, 0.0, 0.0);
}
` as string;
