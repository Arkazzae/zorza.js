import { volumeCompositeWgsl, volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { createBuffer, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import type { Camera } from '../scene/camera.ts';
import type { ClusterLights } from './cluster-lights.ts';
import { F_CAMERA, F_TIME } from './frame-uniforms.ts';
import type { Renderer } from './renderer.ts';
import type { RenderTargets } from './targets.ts';
import { createGpuVolumeDensity, type GpuVolumeDensity } from './volume-density-webgpu.ts';
import { createVolumeVisibility, prepareVolumes, VolumeField, type VolumeCapabilities, type VolumeDesc } from './volume-fields.ts';
import { HISTORY_FLOATS, VolumeHistoryClock } from './volume-history.ts';
import { COMPOSITE_UNIFORM_FLOATS, VOLUME_UNIFORM_FLOATS, writeVolumeComposite, writeVolumeParameters, type VolumeFrame, type VolumeLighting } from './volume-parameters.ts';

export interface GpuVolumes {
  readonly fields: readonly VolumeField<GpuVolumeDensity>[];
  uploadBytes: number;
  readonly caps: VolumeCapabilities;
  prepare(camera: Camera): boolean;
  draw(encoder: GPUCommandEncoder, targets: RenderTargets, inSplit: boolean): void;
}

const FORMAT = 'rgba16float';
const FRAGMENT = 2;

export async function createGpuVolumePass(
  renderer: Renderer, memory: GpuMemory, outputFormat: GPUTextureFormat, lighting: VolumeLighting & { lights: { buffer: GPUBuffer }; clusters: ClusterLights },
  ambientCube: GPUTextureView, shadowAtlas: GPUTextureView, descriptors: readonly VolumeDesc[],
): Promise<GpuVolumes> {
  const { device, cache, knobs } = renderer;
  const fields = descriptors.map((desc) => new VolumeField(desc, createGpuVolumeDensity(device, memory, desc.size),
    desc.detail === undefined ? null : createGpuVolumeDensity(device, memory, desc.detail.size)));
  const visibility = createVolumeVisibility(fields.length);
  const divisor = knobs.msaa === 1 ? 4 : 2;
  const msaa = knobs.msaa > 1;
  const shadowMaps = knobs.shadowCascades > 0;
  const fieldVariants = fields.map(field => (shadowMaps && field.receiveShadows ? 1 : 0) | (field.localLights ? 2 : 0));
  const variants = [...new Set(fieldVariants)];
  const compositeSamples = knobs.opaqueColor === 'exact' ? knobs.msaa : 1;
  const depthBinding: GPUBindGroupLayoutEntry = { binding: 3, visibility: FRAGMENT, texture: { sampleType: 'depth', multisampled: msaa } };
  const marchEntries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
    { binding: 2, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    depthBinding,
    { binding: 4, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
    { binding: 5, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
    { binding: 6, visibility: FRAGMENT, sampler: { type: 'filtering' } },
  ];
  const layouts = variants.map((variant) => {
    const entries = marchEntries.slice();
    if (variant !== 0) entries.push({ binding: 7, visibility: FRAGMENT, buffer: { type: 'uniform' } });
    if (variant & 1) entries.push(
      { binding: 8, visibility: FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      { binding: 9, visibility: FRAGMENT, sampler: { type: 'comparison' } },
    );
    if (variant & 2) {
      for (let binding = 10; binding <= 12; binding++) entries.push({ binding, visibility: FRAGMENT, buffer: { type: 'read-only-storage' } });
    }
    return bindGroupLayout(cache, `volume.march.${variant}`, entries);
  });
  const variantIndices = fieldVariants.map(variant => variants.indexOf(variant));
  const compositeEntries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    { binding: 2, visibility: FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    depthBinding,
  ];
  const compositeLayout = bindGroupLayout(cache, 'volume.composite', compositeEntries);
  const historyLayout = bindGroupLayout(cache, 'volume.composite.history', [
    ...compositeEntries,
    { binding: 4, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 5, visibility: FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 6, visibility: FRAGMENT, sampler: { type: 'filtering' } },
  ]);
  const key = `volume.${knobs.msaa}`;
  let marchPipelines: GPURenderPipeline[], compositePipeline: GPURenderPipeline, temporalPipeline: GPURenderPipeline;
  beginLoad(cache);
  try {
    const composite = shaderModule(cache, `${key}.composite`, volumeCompositeWgsl(msaa));
    const temporal = shaderModule(cache, `${key}.history`, volumeCompositeWgsl(msaa, true));
    const compositing = (kind: string, module: GPUShaderModule, layout: GPUBindGroupLayout): Promise<GPURenderPipeline> =>
      renderPipeline(cache, `${key}.${kind}.${compositeSamples}.${outputFormat}`, {
        layout: pipelineLayout(cache, `${key}.${kind}`, [layout]),
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'blend', targets: [{
          format: outputFormat,
          blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } },
        }] },
        multisample: { count: compositeSamples },
        primitive: { topology: 'triangle-list' },
      });
    const marching = (variant: number, layout: GPUBindGroupLayout): Promise<GPURenderPipeline> => {
      const kind = `march.${variant}`;
      const march = shaderModule(cache, `${key}.${kind}`, volumeMarchWgsl(msaa, (variant & 1) !== 0, (variant & 2) !== 0));
      return renderPipeline(cache, `${key}.${kind}`, {
        layout: pipelineLayout(cache, `${key}.${kind}`, [layout]),
        vertex: { module: march, entryPoint: 'vertex' },
        fragment: { module: march, entryPoint: 'march', targets: [{ format: FORMAT }, { format: FORMAT }] },
        primitive: { topology: 'triangle-list' },
      });
    };
    [marchPipelines, compositePipeline, temporalPipeline] = await Promise.all([
      Promise.all(variants.map((variant, i) => marching(variant, layouts[i]))),
      compositing('composite', composite, compositeLayout),
      compositing('history', temporal, historyLayout),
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
    uniform: renderer.frame.f32, fullWidth: 0, fullHeight: 0, marchWidth: 0, marchHeight: 0, ambient: false, ditherSeed: 0,
    steps: knobs.msaa === 1 ? 20 : knobs.dofSamples === 64 ? 64 : 40,
    lightSteps: knobs.msaa === 1 ? 2 : 4, near: 0,
  };
  const history = new VolumeHistoryClock(fields.length);
  const historyTextures: GPUTexture[] = [];
  const historyUniforms: GPUBuffer[] = [];
  const historyGroups: GPUBindGroup[] = [];
  let historyDepth: GPUTextureView | null = null;
  const historyFrom: GPUTexelCopyTextureInfo = { texture: null! };
  const historyTo: GPUTexelCopyTextureInfo = { texture: null! };
  const historySize = { width: 0, height: 0 };

  function releaseHistory(): void {
    for (const texture of historyTextures) releaseTexture(memory, texture);
    historyTextures.length = 0;
    historyGroups.length = 0;
    historyDepth = null;
    historyFrom.texture = historyTo.texture = null!;
    history.clear();
  }

  function bindTargets(targets: RenderTargets): void {
    const widthNeeded = Math.ceil(targets.width / divisor), heightNeeded = Math.ceil(targets.height / divisor);
    if (targets.depthView === depthView && width === widthNeeded && height === heightNeeded) return;
    if (width !== widthNeeded || height !== heightNeeded) {
      releaseHistory();
      releaseTexture(memory, rg);
      releaseTexture(memory, metadata);
      width = widthNeeded;
      height = heightNeeded;
      const desc: GPUTextureDescriptor = {
        size: [width, height], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      };
      rg = createTexture(device, memory, { ...desc, label: 'volume scattered radiance', usage: desc.usage | GPUTextureUsage.COPY_SRC }, true);
      metadata = createTexture(device, memory, { ...desc, label: 'volume depth metadata' }, true);
      marchAttachments[0].view = rg.createView();
      marchAttachments[1].view = metadata.createView();
    }
    depthView = targets.depthView;
    for (let i = 0; i < fields.length; i++) {
      const variant = fieldVariants[i];
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: uniform[i] } }, { binding: 1, resource: fields[i].density.view },
        { binding: 2, resource: sampler }, { binding: 3, resource: depthView! },
        { binding: 4, resource: ambientCube },
        { binding: 5, resource: (fields[i].detail ?? fields[i].density).view }, { binding: 6, resource: detailSampler },
      ];
      if (variant !== 0) entries.push({ binding: 7, resource: { buffer: renderer.frame.buffer } });
      if (variant & 1) entries.push(
        { binding: 8, resource: shadowAtlas }, { binding: 9, resource: renderer.res.shadowSampler },
      );
      if (variant & 2) entries.push(
        { binding: 10, resource: { buffer: lighting.lights.buffer } },
        { binding: 11, resource: { buffer: lighting.clusters.gridBuffer } },
        { binding: 12, resource: { buffer: lighting.clusters.listBuffer } },
      );
      bindGroups[i] = device.createBindGroup({ layout: layouts[variantIndices[i]], entries });
    }
    compositeGroup = device.createBindGroup({ layout: compositeLayout, entries: [
      { binding: 0, resource: { buffer: compositeUniform } }, { binding: 1, resource: marchAttachments[0].view },
      { binding: 2, resource: marchAttachments[1].view }, { binding: 3, resource: depthView! },
    ] });
  }

  function bindHistory(): void {
    if (historyDepth === depthView) return;
    historyDepth = depthView;
    history.clear();
    for (let i = 0; i < fields.length; i++) {
      historyUniforms[i] ??= createBuffer(device, memory, 'volume history projection', HISTORY_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      historyTextures[i] ??= createTexture(device, memory, {
        label: 'volume history', format: FORMAT, size: [width, height],
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }, true);
      historyGroups[i] = device.createBindGroup({ layout: historyLayout, entries: [
        { binding: 0, resource: { buffer: compositeUniform } }, { binding: 1, resource: marchAttachments[0].view },
        { binding: 2, resource: marchAttachments[1].view }, { binding: 3, resource: depthView! },
        { binding: 4, resource: { buffer: historyUniforms[i] } }, { binding: 5, resource: historyTextures[i].createView() },
        { binding: 6, resource: sampler },
      ] });
    }
  }

  return {
    fields, caps: { hdr: outputFormat === 'rgba16float' || outputFormat === 'rg11b10ufloat', receiveShadows: shadowMaps,
      beforeBlended: knobs.opaqueColor === 'exact' },
    uploadBytes: descriptors.reduce((total, desc, i) => total + (desc.density === undefined ? 0 : fields[i].density.write(desc.density))
      + (desc.detail === undefined ? 0 : fields[i].detail!.write(desc.detail.density)), 0),
    prepare(camera) { prepareVolumes(visibility, fields, camera); return visibility.count > 0; },
    draw(encoder, targets, inSplit) {
      if (visibility.count === 0) return;
      bindTargets(targets);
      frame.fullWidth = targets.renderWidth; frame.fullHeight = targets.renderHeight;
      frame.marchWidth = Math.ceil(frame.fullWidth / divisor); frame.marchHeight = Math.ceil(frame.fullHeight / divisor);
      frame.ambient = frame.uniform[F_TIME + 3] > 0;
      frame.near = frame.uniform[F_CAMERA + 3];
      const temporal = renderer.post.taaOn;
      frame.ditherSeed = temporal ? (frame.uniform[F_TIME + 2] % 64) / 64 : 0;
      if (temporal) {
        bindHistory();
        history.begin(frame, renderer.stats.taa.historyFrames > 0);
        historyFrom.texture = rg!;
        historySize.width = frame.marchWidth;
        historySize.height = frame.marchHeight;
      } else if (historyTextures.length > 0) {
        releaseHistory();
      }
      writeVolumeComposite(compositeFloats, frame);
      device.queue.writeBuffer(compositeUniform, 0, compositeFloats);
      output.view = inSplit && targets.msaaView !== null ? targets.msaaView : targets.sceneView!;
      for (let i = 0; i < visibility.count; i++) {
        const index = visibility.indices[i];
        writeVolumeParameters(volumeFloats, fields[index], frame, lighting);
        device.queue.writeBuffer(uniform[index], 0, volumeFloats);
        const march = encoder.beginRenderPass(marchDesc);
        march.setViewport(0, 0, frame.marchWidth, frame.marchHeight, 0, 1);
        march.setPipeline(marchPipelines[variantIndices[index]]);
        march.setBindGroup(0, bindGroups[index]);
        march.draw(3);
        march.end();
        const composite = encoder.beginRenderPass(compositeDesc);
        composite.setViewport(0, 0, frame.fullWidth, frame.fullHeight, 0, 1);
        if (temporal) {
          history.mark(index);
          device.queue.writeBuffer(historyUniforms[index], 0, history.data as Float32Array<ArrayBuffer>);
          composite.setPipeline(temporalPipeline);
          composite.setBindGroup(0, historyGroups[index]);
        } else {
          composite.setPipeline(compositePipeline);
          composite.setBindGroup(0, compositeGroup!);
        }
        composite.draw(3);
        composite.end();
        if (temporal) {
          historyTo.texture = historyTextures[index];
          encoder.copyTextureToTexture(historyFrom, historyTo, historySize);
        }
      }
    },
  };
}
