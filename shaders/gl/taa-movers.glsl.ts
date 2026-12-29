// Moving instances' velocity for the temporal resolve on WebGL 2 (src/render/gl/taa.ts): shaders/taa-velocity-draw.wgsl.ts
// vs_velocity_* and fs_velocity, over the forward pass's tables (forward.glsl.ts FETCH_GLSL: records, transforms, draw
// order, joints at units 0–3; morph.glsl.ts: the morph tables at the forward's units). Each vertex is placed where the
// frame drew it (the jittered view-projection) and carries where it is now and where it was last frame, both
// unjittered: last frame's transform slot, for a skinned mesh its joint rows and for a stretched instance its axis
// ratios come from copies of the tables taken before this frame's upload (prevTransforms, prevJoints). Morph targets
// move both positions alike, with this frame's weights; an instance whose morph block (its weights) differs from last
// frame's copy (prevBlocks) writes TAA_INVALID_VELOCITY, so the resolve takes the current sample there. An instance
// that did not move, whose ratios did not change and which is not skinned is moved out of the view; a slot, joint row,
// ratio or block past last frame's copy counts as not moved (counts: the copies' texels, and the stretch region's
// first texel now and in the copy). A material's vertex hook is composed in at TAA_MOVERS_HOOK_ANCHOR (gl/hooks.ts
// hookMoversGlsl) with the frame's time and strides (hook): it covers what the forward pass drew and writes
// TAA_INVALID_VELOCITY, having no position of last frame. Velocities are WebGPU's (pixels, y down), written at the
// fragment's own row (gl/taa.glsl.ts).

import { CLIP_GLSL, GLSL_HEADER, VECTOR_GLSL } from './common.glsl.ts';
import { FETCH_DECLARATIONS_GLSL, FETCH_GLSL } from './forward.glsl.ts';
import { MORPH_DECLARATIONS_GLSL, MORPH_POSITION_GLSL } from './morph.glsl.ts';
import { TAA_INVALID_VELOCITY, TAA_MOVERS_VIEW, TAA_PANEL } from '../../src/render/taa-math.ts';
import { glslBlock } from '../../src/render/gl/struct-glsl.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/**
 * The units of the previous tables: the forward's vertex tables use 0–3, the material table 4 (a vertex hook's
 * parameters) and its morph tables 14–15.
 */
export const UNIT_PREV_TRANSFORMS = 5, UNIT_PREV_JOINTS = 6, UNIT_PREV_BLOCKS = 7;

/** Where gl/hooks.ts hookMoversGlsl puts a vertex hook's text (before the entry) and its call (after skinning). */
export const TAA_MOVERS_MAIN_ANCHOR: string = '\nvoid main() {\n  Fetched f = fetchInstance(firstInstance + uint(gl_InstanceID));';
export const TAA_MOVERS_HOOK_ANCHOR: string = '  // The vertex hook, after skinning.\n';

/** A movers program's kind (taa-frame.ts MOVER_*): bit 0 skinned, bit 1 stretched (per-axis scale), bit 2 morph targets. */
export const MOVER_SKINNED = 1, MOVER_STRETCH = 2, MOVER_MORPH = 4;

/** The MoversView block (TAA_MOVERS_VIEW). */
const VIEW_BLOCK = glslBlock(TAA_MOVERS_VIEW, 'mv');

/** The vertex stage of one kind (MOVER_*); `attributes` declares its inputs (gl/vertex.ts, programs.layouts[layout].glsl). */
export function taaMoversVertexGlsl(kind: number, attributes: string): string {
  const defines = [kind & MOVER_SKINNED ? 'SKINNED' : '', kind & MOVER_STRETCH ? 'STRETCH' : '', kind & MOVER_MORPH ? 'MORPH' : '']
    .filter((d) => d !== '').map((d) => `#define ${d}\n`).join('');
  return `${GLSL_HEADER}${defines}
${VIEW_BLOCK}${FETCH_DECLARATIONS_GLSL}${attributes}
uniform highp sampler2D prevTransforms;
uniform highp sampler2D prevJoints;
uniform bool panel;
${CLIP_GLSL}
${VECTOR_GLSL}
${FETCH_GLSL}
#ifdef MORPH
${MORPH_DECLARATIONS_GLSL}
${MORPH_POSITION_GLSL}
uniform highp usampler2D prevBlocks;

// Whether the instance's morph block (header and active targets with their weights) differs from last frame's.
bool morphChanged(Fetched f) {
  uint b = morphBlockOf(f.record);
  uvec4 h = morphBlock(b);
  if (b + 1u + h.x > uint(mv.blocks.x) || any(notEqual(texelFetch(prevBlocks, tableCoord(b), 0), h))) return true;
  for (uint k = 0u; k < h.x; k++) {
    if (any(notEqual(texelFetch(prevBlocks, tableCoord(b + 1u + k), 0), morphBlock(b + 1u + k)))) return true;
  }
  return false;
}
#endif
out vec4 v_now;
out vec4 v_was;
flat out uint v_invalid;
${TAA_MOVERS_MAIN_ANCHOR}
  uint s = f.inst.transform * 2u;
  // In the copy's transforms: inside it, and before its stretch region (where known).
  bool inCopy = s + 1u < uint(mv.counts.x) && (mv.counts.w < 0.0 || s + 1u < uint(mv.counts.w));
  vec4 pps = inCopy ? texelFetch(prevTransforms, tableCoord(s), 0) : f.ps;
  vec4 pq = inCopy ? texelFetch(prevTransforms, tableCoord(s + 1u), 0) : f.q;
  vec3 local = f.inst.posOffset.xyz + a_position.xyz * f.inst.posScale.xyz;
  // No previous transform: past the copy, or a slot that took a new instance (zeroed, taa-math.ts findBornSlots).
  bool fresh = !inCopy || all(equal(pq, vec4(0.0)));
  bool moving = any(notEqual(pps, f.ps)) || any(notEqual(pq, f.q)), invalid = fresh;
#ifdef MORPH
  local = morphPosition(f, morphVertexIndex(), local);
  invalid = fresh || morphChanged(f);
#endif
  vec3 prevLocal = local;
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
${TAA_MOVERS_HOOK_ANCHOR}#ifdef STRETCH
  // The ratios now (forward.glsl.ts STRETCH) and in the copy, where its stretch region starts (now's when it moved).
  uint sv = max(uint(f.inst.posOffset.w), 1u), at = f.inst.transform * sv + sv - 1u;
  uint now = uint(mv.counts.z) + at, was = uint(mv.counts.w) + at;
  vec3 r = texelFetch(transforms, tableCoord(now), 0).xyz;
  vec3 pr = mv.counts.w >= 0.0 && was < uint(mv.counts.x) ? texelFetch(prevTransforms, tableCoord(was), 0).xyz : r;
  local = local * r;
  prevLocal = prevLocal * pr;
  moving = moving || any(notEqual(r, pr));
#endif
  vec4 world = vec4(f.ps.xyz + quatRotate(f.q, local * f.ps.w), 1.0);
  vec4 prevWorld = vec4(pps.xyz + quatRotate(pq, prevLocal * pps.w), 1.0);
  v_now = mv.current * world;
  v_was = mv.previous * prevWorld;
  v_invalid = invalid ? 1u : panel && inCopy ? 2u : 0u;
  // Not moving and its weights unchanged: outside the view, so nothing of it is rasterized.
  gl_Position = moving || invalid || panel ? glClip(mv.jittered * world) : vec4(2.0, 2.0, 0.5, 1.0);
}
`;
}

export const TAA_MOVERS_FRAGMENT_GLSL: string = `${GLSL_HEADER}
${VIEW_BLOCK}in vec4 v_now;
in vec4 v_was;
flat in uint v_invalid;
layout(location = 0) out vec4 fragColor;

// Pixels of the render rectangle, y down, of a clip position.
vec2 pixelOf(vec4 c) {
  vec2 q = c.xy / c.w;
  return vec2((q.x * 0.5 + 0.5) * mv.rect.x, (0.5 - q.y * 0.5) * mv.rect.y);
}

void main() {
  if (v_invalid == 1u || v_was.w <= 0.0 || v_now.w <= 0.0) {
    fragColor = vec4(${float(TAA_INVALID_VELOCITY)}, 0.0, 0.0, 0.0);
    return;
  }
  vec2 motion = pixelOf(v_now) - pixelOf(v_was);
  fragColor = v_invalid == 2u && v_now == v_was ? vec4(${float(TAA_PANEL)}, 0.0, 0.0, 0.0)
    : vec4(min(motion.x, ${float(TAA_INVALID_VELOCITY)}), motion.y, 0.0, 0.0);
}
`;
