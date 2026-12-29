// A screen hook that reads depth (ScreenHookDesc.depth) as a pass of its own on WebGL 2: screen-depth-pass.ts's pass,
// loaded by gl/screen-hooks.ts only for a scene that declares one, so a page without one downloads none of this. The
// hook's WGSL translated to GLSL (gpu/hooks/wgsl-glsl.ts) in a full-screen program at render size, drawn after the MSAA
// resolve and the depth copy, before the temporal resolve, depth of field and bloom (gl/renderer.ts): the rendered
// rectangle of the scene colour is copied into a texture of the targets' size, and the program reads that and the
// single-sample depth and writes the scene colour. GL rows: the rectangle starts at the texture's first row, its
// bottom, so uv (top left) reads row height − 1 − y. An 8-bit target holds c / (1 + max(c)) (forward.glsl.ts
// RANGE_COMPRESSED), decoded for the hook and encoded again after it.
//
// The copy belongs to the targets it is made for (the engine's, or a camera view's): made in their scope by the first
// frame a depth hook draws with them, so it counts in their target bytes and goes with that scope, and made again the
// first such frame after they are remade at another size.

import { linkProgram } from '../../gpu/gl.ts';
import { release, type GlOwner, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import { hookGlslNames } from '../../gpu/hooks/wgsl-glsl.ts';
import { FRAME_GLSL, GLSL_HEADER } from '../../../shaders/gl/common.glsl.ts';
import { OUTPUT_VERTEX_GLSL } from '../../../shaders/gl/output.glsl.ts';
import { SCREEN_PARAMS_BINDING, SCREEN_PARAMS_BLOCK } from '../hook-core.ts';
import type { ScreenHookDef } from '../screen-hooks.ts';
import { glslIdentifiers } from './identifiers.ts';
import { glScreenDecls } from './screen-decls.ts';
import type { GlViewDestination, Targets } from './views-gl.ts';

/**
 * The uniform buffer binding of the frame block: gl/program-store.ts's FRAME_BINDING, repeated here and held equal by
 * a test. This pass loads lazily, and an import of program-store.ts from it makes the bundler split the chunk every
 * WebGL 2 page starts with in two (measured with Vite 8.4.0: 171 B minified and one more request on that start, and
 * 38 B on the WebGPU start).
 */
export const DEPTH_PASS_FRAME_BINDING = 0;

/** The pass's fragment stage. `rangeCompressed`: an 8-bit scene target; `transparent`: premultiplied colour. */
export function composeGlScreenDepthPass(def: ScreenHookDef, rangeCompressed: boolean, transparent: boolean): string {
  const decls = glScreenDecls(def);
  const straight = transparent ? '(c.a > 0.0 ? c.rgb / c.a : vec3(0.0))' : 'c.rgb';
  // screenOrigin is the view's top-left in output pixels (zero for a single camera). sceneTap filters the copy
  // inside the rendered rectangle, from a uv over the view starting at the top left.
  const base = `${GLSL_HEADER}${rangeCompressed ? '#define RANGE_COMPRESSED\n' : ''}// ---- screen depth pass ${def.name}
${FRAME_GLSL}
uniform highp sampler2D sceneColor;
uniform highp sampler2D screenDepth;
uniform vec2 screenOrigin;
in vec2 v_uv;
out vec4 fragColor;
${decls.text}
vec3 decodeScene(vec3 c) {
#ifdef RANGE_COMPRESSED
  c /= max(1.0 - max(c.r, max(c.g, c.b)), 1.0 / 256.0);
#endif
  return c;
}
vec3 encodeScene(vec3 c) {
#ifdef RANGE_COMPRESSED
  c /= 1.0 + max(c.r, max(c.g, c.b));
#endif
  return c;
}
vec4 sceneTap(vec2 uv) {
  vec2 size = vec2(textureSize(sceneColor, 0));
  return textureLod(sceneColor, min(vec2(uv.x, 1.0 - uv.y) * frame.viewport.xy, frame.viewport.xy - 0.5) / size, 0.0);
}
vec3 sceneColorAt(vec2 uv) {
  vec4 c = sceneTap(uv);
  return decodeScene(${straight});
}
float sceneDepthAt(vec2 uv) {
  ivec2 pixel = clamp(ivec2(uv * frame.viewport.xy), ivec2(0), ivec2(frame.viewport.xy) - ivec2(1));
  return texelFetch(screenDepth, ivec2(pixel.x, int(frame.viewport.y) - 1 - pixel.y), 0).r;
}
vec3 sceneWorldAt(vec2 uv, float depth) {
  vec4 p = frame.invViewProj * vec4(uv * vec2(2.0, -2.0) + vec2(-1.0, 1.0), depth, 1.0);
  float w = max(p.w, 1e-8);
  return (p.xyz + frame.camera.xyz * (w - p.w)) / w;
}
vec4 sceneProject(vec3 world) {
  vec4 p = frame.viewProj * vec4(world, 1.0);
  return vec4(p.xy * vec2(0.5, -0.5) + vec2(0.5 * p.w), p.zw);
}
ScreenHookIn screenHookIn() {
  vec2 pixel = screenOrigin + vec2(gl_FragCoord.x, frame.viewport.y - gl_FragCoord.y) * frame.output_.xy / frame.viewport.xy;
  return ScreenHookIn(v_uv, pixel, frame.output_.xy, frame.time.x${decls.params});
}
`;
  // The hook's own names keep clear of everything the text declares (a clash takes another spelling).
  const hook = hookGlslNames(def.module, { reserved: glslIdentifiers(base) });
  return `${base}
${hook.text}
void main() {
  ScreenHookIn hc = screenHookIn();
  vec4 c = texelFetch(sceneColor, ivec2(gl_FragCoord.xy), 0);
${def.distort ? `  c = sceneTap(${hook.name('distort')}(hc));\n` : ''}  vec3 hdr = decodeScene(${straight});
${def.grade ? `  hdr = ${hook.name('grade')}(hc, hdr);\n` : ''}  fragColor = vec4(encodeScene(hdr)${transparent ? ' * c.a' : ''}, c.a);
}
`;
}

/** A depth hook's program (one per hook for the engine's life) and its draw (a scene's). */
export interface GlScreenDepthPass {
  readonly program: WebGLProgram;
  /**
   * The copy of the rendered `rw` × `rh` from `scene` (the framebuffer holding `targets`' scene colour), then the
   * hook's draw into `scene`, reading the copy with `sampler` and `depth`, at `view`'s origin (null: the canvas's).
   * `mem`: the scope `targets` are made in. Binds the parameters' block and returns the bytes it uploaded. Leaves
   * texture unit 0 active.
   */
  draw(mem: GpuMemory, targets: Targets, scene: WebGLFramebuffer, depth: WebGLTexture, sampler: WebGLSampler, rw: number, rh: number,
    view: GlViewDestination | null): number;
}

/** Each targets' copy, and the scene colour it was made beside (another one: the targets were remade). */
const copies = new WeakMap<Targets, { color: GlTexture | null; copy: GlTexture }>();

/** Links a depth hook's program, with its units and blocks (scene load, the first scene with the hook). */
export function linkGlScreenDepthPass(gl: WebGL2RenderingContext, def: ScreenHookDef, rangeCompressed: boolean, transparent: boolean): WebGLProgram {
  const program = linkProgram(gl, `screen.depth.${def.name}`, OUTPUT_VERTEX_GLSL, composeGlScreenDepthPass(def, rangeCompressed, transparent));
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, 'sceneColor'), 0);
  gl.uniform1i(gl.getUniformLocation(program, 'screenDepth'), 1);
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'Frame'), DEPTH_PASS_FRAME_BINDING);
  const params = gl.getUniformBlockIndex(program, SCREEN_PARAMS_BLOCK);
  if (params !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, params, SCREEN_PARAMS_BINDING);
  gl.useProgram(null);
  return program;
}

/**
 * The pass over a program linkGlScreenDepthPass made (each scene with the hook), for scene targets of the engine's
 * format (8-bit when `rangeCompressed`, renderer.ts colorFormat); `bind` binds the parameters' block.
 */
export function glScreenDepthPass(owner: GlOwner, program: WebGLProgram, rangeCompressed: boolean, bind: () => number): GlScreenDepthPass {
  const gl = owner.gl, origin = gl.getUniformLocation(program, 'screenOrigin');
  const internalFormat = rangeCompressed ? gl.SRGB8_ALPHA8 : gl.RGBA16F, bytesPerTexel = rangeCompressed ? 4 : 8;
  return {
    program,
    draw(mem, targets, scene, depth, sampler, rw, rh, view) {
      let c = copies.get(targets);
      if (c === undefined || c.color !== targets.color) {
        if (c !== undefined) release(mem, c.copy);
        const { width, height } = targets;
        c = { color: targets.color, copy: createGlTexture(owner, mem, { label: 'screen hook copy', width, height, internalFormat, bytesPerTexel }, 'target') };
        copies.set(targets, c);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindSampler(0, sampler);
      gl.bindTexture(gl.TEXTURE_2D, c.copy.handle);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, scene);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, rw, rh);
      gl.bindFramebuffer(gl.FRAMEBUFFER, scene);
      gl.viewport(0, 0, rw, rh);
      gl.useProgram(program);
      gl.uniform2f(origin, view?.x ?? 0, view?.y ?? 0);
      // Transforms rebind unit 1 at the start of every forward pass.
      gl.activeTexture(gl.TEXTURE0 + 1);
      gl.bindSampler(1, null);
      gl.bindTexture(gl.TEXTURE_2D, depth);
      gl.activeTexture(gl.TEXTURE0);
      const bytes = bind();
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return bytes;
    },
  };
}
