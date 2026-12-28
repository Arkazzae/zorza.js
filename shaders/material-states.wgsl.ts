// The material states (state-layout.ts): the edits that turn a composed forward module text into its text for the states
// the second word names, applied to the finished module text as the lobes are (lobes.wgsl.ts).
//
// A separate occlusion map replaces the ORM texture's R: occlusion = 1 + strength (ao - 1), the glTF occlusionTexture
// formula (glTF 2.0 § 3.9.3).
import { editText, type ShaderEdit } from './edit-text.ts';
import { bindingsWgsl } from '../src/render/bindings.ts';
import { materialFloatsWgsl } from '../src/render/material-layout.ts';
import { AO_BINDINGS, FEATURE_AO, FEATURE_AO_UV1, ME_AO_LINEAR, ME_AO_OFFSET, REGION_STATES } from '../src/render/state-layout.ts';

/** The states block of the fragment's material, in the fragment stage. */
const BLOCK = `let states = materials[${REGION_STATES}u * frame.counts.w + in.ids.x];`;

export function forwardStatesWgsl(base: string, word2: number): string {
  const edits: ShaderEdit[] = [];
  if ((word2 & FEATURE_AO) !== 0) {
    const source = (word2 & FEATURE_AO_UV1) !== 0 ? 'in.secondaryUv' : 'uv';
    edits.push(
      ['fn sampleSurface(', `${bindingsWgsl(1, AO_BINDINGS)}\nfn sampleSurface(`, 1],
      ['  s.occlusion = 1.0 + m.pbr.w * (orm.r - 1.0);', `  ${BLOCK}
  let aoLinear = ${materialFloatsWgsl('states', ME_AO_LINEAR, 4)};
  let aoUv = vec2f(dot(aoLinear.xy, ${source}), dot(aoLinear.zw, ${source})) + ${materialFloatsWgsl('states', ME_AO_OFFSET, 2)};
  s.occlusion = 1.0 + m.pbr.w * (textureSample(aoTex, aoSampler, aoUv).r - 1.0);`, 1],
    );
  }
  return editText(base, edits, 'material states');
}
