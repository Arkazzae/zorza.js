// GLSL of the quads a scene's features draw (features-gl.ts), the twin of features-webgpu-shaders.ts: the stock quads
// (quad-gl-variants.ts) reading one of up to 32 textures, chosen by the slot in the low bits of the quad's item word.
// A sampler array is indexed by constants only. With a single level and nearest filtering,
// textureLod at level 0 reads the texel texture() reads.

import { glslBlock } from '../gpu/gl/struct-glsl.ts';
import { GlyphRegion } from './glyph-layout.ts';
import { editText } from '../../shaders/edit-text.ts';
import { quadFragment, quadVertex } from './quad-gl-variants.ts';
import { BATCH_TEXTURES } from './scene-features.ts';

export const ITEM_ATTRIBUTE = 5;

/** A nearest-filtered atlas with one UV rectangle supplied by a uniform block.
 * The strip (10,11,00,01) preserves the diagonal and winding of both stock triangles. */
export function glyphVertex(): string {
  return editText(quadVertex(false), [
    ['void main()', glslBlock(GlyphRegion, 'glyph') + 'uniform int edited;\nvoid main()', 1],
    ['vec2(22>>i&1,52>>i&1)', 'vec2(1-(i>>1),i&1)', 1],
    ['uv=b.zw+d*p;', 'vec4 region=gl_InstanceID==edited?glyph.rect:vec4(b.zw,d);\n  uv=region.xy+region.zw*p;', 1],
  ], 'WebGL 2 editable UV');
}

export function glyphFragment(sdrBloom: boolean): string {
  return quadFragment(false, {
    head: 'uniform highp sampler2D source;', sample: 'vec4 c=textureLod(source,uv,0.)*color;', glow: '',
  }, sdrBloom);
}

// Keep literal sampler indices even on drivers that lower a switch to a linear search.
// The vertex shader wraps units to the hardware limit. Bit 5 flags premultiplied layers.
function sampleRange(first: number, end: number): string {
  if (end === first + 1) return `return textureLod(sources[${first}], p, 0.0);`;
  const middle = (first + end) >> 1;
  return `if (unit < ${middle}u) { ${sampleRange(first, middle)} } else { ${sampleRange(middle, end)} }`;
}

function slotRead(limit: number, transparent = false): string {
  return `precision highp int;
uniform highp sampler2D sources[${limit}];
flat in uint slot;
vec4 sampleSlot(vec2 p) {
  uint unit = ${transparent ? 'slot & 31u' : 'slot'};
  ${sampleRange(0, limit)}
}`;
}

export function batchVertex(emission: boolean, limit = BATCH_TEXTURES, transparent = false): string {
  return editText(quadVertex(emission), [
    // Restore the submitted origin in world coordinates before adding either axis or projecting it.
    ['void main()', 'uniform vec2 shift;\nvoid main()', 1],
    ['a.xy+a.zw', '(a.xy+shift)+a.zw', 1],
    ['uniform vec4 camera;', `layout(location = ${ITEM_ATTRIBUTE}) in uint item;\nflat out uint slot;\nuniform highp uint firstUnit;\nuniform vec4 camera;`, 1],
    ['color = tint;', `color = tint;\n  slot = (item + firstUnit) & ${limit - 1}u;${transparent ? ' slot |= item & 32u;' : ''}`, 1],
  ], 'WebGL 2 batched quad vertex');
}

export function batchFragment(emission: boolean, sdrBloom: boolean, limit = BATCH_TEXTURES, transparent = false): string {
  if (transparent) return quadFragment(emission, {
    head: slotRead(limit, true),
    sample: `vec4 t=sampleSlot(uv);
  if ((slot & 32u)!=0u) {
    fragColor=vec4(min(t.rgb,vec3(t.a))*color.rgb,t.a)*color.a;
    return;
  }
  vec4 c=t*color;`, glow: '',
  }, sdrBloom);
  return quadFragment(emission, { head: slotRead(limit), sample: 'vec4 c = sampleSlot(uv) * color;', glow: '' }, sdrBloom);
}
