// WGSL of the quads a scene's features draw (features-webgpu.ts): the stock quads (quad-webgpu-variants.ts) reading one
// of up to 16 textures, chosen by the slot in the low bits of the quad's item word. With a single mip level and the
// nearest sampler, textureSampleLevel at level 0 reads the texel textureSample reads; unlike it, it may sit in the
// branch of a slot that varies from quad to quad.

import { editText } from '../../shaders/edit-text.ts';
import { quadShader } from './quad-webgpu-variants.ts';
import { BATCH_TEXTURES } from './scene-features.ts';

// Keep sampler references static and bound the path to any of the 16 slots to four comparisons.
function sampleRange(first: number, end: number): string {
  if (end === first + 1) return `return textureSampleLevel(source${first}, nearest, uv, 0.0);`;
  const middle = (first + end) >> 1;
  return `if slot < ${middle}u { ${sampleRange(first, middle)} } else { ${sampleRange(middle, end)} }`;
}

function slotRead(): string {
  let bindings = '';
  for (let slot = 0; slot < BATCH_TEXTURES; slot++) {
    bindings += `@group(1) @binding(${slot}) var source${slot}: texture_2d<f32>;\n`;
  }
  return `${bindings}
fn sampleSlot(slot: u32, uv: vec2f) -> vec4f {
  ${sampleRange(0, BATCH_TEXTURES)}
}`;
}

/** Quads whose batch binds several textures: each reads the one its slot names. */
export function batchShader(emission: boolean, transparent = false): string {
  const read = { source: slotRead(), color: 'let color = sampleSlot(in.slot, in.uv) * in.tint;', sampler: true, glow: '' };
  if (transparent) read.color = `let t=sampleSlot(in.slot & 31u, in.uv);
  if (in.slot & 32u)!=0u {
    return vec4f(min(t.rgb,vec3f(t.a))*in.tint.rgb,t.a)*in.tint.a;
  }
  let color=t*in.tint;`;
  return editText(quadShader(emission, read), [
    // projectSprites keeps styled scenes in world coordinates, even inside a group.
    [/  var clip:vec2f;\n  if camera\.x<0\. \{[^}]+\} else \{\n    clip=(.*);\n  \}/, '  let clip=$1;', 1],
    // The atlas bounds belong to the stock linear filter. Slot batches always sample nearest.
    ['  @location(3) @interpolate(flat) r:vec4f,\n', '', 1],
    ['vec4f(b.zw,b.zw+d),', '', 1],
    ['@location(3) tint: vec4f,', '@location(3) tint: vec4f,\n  @location(5) item: u32,', 1],
    [',\n}\n\n@vertex', ',\n  @location(5) @interpolate(flat) slot: u32,\n}\n\n@vertex', 1],
    [/(return Vertex\(.*)\);/, transparent ? '$1, item);' : '$1, item & 31u);', 1],
  ], 'WebGPU batched quads');
}
