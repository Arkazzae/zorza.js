// The WebGL 2 side of a scene's features (scene-features.ts), the twin of features-webgpu.ts, loaded by variants-gl.ts
// with the first scene that declares one: programs of quads that read one of up to 32 textures by their slot, their
// attribute arrays, the upload of the slot words, and a batch's textures bound to consecutive units.

import { GlyphRegion } from './glyph-layout.ts';
import { EngineError } from '../core/assert.ts';
import type { GlBuffer } from '../gpu/resources.ts';
import { batchFragment, batchVertex, glyphFragment, glyphVertex, ITEM_ATTRIBUTE } from './features-gl-shaders.ts';
import { BATCH_TEXTURES, batchLimits, FEATURE_GLYPH } from './scene-features.ts';
import { QUAD_BYTES, QUAD_FLOATS } from './scene.ts';
import type { DrawScene } from './scene.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';

const UV = 6;

interface BatchProgram {
  readonly program: WebGLProgram;
  readonly camera: WebGLUniformLocation | null;
  readonly firstUnit: WebGLUniformLocation | null;
  readonly shift: WebGLUniformLocation | null;
  shiftX: number;
  shiftY: number;
  /** Value of firstUnit in this program. The linked default is zero. */
  offset: number;
  readonly array: WebGLVertexArrayObject;
  readonly sources: WebGLUniformLocation | null;
  mapped: number;
  item: WebGLBuffer | null;
}

export type GlFeatures2D = ReturnType<typeof createGlFeatures2D>;

/** `sdr` names the SDR bloom path, whose quads also write emission. */
export function createGlFeatures2D(
  base: GlBase2D, sdr: boolean, compile: (...args: [...Parameters<GlBase2D['compile']>, Promise<void>[]]) => void,
) {
  const gl = base.record.gl;
  // The largest power of two the fragment stage takes, as slots and units wrap by a mask: 16 where the context keeps
  // WebGL 2's promise, less where it answers less, and 32 at most. A lost context answers null.
  const limit = 1 << Math.min(5, 31 - Math.clz32((gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number | null) ?? BATCH_TEXTURES));
  batchLimits.set(base.mem, limit);
  const units = new Int32Array(limit);
  /** Batched quads, without and with emission. */
  const batched: BatchProgram[] = [];
  let glyph: { program: WebGLProgram; camera: WebGLUniformLocation | null; index: WebGLUniformLocation | null } | undefined;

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
    /** A single changed glyph can leave the vertex buffer untouched. When the override
     * moves or stops, restore the previous UVs unless that record disappears or will
     * be overwritten by this draw. The caller has already bound the scene's vertex buffer. */
    uploadGlyph(scene: DrawScene<GlTextureRecord, GlBuffer>, bytes: number): number {
      const features = scene.features!, edit = features.glyph!, previous = edit.index;
      const plain = scene.batchCount === 1 && features.slotCounts[0] === 1 && !scene.batchEffect?.[0] && !scene.batchBlend?.[0] &&
        !scene.batchTexture[0]!.linear && !scene.batchTexture[0]!.layer;
      const patch = plain && bytes === QUAD_BYTES && edit.words > 0 && edit.start >= UV && edit.start + edit.words <= UV + 4;
      const next = patch ? scene.firstUpload : !bytes && plain && previous < scene.visible ? previous : -1;
      let written = 0;
      if (previous !== next && previous >= 0 && previous < scene.visible) {
        if (bytes && previous >= scene.firstUpload && previous < scene.firstUpload + scene.uploadCount && !patch) {
          edit.words = 0;
        } else {
          const uv = previous * QUAD_FLOATS + UV;
          gl.bufferSubData(gl.ARRAY_BUFFER, uv * 4, scene.upload, uv, 4);
          written += GlyphRegion.size;
        }
      }
      if (patch) {
        gl.bindBuffer(gl.UNIFORM_BUFFER, edit.buffer.handle);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, scene.upload, next * QUAD_FLOATS + UV, 4);
        written += GlyphRegion.size;
      }
      edit.index = next;
      return written;
    },
    drawGlyph(scene: DrawScene<GlTextureRecord, GlBuffer>, p: Float32Array, y: number): void {
      const edit = scene.features!.glyph!;
      gl.useProgram(glyph!.program);
      gl.uniform4f(glyph!.camera, p[0], y * p[1], p[2], y * p[3]);
      gl.uniform1i(glyph!.index, edit.index);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, edit.buffer.handle);
      gl.bindVertexArray(base.quadArray);
      base.pointQuadAttributes(0);
      gl.bindTexture(gl.TEXTURE_2D, scene.batchTexture[0]!.texture.handle);
      gl.enable(gl.BLEND);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, scene.visible);
      gl.disable(gl.BLEND);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, null);
    },
    /** Starts the batched program a scene's emission needs (in variants-gl.ts prepareStyles). */
    prepare(emission: boolean, features: number, waits: Promise<void>[]): void {
      if ((features & FEATURE_GLYPH) && !glyph) {
        compile('2D editable UV', glyphVertex(), glyphFragment(sdr), program => {
          glyph = { program, camera: gl.getUniformLocation(program, 'camera'), index: gl.getUniformLocation(program, 'edited') };
        }, waits);
      }
      const slot = Number(emission);
      if (batched[slot]) return;
      compile(`2D batched quads${emission ? ' with emission' : ''}`, batchVertex(emission, limit, base.options.transparent),
        batchFragment(emission, sdr, limit, base.options.transparent), program => {
        const array = attributes(emission);
        for (let unit = 0; unit < limit; unit++) gl.bindSampler(unit, base.sampler);
        batched[slot] = { program, array, camera: gl.getUniformLocation(program, 'camera'),
          shift: gl.getUniformLocation(program, 'shift'), shiftX: 0, shiftY: 0,
          firstUnit: gl.getUniformLocation(program, 'firstUnit'), offset: 0,
          sources: gl.getUniformLocation(program, 'sources'), mapped: 0, item: null };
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
      // The program is shared by scenes, including ones whose first batch uses a different shader.
      if (program.shiftX !== features.shiftX || program.shiftY !== features.shiftY) {
        gl.uniform2f(program.shift, features.shiftX, features.shiftY);
        program.shiftX = features.shiftX;
        program.shiftY = features.shiftY;
      }
      // The private VAO holds both buffer bindings. Only a sole batch starts at zero on every draw.
      // Each scene owns a unique pair of buffers. Keep no reference to the scene or its CPU tables.
      const single = scene.batchCount === 1;
      const item = features.itemBuffer.handle;
      if (program.item !== item || !single) {
        gl.bindBuffer(gl.ARRAY_BUFFER, item);
        gl.vertexAttribIPointer(ITEM_ATTRIBUTE, 1, gl.UNSIGNED_INT, 4, first * 4);
        gl.bindBuffer(gl.ARRAY_BUFFER, scene.buffer.handle);
        base.pointQuadAttributes(first * QUAD_BYTES);
        program.item = single ? item : null;
      }
      // Only sampler uniforms are private to the program. Rebind every sampled unit on every pass.
      // A single batch has zero offset, so unused samplers can safely share unit zero.
      const mapped = single ? count : limit;
      if (program.mapped !== mapped) {
        for (let i = 0; i < limit; i++) units[i] = i < mapped ? i : 0;
        gl.uniform1iv(program.sources, units);
        program.mapped = mapped;
      }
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
      for (let unit = mapped - 1; unit >= 0; unit--) {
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
