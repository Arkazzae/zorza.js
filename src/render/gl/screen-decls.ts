// A screen hook's GLSL declarations, shared by the output program's hook stage (gl/screen-hooks.ts) and a depth hook's
// own pass (gl/screen-depth-pass.ts). A module of its own, because screen-hooks.ts loads the pass by dynamic import and
// the pass may not import it back.
import { SCREEN_PARAMS_BLOCK } from '../hook-core.ts';
import type { ScreenHookDef } from '../screen-hooks.ts';

const GLSL_TYPE = { f32: 'float', vec2f: 'vec2', vec3f: 'vec3', vec4f: 'vec4' } as const;

/** The std140 block of a screen hook's parameters, empty for a hook without any. */
export function glScreenParamsBlock(def: ScreenHookDef): string {
  return def.blocks > 0 ? `layout(std140) uniform ${SCREEN_PARAMS_BLOCK} { vec4 screenParams[${def.blocks}]; };\n` : '';
}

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
${glScreenParamsBlock(def)}`;
  return { text, params: p ? `, ScreenHookParams(${fields.join(', ')})` : '' };
}
