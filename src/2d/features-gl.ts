// The WebGL 2 side of a scene's features (scene-features.ts), the twin of features-webgpu.ts, loaded by variants-gl.ts
// with the first scene that declares one: programs of quads that read one of up to 32 textures by their slot, their
// attribute arrays, the upload of the slot words, and a batch's textures bound to consecutive units.

import { EngineError } from '../core/assert.ts';
import type { GlBuffer } from '../gpu/resources.ts';
import { batchFragment, batchVertex, ITEM_ATTRIBUTE } from './features-gl-shaders.ts';
import { BATCH_TEXTURES, wideTextureBatches } from './scene-features.ts';
import type { DrawScene } from './scene.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';

interface BatchProgram {
  readonly program: WebGLProgram;
  readonly camera: WebGLUniformLocation | null;
  readonly firstUnit: WebGLUniformLocation | null;
  /** Value of firstUnit in this program. The linked default is zero. */
  offset: number;
  readonly array: WebGLVertexArrayObject;
}

export type GlFeatures2D = ReturnType<typeof createGlFeatures2D>;

/** `sdr` names the SDR bloom path, whose quads also write emission. */
export function createGlFeatures2D(
  base: GlBase2D, sdr: boolean, compile: (...args: [...Parameters<GlBase2D['compile']>, Promise<void>[]]) => void,
) {
  const gl = base.record.gl;
  const limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) >= 32 ? 32 : BATCH_TEXTURES;
  if (limit === 32) wideTextureBatches.add(base.mem);
  const units = Int32Array.from({ length: limit }, (_, unit) => unit);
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
      compile(`2D batched quads${emission ? ' with emission' : ''}`, batchVertex(emission, limit), batchFragment(emission, sdr, limit), program => {
        const array = attributes(emission);
        gl.useProgram(program);
        gl.uniform1iv(gl.getUniformLocation(program, 'sources'), units);
        gl.useProgram(null);
        for (let unit = 0; unit < limit; unit++) gl.bindSampler(unit, base.sampler);
        batched[slot] = { program, array, camera: gl.getUniformLocation(program, 'camera'),
          firstUnit: gl.getUniformLocation(program, 'firstUnit'), offset: 0 };
      }, waits);
    },
    /** Uploads the slot words of the quads the scene just gathered; returns the bytes. */
    upload(scene: DrawScene<GlTextureRecord, GlBuffer>): number {
      const features = scene.features!, count = scene.uploadCount, first = scene.firstUpload;
      if (features.reuseSlots) return 0;
      gl.bindBuffer(gl.ARRAY_BUFFER, features.itemBuffer.handle);
      if (count) gl.bufferSubData(gl.ARRAY_BUFFER, first * 4, features.items, first, count);
      return count * 4;
    },
    /** Points the item word at the batch's first quad and binds its textures, one per unit (spares: its first). */
    bind(scene: DrawScene<GlTextureRecord, GlBuffer>, batch: number, first: number, program: BatchProgram): void {
      const features = scene.features!, textures = features.slotTextures, count = features.slotCounts[batch];
      gl.bindBuffer(gl.ARRAY_BUFFER, features.itemBuffer.handle);
      gl.vertexAttribIPointer(ITEM_ATTRIBUTE, 1, gl.UNSIGNED_INT, 4, first * 4);
      // A full batch immediately before this one used the same program and set every unit in this pass.
      // Keep its first texture on the same unit if it recurs. In a cycle just over the unit limit this
      // aligns the shared run, without changing the order of the quads or their uploaded slot words.
      const mask = limit - 1;
      const previous = batch > 0 && features.slotCounts[batch - 1] === limit ? scene.batchStart[batch - 1] : -1;
      const old = program.offset;
      let offset = 0;
      if (previous >= 0) {
        offset = old;
        for (let k = 0; k < count; k++) {
          if (textures[first + k] === textures[previous]) { offset = (old - k) & mask; break; }
        }
      }
      if (offset !== old) {
        gl.uniform1ui(program.firstUnit, offset);
        program.offset = offset;
      }
      // Spares still bind this batch's first texture. Never inherit a possible feedback target from another pass.
      let active = 0;
      for (let unit = mask; unit >= 0; unit--) {
        const slot = (unit - offset) & mask;
        const texture = textures[first + (slot < count ? slot : 0)]!;
        if (previous >= 0 && textures[previous + ((unit - old) & mask)] === texture) continue;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, texture.texture.handle);
        active = unit;
      }
      if (active) gl.activeTexture(gl.TEXTURE0);
    },
  };
}
