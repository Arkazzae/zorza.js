// Morph targets in the vertex stage (ARCHITECTURE §5, §6). This text is spliced only into the modules a scene
// with morph targets creates (forward.morph, forward.placed.morph, shadow.depth.morph); no other module knows it.
//
// The deltas of every mesh with targets sit in one array of u32 words (src/asset/pack-format.ts MORPH_WORDS:
// snorm16 pairs, position xyz, then normal xyz, then tangent xyz). Each instance of such a mesh owns a block
// (src/render/morph.ts) whose first vec4 its record's posScale.w names (the vertex shaders read only posScale.xyz):
//   header   x active targets, y the mesh's first delta word less its first arena vertex × words (mod 2^32, so
//            vertex_index plus the instance's vertex window indexes it directly), z words from
//            one target to the next (vertex count × words), w words per vertex and target (2, 3 or 5)
//   entries  one per target whose weight is not 0: x the target, yzw its weight × the scale of its position,
//            normal and tangent deltas (f32 bits)
// The loop runs over the active targets only; a block whose weights are all 0 costs one load per vertex.

import { MORPH_WINDOW_MASK, MORPH_WINDOW_SHIFT } from '../src/render/instance-layout.ts';
import { MORPH_BINDINGS, bindingsWgsl } from '../src/render/bindings.ts';

/** Group 2's two morph bindings. Needs the forward or shadow declarations of group 2 before it. */
export const MORPH_DECLARATIONS_WGSL: string = /* wgsl */ `
${bindingsWgsl(2, MORPH_BINDINGS)}`;

/** Position only: what shadow depth needs. Needs Fetched (VERTEX_FETCH_WGSL). */
export const MORPH_POSITION_WGSL: string = /* wgsl */ `
// The bind-space position moved by the instance's active morph targets.
fn morphPosition(f: Fetched, vi: u32, p: vec3f) -> vec3f {
  let b = bitcast<u32>(f.inst.posScale.w);
  let h = morphBlocks[b];
  let vertex = vi + ((f.inst.flags & ${MORPH_WINDOW_MASK}u) << ${MORPH_WINDOW_SHIFT}u);
  let at = h.y + vertex * h.w;
  var q = p;
  for (var k = 0u; k < h.x; k++) {
    let e = morphBlocks[b + 1u + k];
    let i = at + e.x * h.z;
    q += vec3f(unpack2x16snorm(morphDeltas[i]), unpack2x16snorm(morphDeltas[i + 1u]).x) * bitcast<f32>(e.y);
  }
  return q;
}
`;

/** Position, normal and tangent: what the forward pass needs. Needs Fetched (VERTEX_FETCH_WGSL). */
export const MORPH_VERTEX_WGSL: string = /* wgsl */ `
struct Morphed {
  position: vec3f,
  // Not unit length: finishVertex normalises after the instance (and joint) rotation.
  normal: vec3f,
  tangent: vec3f,
}

// The bind-space vertex moved by the instance's active morph targets; normal and tangent deltas only where
// the mesh stores them (h.w: 2 position, 3 and normal, 5 and tangent), a branch every vertex of a draw takes alike.
fn morphVertex(f: Fetched, vi: u32, p: vec3f, n: vec3f, t: vec3f) -> Morphed {
  let b = bitcast<u32>(f.inst.posScale.w);
  let h = morphBlocks[b];
  let vertex = vi + ((f.inst.flags & ${MORPH_WINDOW_MASK}u) << ${MORPH_WINDOW_SHIFT}u);
  let at = h.y + vertex * h.w;
  var m: Morphed;
  m.position = p;
  m.normal = n;
  m.tangent = t;
  for (var k = 0u; k < h.x; k++) {
    let e = morphBlocks[b + 1u + k];
    let w = bitcast<vec3f>(e.yzw);
    let i = at + e.x * h.z;
    let a = unpack2x16snorm(morphDeltas[i]);
    let c = unpack2x16snorm(morphDeltas[i + 1u]);
    m.position += vec3f(a, c.x) * w.x;
    if (h.w >= 3u) {
      let d = unpack2x16snorm(morphDeltas[i + 2u]);
      m.normal += vec3f(c.y, d) * w.y;
      if (h.w >= 5u) {
        let g = unpack2x16snorm(morphDeltas[i + 3u]);
        m.tangent += vec3f(g, unpack2x16snorm(morphDeltas[i + 4u]).x) * w.z;
      }
    }
  }
  return m;
}
`;
