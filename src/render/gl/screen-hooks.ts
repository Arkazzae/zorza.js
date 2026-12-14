// Screen hooks on WebGL 2 (src/render/screen-hooks.ts, RFC 20 rung 1 `screen`): the hook's WGSL translated to GLSL
// (gl/wgsl-glsl.ts) and composed into the output pass's fragment stage (shaders/gl/output.glsl.ts) at the anchors that
// file exports, as the WebGPU renderer composes it into shaders/output.wgsl.ts. One program per hook for the engine's
// life (the canvas variant and the scene colour's range are the engine's), linked while the first scene that enables
// it loads; a scene without one draws with the engine's output program, whose text this module never changes.
//
// The hook sees what it sees on WebGPU: the canvas uv with its origin at the top left (the output pass's v_uv), the
// pixel's centre counted from the top row, the canvas size, the frame's time and its parameters, and sceneColorAt(uv)
// reads the scene at a canvas uv (GL rows: 1 − y). A distort hook that leaves a pixel's uv as it is keeps the texel
// fetch of a full-size frame; one that moves it reads the scene, depth of field and bloom at the moved uv, filtered.
// The parameters are one uniform block (SCREEN_PARAMS_BINDING) of vec4s, packed as WebGPU packs them.
//
// A hook that reads depth is not composed into the output program: it is a program of its own drawn before the
// temporal resolve (gl/screen-depth-pass.ts, loaded only for such a hook), and the output pass draws with the engine's.

import { editText } from '../../../shaders/edit-text.ts';
import { createGlBuffer, type GlBuffer, type GlOwner, type GpuMemory } from '../../gpu/resources.ts';
import {
  GL_OUTPUT_BLOOM_TAP, GL_OUTPUT_DISPLAY_ANCHOR, GL_OUTPUT_DOF_TAP, GL_OUTPUT_ENTRY_ANCHOR, GL_OUTPUT_FETCH_ANCHOR, GL_OUTPUT_GRADE_ANCHOR,
  GL_OUTPUT_MAIN_ANCHOR, GL_OUTPUT_SCENE_TAP, outputFragmentGlsl,
} from '../../../shaders/gl/output.glsl.ts';
import type { SceneOptions } from '../renderer.ts';
import { checkScreenParamsHook, sceneScreenHook, screenParamValues, SCREEN_ENGINE_NAMES, type ScreenHookDef, type ScreenParamValues } from '../screen-hooks.ts';
import { glslIdentifiers } from './hooks.ts';
import { hookGlslNames } from '../../gpu/hooks/wgsl-glsl.ts';
import type { GlScreenDepthPass } from './screen-depth-pass.ts';

// The uniform buffer binding of a screen hook's parameter block (frame 0, post 1, line sets 2) and its block's name in
// the GLSL: hook-core.ts, which the output program link reads without this module.
import { SCREEN_PARAMS_BINDING, SCREEN_PARAMS_BLOCK } from '../hook-core.ts';
export { SCREEN_PARAMS_BINDING, SCREEN_PARAMS_BLOCK };

/** The names a screen hook's own may not take: the WGSL output shader's, so both backends accept the same hooks. */
export const GL_SCREEN_ENGINE_NAMES: ReadonlySet<string> = new Set(SCREEN_ENGINE_NAMES);

const GLSL_TYPE = { f32: 'float', vec2f: 'vec2', vec3f: 'vec3', vec4f: 'vec4' } as const;

/**
 * A screen hook's input struct and parameter block in GLSL (the output program's and a depth hook's pass's,
 * gl/screen-depth-pass.ts), and the arguments after `time` that fill ScreenHookIn: its parameters, read from the block.
 */
export function glScreenDecls(def: ScreenHookDef): { readonly text: string; readonly params: string } {
  const p = def.params.length > 0;
  const fields = def.params.map((q) => `screenParams[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`);
  const text = `${p ? `struct ScreenHookParams {\n${def.params.map((q) => `  ${GLSL_TYPE[q.type]} ${q.name};\n`).join('')}};\n` : ''}struct ScreenHookIn {
  vec2 uv;
  vec2 pixel;
  vec2 size;
  float time;
${p ? '  ScreenHookParams params;\n' : ''}};
${p ? `layout(std140) uniform ${SCREEN_PARAMS_BLOCK} { vec4 screenParams[${def.blocks}]; };\n` : ''}`;
  return { text, params: p ? `, ScreenHookParams(${fields.join(', ')})` : '' };
}

/**
 * The output fragment stage (`base`: outputFragmentGlsl, either canvas variant) with `def` composed in. Every anchor
 * must occur once, or composing throws, so a change to output.glsl.ts cannot drop a stage.
 */
export function composeGlScreenHook(base: string, def: ScreenHookDef): string {
  const decls = glScreenDecls(def);
  const glue = `
// ---- screen hook ${def.name}
${decls.text}
// The scene's radiance at a canvas uv (the output pass's scene tap, on the scene texture's rows).
vec3 sceneColorAt(vec2 uv) { return sceneTap(vec2(uv.x, 1.0 - uv.y) * post.sceneUv.xy); }
${def.depth ? `uniform highp sampler2D screenDepth;
float sceneDepthAt(vec2 uv) {
  ivec2 pixel = clamp(ivec2(uv * frame.viewport.xy), ivec2(0), ivec2(frame.viewport.xy) - ivec2(1));
  return texelFetch(screenDepth, ivec2(pixel.x, int(frame.viewport.y) - 1 - pixel.y), 0).r;
}
vec3 sceneWorldAt(vec2 uv, float depth) {
  vec4 p = frame.invViewProj * vec4(uv * vec2(2.0, -2.0) + vec2(-1.0, 1.0), depth, 1.0);
  return p.xyz / max(p.w, 1e-8);
}
vec4 sceneProject(vec3 world) {
  vec4 p = frame.viewProj * vec4(world, 1.0);
  return vec4(p.xy * vec2(0.5, -0.5) + vec2(0.5 * p.w), p.zw);
}` : ''}

ScreenHookIn screenHookIn() {
  return ScreenHookIn(v_uv, vec2(gl_FragCoord.x, (outputTop > 0.0 ? outputTop : frame.output_.y) - gl_FragCoord.y), frame.output_.xy, frame.time.x${decls.params});
}
`;
  // The hook's own names keep clear of everything the joined text declares (a clash takes another spelling).
  const hook = hookGlslNames(def.module, { reserved: glslIdentifiers(`${base}${glue}`) });
  const distort = hook.name('distort'), grade = hook.name('grade'), display = hook.name('display');
  const edits: [string, string, number][] = [
    [GL_OUTPUT_ENTRY_ANCHOR, `${glue}\n${hook.text}${GL_OUTPUT_ENTRY_ANCHOR}`, 1],
    [GL_OUTPUT_MAIN_ANCHOR, `  ScreenHookIn hc = screenHookIn();\n${def.distort ? `  vec2 tapUv = ${distort}(hc);\n` : ''}${GL_OUTPUT_MAIN_ANCHOR}`, 1],
  ];
  if (def.distort) {
    edits.push([GL_OUTPUT_FETCH_ANCHOR, editText(GL_OUTPUT_FETCH_ANCHOR, [['))) {', ')) && all(equal(tapUv, v_uv))) {', 1]], 'screen output fetch'), 1]);
    for (const tap of [GL_OUTPUT_SCENE_TAP, GL_OUTPUT_DOF_TAP, GL_OUTPUT_BLOOM_TAP]) edits.push([tap, editText(tap, [['vec2(v_uv.x, 1.0 - v_uv.y)', 'vec2(tapUv.x, 1.0 - tapUv.y)', 1]], 'screen output tap'), 1]);
  }
  if (def.grade) edits.push([GL_OUTPUT_GRADE_ANCHOR, `  hdr = ${grade}(hc, hdr);\n${GL_OUTPUT_GRADE_ANCHOR}`, 1]);
  if (def.display) edits.push([GL_OUTPUT_DISPLAY_ANCHOR, `  srgb = ${display}(hc, srgb);\n${GL_OUTPUT_DISPLAY_ANCHOR}`, 1]);
  return editText(base, edits, `screen hook ${def.name}`);
}

/**
 * A scene's screen hook on WebGL 2: its output program (null for a hook that reads depth, whose scene draws the
 * output with the engine's), its parameter values and their uniform buffer (null without), and the pass of a hook
 * that reads depth (else null).
 */
export interface GlScreen {
  readonly program: WebGLProgram | null;
  readonly values: ScreenParamValues;
  readonly buffer: GlBuffer | null;
  /** A hook that reads depth: its own pass, drawn before the temporal resolve (program is then null). */
  pass: GlScreenDepthPass | null;
}

/**
 * Validate before acquiring the scene's resources, then allocate parameters in its own scope. A hook that reads depth
 * links its pass's program into `compiled` (gl/screen-depth-pass.ts, loaded only then), for the engine's scene target
 * (`programs`: its context and range) and canvas variant (`base`, the output stage's text).
 */
export async function prepareGlScreen(
  options: SceneOptions, hooks: Map<string, ScreenHookDef>, compiled: Map<string, WebGLProgram>,
  link: (name: string, fragment: string) => WebGLProgram, base: string,
  programs: { linked: number; readonly gl: WebGL2RenderingContext; readonly rangeCompressed: boolean },
): Promise<((owner: GlOwner, mem: GpuMemory) => GlScreen) | null> {
  checkScreenParamsHook(options);
  if (options.screen === undefined) return null;
  const depthPass = options.screen?.depth === true ? await import('./screen-depth-pass.ts') : null;
  const range = programs.rangeCompressed;
  const def = await sceneScreenHook(hooks, options.screen, options.fog?.space ?? null, GL_SCREEN_ENGINE_NAMES, async hook => {
    compiled.set(hook.name, hook.depth
      ? depthPass!.linkGlScreenDepthPass(programs.gl, hook, range, base === outputFragmentGlsl(range, true))
      : link(`output.screen.${hook.name}`, composeGlScreenHook(base, hook)));
    programs.linked++;
  });
  const values = screenParamValues(def, options.screenParams);
  const program = compiled.get(def.name)!;
  return (owner, mem) => {
    const screen = createGlScreen(owner, mem, def.depth ? null : program, values);
    if (def.depth) screen.pass = depthPass!.glScreenDepthPass(owner, program, range, () => bindGlScreen(owner.gl, screen));
    return screen;
  };
}

/** The scene's screen hook state, its parameter block written with the scene's values. */
export function createGlScreen(owner: GlOwner, mem: GpuMemory, program: WebGLProgram | null, values: ScreenParamValues): GlScreen {
  let buffer: GlBuffer | null = null;
  if (values.def.blocks > 0) {
    const gl = owner.gl;
    buffer = createGlBuffer(owner, mem, `screen.${values.def.name}`, values.data.byteLength, gl.UNIFORM_BUFFER);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, values.data);
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);
  }
  values.dirty = false;
  return { program, values, buffer, pass: null };
}

/**
 * Before the output pass (or a depth hook's pass) draws with the scene's hook: its block bound, and written when
 * Scene.setScreenParam changed it.
 */
export function bindGlScreen(gl: WebGL2RenderingContext, screen: GlScreen): number {
  if (screen.buffer === null) return 0;
  gl.bindBufferBase(gl.UNIFORM_BUFFER, SCREEN_PARAMS_BINDING, screen.buffer.handle);
  if (!screen.values.dirty) return 0;
  gl.bufferSubData(gl.UNIFORM_BUFFER, 0, screen.values.data);
  screen.values.dirty = false;
  return screen.values.data.byteLength;
}
