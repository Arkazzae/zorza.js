// The GLSL of the material states, as ../material-states.wgsl.ts is on WebGPU: edits of the forward fragment text.
import { editText, type ShaderEdit } from '../edit-text.ts';
import { materialFloatsWgsl } from '../../src/render/material-layout.ts';
import { AO_UNIT, FEATURE_AO, FEATURE_AO_UV1, ME_AO_LINEAR, ME_AO_OFFSET, REGION_STATES } from '../../src/render/state-layout.ts';
import { UNIT_HOOK_TEXTURES } from './forward-units.glsl.ts';

const BLOCK = `MaterialParams states = readMaterial(${REGION_STATES}u * blocks + v_ids.x);`;

export function forwardStatesGlsl(fragment: string, word2: number): string {
  const edits: ShaderEdit[] = [];
  if ((word2 & FEATURE_AO) !== 0) {
    const second = (word2 & FEATURE_AO_UV1) !== 0;
    const source = second ? 'aoInput' : 'uv';
    // A mesh without the stream is refused (materials.ts) after the program is linked, so the text compiles without it.
    const input = second ? '#ifdef SECONDARY_UV\n    vec2 aoInput = v_secondaryUv;\n#else\n    vec2 aoInput = uv;\n#endif\n    ' : '';
    edits.push(
      ['struct Surface {', 'uniform sampler2D aoTex;\nstruct Surface {', 1],
      ['  s.occlusion = 1.0 + mp.pbr.w * (orm.r - 1.0);', `  {
    ${BLOCK}
    ${input}vec4 aoLinear = ${materialFloatsWgsl('states', ME_AO_LINEAR, 4)};
    vec2 aoUv = vec2(dot(aoLinear.xy, ${source}), dot(aoLinear.zw, ${source})) + ${materialFloatsWgsl('states', ME_AO_OFFSET, 2)};
    s.occlusion = 1.0 + mp.pbr.w * (texture(aoTex, aoUv).r - 1.0);
  }`, 1],
    );
  }
  return editText(fragment, edits, 'material states');
}

/** Points a linked program's state samplers at their units (a program without them is left as it is). */
export function bindStates(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  const at = gl.getUniformLocation(program, 'aoTex');
  if (at !== null) gl.uniform1i(at, UNIT_HOOK_TEXTURES + AO_UNIT);
}
