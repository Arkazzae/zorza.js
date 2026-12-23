// Load-time render passes for custom HDR environments (RFC 23, decision 3).
import environmentWgsl, { ENV_GRID_SIZE as GRID_SIZE } from '../../shaders/environment.wgsl.ts';
import { fail } from '../core/assert.ts';
import { generateMips, type MipGenerator } from '../gpu/mipmaps.ts';
import { bindGroupLayout, createPipelineCache, pipelineLayout, renderPipeline, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { createMemory, mipCount, releaseTexture, releaseScope, type GpuMemory } from '../gpu/resources.ts';
import { createBufferWithData, createTexture } from '../gpu/resources-webgpu.ts';
import { checkEnvironmentSource, gridDirections, halfPixels } from './environment-source.ts';

import { IRRADIANCE_SIZE } from './environment.ts';
import { ENVIRONMENT_BRDF_SIZE } from './material-layout.ts';
import type { EnvironmentSource } from './environments.ts';

// What environments.ts checks createEnvironment's options with, through this module: it loads with the first bake.
export { checkEnvironmentOptions } from './environment-source.ts';

const FORMAT = 'rgba16float';

interface FacePipeline {
  readonly layout: GPUBindGroupLayout;
  readonly pipeline: GPURenderPipeline;
}

export interface EnvironmentPipelines {
  readonly panorama: FacePipeline;
  readonly cubemap: FacePipeline;
  readonly prefilter: FacePipeline;
  readonly brdf: FacePipeline;
  readonly sampler: GPUSampler;
  readonly panoramaSampler: GPUSampler;
}

export interface BakedEnvironment {
  readonly specular: GPUTexture;
  readonly irradiance: GPUTexture;
  readonly specularView: GPUTextureView;
  readonly irradianceView: GPUTextureView;
}

export async function initEnvironmentBake(device: GPUDevice): Promise<EnvironmentPipelines> {
  // Only requested when the first custom environment is built. No compile work on a frame.
  const cache = createPipelineCache(device);
  const module = shaderModule(cache, 'environment', environmentWgsl);
  const visibility = GPUShaderStage.FRAGMENT;
  const sampler = { binding: 0, visibility, sampler: { type: 'filtering' } } as const;
  const params = { binding: 3, visibility, buffer: { type: 'uniform' } } as const;
  const cube = { binding: 2, visibility, texture: { viewDimension: 'cube', sampleType: 'float' } } as const;
  const filtering = { minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' } as const;
  const cubeSampler = device.createSampler(filtering);
  const panoramaSampler = device.createSampler({ ...filtering, addressModeU: 'repeat' });
  const make = async (label: string, entryPoint: string, entries: GPUBindGroupLayoutEntry[]): Promise<FacePipeline> => {
    const layout = bindGroupLayout(cache, label, entries);
    const pipeline = await renderPipeline(cache, label, {
      layout: pipelineLayout(cache, label, [layout]),
      vertex: { module, entryPoint: 'vs_face' },
      fragment: { module, entryPoint, targets: [{ format: FORMAT }] },
    });
    return { layout, pipeline };
  };
  const compiled = Promise.all([
    make('environment.panorama', 'fs_panorama', [sampler, { binding: 1, visibility, texture: { sampleType: 'float' } }, params]),
    make('environment.cubemap', 'fs_cube', [sampler, cube, params]),
    make('environment.prefilter', 'fs_prefilter', [sampler, cube, params,
      { binding: 4, visibility, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility, texture: { viewDimension: '2d-array', sampleType: 'float' } },
    ]),
    make('environment.brdf', 'fs_environment_brdf', []),
  ]);
  compiled.catch(() => {}); // Report compilation errors with WGSL lines first.
  await shaderChecks(cache);
  const [panorama, cubemap, prefilter, brdf] = await compiled;
  return { panorama, cubemap, prefilter, brdf, sampler: cubeSampler, panoramaSampler };
}

function sourceTexture(
  device: GPUDevice, scratch: GpuMemory, source: EnvironmentSource, workSize: number, maxRadiance: number,
): { texture: GPUTexture; lod: number; isCube: boolean } {
  const { images, width, height, isCube, float, texelsPerFace } = checkEnvironmentSource(source, device.limits.maxTextureDimension2D);
  const format: GPUTextureFormat = float ? FORMAT : 'rgba8unorm-srgb';
  const lod = Math.max(0, Math.log2(texelsPerFace / workSize));
  const texture = createTexture(device, scratch, {
    label: 'environment source pixels', size: [width, height, images.length], format, mipLevelCount: Math.ceil(lod) + 1,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  for (let i = 0; i < images.length; i++) {
    const data = images[i].data;
    const pixels = data instanceof Float32Array ? halfPixels(data, maxRadiance) : data;
    device.queue.writeTexture({ texture, origin: [0, 0, i] }, pixels, { bytesPerRow: width * (format === FORMAT ? 8 : 4) }, [width, height]);
  }
  return { texture, lod, isCube };
}

/** The maps behind a baked environment's specular view, which a capture bakes into again (cube-capture-webgpu.ts). */
export const bakedMaps = new WeakMap<GPUTextureView, BakedEnvironment>();

/** What one filtered level reads: the radiance cube, its 32² level as a grid, the grid's directions and the roughness. */
export function prefilterGroup(
  device: GPUDevice, pipes: EnvironmentPipelines, radiance: GPUTextureView, grid: GPUTextureView, samples: GPUBuffer, params: GPUBuffer,
): GPUBindGroup {
  return device.createBindGroup({ layout: pipes.prefilter.layout, entries: [
    { binding: 0, resource: pipes.sampler },
    { binding: 2, resource: radiance },
    { binding: 3, resource: { buffer: params } },
    { binding: 4, resource: { buffer: samples } },
    { binding: 5, resource: grid },
  ] });
}

export function renderFaces(encoder: GPUCommandEncoder, kernel: FacePipeline, group: GPUBindGroup, texture: GPUTexture, level: number): void {
  for (let face = 0; face < 6; face++) {
    const view = texture.createView({ dimension: '2d', baseArrayLayer: face, arrayLayerCount: 1, baseMipLevel: level, mipLevelCount: 1 });
    const pass = encoder.beginRenderPass({ label: `${texture.label} face ${face}, mip ${level}`, colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(kernel.pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3, 1, 0, face);
    pass.end();
  }
}

function encodeBake(
  device: GPUDevice, scratch: GpuMemory, mips: MipGenerator, pipes: EnvironmentPipelines, source: EnvironmentSource,
  size: number, rotation: number, maxRadiance: number, specular: GPUTexture, irradiance: GPUTexture,
): void {
  const workSize = Math.max(GRID_SIZE, size);
  const input = sourceTexture(device, scratch, source, workSize, maxRadiance);
  const work = createTexture(device, scratch, {
    label: 'environment radiance', size: [workSize, workSize, 6], format: FORMAT, mipLevelCount: mipCount(workSize, workSize),
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const encoder = device.createCommandEncoder({ label: 'bake environment' });
  generateMips(mips, input.texture, encoder);
  const projection = input.isCube ? pipes.cubemap : pipes.panorama;
  const reproject = device.createBindGroup({ layout: projection.layout, entries: [
    { binding: 0, resource: input.isCube ? pipes.sampler : pipes.panoramaSampler },
    { binding: input.isCube ? 2 : 1, resource: input.texture.createView({ dimension: input.isCube ? 'cube' : '2d' }) },
    { binding: 3, resource: { buffer: createBufferWithData(device, scratch, 'environment projection',
      new Float32Array([Math.cos(rotation), Math.sin(rotation), input.lod, maxRadiance]), GPUBufferUsage.UNIFORM) } },
  ] });
  renderFaces(encoder, projection, reproject, work, 0);
  generateMips(mips, work, encoder);
  encoder.copyTextureToTexture({ texture: work, mipLevel: Math.log2(workSize / size) }, { texture: specular }, [size, size, 6]);

  const grid = work.createView({ dimension: '2d-array', baseMipLevel: Math.log2(workSize / GRID_SIZE), mipLevelCount: 1 });
  const radiance = work.createView({ dimension: 'cube' });
  const samples = createBufferWithData(device, scratch, 'environment integration grid', gridDirections(GRID_SIZE), GPUBufferUsage.STORAGE);
  const texelArea = (4 * Math.PI) / (6 * workSize * workSize);
  const filter = (texture: GPUTexture, level: number, roughness: number): void => {
    const group = prefilterGroup(device, pipes, radiance, grid, samples, createBufferWithData(device, scratch, 'environment roughness',
      new Float32Array([roughness, texelArea, 0, 0]), GPUBufferUsage.UNIFORM));
    renderFaces(encoder, pipes.prefilter, group, texture, level);
  };
  const maxMip = specular.mipLevelCount - 1;
  for (let level = 1; level <= maxMip; level++) filter(specular, level, 2 ** (level - maxMip));
  filter(irradiance, 0, 1);
  device.queue.submit([encoder.finish()]);
}

/** Pop both scopes before yielding so parallel environment builds don't share them. */
async function checkBake<T>(device: GPUDevice, encode: () => T): Promise<T> {
  device.pushErrorScope('validation');
  device.pushErrorScope('out-of-memory');
  try {
    return encode();
  } finally {
    const errors = await Promise.all([device.popErrorScope(), device.popErrorScope()]);
    for (const error of errors) if (error !== null) fail(`createEnvironment: ${error.message}`);
  }
}

/** One engine-wide integration table, built on demand for the first successful custom environment. */
export async function bakeEnvironmentBrdf(device: GPUDevice, mem: GpuMemory, pipes: EnvironmentPipelines): Promise<GPUTextureView> {
  let texture: GPUTexture | null = null;
  try {
    return await checkBake(device, () => {
      texture = createTexture(device, mem, {
        label: 'environment BRDF', size: [ENVIRONMENT_BRDF_SIZE, ENVIRONMENT_BRDF_SIZE], format: FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      const view = texture.createView();
      const encoder = device.createCommandEncoder({ label: 'bake environment BRDF' });
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] });
      pass.setPipeline(pipes.brdf.pipeline);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
      return view;
    });
  } catch (error) {
    releaseTexture(mem, texture);
    throw error;
  }
}

export async function bakeEnvironment(
  device: GPUDevice, mem: GpuMemory, mips: MipGenerator, pipes: EnvironmentPipelines,
  source: EnvironmentSource, size: number, rotation: number, maxRadiance: number,
): Promise<BakedEnvironment> {
  let specular: GPUTexture | null = null, irradiance: GPUTexture | null = null;
  try {
    return await checkBake(device, () => {
      specular = createTexture(device, mem, {
        label: 'environment specular', size: [size, size, 6], format: FORMAT, mipLevelCount: Math.log2(size / 8) + 1,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
      });
      irradiance = createTexture(device, mem, {
        label: 'environment irradiance', size: [IRRADIANCE_SIZE, IRRADIANCE_SIZE, 6], format: FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      const scratch = createMemory(mem);
      try {
        encodeBake(device, scratch, mips, pipes, source, size, rotation, maxRadiance, specular, irradiance);
      } finally {
        // The submitted commands retain scratch storage until the GPU has finished with it.
        releaseScope(scratch);
      }
      const maps = {
        specular, irradiance,
        specularView: specular.createView({ dimension: 'cube' }),
        irradianceView: irradiance.createView({ dimension: 'cube' }),
      };
      bakedMaps.set(maps.specularView, maps);
      return maps;
    });
  } catch (error) {
    releaseTexture(mem, specular);
    releaseTexture(mem, irradiance);
    throw error;
  }
}
