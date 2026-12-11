import { volumeCompositeWgsl, volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { createBuffer, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import type { Camera } from '../scene/camera.ts';
import { VOLUME_GLASS_GROUP, VOLUME_FADE_GROUP, layoutEntries } from './bindings.ts';
import type { ResolvedMaterial } from './content-defaults.ts';
import { FRAME_VOLUME_FADE, FRAME_VOLUME_GLASS } from './forward-frame.ts';
import type { DrawResources } from './draw-list.ts';
import { variantWord, type FeatureTable } from './forward-variants.ts';
import { FEATURE_GLASS, FEATURE_VOLUME_FADE, materialFeatures } from './materials.ts';
import type { ClusterLights } from './cluster-lights.ts';
import { F_CAMERA, F_TIME } from './frame-uniforms.ts';
import type { Renderer, SceneOptions } from './renderer.ts';
import type { RenderTargets } from './targets.ts';
import { createGpuVolumeDensity, type GpuVolumeDensity } from './volume-density-webgpu.ts';
import { createVolumeVisibility, prepareVolumes, VolumeField, type VolumeCapabilities, type VolumeDesc } from './volume-fields.ts';
import { HISTORY_FLOATS, VolumeHistoryClock } from './volume-history.ts';
import { COMPOSITE_UNIFORM_FLOATS, VOLUME_UNIFORM_FLOATS, volumeCompositeRect, volumeMarchRect, writeVolumeComposite, writeVolumeParameters, type VolumeFrame, type VolumeLighting } from './volume-parameters.ts';

export interface GpuVolumes {
  readonly fields: readonly VolumeField<GpuVolumeDensity>[];
  uploadBytes: number;
  readonly caps: VolumeCapabilities;
  fadeGroup?: () => GPUBindGroup;
  glassGroup?: (opaque: GPUTextureView, sampler: GPUSampler) => GPUBindGroup;
  prepare(camera: Camera): boolean;
  /**
   * `taaFrames`: -1 when the frame drawing it has no temporal resolve, else its TAA history frames (ForwardPass
   * volumeHistoryFrames). Per draw, as a camera view draws through a renderer whose post chain is not the canvas's.
   */
  draw(encoder: GPUCommandEncoder, targets: RenderTargets, inSplit: boolean, taaFrames: number): void;
}

const FORMAT = 'rgba16float';
const FRAGMENT = 2;
const OVER: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };
const MAX: GPUBlendComponent = { operation: 'max', srcFactor: 'one', dstFactor: 'one' };
const EMPTY_INTERVAL = [-65504, 0, 0, 0];

export async function createGpuVolumePass(
  renderer: Renderer, memory: GpuMemory, outputFormat: GPUTextureFormat, lighting: VolumeLighting & { lights: { buffer: GPUBuffer }; clusters: ClusterLights },
  ambientCube: GPUTextureView, shadowAtlas: GPUTextureView, descriptors: readonly VolumeDesc[], glass = false, fade = false,
): Promise<GpuVolumes> {
  const { device, cache, knobs } = renderer;
  const coverageEnabled = glass || fade;
  const fields = descriptors.map((desc) => new VolumeField(desc, createGpuVolumeDensity(device, memory, desc.size),
    desc.detail === undefined ? null : createGpuVolumeDensity(device, memory, desc.detail.size)));
  const visibility = createVolumeVisibility(fields.length);
  const divisor = knobs.msaa === 1 ? 4 : 2;
  const msaa = knobs.msaa > 1;
  const shadowMaps = knobs.shadowCascades > 0;
  const fieldVariants = fields.map(field => (shadowMaps && field.receiveShadows ? 1 : 0) | (field.localLights ? 2 : 0));
  const variants = [...new Set(fieldVariants)];
  // Into part B's samples on a frame that splits, else onto the resolved colour (forward-pass.ts prepareSplit
  // overVolume): both made here, as consecutive frames may take either.
  const compositeSamples = knobs.opaqueColor === 'exact' && knobs.msaa > 1 ? [1, knobs.msaa] : [1];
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
  let marchPipelines: GPURenderPipeline[], compositePipelines: GPURenderPipeline[], temporalPipelines: GPURenderPipeline[];
  beginLoad(cache);
  try {
    const composite = shaderModule(cache, `${key}.composite`, volumeCompositeWgsl(msaa));
    const temporal = shaderModule(cache, `${key}.history`, volumeCompositeWgsl(msaa, true));
    const compositing = (kind: string, module: GPUShaderModule, layout: GPUBindGroupLayout, samples: number): Promise<GPURenderPipeline> =>
      renderPipeline(cache, `${key}.${kind}.${samples}.${outputFormat}`, {
        layout: pipelineLayout(cache, `${key}.${kind}`, [layout]),
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'blend', targets: [{
          format: outputFormat,
          blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } },
        }] },
        multisample: { count: samples },
        primitive: { topology: 'triangle-list' },
      });
    const marchTargets: GPUColorTargetState[] = [{ format: FORMAT }, { format: FORMAT }];
    if (coverageEnabled) marchTargets.push(
      { format: FORMAT, blend: { color: OVER, alpha: OVER } },
      { format: FORMAT, blend: { color: MAX, alpha: MAX } },
    );
    const marching = (variant: number, layout: GPUBindGroupLayout): Promise<GPURenderPipeline> => {
      const kind = `march.${variant}${coverageEnabled ? ".coverage" : ""}`;
      const march = shaderModule(cache, `${key}.${kind}`, volumeMarchWgsl(msaa, (variant & 1) !== 0, (variant & 2) !== 0, coverageEnabled));
      return renderPipeline(cache, `${key}.${kind}`, {
        layout: pipelineLayout(cache, `${key}.${kind}`, [layout]),
        vertex: { module: march, entryPoint: 'vertex' },
        fragment: { module: march, entryPoint: 'march', targets: marchTargets },
        primitive: { topology: 'triangle-list' },
      });
    };
    [marchPipelines, compositePipelines, temporalPipelines] = await Promise.all([
      Promise.all(variants.map((variant, i) => marching(variant, layouts[i]))),
      Promise.all(compositeSamples.map(samples => compositing('composite', composite, compositeLayout, samples))),
      Promise.all(compositeSamples.map(samples => compositing('history', temporal, historyLayout, samples))),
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
  const compositeRect = new Int32Array(4), marchRect = new Int32Array(4);
  const volumeFloats = new Float32Array(VOLUME_UNIFORM_FLOATS);
  const compositeFloats = new Float32Array(COMPOSITE_UNIFORM_FLOATS);
  const marchAttachments: GPURenderPassColorAttachment[] = [
    { view: null!, loadOp: 'clear', storeOp: 'store' },
    { view: null!, loadOp: 'clear', storeOp: 'store' },
  ];
  const coverageAttachments: GPURenderPassColorAttachment[] = coverageEnabled ? [
    { view: null!, loadOp: 'clear', storeOp: 'store' },
    { view: null!, loadOp: 'clear', storeOp: 'store', clearValue: EMPTY_INTERVAL },
  ] : [];
  marchAttachments.push(...coverageAttachments);
  const clearCoverage: GPURenderPassDescriptor = { label: 'volume coverage clear', colorAttachments: coverageAttachments };
  const marchDesc: GPURenderPassDescriptor = { label: 'volume march', colorAttachments: marchAttachments };
  const output: GPURenderPassColorAttachment = { view: null!, loadOp: 'load', storeOp: 'store' };
  const compositeDesc: GPURenderPassDescriptor = { label: 'volume composite', colorAttachments: [output] };
  const bindGroups: GPUBindGroup[] = new Array(fields.length);
  let rg: GPUTexture | null = null, metadata: GPUTexture | null = null;
  let coverageColor: GPUTexture | null = null, coverageDepth: GPUTexture | null = null;
  const coverageViews: [GPUTextureView, GPUTextureView] = [null!, null!];
  let fadeGroup: GPUBindGroup | null = null, glassGroup: GPUBindGroup | null = null, glassOpaque: GPUTextureView | null = null;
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

  /**
   * The low-resolution march and coverage targets. A frame routed for the coverage readers alone needs them before
   * any volume is in view, when the scene depth may not be readable yet (renderer.ts renderFrame makes it
   * TEXTURE_BINDING from the first frame that marches), so nothing here binds that depth.
   */
  function sizeTargets(targets: RenderTargets): void {
    const widthNeeded = Math.ceil(targets.width / divisor), heightNeeded = Math.ceil(targets.height / divisor);
    if (width === widthNeeded && height === heightNeeded) return;
    releaseHistory();
    releaseTexture(memory, rg);
    releaseTexture(memory, metadata);
    releaseTexture(memory, coverageColor);
    releaseTexture(memory, coverageDepth);
    width = widthNeeded;
    height = heightNeeded;
    const desc: GPUTextureDescriptor = {
      size: [width, height], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    };
    rg = createTexture(device, memory, { ...desc, label: 'volume scattered radiance', usage: desc.usage | GPUTextureUsage.COPY_SRC }, true);
    metadata = createTexture(device, memory, { ...desc, label: 'volume depth metadata' }, true);
    marchAttachments[0].view = rg.createView();
    marchAttachments[1].view = metadata.createView();
    if (coverageEnabled) {
      glassGroup = fadeGroup = null;
      coverageColor = createTexture(device, memory, { ...desc, label: 'volume coverage radiance' }, true);
      coverageDepth = createTexture(device, memory, { ...desc, label: 'volume coverage interval' }, true);
      coverageAttachments[0].view = coverageViews[0] = coverageColor.createView();
      coverageAttachments[1].view = coverageViews[1] = coverageDepth.createView();
    }
    // The march and composite groups name the released targets: made again with the next scene depth they bind.
    depthView = null;
  }

  /** The march and composite groups, which read the scene depth: only on frames with a volume in view. */
  function bindTargets(targets: RenderTargets): void {
    sizeTargets(targets);
    if (targets.depthView === depthView) return;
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
    fields, caps: { hdr: outputFormat === 'rgba16float' || outputFormat === 'rg11b10ufloat', receiveShadows: shadowMaps, glass, fade,
      beforeBlended: knobs.opaqueColor === 'exact' },
    uploadBytes: descriptors.reduce((total, desc, i) => total + (desc.density === undefined ? 0 : fields[i].density.write(desc.density))
      + (desc.detail === undefined ? 0 : fields[i].detail!.write(desc.detail.density)), 0),
    ...(fade ? { fadeGroup(): GPUBindGroup {
      return fadeGroup ??= device.createBindGroup({
        label: 'volume fade', layout: bindGroupLayout(cache, 'forward.volume-fade', layoutEntries(VOLUME_FADE_GROUP)),
        entries: [
          { binding: 2, resource: coverageViews[0] }, { binding: 3, resource: coverageViews[1] },
        ],
      });
    } } : {}),
    ...(glass ? { glassGroup(opaque: GPUTextureView, sampler: GPUSampler): GPUBindGroup {
      if (glassGroup === null || opaque !== glassOpaque) {
        glassOpaque = opaque;
        glassGroup = device.createBindGroup({
          label: 'volume glass', layout: bindGroupLayout(cache, 'forward.volume-glass', layoutEntries(VOLUME_GLASS_GROUP)),
          entries: [
            { binding: 0, resource: opaque }, { binding: 1, resource: sampler },
            { binding: 2, resource: coverageViews[0] }, { binding: 3, resource: coverageViews[1] },
          ],
        });
      }
      return glassGroup;
    } } : {}),
    prepare(camera) { prepareVolumes(visibility, fields, camera); return visibility.count > 0; },
    draw(encoder, targets, inSplit, taaFrames) {
      if (visibility.count === 0 && !coverageEnabled) return;
      if (visibility.count === 0) {
        // Routed for the coverage readers alone (fade or glass): their transport reads cleared coverage.
        sizeTargets(targets);
        for (const attachment of coverageAttachments) attachment.loadOp = 'clear';
        encoder.beginRenderPass(clearCoverage).end();
        return;
      }
      bindTargets(targets);
      if (coverageEnabled) {
        for (const attachment of coverageAttachments) attachment.loadOp = 'clear';
      }
      frame.fullWidth = targets.renderWidth; frame.fullHeight = targets.renderHeight;
      frame.marchWidth = Math.ceil(frame.fullWidth / divisor); frame.marchHeight = Math.ceil(frame.fullHeight / divisor);
      frame.ambient = frame.uniform[F_TIME + 3] > 0;
      frame.near = frame.uniform[F_CAMERA + 3];
      const temporal = taaFrames >= 0;
      frame.ditherSeed = temporal ? (frame.uniform[F_TIME + 2] % 64) / 64 : 0;
      if (temporal) {
        bindHistory();
        history.begin(frame, taaFrames > 0);
        historyFrom.texture = rg!;
        historySize.width = frame.marchWidth;
        historySize.height = frame.marchHeight;
      } else if (historyTextures.length > 0) {
        releaseHistory();
      }
      writeVolumeComposite(compositeFloats, frame);
      device.queue.writeBuffer(compositeUniform, 0, compositeFloats);
      const intoSamples = inSplit && targets.msaaView !== null;
      output.view = intoSamples ? targets.msaaView! : targets.sceneView!;
      const compositePipeline = compositePipelines[intoSamples ? 1 : 0], temporalPipeline = temporalPipelines[intoSamples ? 1 : 0];
      for (let i = 0; i < visibility.count; i++) {
        const index = visibility.indices[i], field = fields[index];
        const scissor = volumeCompositeRect(compositeRect, field.box, frame);
        writeVolumeParameters(volumeFloats, field, frame, lighting);
        device.queue.writeBuffer(uniform[index], 0, volumeFloats);
        const march = encoder.beginRenderPass(marchDesc);
        march.setViewport(0, 0, frame.marchWidth, frame.marchHeight, 0, 1);
        if (scissor) {
          // The attachment clear also resets skipped texels before copying temporal history.
          volumeMarchRect(marchRect, compositeRect, frame);
          march.setScissorRect(marchRect[0], marchRect[1], marchRect[2], marchRect[3]);
        }
        march.setPipeline(marchPipelines[variantIndices[index]]);
        march.setBindGroup(0, bindGroups[index]);
        march.draw(3);
        march.end();
        if (coverageEnabled && i === 0) {
          for (const attachment of coverageAttachments) attachment.loadOp = 'load';
        }
        const composite = encoder.beginRenderPass(compositeDesc);
        composite.setViewport(0, 0, frame.fullWidth, frame.fullHeight, 0, 1);
        if (scissor) {
          composite.setScissorRect(compositeRect[0], compositeRect[1], compositeRect[2], compositeRect[3]);
        }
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

/** Marks static volume readers for the split and chooses the scene's specialized pipelines. */
export function gpuVolumeMode(readers: Uint8Array, materials: readonly ResolvedMaterial[], opts: SceneOptions): number {
  const glass = readers.includes(1) && opts.volumes!.some(v => v.glass);
  let fade = opts.particles?.some(kind => kind.volumeFade) === true;
  for (let i = 0; i < materials.length; i++) {
    if (readers[i] === 0 && (materialFeatures(materials[i]) & FEATURE_VOLUME_FADE) !== 0) {
      readers[i] = 2;
      fade = true;
    }
  }
  return (glass ? FRAME_VOLUME_GLASS : 0) | (fade ? FRAME_VOLUME_FADE : 0);
}

export function volumeDrawBinding(features: FeatureTable): NonNullable<DrawResources['bindCoverage']> {
  return (encoder, variant, targets) => {
    const word = variantWord(features, variant);
    const group = word & FEATURE_VOLUME_FADE ? targets.fade : word & FEATURE_GLASS ? targets.glass ?? targets.opaque : null;
    if (group !== null) encoder.setBindGroup(3, group);
  };
}
