// The GLSL twin of shaders/background.wgsl.ts (src/render/gl/background.ts). The triangle's z puts it at window depth 0,
// the far value the depth buffer is cleared to; a pixel's uv has its origin at the top left, as on WebGPU.

import { FRAME_GLSL, GLSL_HEADER } from './common.glsl.ts';

/** Where a hook's parameter lies in the block (hook-core.ts HookParam). */
interface ParamSlot { readonly name: string; readonly type: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'; readonly width: number; readonly offset: number }

export const BACKGROUND_VERTEX_GLSL: string = `${GLSL_HEADER}
out vec2 v_ndc;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_ndc = p * 2.0 - 1.0;
  gl_Position = vec4(v_ndc, -1.0, 1.0);
}
`;

const HEAD = `${GLSL_HEADER}${FRAME_GLSL}
layout(std140) uniform Background {
  vec4 a;
  vec4 b;
  vec4 p[4];
} bg;
in vec2 v_ndc;
out vec4 color_out;
vec3 worldDir(vec2 ndc) {
  // As the WGSL: the difference of the points at depths 1 and 0, without cancelling the camera's position.
  vec4 far = frame.invViewProj * vec4(ndc, 0.0, 1.0);
  vec4 depth = frame.invViewProj[2];
  vec3 d = normalize(far.xyz * depth.w - depth.xyz * far.w);
  return vec3(bg.a.y * d.x - bg.a.z * d.z, d.y, bg.a.z * d.x + bg.a.y * d.z);
}
// The range-compressed scene target of a context without float colour targets holds c / (1 + max c).
vec4 sceneValue(vec3 c) { return vec4(bg.b.z > 0.5 ? c / (1.0 + max(c.r, max(c.g, c.b))) : c, 1.0); }
`;

const TEXTURE = `uniform sampler2D imageTex;
uniform samplerCube cubeTex;
void main() {
  vec3 color = vec3(0.0);
  if (bg.a.w < 0.5) {
    vec2 uv = vec2(v_ndc.x * 0.5 + 0.5, 0.5 - v_ndc.y * 0.5);
    float ratio = frame.output_.x * frame.output_.w / bg.b.x;
    vec2 s = vec2(1.0);
    if (bg.b.y < 0.5) s = ratio > 1.0 ? vec2(1.0, 1.0 / ratio) : vec2(ratio, 1.0);
    else if (bg.b.y < 1.5) s = ratio > 1.0 ? vec2(ratio, 1.0) : vec2(1.0, 1.0 / ratio);
    vec2 at = (uv - 0.5) * s + 0.5;
    if (any(lessThan(at, vec2(0.0))) || any(greaterThan(at, vec2(1.0)))) discard;
    color = textureLod(imageTex, at, 0.0).rgb;
  } else {
    vec3 d = worldDir(v_ndc);
    if (bg.a.w < 1.5) {
      vec2 uv = vec2(atan(d.z, d.x) * 0.15915494309189535 + 0.5, acos(clamp(d.y, -1.0, 1.0)) * 0.3183098861837907);
      color = textureLod(imageTex, uv, 0.0).rgb;
    } else {
      color = textureLod(cubeTex, d, 0.0).rgb;
    }
  }
  color_out = sceneValue(color * bg.a.x);
}
`;

const GLSL_TYPE = { f32: 'float', vec2f: 'vec2', vec3f: 'vec3', vec4f: 'vec4' } as const;

/**
 * The fragment stage: the image, panorama and cube's (`params` null), or a hook's, its translated text `code` and the
 * name its function `fn background` took there.
 */
export function backgroundFragmentGlsl(params: readonly ParamSlot[] | null, code: string, name = 'background'): string {
  if (params === null) return `${HEAD}${TEXTURE}`;
  const p = params.length > 0;
  const values = params.map((q) => `bg.p[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`);
  const main = code === '' ? '' : `void main() {
  BackgroundHookIn c = BackgroundHookIn(worldDir(v_ndc), vec2(v_ndc.x * 0.5 + 0.5, 0.5 - v_ndc.y * 0.5), frame.time.x${p ? `, BackgroundHookParams(${values.join(', ')})` : ''});
  color_out = sceneValue(max(${name}(c), vec3(0.0)) * bg.a.x);
}
`;
  return `${HEAD}${p ? `struct BackgroundHookParams {\n${params.map((q) => `  ${GLSL_TYPE[q.type]} ${q.name};\n`).join('')}};\n` : ''}struct BackgroundHookIn {
  vec3 dir;
  vec2 uv;
  float time;
${p ? '  BackgroundHookParams params;\n' : ''}};
${code}${main}`;
}
