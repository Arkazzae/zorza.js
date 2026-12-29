// The WebGL 2 half of zorzajs/tone (../tone.ts). The meter is a program gl/bloom.ts draws with in place of its own; the
// film curve is the output program of its scene, composed with the scene's screen hook when it has one, through the
// field the output pass already reads for that hook.

import { EXPOSURE_WEIGHTED_GLSL, EXPOSURE_WEIGHTED_TRANSPARENT_GLSL } from '../../../shaders/gl/exposure-weighted.glsl.ts';
import { editText } from '../../../shaders/edit-text.ts';
import { GL_OUTPUT_ENTRY_ANCHOR } from '../../../shaders/gl/output-anchors.ts';
import { OUTPUT_VERTEX_GLSL } from '../../../shaders/gl/output.glsl.ts';
import { fail } from '../../core/assert.ts';
import { linkProgram } from '../../gpu/gl.ts';
import { hookGlslNames } from '../../gpu/hooks/wgsl-glsl.ts';
import type { GpuMemory } from '../../gpu/resources.ts';
import type { SceneCore } from '../backend.ts';
import { PostStruct } from '../post-settings.ts';
import type { FilmDef, FilmHalf, MeterValues } from '../tone-shared.ts';
import { GL_METERS } from './bloom.ts';
import { glslIdentifiers } from './identifiers.ts';
import { POST_BINDING } from './programs.ts';
import type { GlBackend } from './renderer.ts';
import { composeGlScreenHook, type GlScreen } from './screen-hooks.ts';

/** Links the weighted meter and has the bloom chain draw with it; the returned call gives the stock one back. */
export function attachGlMeter(backend: GlBackend, values: MeterValues): () => void {
  const gl = backend.gl.gl;
  // Without float targets the engine draws no automatic exposure, and there is nothing to weigh.
  if (!backend.gl.caps.floatColor) return () => {};
  const program = linkProgram(gl, 'auto exposure (weighted)', OUTPUT_VERTEX_GLSL,
    backend.output.transparent ? EXPOSURE_WEIGHTED_TRANSPARENT_GLSL : EXPOSURE_WEIGHTED_GLSL);
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, 'src'), 0);
  gl.uniform1i(gl.getUniformLocation(program, 'state'), 1);
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, PostStruct.name), POST_BINDING);
  gl.useProgram(null);
  const meter = gl.getUniformLocation(program, 'meter');
  GL_METERS.set(gl, {
    program,
    // Called with the program in use, just before the meter draws.
    set() { gl.uniform2f(meter, values.strength, values.centerWeight); },
  });
  return () => {
    GL_METERS.delete(gl);
    if (!backend.gl.lost) gl.deleteProgram(program);
  };
}

/** fragment main's tone mapping, which the film curve takes the place of. */
const MAP_LINE = '  if (!displayColor) { srgb = sceneToDisplay(hdr, expo, post.mode.x); }\n';

/** The output stage `base` (with the scene's screen hook composed in, if any) drawing through `film`. */
export function composeGlFilm(base: string, film: FilmDef): string {
  const p = film.params.length > 0;
  const types = { f32: 'float', vec2f: 'vec2', vec3f: 'vec3', vec4f: 'vec4' } as const;
  const fields = film.params.map(q => `filmValues[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`);
  const struct = p ? `struct FilmParams {\n${film.params.map(q => `  ${types[q.type]} ${q.name};\n`).join('')}};\nuniform vec4 filmValues[${film.blocks}];\n` : '';
  // The curve's own names keep clear of everything the joined text declares.
  const hook = hookGlslNames(film.module, { reserved: glslIdentifiers(`${base}${struct} filmed`) });
  const text = `// ---- film curve
${struct}${hook.text}
vec3 filmed(vec3 color) {
  return linearToSrgb(clamp(${hook.name('film')}(color${p ? `, FilmParams(${fields.join(', ')})` : ''}), vec3(0.0), vec3(1.0)));
}

`;
  return editText(base, [
    [GL_OUTPUT_ENTRY_ANCHOR, `${text}${GL_OUTPUT_ENTRY_ANCHOR}`, 1],
    [MAP_LINE, '  if (!displayColor) { srgb = filmed(max(hdr * expo, vec3(0.0))); }\n', 1],
  ], 'film curve');
}

/** Links the scene's output program with the film curve. */
export function attachGlFilm(backend: GlBackend, scene: SceneCore, _mem: GpuMemory, film: FilmDef): FilmHalf {
  const { gl: record, output } = backend, gl = record.gl;
  const owner = scene as unknown as { screen: GlScreen | null };
  const before = owner.screen ?? null;
  const hook = before !== null && before.pass === null ? before.values.def : null;
  const clash = hook?.module.decls.find(d => !d.env && film.module.decls.some(f => !f.env && f.name === d.name));
  if (clash !== undefined) fail(`createFilmCurve: '${clash.name}' is also a name of the scene's screen hook; rename it`);
  const program = output.link('output.film', composeGlFilm(hook === null ? output.fragment : composeGlScreenHook(output.fragment, hook), film));
  const values = film.blocks > 0 ? gl.getUniformLocation(program, 'filmValues') : null;
  const screen: GlScreen = {
    program,
    values: before?.values ?? { def: { name: 'film curve', depth: false, blocks: 0 } as GlScreen['values']['def'], data: new Float32Array(0), dirty: false },
    buffer: before?.buffer ?? null,
    pass: before?.pass ?? null,
    // The output pass calls it with the program in use.
    bind(context) {
      if (values !== null) context.uniform4fv(values, film.data);
      return before === null ? 0 : before.bind(context, before);
    },
  };
  return {
    use(on) { owner.screen = on ? screen : before; },
    write() {},
    release() {
      owner.screen = before;
      if (!record.lost) gl.deleteProgram(program);
    },
  };
}
