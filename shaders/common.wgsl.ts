// Shared declarations for the forward shaders. Every struct and binding here
// is generated from the TypeScript definitions that also write the buffers.
// VERTEX_FETCH_WGSL (instance fetch, quaternion rotation, skinning rows) is
// also used by the shadow depth shader, which has its own group 0.

import { InstanceStruct, INSTANCE_FLAGS_WGSL } from '../src/render/instance-layout.ts';
import { FRAME_WGSL } from '../src/render/material-layout.ts';
import { LIGHTS_WGSL } from '../src/render/lights.ts';
import { MaterialStruct } from '../src/render/material-layout.ts';
import { DRAW_GROUP, FRAME_GROUP, MATERIAL_GROUP, bindingsWgsl } from '../src/render/bindings.ts';
import { VIEW_WGSL } from './view.wgsl.ts';

/** Structs and bindings of groups 1 (material) and 2 (draw). */
export const MATERIAL_DRAW_WGSL: string = /* wgsl */ `
${MaterialStruct.wgsl}
${InstanceStruct.wgsl}
${INSTANCE_FLAGS_WGSL}
${bindingsWgsl(1, MATERIAL_GROUP)}
${bindingsWgsl(2, DRAW_GROUP)}
`;

/** Vertex inputs and the instance_index → drawOrder → record → transform fetch. Needs group 2. */
export const VERTEX_FETCH_WGSL: string = /* wgsl */ `
struct StaticIn {
  @location(0) position: vec4f,       // unorm16x4: xyz in mesh AABB, w bitangent sign
  @location(1) normalTangent: vec4f,  // snorm16x4: octahedral normal xy, tangent zw
  @location(2) uv: vec4f,             // unorm16x4: uv0 in mesh UV range, lightmap uv
}

struct SkinnedIn {
  @location(0) position: vec4f,
  @location(1) normalTangent: vec4f,
  @location(2) uv: vec4f,
  @location(3) joints: vec4u,
  @location(4) weights: vec4f,
}

struct Fetched {
  inst: Instance,
  // position xyz, uniform scale w
  ps: vec4f,
  // rotation quaternion xyzw
  q: vec4f,
}

// instance_index → drawOrder → record → transform slot.
fn fetchInstance(ii: u32) -> Fetched {
  var f: Fetched;
  f.inst = instances[drawOrder[ii]];
  let t = f.inst.transform * 2u;
  f.ps = transforms[t];
  f.q = transforms[t + 1u];
  return f;
}

// Rotation of v by unit quaternion q.
fn quatRotate(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

fn jointRow(j: u32, r: u32) -> vec4f {
  return joints[j * 3u + r];
}

// Rows of the linear blend of the four 3×4 joint matrices of a skinned vertex.
struct SkinRows {
  r0: vec4f,
  r1: vec4f,
  r2: vec4f,
}

fn skinRows(f: Fetched, jointIds: vec4u, w: vec4f) -> SkinRows {
  let j = vec4u(f.inst.jointOffset) + jointIds;
  var s: SkinRows;
  s.r0 = jointRow(j.x, 0u) * w.x + jointRow(j.y, 0u) * w.y + jointRow(j.z, 0u) * w.z + jointRow(j.w, 0u) * w.w;
  s.r1 = jointRow(j.x, 1u) * w.x + jointRow(j.y, 1u) * w.y + jointRow(j.z, 1u) * w.z + jointRow(j.w, 1u) * w.w;
  s.r2 = jointRow(j.x, 2u) * w.x + jointRow(j.y, 2u) * w.y + jointRow(j.z, 2u) * w.z + jointRow(j.w, 2u) * w.w;
  return s;
}
`;

export default /* wgsl */ `
${FRAME_WGSL}
${LIGHTS_WGSL}
${MATERIAL_DRAW_WGSL}

${bindingsWgsl(0, FRAME_GROUP)}
${VIEW_WGSL}
${VERTEX_FETCH_WGSL}

// Must match decode() in src/core/math/octahedral.ts.
fn octDecode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}

fn layerIntensity(layer: u32) -> f32 {
  return frame.layers[layer >> 2u][layer & 3u];
}
` as string;
