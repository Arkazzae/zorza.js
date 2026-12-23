// The WebGL 2 half of a cube capture (cube-capture.ts): cube-capture-webgpu.ts as GL draws. The ambient light comes
// from the irradiance read back through a pixel buffer behind a fence, so no update waits for the GPU.

import { CUBE_CAPTURE_FRAGMENT_GLSL } from '../../../shaders/gl/cube-capture.glsl.ts';
import { ENV_GRID_SIZE, FULLSCREEN_VERTEX_GLSL } from '../../../shaders/gl/environment.glsl.ts';
import { fail } from '../../core/assert.ts';
import { finishPrograms, startProgram } from '../../gpu/gl.ts';
import { COUNT_NONE, createMemory, mipCount, record as own, release, releaseScope, toHalf } from '../../gpu/resources.ts';
import { createGlBuffer, createGlTexture } from '../../gpu/resources-gl.ts';
import type { SceneCore } from '../backend.ts';
import type { CaptureHalf } from '../cube-capture-types.ts';
import { IRRADIANCE_SIZE } from '../environment.ts';
import type { Environment } from '../environments.ts';
import { beginBake, endBake, glBakedMaps, renderFaces } from './environment-bake.ts';
import { ambientBasisOf } from './environment.ts';
import type { GlBackend } from './renderer.ts';
import type { GlRenderScene } from './scene.ts';

export async function createGlCapture(backend: GlBackend, environment: Environment, size: number, maxRadiance: number): Promise<CaptureHalf> {
  const record = backend.particleHost.record, gl = record.gl;
  const { binding, irradiance, kernels } = glBakedMaps.get(environment) ?? fail('createCubeCapture: the environment was not baked');
  const program = finishPrograms(gl, [startProgram(gl, 'cube capture', FULLSCREEN_VERTEX_GLSL, CUBE_CAPTURE_FRAGMENT_GLSL)])[0];
  const mem = createMemory(backend.mem);
  own(mem, { gl, handle: program, label: 'cube capture', destroy: () => { if (!record.lost) gl.deleteProgram(program); } }, COUNT_NONE, 0);
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, 'face'), 0);
  gl.uniform1f(gl.getUniformLocation(program, 'limit'), maxRadiance);
  gl.useProgram(null);

  const workSize = Math.max(ENV_GRID_SIZE, size), maxMip = binding.maxMip;
  const work = createGlTexture(record, mem, {
    label: 'cube capture radiance', width: workSize, height: workSize, levels: mipCount(workSize, workSize), target: gl.TEXTURE_CUBE_MAP,
    internalFormat: gl.RGBA16F, bytesPerTexel: 8,
  });
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
  const view = createGlTexture(record, mem, { label: 'cube capture view', width: workSize, height: workSize, internalFormat: gl.RGBA16F, bytesPerTexel: 8 });
  gl.bindTexture(gl.TEXTURE_2D, null);
  const params = new Float32Array(4);
  const texelArea = (4 * Math.PI) / (6 * workSize * workSize), gridLevel = Math.log2(workSize / ENV_GRID_SIZE);
  const texels = IRRADIANCE_SIZE * IRRADIANCE_SIZE * 4;

  /** The prefilter's inputs on the units its program reads. */
  const bindFilter = (): void => {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, work.handle);
    gl.bindSampler(0, kernels.linear);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, kernels.directions.handle);
    gl.bindSampler(1, null);
    gl.activeTexture(gl.TEXTURE0);
  };
  const filter = (cube: typeof work, level: number, roughness: number): void => {
    params[0] = roughness; params[1] = texelArea; params[2] = gridLevel;
    bindFilter();
    renderFaces(gl, kernels.prefilter, cube, level, params);
  };

  /** Faces of the irradiance cube, a rectangle of each, into `out` once the GPU has drawn them. */
  const read = async (origin: number, edge: number): Promise<Float32Array> => {
    const faceFloats = edge * edge * 4, out = new Float32Array(faceFloats * 6);
    const buffer = createGlBuffer(record, mem, 'cube capture readback', out.byteLength, gl.PIXEL_PACK_BUFFER, gl.STREAM_READ);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, kernels.framebuffer);
    for (let face = 0; face < 6; face++) {
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, irradiance.handle, 0);
      gl.readPixels(origin, origin, edge, edge, gl.RGBA, gl.FLOAT, face * faceFloats * 4);
    }
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
    gl.flush();
    while (!record.lost && gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) await new Promise((done) => setTimeout(done, 1));
    gl.deleteSync(fence);
    // The capture was released while the GPU drew: the buffer went with it.
    if (mem.released) return out;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer.handle);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    release(mem, buffer);
    return out;
  };

  const half = new Uint16Array(texels * 6);
  return {
    target(scene: SceneCore) {
      const index = (scene as unknown as { readonly viewTargets: readonly unknown[] }).viewTargets.length;
      return { index, texture: view, width: workSize, height: workSize };
    },
    face(face) {
      beginBake(gl, kernels);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, view.handle);
      gl.bindSampler(0, null);
      gl.viewport(0, 0, workSize, workSize);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, work.handle, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      endBake(gl);
    },
    level(level) {
      beginBake(gl, kernels);
      if (level === 0) {
        const copy = Math.log2(workSize / size);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_CUBE_MAP, work.handle);
        gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
        gl.bindTexture(gl.TEXTURE_CUBE_MAP, binding.cube.handle);
        for (let face = 0; face < 6; face++) {
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, work.handle, copy);
          gl.copyTexSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, 0, 0, 0, 0, size, size);
        }
      } else {
        filter(binding.cube, level, 2 ** (level - maxMip));
      }
      endBake(gl);
    },
    irradiance(scene: SceneCore) {
      beginBake(gl, kernels);
      filter(irradiance, 0, 1);
      endBake(gl);
      void read(0, IRRADIANCE_SIZE).then((values) => {
        if (mem.released || record.lost) return;
        for (let i = 0; i < values.length; i++) half[i] = toHalf(values[i]);
        binding.basis!.set(ambientBasisOf(half));
        (scene as GlRenderScene).ambientCube.seenVersion = NaN;
      });
    },
    async probe(out) {
      const values = await read(IRRADIANCE_SIZE / 2 - 1, 2);
      for (let face = 0; face < 6; face++) {
        for (let c = 0; c < 3; c++) {
          const o = face * 16 + c;
          out[face * 3 + c] = (values[o] + values[o + 4] + values[o + 8] + values[o + 12]) / 4;
        }
      }
      return out;
    },
    release() { releaseScope(mem); },
  };
}
