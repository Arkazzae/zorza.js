// The scene's ambient cube and the ambient pass that makes it (WebGPU; the record it lights from is ambient.ts).
//
// The cube is made by the ambient pass (six render passes, one per face, shaders/ambient.wgsl.ts) on the frames where
// envIntensity, a field of the record or the environment's version changed since it was last made: eleven numbers and
// a counter compared per frame, nothing else. SceneOptions.ambient is checked at createScene, which throws naming the
// field; the live record cannot check its own writes, and a frame never throws (ARCHITECTURE §1), so a frame that finds
// it bad keeps the cube's last valid light and reports the problem once through the engine's onError. A scene whose cube would be black (envIntensity 0 and a hemisphere of
// intensity 0 or black colours) makes no pass at all, and the frame word time.w = 0 tells the forward text to skip
// both environment lookups, as it did before the cube existed.

import ambientWgsl from '../../shaders/ambient.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createBuffer, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { IRRADIANCE_SIZE } from './environment.ts';
import { AMBIENT_UNIFORM_FLOATS, createAmbientState, updateAmbient, type Ambient, type AmbientState } from './ambient.ts';

export { AMBIENT_UNIFORM_FLOATS };

/** Face size of a scene's ambient cube: the irradiance cube's, so the pass reads one texel per texel. */
export const AMBIENT_SIZE = IRRADIANCE_SIZE;
export const AMBIENT_FORMAT: GPUTextureFormat = 'rgba16float';
/** Labels of the six passes, in the face order of cubeDirection (environment.ts). */
export const AMBIENT_PASS_LABELS: readonly string[] = ['ambient +X', 'ambient -X', 'ambient +Y', 'ambient -Y', 'ambient +Z', 'ambient -Z'];

// GPUShaderStage and the usage flags are read when a device exists; the stage is a literal so this module loads in Node.
const FRAGMENT = 2;

/** The engine's part of the pass: one pipeline, its layout and a nearest sampler, made at engine creation. */
export interface AmbientPass {
  readonly pipeline: GPURenderPipeline;
  readonly layout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
}

/** A scene's ambient cube and what makes it (the state of ambient.ts; `data` is the pass's uniform). */
export interface AmbientCube extends AmbientState {
  readonly texture: GPUTexture;
  /** The cube view group 0 binds (binding 10). */
  readonly view: GPUTextureView;
  readonly uniform: GPUBuffer;
  readonly bindGroup: GPUBindGroup;
  /** One render pass per face (AMBIENT_PASS_LABELS), made at the scene's build. */
  readonly passes: readonly GPURenderPassDescriptor[];
}

/** The pipeline (compiled with the engine's, before the first frame), its layout and sampler. */
export async function initAmbientPass(cache: PipelineCache): Promise<AmbientPass> {
  const module = shaderModule(cache, 'ambient', ambientWgsl);
  const layout = bindGroupLayout(cache, 'ambient.group0', [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
    { binding: 2, visibility: FRAGMENT, sampler: { type: 'filtering' } },
  ]);
  const sampler = cache.device.createSampler({ label: 'ambient', magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'nearest' });
  const pipeline = await renderPipeline(cache, 'ambient', {
    layout: pipelineLayout(cache, 'ambient', [layout]),
    vertex: { module, entryPoint: 'vs_ambient' },
    fragment: { module, entryPoint: 'fs_ambient', targets: [{ format: AMBIENT_FORMAT }] },
    primitive: { topology: 'triangle-list' },
  });
  return { pipeline, layout, sampler };
}

/**
 * A scene's cube (12 288 B), its uniform (48 B), bind group and six pass descriptors, in the scene's scope. The cube is
 * made by the scene's first lit frame. `timestampWrites` is the timer slot of the passes (renderer.ts PASS_AMBIENT):
 * the first face writes its beginning, the last its end.
 */
export function createAmbientCube(
  device: GPUDevice, mem: GpuMemory, pass: AmbientPass, irradiance: GPUTextureView,
  timestampWrites: GPURenderPassTimestampWrites | undefined,
): AmbientCube {
  const texture = createTexture(device, mem, {
    label: 'ambient', size: [AMBIENT_SIZE, AMBIENT_SIZE, 6], format: AMBIENT_FORMAT,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const uniform = createBuffer(device, mem, 'ambient', AMBIENT_UNIFORM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const bindGroup = device.createBindGroup({
    label: 'ambient', layout: pass.layout,
    entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: irradiance },
      { binding: 2, resource: pass.sampler },
    ],
  });
  const passes: GPURenderPassDescriptor[] = [];
  for (let face = 0; face < 6; face++) {
    const view = texture.createView({ dimension: '2d', baseArrayLayer: face, arrayLayerCount: 1 });
    const desc: GPURenderPassDescriptor = {
      label: AMBIENT_PASS_LABELS[face],
      colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    };
    if (timestampWrites) {
      if (face === 0) desc.timestampWrites = { querySet: timestampWrites.querySet, beginningOfPassWriteIndex: timestampWrites.beginningOfPassWriteIndex };
      if (face === 5) desc.timestampWrites = { querySet: timestampWrites.querySet, endOfPassWriteIndex: timestampWrites.endOfPassWriteIndex };
    }
    passes.push(desc);
  }
  return { ...createAmbientState(), texture, view: texture.createView({ dimension: 'cube' }), uniform, bindGroup, passes };
}

/**
 * The frame's check (at the start of renderFrame, before anything is uploaded): ambient.ts updateAmbient, and on a
 * frame it marks, the uniform written so that the passes run. Allocation-free but for updateAmbient's one report.
 */
export function prepareAmbient(
  device: GPUDevice, cube: AmbientCube, a: Ambient, envIntensity: number, envVersion: number, report: (message: string) => void,
): void {
  updateAmbient(cube, a, envIntensity, envVersion, report);
  if (cube.dirty) device.queue.writeBuffer(cube.uniform, 0, cube.data.buffer, 0, AMBIENT_UNIFORM_FLOATS * 4);
}

/** The six passes, on a frame prepareAmbient marked; after the shadow passes, before the main pass reads the cube. */
export function encodeAmbient(pass: AmbientPass, cube: AmbientCube, encoder: GPUCommandEncoder): void {
  for (let face = 0; face < 6; face++) {
    const p = encoder.beginRenderPass(cube.passes[face]);
    p.setPipeline(pass.pipeline);
    p.setBindGroup(0, cube.bindGroup);
    p.draw(3, 1, 0, face);
    p.end();
  }
  cube.builds++;
}
