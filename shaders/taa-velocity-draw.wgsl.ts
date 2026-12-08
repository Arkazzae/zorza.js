// Moving instances' velocity for the temporal resolve (src/render/taa-frame.ts): the dynamic draws again, with the
// forward pass's vertex fetch (group 2) and material table (group 1), over the velocity target that already holds the
// camera's motion (taa-velocity.wgsl.ts), depth-tested against the scene depth. Each vertex is placed where the frame
// drew it (the jittered view-projection, so the coverage is the forward pass's) and carries where it is now and where
// it was last frame, both unjittered: last frame's transform slot (group 3, a copy taken before this frame's upload)
// and, for a skinned mesh, last frame's joint rows. An instance whose transform did not change and which is not
// skinned is moved out of the view, so only moving ones are shaded; their pixels keep the camera's motion, which is
// theirs. A slot or joint row past last frame's copy (the buffers grew this frame) counts as not moved. Mask
// materials' cut-outs are drawn whole for now.

import { MATERIAL_DRAW_WGSL, VERTEX_FETCH_WGSL } from './common.wgsl.ts';
import { TAA_INVALID_VELOCITY } from '../src/render/taa-math.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

export default /* wgsl */ `
${MATERIAL_DRAW_WGSL}

struct VelocityView {
  // The frame's jittered view-projection (where the forward pass drew), and this and last frame's unjittered ones.
  jittered: mat4x4f,
  current: mat4x4f,
  previous: mat4x4f,
  // Render rectangle (width, height).
  rect: vec4f,
}
@group(0) @binding(0) var<uniform> velView: VelocityView;
@group(3) @binding(0) var<storage, read> prevTransforms: array<vec4f>;
@group(3) @binding(1) var<storage, read> prevJoints: array<vec4f>;

${VERTEX_FETCH_WGSL}

struct VelocityOut {
  @builtin(position) clip: vec4f,
  @location(0) now: vec4f,
  @location(1) was: vec4f,
  @location(2) uv: vec2f,
  @location(3) @interpolate(flat) material: u32,
  @location(4) @interpolate(flat) alpha: f32,
}

/** Last frame's transform slot (position and scale, rotation), or this frame's past the copy. */
fn prevSlot(f: Fetched) -> array<vec4f, 2> {
  let t = f.inst.transform * 2u;
  if (t + 1u >= arrayLength(&prevTransforms)) { return array<vec4f, 2>(f.ps, f.q); }
  return array<vec4f, 2>(prevTransforms[t], prevTransforms[t + 1u]);
}

fn velocityVertex(f: Fetched, local: vec3f, prevLocal: vec3f, uv: vec4f, moving: bool) -> VelocityOut {
  let prev = prevSlot(f);
  let pps = prev[0];
  let pq = prev[1];
  let world = vec4f(f.ps.xyz + quatRotate(f.q, local * f.ps.w), 1.0);
  let prevWorld = vec4f(pps.xyz + quatRotate(pq, prevLocal * pps.w), 1.0);
  var o: VelocityOut;
  // Not moving: outside the view, so nothing of it is rasterized.
  o.clip = select(vec4f(2.0, 2.0, 0.5, 1.0), velView.jittered * world, moving);
  o.now = velView.current * world;
  o.was = velView.previous * prevWorld;
  o.uv = uv.xy * f.inst.uv0.xy + f.inst.uv0.zw;
  o.material = f.inst.material;
  o.alpha = f.inst.tint.a;
  return o;
}

fn moved(f: Fetched) -> bool {
  let prev = prevSlot(f);
  return any(prev[0] != f.ps) || any(prev[1] != f.q);
}

@vertex
fn vs_velocity_static(v: StaticIn, @builtin(instance_index) ii: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let local = f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz;
  return velocityVertex(f, local, local, v.uv, moved(f));
}

fn prevJointRow(j: u32, r: u32) -> vec4f {
  return prevJoints[j * 3u + r];
}

@vertex
fn vs_velocity_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32) -> VelocityOut {
  let f = fetchInstance(ii);
  let s = skinRows(f, v.joints, v.weights);
  let j = vec4u(f.inst.jointOffset) + v.joints;
  let w = v.weights;
  // Past last frame's copy: this frame's pose.
  if (max(max(j.x, j.y), max(j.z, j.w)) * 3u + 2u >= arrayLength(&prevJoints)) {
    let bind = vec4f(f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, 1.0);
    let local = vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind));
    return velocityVertex(f, local, local, v.uv, true);
  }
  let p0 = prevJointRow(j.x, 0u) * w.x + prevJointRow(j.y, 0u) * w.y + prevJointRow(j.z, 0u) * w.z + prevJointRow(j.w, 0u) * w.w;
  let p1 = prevJointRow(j.x, 1u) * w.x + prevJointRow(j.y, 1u) * w.y + prevJointRow(j.z, 1u) * w.z + prevJointRow(j.w, 1u) * w.w;
  let p2 = prevJointRow(j.x, 2u) * w.x + prevJointRow(j.y, 2u) * w.y + prevJointRow(j.z, 2u) * w.z + prevJointRow(j.w, 2u) * w.w;
  let bind = vec4f(f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, 1.0);
  let local = vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind));
  let prevLocal = vec3f(dot(p0, bind), dot(p1, bind), dot(p2, bind));
  return velocityVertex(f, local, prevLocal, v.uv, true);
}

/** Pixels of the render rectangle, y down, of a clip position. */
fn pixelOf(c: vec4f) -> vec2f {
  let q = c.xy / c.w;
  return vec2f((q.x * 0.5 + 0.5) * velView.rect.x, (0.5 - q.y * 0.5) * velView.rect.y);
}

fn velocityOf(in: VelocityOut) -> vec4f {
  if (in.was.w <= 0.0 || in.now.w <= 0.0) { return vec4f(${float(TAA_INVALID_VELOCITY)}, 0.0, 0.0, 0.0); }
  return vec4f(pixelOf(in.now) - pixelOf(in.was), 0.0, 0.0);
}

@fragment
fn fs_velocity(in: VelocityOut) -> @location(0) vec4f {
  return velocityOf(in);
}

` as string;
