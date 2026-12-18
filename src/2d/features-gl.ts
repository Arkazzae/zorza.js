// The WebGL 2 side of a scene's features (scene-features.ts), the twin of features-webgpu.ts, loaded by variants-gl.ts
// with the first scene that declares one: programs of quads that read one of up to 16 textures by their slot, their
// attribute arrays, the upload of the slot words, and a batch's textures bound to units 0 to 15.

import { EngineError } from '../core/assert.ts';
import type { GlBuffer } from '../gpu/resources.ts';
import { batchFragment, batchVertex, ITEM_ATTRIBUTE } from './features-gl-shaders.ts';
import { BATCH_TEXTURES } from './scene-features.ts';
import type { DrawScene } from './scene.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';

interface BatchProgram {
  readonly program: WebGLProgram;
  readonly camera: WebGLUniformLocation | null;
  readonly array: WebGLVertexArrayObject;
}

export type GlFeatures2D = ReturnType<typeof createGlFeatures2D>;

/** `sdr` names the SDR bloom path, whose quads also write emission. */
export function createGlFeatures2D(
  base: GlBase2D, sdr: boolean, compile: (...args: [...Parameters<GlBase2D['compile']>, Promise<void>[]]) => void,
) {
  const gl = base.record.gl;
  const units = Int32Array.from({ length: BATCH_TEXTURES }, (_, unit) => unit);
  /** Batched quads, without and with emission. */
  const batched: BatchProgram[] = [];

  /** Instanced quad attributes, the emission strength with emission, and the item word. */
  function attributes(emission: boolean): WebGLVertexArrayObject {
    const array = gl.createVertexArray();
    if (!array) throw new EngineError('WebGL could not create the 2D batched quad attributes');
    base.arrays.push(array);
    gl.bindVertexArray(array);
    for (let location = 0; location <= ITEM_ATTRIBUTE; location++) {
      if (location === 4 && !emission) continue;
      gl.enableVertexAttribArray(location);
      gl.vertexAttribDivisor(location, 1);
    }
    gl.bindVertexArray(null);
    return array;
  }

  return {
    batched,
    /** Starts the batched program a scene's emission needs (in variants-gl.ts prepareStyles). */
    prepare(emission: boolean, waits: Promise<void>[]): void {
      const slot = Number(emission);
      if (batched[slot]) return;
      compile(`2D batched quads${emission ? ' with emission' : ''}`, batchVertex(emission), batchFragment(emission, sdr), program => {
        const array = attributes(emission);
        gl.useProgram(program);
        gl.uniform1iv(gl.getUniformLocation(program, 'sources'), units);
        gl.useProgram(null);
        for (let unit = 0; unit < BATCH_TEXTURES; unit++) gl.bindSampler(unit, base.sampler);
        batched[slot] = { program, array, camera: gl.getUniformLocation(program, 'camera') };
      }, waits);
    },
    /** Uploads the slot words of the quads the scene just gathered; returns the bytes. */
    upload(scene: DrawScene<GlTextureRecord, GlBuffer>): number {
      const features = scene.features!, count = scene.uploadCount, first = scene.firstUpload;
      gl.bindBuffer(gl.ARRAY_BUFFER, features.itemBuffer.handle);
      if (count) gl.bufferSubData(gl.ARRAY_BUFFER, first * 4, features.items, first, count);
      return count * 4;
    },
    /** Points the item word at the batch's first quad and binds its textures, one per unit (spares: its first). */
    bind(scene: DrawScene<GlTextureRecord, GlBuffer>, batch: number, first: number): void {
      const features = scene.features!, textures = features.slotTextures, count = features.slotCounts[batch];
      const base = first;
      gl.bindBuffer(gl.ARRAY_BUFFER, features.itemBuffer.handle);
      gl.vertexAttribIPointer(ITEM_ATTRIBUTE, 1, gl.UNSIGNED_INT, 4, first * 4);
      // Every unit the program's samplers name is rebound: a target left on a spare unit would be a feedback loop.
      for (let unit = BATCH_TEXTURES - 1; unit >= 0; unit--) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, textures[base + (unit < count ? unit : 0)]!.texture.handle);
      }
    },
  };
}
