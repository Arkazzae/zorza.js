// The WebGPU half of a cube capture (cube-capture.ts): the face target, the work cube the faces are mirrored into, and
// the bake's filter passes (environment-bake.ts) into the maps of the capture's environment, all made once.

import { CUBE_CAPTURE_WGSL } from '../../shaders/cube-capture.wgsl.ts';
import { fail } from '../core/assert.ts';
import { generateMips } from '../gpu/mipmaps.ts';
import { bindGroupLayout, createPipelineCache, pipelineLayout, renderPipeline, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { createMemory, mipCount, release, releaseScope, releaseTexture } from '../gpu/resources.ts';
import { createBuffer, createBufferWithData, createTexture } from '../gpu/resources-webgpu.ts';
import type { SceneCore } from './backend.ts';
import type { CaptureHalf } from './cube-capture-types.ts';
import { bakedMaps, initEnvironmentBake, prefilterGroup, renderFaces } from './environment-bake.ts';
import { gridDirections } from './environment-source.ts';
import { IRRADIANCE_SIZE } from './environment.ts';
import type { Environment } from './environments.ts';
import { ENV_GRID_SIZE } from '../../shaders/environment.wgsl.ts';
import type { Renderer } from './renderer.ts';

const FORMAT = 'rgba16float';

function fromHalf(h: number): number {
  const e = (h >> 10) & 31, m = h & 1023;
  const value = e === 0 ? m * 2 ** -24 : e === 31 ? 65504 : (1 + m / 1024) * 2 ** (e - 15);
  return h & 0x8000 ? -value : value;
}

export async function createWebGpuCapture(r: Renderer, environment: Environment, size: number, maxRadiance: number): Promise<CaptureHalf> {
  const device = r.device;
  const pipes = await initEnvironmentBake(device);
  const cache = createPipelineCache(device);
  const module = shaderModule(cache, 'cube-capture', CUBE_CAPTURE_WGSL);
  const layout = bindGroupLayout(cache, 'cube-capture', [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
  ]);
  const made = renderPipeline(cache, 'cube-capture', {
    layout: pipelineLayout(cache, 'cube-capture', [layout]),
    vertex: { module, entryPoint: 'vs_mirror' },
    fragment: { module, entryPoint: 'fs_mirror', targets: [{ format: FORMAT }] },
  });
  made.catch(() => {}); // the compilation report comes first
  await shaderChecks(cache);
  const mirror = await made;
  await r.mips.ready;
  const binding = r.environments.acquire(environment);
  binding.users--;
  const maps = bakedMaps.get(binding.specular) ?? fail('createCubeCapture: the environment was not baked');

  const mem = createMemory(r.mem);
  const workSize = Math.max(ENV_GRID_SIZE, size), maxMip = maps.specular.mipLevelCount - 1;
  const work = createTexture(device, mem, {
    label: 'cube capture radiance', size: [workSize, workSize, 6], format: FORMAT, mipLevelCount: mipCount(workSize, workSize),
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const faces: GPURenderPassDescriptor[] = Array.from({ length: 6 }, (_, face) => ({
    label: `cube capture face ${face}`, colorAttachments: [{
      view: work.createView({ dimension: '2d', baseArrayLayer: face, arrayLayerCount: 1, baseMipLevel: 0, mipLevelCount: 1 }),
      loadOp: 'clear', storeOp: 'store',
    }],
  }));
  const limit = createBufferWithData(device, mem, 'cube capture limit', new Float32Array([maxRadiance, 0, 0, 0]), GPUBufferUsage.UNIFORM);
  const grid = work.createView({ dimension: '2d-array', baseMipLevel: Math.log2(workSize / ENV_GRID_SIZE), mipLevelCount: 1 });
  const radiance = work.createView({ dimension: 'cube' });
  const samples = createBufferWithData(device, mem, 'cube capture grid', gridDirections(ENV_GRID_SIZE), GPUBufferUsage.STORAGE);
  const texelArea = (4 * Math.PI) / (6 * workSize * workSize);
  const filter = (roughness: number): GPUBindGroup => prefilterGroup(device, pipes, radiance, grid, samples,
    createBufferWithData(device, mem, 'cube capture roughness', new Float32Array([roughness, texelArea, 0, 0]), GPUBufferUsage.UNIFORM));
  const levels = Array.from({ length: maxMip }, (_, i) => filter(2 ** (i + 1 - maxMip)));
  const diffuse = filter(1);

  let faceTexture: GPUTexture | null = null, faceGroup: GPUBindGroup;
  const submit = (encode: (encoder: GPUCommandEncoder) => void): void => {
    const encoder = device.createCommandEncoder({ label: 'cube capture' });
    encode(encoder);
    device.queue.submit([encoder.finish()]);
  };
  return {
    target(scene: SceneCore) {
      const format = (scene as SceneCore & { readonly colorFormat: GPUTextureFormat }).colorFormat;
      releaseTexture(mem, faceTexture);
      faceTexture = createTexture(device, mem, {
        label: 'cube capture view', size: [workSize, workSize], format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      faceGroup = device.createBindGroup({ layout, entries: [{ binding: 0, resource: faceTexture.createView() }, { binding: 1, resource: { buffer: limit } }] });
      const index = (scene as unknown as { readonly viewTargets: readonly unknown[] }).viewTargets.length;
      return { index, texture: faceTexture, width: workSize, height: workSize };
    },
    face(face) {
      submit((encoder) => {
        const pass = encoder.beginRenderPass(faces[face]);
        pass.setPipeline(mirror);
        pass.setBindGroup(0, faceGroup);
        pass.draw(3);
        pass.end();
      });
    },
    level(level) {
      submit((encoder) => {
        if (level === 0) {
          generateMips(r.mips, work, encoder);
          encoder.copyTextureToTexture({ texture: work, mipLevel: Math.log2(workSize / size) }, { texture: maps.specular }, [size, size, 6]);
        } else {
          renderFaces(encoder, pipes.prefilter, levels[level - 1], maps.specular, level);
        }
      });
    },
    irradiance() {
      submit((encoder) => renderFaces(encoder, pipes.prefilter, diffuse, maps.irradiance, 0));
      // Every scene's ambient cube is made again from its environment's irradiance.
      r.res.envVersion++;
    },
    async probe(out) {
      // The centre 2 × 2 texels of each face, a row per 256 bytes.
      const staging = createBuffer(device, mem, 'cube capture probe', 6 * 512, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
      const centre = IRRADIANCE_SIZE / 2 - 1;
      submit((encoder) => {
        for (let face = 0; face < 6; face++) {
          encoder.copyTextureToBuffer({ texture: maps.irradiance, origin: [centre, centre, face] },
            { buffer: staging, offset: face * 512, bytesPerRow: 256 }, [2, 2, 1]);
        }
      });
      await staging.mapAsync(GPUMapMode.READ);
      const half = new Uint16Array(staging.getMappedRange());
      for (let face = 0; face < 6; face++) {
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (const texel of [0, 4, 128, 132]) sum += fromHalf(half[face * 256 + texel + c]);
          out[face * 3 + c] = sum / 4;
        }
      }
      release(mem, staging);
      return out;
    },
    release() { releaseScope(mem); },
  };
}
