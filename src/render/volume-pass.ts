import { volumeCompositeWgsl, volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { createBuffer, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import type { Camera } from '../scene/camera.ts';
import { F_CAMERA, F_TIME } from './frame-uniforms.ts';
import type { Renderer } from './renderer.ts';
import type { RenderTargets } from './targets.ts';
import { createGpuVolumeDensity, type GpuVolumeDensity } from './volume-density-webgpu.ts';
import { createVolumeVisibility, prepareVolumes, VolumeField, type VolumeDesc } from './volume-fields.ts';
import { COMPOSITE_UNIFORM_FLOATS, VOLUME_UNIFORM_FLOATS, writeVolumeComposite, writeVolumeParameters, type VolumeFrame, type VolumeLighting } from './volume-parameters.ts';

export interface GpuVolumes {
  readonly fields: readonly VolumeField<GpuVolumeDensity>[];
  uploadBytes: number;
  prepare(camera: Camera): boolean;
  draw(encoder: GPUCommandEncoder, targets: RenderTargets, inSplit: boolean): void;
}

const FORMAT = 'rgba16float';
const FRAGMENT = 2;

export async function createGpuVolumePass(
  renderer: Renderer, memory: GpuMemory, outputFormat: GPUTextureFormat, lighting: VolumeLighting,
  ambientCube: GPUTextureView, descriptors: readonly VolumeDesc[],
): Promise<GpuVolumes> {
  const { device, cache, knobs } = renderer;
  const fields = descriptors.map((desc) => new VolumeField(desc, createGpuVolumeDensity(device, memory, desc.size),
    desc.detail === undefined ? null : createGpuVolumeDensity(device, memory, desc.detail.size)));
  const visibility = createVolumeVisibility(fields.length);
  const divisor = knobs.msaa === 1 ? 4 : 2;
  const msaa = knobs.msaa > 1;
  const compositeSamples = knobs.opaqueColor === 'exact' ? knobs.msaa : 1;
  const depthBinding: GPUBindGroupLayoutEntry = { binding: 3, visibility: FRAGMENT, texture: { sampleType: 'depth', multisampled: msaa } };
  const marchLayout = bindGroupLayout(cache, 'volume.march', [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
    { binding: 2, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    depthBinding,
    { binding: 4, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
    { binding: 5, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
    { binding: 6, visibility: FRAGMENT, sampler: { type: 'filtering' } },
  ]);
  const compositeLayout = bindGroupLayout(cache, 'volume.composite', [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    { binding: 2, visibility: FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    depthBinding,
  ]);
  const key = `volume.${knobs.msaa}`;
  let marchPipeline: GPURenderPipeline, compositePipeline: GPURenderPipeline;
  beginLoad(cache);
  try {
    const march = shaderModule(cache, `${key}.march`, volumeMarchWgsl(msaa));
    const composite = shaderModule(cache, `${key}.composite`, volumeCompositeWgsl(msaa));
    [marchPipeline, compositePipeline] = await Promise.all([
      renderPipeline(cache, `${key}.march`, {
        layout: pipelineLayout(cache, `${key}.march`, [marchLayout]),
        vertex: { module: march, entryPoint: 'vertex' },
        fragment: { module: march, entryPoint: 'march', targets: [{ format: FORMAT }, { format: FORMAT }] },
        primitive: { topology: 'triangle-list' },
      }),
      renderPipeline(cache, `${key}.composite.${compositeSamples}.${outputFormat}`, {
        layout: pipelineLayout(cache, `${key}.composite`, [compositeLayout]),
        vertex: { module: composite, entryPoint: 'vertex' },
        fragment: { module: composite, entryPoint: 'blend', targets: [{
          format: outputFormat,
          blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } },
        }] },
        multisample: { count: compositeSamples },
        primitive: { topology: 'triangle-list' },
      }),
      shaderChecks(cache),
    ]);
  } finally { endLoad(cache); }

  const sampler = device.createSampler({ label: 'volume density', magFilter: 'linear', minFilter: 'linear' });
  const detailSampler = device.createSampler({
    label: 'volume detail', magFilter: 'linear', minFilter: 'linear',
    addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat',
  });
  const uniform = fields.map(() => createBuffer(device, memory, 'volume box', VOLUME_UNIFORM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST));
  const compositeUniform = createBuffer(device, memory, 'volume composite', COMPOSITE_UNIFORM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const volumeFloats = new Float32Array(VOLUME_UNIFORM_FLOATS);
  const compositeFloats = new Float32Array(COMPOSITE_UNIFORM_FLOATS);
  const marchAttachments: GPURenderPassColorAttachment[] = [
    { view: null!, loadOp: 'clear', storeOp: 'store' },
    { view: null!, loadOp: 'clear', storeOp: 'store' },
  ];
  const marchDesc: GPURenderPassDescriptor = { label: 'volume march', colorAttachments: marchAttachments };
  const output: GPURenderPassColorAttachment = { view: null!, loadOp: 'load', storeOp: 'store' };
  const compositeDesc: GPURenderPassDescriptor = { label: 'volume composite', colorAttachments: [output] };
  const bindGroups: GPUBindGroup[] = new Array(fields.length);
  let rg: GPUTexture | null = null, metadata: GPUTexture | null = null;
  let compositeGroup: GPUBindGroup | null = null, depthView: GPUTextureView | null = null;
  let width = 0, height = 0;
  const frame: VolumeFrame = {
    uniform: renderer.frame.f32, fullWidth: 0, fullHeight: 0, marchWidth: 0, marchHeight: 0, ambient: false,
    steps: knobs.msaa === 1 ? 20 : knobs.dofSamples === 64 ? 64 : 40,
    lightSteps: knobs.msaa === 1 ? 2 : 4, near: 0,
  };

  function bindTargets(targets: RenderTargets): void {
    const widthNeeded = Math.ceil(targets.width / divisor), heightNeeded = Math.ceil(targets.height / divisor);
    if (targets.depthView === depthView && width === widthNeeded && height === heightNeeded) return;
    if (width !== widthNeeded || height !== heightNeeded) {
      releaseTexture(memory, rg);
      releaseTexture(memory, metadata);
      width = widthNeeded;
      height = heightNeeded;
      const desc: GPUTextureDescriptor = {
        size: [width, height], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      };
      rg = createTexture(device, memory, { ...desc, label: 'volume scattered radiance' }, true);
      metadata = createTexture(device, memory, { ...desc, label: 'volume depth metadata' }, true);
      marchAttachments[0].view = rg.createView();
      marchAttachments[1].view = metadata.createView();
    }
    depthView = targets.depthView;
    for (let i = 0; i < fields.length; i++) {
      bindGroups[i] = device.createBindGroup({ layout: marchLayout, entries: [
        { binding: 0, resource: { buffer: uniform[i] } }, { binding: 1, resource: fields[i].density.view },
        { binding: 2, resource: sampler }, { binding: 3, resource: depthView! },
        { binding: 4, resource: ambientCube },
        { binding: 5, resource: (fields[i].detail ?? fields[i].density).view }, { binding: 6, resource: detailSampler },
      ] });
    }
    compositeGroup = device.createBindGroup({ layout: compositeLayout, entries: [
      { binding: 0, resource: { buffer: compositeUniform } }, { binding: 1, resource: marchAttachments[0].view },
      { binding: 2, resource: marchAttachments[1].view }, { binding: 3, resource: depthView! },
    ] });
  }

  return {
    fields, uploadBytes: descriptors.reduce((total, desc, i) => total + (desc.density === undefined ? 0 : fields[i].density.write(desc.density))
      + (desc.detail === undefined ? 0 : fields[i].detail!.write(desc.detail.density)), 0),
    prepare(camera) { prepareVolumes(visibility, fields, camera); return visibility.count > 0; },
    draw(encoder, targets, inSplit) {
      if (visibility.count === 0) return;
      bindTargets(targets);
      frame.fullWidth = targets.renderWidth; frame.fullHeight = targets.renderHeight;
      frame.marchWidth = Math.ceil(frame.fullWidth / divisor); frame.marchHeight = Math.ceil(frame.fullHeight / divisor);
      frame.ambient = frame.uniform[F_TIME + 3] > 0;
      frame.near = frame.uniform[F_CAMERA + 3];
      writeVolumeComposite(compositeFloats, frame);
      device.queue.writeBuffer(compositeUniform, 0, compositeFloats);
      output.view = inSplit && targets.msaaView !== null ? targets.msaaView : targets.sceneView!;
      for (let i = 0; i < visibility.count; i++) {
        const index = visibility.indices[i];
        writeVolumeParameters(volumeFloats, fields[index], frame, lighting);
        device.queue.writeBuffer(uniform[index], 0, volumeFloats);
        const march = encoder.beginRenderPass(marchDesc);
        march.setViewport(0, 0, frame.marchWidth, frame.marchHeight, 0, 1);
        march.setPipeline(marchPipeline);
        march.setBindGroup(0, bindGroups[index]);
        march.draw(3);
        march.end();
        const composite = encoder.beginRenderPass(compositeDesc);
        composite.setViewport(0, 0, frame.fullWidth, frame.fullHeight, 0, 1);
        composite.setPipeline(compositePipeline);
        composite.setBindGroup(0, compositeGroup!);
        composite.draw(3);
        composite.end();
      }
    },
  };
}
