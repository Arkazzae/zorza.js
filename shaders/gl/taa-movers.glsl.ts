// Moving instances' velocity for the temporal resolve on WebGL 2 (src/render/gl/taa.ts): shaders/taa-velocity-draw.wgsl.ts
// vs_velocity_static, vs_velocity_skinned and fs_velocity, over the forward pass's tables (forward.glsl.ts
// FETCH_GLSL: records, transforms, draw order, joints at units 0–3). Each vertex is placed where the frame drew it (the
// jittered view-projection) and carries where it is now and where it was last frame, both unjittered: last frame's
// transform slot and, skinned, joint rows come from copies of the tables taken before this frame's upload
// (prevTransforms, prevJoints). An instance whose transform did not change and which is not skinned is moved out of
// the view; a slot or joint row past last frame's copy counts as not moved (counts: the copies' texels). Velocities
// are WebGPU's (pixels, y down), written at the fragment's own row (gl/taa.glsl.ts).

import { CLIP_GLSL, GLSL_HEADER } from './common.glsl.ts';
import { FETCH_DECLARATIONS_GLSL, FETCH_GLSL } from './forward.glsl.ts';
import { TAA_INVALID_VELOCITY } from '../../src/render/taa-math.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** Floats of the MoversView block: jittered, current and previous view-projection, rect, counts. */
export const TAA_MOVERS_FLOATS = 16 * 3 + 4 + 4;

/** The units of the previous tables (the forward's tables use 0–3; FORWARD_UNITS go higher only in the fragment stage). */
export const UNIT_PREV_TRANSFORMS = 4, UNIT_PREV_JOINTS = 5;

const VIEW_BLOCK = `layout(std140) uniform MoversView {
  mat4 jittered;
  mat4 current;
  mat4 previous;
  vec4 rect;    // render rectangle width, height
  vec4 counts;  // texels of the previous transforms and joints copies
} mv;`;

/** The vertex stage of one layout; `attributes` declares its inputs (gl/vertex.ts, programs.layouts[layout].glsl). */
export function taaMoversVertexGlsl(skinned: boolean, attributes: string): string {
  return `${GLSL_HEADER}${skinned ? '#define SKINNED\n' : ''}
${VIEW_BLOCK}
${FETCH_DECLARATIONS_GLSL}${attributes}
uniform highp sampler2D prevTransforms;
uniform highp sampler2D prevJoints;
${CLIP_GLSL}
${FETCH_GLSL}
out vec4 v_now;
out vec4 v_was;

vec3 rotate(vec4 q, vec3 v) {
  vec3 t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

void main() {
  Fetched f = fetchInstance(firstInstance + uint(gl_InstanceID));
  uint s = f.inst.transform * 2u;
  bool inCopy = s + 1u < uint(mv.counts.x);
  vec4 pps = inCopy ? texelFetch(prevTransforms, tableCoord(s), 0) : f.ps;
  vec4 pq = inCopy ? texelFetch(prevTransforms, tableCoord(s + 1u), 0) : f.q;
  vec3 local = f.inst.posOffset.xyz + a_position.xyz * f.inst.posScale.xyz;
  vec3 prevLocal = local;
  bool moving = any(notEqual(pps, f.ps)) || any(notEqual(pq, f.q));
#ifdef SKINNED
  vec4 r0, r1, r2;
  skinRows(f, a_joints, a_weights, r0, r1, r2);
  vec4 bind = vec4(local, 1.0);
  local = vec3(dot(r0, bind), dot(r1, bind), dot(r2, bind));
  prevLocal = local;
  uvec4 j = uvec4(f.inst.jointOffset) + a_joints;
  if (max(max(j.x, j.y), max(j.z, j.w)) * 3u + 2u < uint(mv.counts.y)) {
    vec4 w = a_weights;
    vec4 p0 = texelFetch(prevJoints, tableCoord(j.x * 3u), 0) * w.x + texelFetch(prevJoints, tableCoord(j.y * 3u), 0) * w.y
      + texelFetch(prevJoints, tableCoord(j.z * 3u), 0) * w.z + texelFetch(prevJoints, tableCoord(j.w * 3u), 0) * w.w;
    vec4 p1 = texelFetch(prevJoints, tableCoord(j.x * 3u + 1u), 0) * w.x + texelFetch(prevJoints, tableCoord(j.y * 3u + 1u), 0) * w.y
      + texelFetch(prevJoints, tableCoord(j.z * 3u + 1u), 0) * w.z + texelFetch(prevJoints, tableCoord(j.w * 3u + 1u), 0) * w.w;
    vec4 p2 = texelFetch(prevJoints, tableCoord(j.x * 3u + 2u), 0) * w.x + texelFetch(prevJoints, tableCoord(j.y * 3u + 2u), 0) * w.y
      + texelFetch(prevJoints, tableCoord(j.z * 3u + 2u), 0) * w.z + texelFetch(prevJoints, tableCoord(j.w * 3u + 2u), 0) * w.w;
    prevLocal = vec3(dot(p0, bind), dot(p1, bind), dot(p2, bind));
  }
  moving = true;
#endif
  vec4 world = vec4(f.ps.xyz + rotate(f.q, local * f.ps.w), 1.0);
  vec4 prevWorld = vec4(pps.xyz + rotate(pq, prevLocal * pps.w), 1.0);
  v_now = mv.current * world;
  v_was = mv.previous * prevWorld;
  // Not moving: outside the view, so nothing of it is rasterized.
  gl_Position = moving ? glClip(mv.jittered * world) : vec4(2.0, 2.0, 0.5, 1.0);
}
`;
}

export const TAA_MOVERS_FRAGMENT_GLSL: string = `${GLSL_HEADER}
${VIEW_BLOCK}
in vec4 v_now;
in vec4 v_was;
layout(location = 0) out vec4 fragColor;

// Pixels of the render rectangle, y down, of a clip position.
vec2 pixelOf(vec4 c) {
  vec2 q = c.xy / c.w;
  return vec2((q.x * 0.5 + 0.5) * mv.rect.x, (0.5 - q.y * 0.5) * mv.rect.y);
}

void main() {
  if (v_was.w <= 0.0 || v_now.w <= 0.0) {
    fragColor = vec4(${float(TAA_INVALID_VELOCITY)}, 0.0, 0.0, 0.0);
    return;
  }
  fragColor = vec4(pixelOf(v_now) - pixelOf(v_was), 0.0, 0.0);
}
`;
