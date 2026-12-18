// GLSL of the quads a scene's features draw (features-gl.ts), the twin of features-webgpu-shaders.ts: the stock quads
// (quad-gl-variants.ts) reading one of up to 32 textures, chosen by the slot in the low bits of the quad's item word.
// A sampler array is indexed by constants only, hence the switch; with a single level and nearest filtering,
// textureLod at level 0 reads the texel texture() reads.

import { editText } from '../../shaders/edit-text.ts';
import { quadFragment, quadVertex } from './quad-gl-variants.ts';
import { BATCH_TEXTURES } from './scene-features.ts';

export const ITEM_ATTRIBUTE = 5;

function slotRead(limit: number): string {
  let cases = '';
  for (let slot = 1; slot < limit; slot++) cases += `    case ${slot}u: c = textureLod(sources[${slot}], p, 0.0); break;\n`;
  return `precision highp int;
uniform highp sampler2D sources[${limit}];
flat in uint slot;
vec4 sampleSlot(vec2 p) {
  vec4 c;
  switch (slot) {
${cases}    default: c = textureLod(sources[0], p, 0.0);
  }
  return c;
}`;
}

export function batchVertex(emission: boolean, limit = BATCH_TEXTURES): string {
  return editText(quadVertex(emission), [
    ['uniform vec4 camera;', `layout(location = ${ITEM_ATTRIBUTE}) in uint item;\nflat out uint slot;\nuniform highp uint firstUnit;\nuniform vec4 camera;`, 1],
    ['color = tint;', `color = tint;\n  slot = (item + firstUnit) & ${limit - 1}u;`, 1],
  ], 'WebGL 2 batched quad vertex');
}

export function batchFragment(emission: boolean, sdrBloom: boolean, limit = BATCH_TEXTURES): string {
  return quadFragment(emission, { head: slotRead(limit), sample: 'vec4 c = sampleSlot(uv) * color;', glow: '' }, sdrBloom);
}
