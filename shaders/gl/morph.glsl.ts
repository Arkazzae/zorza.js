// GLSL ES 3.00 text of shaders/morph.wgsl.ts for the WebGL 2 renderer: morph targets in the vertex stage, read from
// two data tables instead of storage buffers (src/render/gl/scene.ts). The deltas are the pack's u32 words, four to
// an RGBA32UI texel; the blocks are vec4 of u32 words, one to a texel, written by src/render/morph.ts as on WebGPU.
// An instance's block is named by its record's posScale.w, read here as the raw word, not through the float field:
// a small integer's bits are a denormal float, which a GPU may flush to zero.
//
// WebGPU's vertex_index counts from the arena's first vertex (the draw's base vertex added); a WebGL 2 draw has no
// base vertex, so the renderer re-points the vertex array and gives the base as the baseVertex uniform, and
// gl_VertexID + baseVertex is the same number. The header's y folds the mesh's first vertex in as on WebGPU.

import { InstanceStruct } from '../../src/render/instance-layout.ts';
import { f32Index } from '../../src/render/struct-layout.ts';

/** The texel of an instance record holding posScale.w, and its component. */
const BLOCK_WORD = f32Index(InstanceStruct, 'posScale') + 3;
const RECORD_TEXELS = InstanceStruct.size / 16;

/** The tables, the base vertex and their readers. Needs TABLE_GLSL and the instances table (FETCH_DECLARATIONS_GLSL). */
export const MORPH_DECLARATIONS_GLSL: string = `
uniform highp usampler2D morphDeltas;
uniform highp usampler2D morphBlocks;
// The draw's base vertex: WebGPU's vertex_index is gl_VertexID plus it.
uniform int baseVertex;

uint morphWord(uint i) {
  return texelFetch(morphDeltas, tableCoord(i >> 2u), 0)[i & 3u];
}

uvec4 morphBlock(uint i) {
  return texelFetch(morphBlocks, tableCoord(i), 0);
}

// The instance's block: its record's posScale.w, as the word the CPU wrote.
uint morphBlockOf(uint record) {
  return texelFetch(instances, tableCoord(record * ${RECORD_TEXELS}u + ${BLOCK_WORD >> 2}u), 0).${'xyzw'[BLOCK_WORD & 3]};
}

uint morphVertexIndex() {
  return uint(gl_VertexID + baseVertex);
}
`;

/** Position only: what shadow depth needs (morph.wgsl.ts MORPH_POSITION_WGSL). Needs Fetched with its record. */
export const MORPH_POSITION_GLSL: string = `
vec3 morphPosition(Fetched f, uint vi, vec3 p) {
  uint b = morphBlockOf(f.record);
  uvec4 h = morphBlock(b);
  uint at = h.y + vi * h.w;
  vec3 q = p;
  for (uint k = 0u; k < h.x; k++) {
    uvec4 e = morphBlock(b + 1u + k);
    uint i = at + e.x * h.z;
    q += vec3(unpackSnorm2x16(morphWord(i)), unpackSnorm2x16(morphWord(i + 1u)).x) * uintBitsToFloat(e.y);
  }
  return q;
}
`;

/**
 * Position, normal and tangent: what the forward pass needs (morph.wgsl.ts MORPH_VERTEX_WGSL). The normal and tangent
 * are not unit length: the vertex stage normalises after the instance (and joint) rotation.
 */
export const MORPH_VERTEX_GLSL: string = `
void morphVertex(Fetched f, uint vi, inout vec3 p, inout vec3 n, inout vec3 t) {
  uint b = morphBlockOf(f.record);
  uvec4 h = morphBlock(b);
  uint at = h.y + vi * h.w;
  for (uint k = 0u; k < h.x; k++) {
    uvec4 e = morphBlock(b + 1u + k);
    vec3 w = uintBitsToFloat(e.yzw);
    uint i = at + e.x * h.z;
    vec2 a = unpackSnorm2x16(morphWord(i));
    vec2 c = unpackSnorm2x16(morphWord(i + 1u));
    p += vec3(a, c.x) * w.x;
    if (h.w >= 3u) {
      vec2 d = unpackSnorm2x16(morphWord(i + 2u));
      n += vec3(c.y, d) * w.y;
      if (h.w >= 5u) {
        vec2 g = unpackSnorm2x16(morphWord(i + 3u));
        t += vec3(g, unpackSnorm2x16(morphWord(i + 4u)).x) * w.z;
      }
    }
  }
}
`;
