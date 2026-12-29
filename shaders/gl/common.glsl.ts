// GLSL ES 3.00 pieces shared by the WebGL 2 programs (src/render/gl). Each function is the GLSL text of the WGSL
// one it names, so both backends compute the same values; the declarations come from the same tables
// (struct-layout.ts glslBlock, glslTableReader).

import { FrameFogStruct, FrameStruct } from '../../src/render/material-layout.ts';
import { glslBlock } from '../../src/render/gl/struct-glsl.ts';

/** The first lines of every program stage. */
export const GLSL_HEADER: string = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;
precision highp sampler2DArray;
precision highp samplerCube;
`;

/** The frame uniform block (material-layout.ts FrameStruct; std140 places its fields where WGSL does). */
export const FRAME_GLSL: string = glslBlock(FrameStruct, 'frame');

/**
 * The frame block as fog programs declare it (material-layout.ts FrameFogStruct: the fog field after the others). Both
 * stages of a program declare the same block, so a fog program's vertex stage takes this one too.
 */
export const FRAME_FOG_GLSL: string = glslBlock(FrameFogStruct, 'frame');

/**
 * fog.wgsl.ts fogFactor: the share of fog in front of this fragment, 1 − exp(−(density · view depth)²), the view depth
 * from the fragment's own window depth as the cascades read it. Needs FRAME_FOG_GLSL and VIEW_GLSL's eyeDepth.
 */
export const FOG_GLSL: string = `
float fogFactor() {
  float x = frame.fog.w * fragDepth(gl_FragCoord);
  return 1.0 - exp(-(x * x));
}
`;

/** Texel of element `i` of a table (src/render/gl/tables.ts: rows of 1 024 texels). */
export const TABLE_GLSL: string = `
ivec2 tableCoord(uint i) {
  return ivec2(int(i & 1023u), int(i >> 10u));
}
`;

/** shaders/common.wgsl.ts octDecode and quatRotate. */
export const VECTOR_GLSL: string = `
// Must match decode() in src/core/math/octahedral.ts.
vec3 octDecode(vec2 e) {
  vec3 n = vec3(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  float t = max(-n.z, 0.0);
  n.x += n.x >= 0.0 ? -t : t;
  n.y += n.y >= 0.0 ? -t : t;
  return normalize(n);
}

// Rotation of v by unit quaternion q.
vec3 quatRotate(vec4 q, vec3 v) {
  vec3 t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
`;

/** The vertex stage's last step: WebGPU clip space (z in [0, w]) to GL clip space (z in [−w, w]). */
export const CLIP_GLSL: string = `
// The CPU camera and every WGSL stage use WebGPU's clip depth, z in [0, w] (reverse-Z: near at w). GL clips z
// to [-w, w] and maps it to [0, 1] in the window, so 2z - w stores the depth WebGPU stores (z / w).
vec4 glClip(vec4 c) {
  return vec4(c.x, c.y, 2.0 * c.z - c.w, c.w);
}
`;

/** shaders/view.wgsl.ts eyeDepth and viewDirection, and common.wgsl.ts layerIntensity: they read the frame block. */
export const VIEW_GLSL: string = `
// View depth of a fragment from its window depth (gl_FragCoord.z, which glClip makes WebGPU's).
float eyeDepth(float z) {
  return (frame.proj[3][2] - z * frame.proj[3][3]) / (frame.proj[2][2] - z * frame.proj[2][3]);
}

// shaders/view.wgsl.ts fragDepth, of gl_FragCoord (whose w is 1 / clip.w).
float fragDepth(vec4 p) {
  return frame.proj[2][2] < 0.0 ? 1.0 / p.w : eyeDepth(max(p.z, 1e-30));
}

// Unit vector from world point P towards the viewer (the view axis reversed under the orthographic projection).
vec3 viewDirection(vec3 P) {
  if (frame.proj[3][3] != 0.0) { return vec3(frame.view[0][2], frame.view[1][2], frame.view[2][2]); }
  return normalize(frame.camera.xyz - P);
}

float layerIntensity(uint layer) {
  return frame.layers[layer >> 2u][layer & 3u];
}
`;
