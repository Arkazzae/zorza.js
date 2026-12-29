// A volume hook on WebGL 2: the units, the block binding and the sampler objects its box's march draws with.

import { UNIT_HOOK_TEXTURES } from '../../shaders/gl/forward-units.glsl.ts';
import { fail } from '../core/assert.ts';
import { record, COUNT_NONE, type GlOwner, type GlTexture, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import { createGlBuffer } from '../gpu/resources-gl.ts';
import type { GlMedium, VolumeHookScene } from '../render/volume-hook.ts';
import { BLOCK_FLOATS, mediumGlsl } from './compose.ts';
import type { HeldTextures } from '../render/texture-holders.ts';
import { sceneTextureOf, writeMediumBlock, type MediumDefinition, type MediumState } from './definition.ts';

/** Past the frame's block and the volume pass's own three (6 to 8). */
export const MEDIUM_BINDING = 9;
/** The units of material hooks' textures, whose owners bind them again at every use. */
const FIRST_UNIT = UNIT_HOOK_TEXTURES;

export function glMedium(def: MediumDefinition, state: MediumState, owner: GlOwner, scene: VolumeHookScene<GlTexture>): GlMedium {
  const { gl } = owner;
  const targets = def.textures.map((t) => (t.dimension === '3d' ? gl.TEXTURE_3D : t.dimension === '2d-array' ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D));
  def.textures.forEach((t, k) => {
    const target = sceneTextureOf(def, t, scene).target ?? gl.TEXTURE_2D;
    if (target !== targets[k]) fail(`volume hook ${def.name}: textures.${t.name} is texture ${t.index}, which is not a ${t.dimension} texture`);
  });
  return {
    glsl: (march) => mediumGlsl(march, def.module, def.params, def.textures),
    program(program) {
      gl.useProgram(program);
      gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'MediumBlock'), MEDIUM_BINDING);
      def.textures.forEach((t, k) => gl.uniform1i(gl.getUniformLocation(program, t.name), FIRST_UNIT + k));
    },
    bind(memory: GpuMemory) {
      const held = (scene.textures as HeldTextures).holders ??= [];
      for (const t of def.textures) held.push({ texture: t.index, what: `volume hook ${def.name}`, follows: true });
      const block = new Float32Array(BLOCK_FLOATS);
      const buffer = createGlBuffer(owner, memory, `volume hook ${def.name}`, block.byteLength, gl.UNIFORM_BUFFER);
      const samplers = def.textures.map((t) => {
        const sampler = gl.createSampler() ?? fail(`volume hook ${def.name}: WebGL could not create a sampler`);
        record(memory, { label: `volume hook ${t.name}`, gl, handle: sampler, destroy: () => { if (!owner.lost) gl.deleteSampler(sampler); } } as OwnedGpuObject, COUNT_NONE, 0);
        const wrap = t.repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
        gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, wrap);
        gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, wrap);
        gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_R, wrap);
        return sampler;
      });
      return (frame, box) => {
        writeMediumBlock(block, state, frame, box);
        // Not through UNIFORM_BUFFER: the volume pass keeps its own block bound there.
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, buffer.handle);
        gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, block);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, MEDIUM_BINDING, buffer.handle);
        for (let k = 0; k < samplers.length; k++) {
          gl.activeTexture(gl.TEXTURE0 + FIRST_UNIT + k);
          gl.bindTexture(targets[k], sceneTextureOf(def, def.textures[k], scene).handle);
          gl.bindSampler(FIRST_UNIT + k, samplers[k]);
        }
      };
    },
    unbind() {
      // Another owner of these units may read an integer table, which a filtering sampler would leave incomplete.
      for (let k = 0; k < def.textures.length; k++) gl.bindSampler(FIRST_UNIT + k, null);
    },
  };
}
