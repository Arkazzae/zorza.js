import { volumeCompositeWgsl, volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { checkOpen, COUNT_NONE, createMemory, record, release, releaseScope, releaseTexture, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { VOLUME_GLASS_GROUP, VOLUME_FADE_GROUP, layoutEntries } from './bindings.ts';
import type { ResolvedMaterial } from './content-defaults.ts';
import { FRAME_VOLUME_FADE, FRAME_VOLUME_GLASS } from './forward-frame.ts';
import type { DrawResources } from './draw-list.ts';
import { variantWord, type FeatureTable } from './forward-variants.ts';
import { FEATURE_GLASS, FEATURE_VOLUME_FADE, materialFeatures } from './materials.ts';
import type { ClusterLights } from './cluster-lights.ts';
import type { VolumeHookScene } from './volume-hook.ts';
import { F_CAMERA, F_TIME } from './material-layout.ts';
import type { Renderer, RenderScene, SceneOptions } from './renderer.ts';
import type { RenderTargets } from './targets.ts';
import { createGpuVolumeDensity, type GpuVolumeDensity } from './volume-density-webgpu.ts';
import { checkLightRadii, writeLightRadii } from './volume-radius.ts';
import { createVolumeVisibility, prepareVolumes, VolumeField, type VolumeCapabilities, type VolumeDesc } from './volume-fields.ts';
import { HISTORY_FLOATS, VolumeHistoryClock } from './volume-history.ts';
import { COMPOSITE_UNIFORM_FLOATS, VOLUME_UNIFORM_FLOATS, volumeCompositeRect, volumeMarchRect, writeVolumeComposite, writeVolumeParameters, type VolumeFrame, type VolumeLighting } from './volume-parameters.ts';

export interface GpuVolumes {
  readonly fields: readonly VolumeField<GpuVolumeDensity>[];
  uploadBytes: number;
  readonly caps: VolumeCapabilities;
  fadeGroup?: () => GPUBindGroup;
  glassGroup?: (opaque: GPUTextureView, sampler: GPUSampler) => GPUBindGroup;
  /** Set around a camera view's draw that leaves the volumes out (CameraView.volumes). */
  hidden: boolean;
  prepare(camera: Camera): boolean;
  /** Frees what the pass made, but not its density grids: a pass with the same fields has replaced it. */
  release(): void;
  /**
   * `taaFrames`: -1 when the frame drawing it has no temporal resolve, else its TAA history frames (ForwardPass
   * volumeHistoryFrames). Per draw, as a camera view draws through a renderer whose post chain is not the canvas's.
   * `scope`: where the targets of a camera view's draws are made (ForwardPass volumeMemory), null for the canvas's.
   */
  draw(encoder: GPUCommandEncoder, targets: RenderTargets, inSplit: boolean, taaFrames: number, scope: GpuMemory | null): void;
}

/**
 * What the pass keeps for one RenderTargets (the canvas's, or a camera view's): its low-resolution targets, its bind
 * groups and its temporal history. Views drawn one after another in a frame each keep theirs, so no frame makes them
 * again. A view's are made in its list's memory scope and go with the list (releaseRenderViews).
 */
interface TargetSlot {
  readonly targets: RenderTargets;
  readonly memory: GpuMemory;
  width: number;
  height: number;
  rg: GPUTexture | null;
  metadata: GPUTexture | null;
  coverageColor: GPUTexture | null;
  coverageDepth: GPUTexture | null;
  /** Scattered radiance, depth metadata, coverage radiance, coverage interval. */
  readonly views: GPUTextureView[];
  depthView: GPUTextureView | null;
  readonly bindGroups: GPUBindGroup[];
  compositeGroup: GPUBindGroup | null;
  fadeGroup: GPUBindGroup | null;
  glassGroup: GPUBindGroup | null;
  glassOpaque: GPUTextureView | null;
  readonly history: VolumeHistoryClock;
  readonly historyTextures: GPUTexture[];
  readonly historyGroups: GPUBindGroup[];
  historyDepth: GPUTextureView | null;
}

const FORMAT = 'rgba16float';
const FRAGMENT = 2;
const OVER: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };
const MAX: GPUBlendComponent = { operation: 'max', srcFactor: 'one', dstFactor: 'one' };
const EMPTY_INTERVAL = [-65504, 0, 0, 0];

export async function createGpuVolumePass(
  renderer: Renderer, memory: GpuMemory, outputFormat: GPUTextureFormat, lighting: VolumeLighting & VolumeHookScene<GPUTexture> & { lights: { buffer: GPUBuffer }; clusters: ClusterLights },
  ambientCube: GPUTextureView, shadowAtlas: GPUTextureView, descriptors: readonly (VolumeDesc | VolumeField<GpuVolumeDensity>)[],
  glass = false, fade = false, store = memory,
): Promise<GpuVolumes> {
  const { device, cache, knobs } = renderer;
  const coverageEnabled = glass || fade;
  const fields = descriptors.map((desc, i) => desc instanceof VolumeField ? desc : new VolumeField(desc, createGpuVolumeDensity(device, store, desc.size),
    desc.detail === undefined ? null : createGpuVolumeDensity(device, store, desc.detail.size), i));
  const visibility = createVolumeVisibility(fields.length);
  const divisor = knobs.msaa === 1 ? 4 : 2;
  const msaa = knobs.msaa > 1;
  const shadowMaps = knobs.shadowCascades > 0;
  const localShadowMaps = knobs.shadowMapSize > 0 && (lighting.lights.casters ?? knobs.shadowCasters) > 0;
  const sized = checkLightRadii(lighting.lights);
  const fieldVariants = fields.map(field => field.marchVariant(shadowMaps, localShadowMaps, sized));
  const variants = [...new Set(fieldVariants)];
  // Volumes whose medium is a function (zorzajs/volume-hooks): each adds its group 1 to its march.
  const media = fields.map(field => field.hook?.gpu(cache, lighting));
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
    if (variant & 15) entries.push({ binding: 7, visibility: FRAGMENT, buffer: { type: 'uniform' } });
    if (variant & 9) entries.push(
      { binding: 8, visibility: FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      { binding: 9, visibility: FRAGMENT, sampler: { type: 'comparison' } },
    );
    if (variant & 2) {
      for (let binding = 10; binding <= 12; binding++) entries.push({ binding, visibility: FRAGMENT, buffer: { type: 'read-only-storage' } });
      if (variant & 64) entries.push({ binding: 13, visibility: FRAGMENT, buffer: { type: 'read-only-storage' } });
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
      const medium = media[fieldVariants.indexOf(variant)];
      const code = (lighting.lights.decay ?? String)(volumeMarchWgsl(msaa, (variant & 1) !== 0, (variant & 2) !== 0, coverageEnabled, (variant & 4) !== 0, (variant & 8) !== 0, (variant & 16) !== 0, (variant & 32) !== 0, (variant & 64) !== 0));
      // The name holds the text's length: a scene with a lamp of another decay draws with a march of its own.
      const kind = `march.${variant}.${code.length}${coverageEnabled ? ".coverage" : ""}`;
      const march = shaderModule(cache, `${key}.${kind}`, medium?.wgsl(code) ?? code);
      return renderPipeline(cache, `${key}.${kind}`, {
        layout: pipelineLayout(cache, `${key}.${kind}`, medium ? [layout, medium.layout] : [layout]),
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
  checkOpen(memory, 'volumes');
  // The pass's own buffers and targets: released when another replaces it, or with the scene.
  const own = createMemory(memory);
  const holder = record(memory, { label: 'volume pass', destroy: () => releaseScope(own) } as OwnedGpuObject, COUNT_NONE, 0);

  const sampler = device.createSampler({ label: 'volume density', magFilter: 'linear', minFilter: 'linear' });
  const detailSampler = device.createSampler({
    label: 'volume detail', magFilter: 'linear', minFilter: 'linear',
    addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat',
  });
  const uniform = fields.map(() => createBuffer(device, own, 'volume box', VOLUME_UNIFORM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST));
  const compositeUniform = createBuffer(device, own, 'volume composite', COMPOSITE_UNIFORM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  // The squared light radii, written again only when one changes.
  const radii = sized ? new Float32Array(lighting.lights.capacity) : null;
  const radiusBuffer = sized ? createBuffer(device, own, 'volume light radius', radii!.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) : null;
  const compositeRect = new Int32Array(4), marchRect = new Int32Array(4);
  const volumeFloats = new Float32Array(VOLUME_UNIFORM_FLOATS);
  const bindMedium = media.map(medium => medium?.bind(own));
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
  const frame: VolumeFrame = {
    uniform: renderer.frame.f32, fullWidth: 0, fullHeight: 0, marchWidth: 0, marchHeight: 0, ambient: false, ditherSeed: 0,
    steps: knobs.msaa === 1 ? 20 : knobs.dofSamples === 64 ? 64 : 40,
    lightSteps: knobs.msaa === 1 ? 2 : 4, near: 0, sampleRise: msaa ? 0.375 : undefined,
  };
  const historyUniforms: GPUBuffer[] = [];
  const historyFrom: GPUTexelCopyTextureInfo = { texture: null! };
  const historyTo: GPUTexelCopyTextureInfo = { texture: null! };
  const historySize = { width: 0, height: 0 };
  const slots: TargetSlot[] = [];
  // The slot of the last draw: the coverage readers of its frame (fadeGroup, glassGroup) bind its coverage.
  let slot: TargetSlot = null!;

  /** The slot of `targets`, made by the first frame that draws into them; also forgets the slots of released lists. */
  function slotFor(targets: RenderTargets, scope: GpuMemory | null): TargetSlot {
    for (let i = 0; i < slots.length; i++) if (slots[i].targets === targets) return slots[i];
    for (let i = slots.length - 1; i >= 0; i--) if (slots[i].memory.released) slots.splice(i, 1);
    const made: TargetSlot = {
      targets, memory: scope ?? own, width: 0, height: 0, rg: null, metadata: null, coverageColor: null, coverageDepth: null,
      views: [null!, null!, null!, null!], depthView: null, bindGroups: new Array(fields.length), compositeGroup: null,
      fadeGroup: null, glassGroup: null, glassOpaque: null,
      history: new VolumeHistoryClock(fields.length), historyTextures: [], historyGroups: [], historyDepth: null,
    };
    slots.push(made);
    return made;
  }

  function releaseHistory(s: TargetSlot): void {
    for (const texture of s.historyTextures) releaseTexture(s.memory, texture);
    s.historyTextures.length = 0;
    s.historyGroups.length = 0;
    s.historyDepth = null;
    s.history.clear();
  }

  function releaseTargets(s: TargetSlot): void {
    releaseHistory(s);
    releaseTexture(s.memory, s.rg);
    releaseTexture(s.memory, s.metadata);
    releaseTexture(s.memory, s.coverageColor);
    releaseTexture(s.memory, s.coverageDepth);
  }

  /**
   * The low-resolution march and coverage targets. A frame routed for the coverage readers alone needs them before
   * any volume is in view, when the scene depth may not be readable yet (renderer.ts renderFrame makes it
   * TEXTURE_BINDING from the first frame that marches), so nothing here binds that depth.
   */
  function sizeTargets(s: TargetSlot): void {
    const widthNeeded = Math.ceil(s.targets.width / divisor), heightNeeded = Math.ceil(s.targets.height / divisor);
    if (s.width === widthNeeded && s.height === heightNeeded) return;
    releaseTargets(s);
    s.width = widthNeeded;
    s.height = heightNeeded;
    const desc: GPUTextureDescriptor = {
      size: [s.width, s.height], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    };
    s.rg = createTexture(device, s.memory, { ...desc, label: 'volume scattered radiance', usage: desc.usage | GPUTextureUsage.COPY_SRC }, true);
    s.metadata = createTexture(device, s.memory, { ...desc, label: 'volume depth metadata' }, true);
    s.views[0] = s.rg.createView();
    s.views[1] = s.metadata.createView();
    if (coverageEnabled) {
      s.glassGroup = s.fadeGroup = null;
      s.coverageColor = createTexture(device, s.memory, { ...desc, label: 'volume coverage radiance' }, true);
      s.coverageDepth = createTexture(device, s.memory, { ...desc, label: 'volume coverage interval' }, true);
      s.views[2] = s.coverageColor.createView();
      s.views[3] = s.coverageDepth.createView();
    }
    // The march and composite groups name the released targets: made again with the next scene depth they bind.
    s.depthView = null;
  }

  /** Points the shared pass descriptors at slot `s`'s targets. */
  function attach(s: TargetSlot): void {
    marchAttachments[0].view = s.views[0];
    marchAttachments[1].view = s.views[1];
    if (coverageEnabled) {
      coverageAttachments[0].view = s.views[2];
      coverageAttachments[1].view = s.views[3];
    }
  }

  /** The march and composite groups, which read the scene depth: only on frames with a volume in view. */
  function bindTargets(s: TargetSlot): void {
    sizeTargets(s);
    if (s.targets.depthView === s.depthView) return;
    const depthView = s.depthView = s.targets.depthView;
    const bindGroups = s.bindGroups;
    for (let i = 0; i < fields.length; i++) {
      const variant = fieldVariants[i];
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: uniform[i] } }, { binding: 1, resource: fields[i].density.view },
        { binding: 2, resource: sampler }, { binding: 3, resource: depthView! },
        { binding: 4, resource: ambientCube },
        { binding: 5, resource: (fields[i].detail ?? fields[i].density).view }, { binding: 6, resource: detailSampler },
      ];
      if (variant & 15) entries.push({ binding: 7, resource: { buffer: renderer.frame.buffer } });
      if (variant & 9) entries.push(
        { binding: 8, resource: shadowAtlas }, { binding: 9, resource: renderer.res.shadowSampler },
      );
      if (variant & 2) entries.push(
        { binding: 10, resource: { buffer: lighting.lights.buffer } },
        { binding: 11, resource: { buffer: lighting.clusters.gridBuffer } },
        { binding: 12, resource: { buffer: lighting.clusters.listBuffer } },
      );
      if (variant & 64) entries.push({ binding: 13, resource: { buffer: radiusBuffer! } });
      bindGroups[i] = device.createBindGroup({ layout: layouts[variantIndices[i]], entries });
    }
    s.compositeGroup = device.createBindGroup({ layout: compositeLayout, entries: [
      { binding: 0, resource: { buffer: compositeUniform } }, { binding: 1, resource: s.views[0] },
      { binding: 2, resource: s.views[1] }, { binding: 3, resource: depthView! },
    ] });
  }

  function bindHistory(s: TargetSlot): void {
    if (s.historyDepth === s.depthView) return;
    s.historyDepth = s.depthView;
    s.history.clear();
    for (let i = 0; i < fields.length; i++) {
      historyUniforms[i] ??= createBuffer(device, own, 'volume history projection', HISTORY_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      s.historyTextures[i] ??= createTexture(device, s.memory, {
        label: 'volume history', format: FORMAT, size: [s.width, s.height],
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }, true);
      s.historyGroups[i] = device.createBindGroup({ layout: historyLayout, entries: [
        { binding: 0, resource: { buffer: compositeUniform } }, { binding: 1, resource: s.views[0] },
        { binding: 2, resource: s.views[1] }, { binding: 3, resource: s.depthView! },
        { binding: 4, resource: { buffer: historyUniforms[i] } }, { binding: 5, resource: s.historyTextures[i].createView() },
        { binding: 6, resource: sampler },
      ] });
    }
  }

  return {
    fields, caps: { hdr: outputFormat === 'rgba16float' || outputFormat === 'rg11b10ufloat', receiveShadows: shadowMaps, localLightShadows: localShadowMaps, glass, fade,
      beforeBlended: knobs.opaqueColor === 'exact' },
    release() {
      for (const s of slots) if (!s.memory.released) releaseTargets(s);
      release(memory, holder);
    },
    uploadBytes: descriptors.reduce((total, desc, i) => total + (desc instanceof VolumeField || desc.density === undefined ? 0 : fields[i].density.write(desc.density))
      + (desc instanceof VolumeField || desc.detail === undefined ? 0 : fields[i].detail!.write(desc.detail.density)), 0),
    ...(fade ? { fadeGroup(): GPUBindGroup {
      return slot.fadeGroup ??= device.createBindGroup({
        label: 'volume fade', layout: bindGroupLayout(cache, 'forward.volume-fade', layoutEntries(VOLUME_FADE_GROUP)),
        entries: [
          { binding: 2, resource: slot.views[2] }, { binding: 3, resource: slot.views[3] },
        ],
      });
    } } : {}),
    ...(glass ? { glassGroup(opaque: GPUTextureView, sampler: GPUSampler): GPUBindGroup {
      if (slot.glassGroup === null || opaque !== slot.glassOpaque) {
        slot.glassOpaque = opaque;
        slot.glassGroup = device.createBindGroup({
          label: 'volume glass', layout: bindGroupLayout(cache, 'forward.volume-glass', layoutEntries(VOLUME_GLASS_GROUP)),
          entries: [
            { binding: 0, resource: opaque }, { binding: 1, resource: sampler },
            { binding: 2, resource: slot.views[2] }, { binding: 3, resource: slot.views[3] },
          ],
        });
      }
      return slot.glassGroup;
    } } : {}),
    hidden: false,
    prepare(this: GpuVolumes, camera: Camera) {
      // A view that leaves the volumes out sees none: the coverage readers then read it cleared, as with none in view.
      if (this.hidden) visibility.count = 0;
      else prepareVolumes(visibility, fields, camera);
      return visibility.count > 0;
    },
    draw(encoder, targets, inSplit, taaFrames, scope) {
      if (visibility.count === 0 && !coverageEnabled) return;
      const s = slot = slotFor(targets, scope);
      if (visibility.count === 0) {
        // Routed for the coverage readers alone (fade or glass): their transport reads cleared coverage.
        sizeTargets(s);
        attach(s);
        for (const attachment of coverageAttachments) attachment.loadOp = 'clear';
        encoder.beginRenderPass(clearCoverage).end();
        return;
      }
      bindTargets(s);
      attach(s);
      if (coverageEnabled) {
        for (const attachment of coverageAttachments) attachment.loadOp = 'clear';
      }
      frame.fullWidth = targets.renderWidth; frame.fullHeight = targets.renderHeight;
      frame.marchWidth = Math.ceil(frame.fullWidth / divisor); frame.marchHeight = Math.ceil(frame.fullHeight / divisor);
      frame.ambient = frame.uniform[F_TIME + 3] > 0;
      frame.near = frame.uniform[F_CAMERA + 3];
      const temporal = taaFrames >= 0;
      frame.ditherSeed = temporal ? (frame.uniform[F_TIME + 2] % 64) / 64 : 0;
      const history = s.history;
      if (temporal) {
        bindHistory(s);
        history.begin(frame, taaFrames > 0);
        historyFrom.texture = s.rg!;
        historySize.width = frame.marchWidth;
        historySize.height = frame.marchHeight;
      } else if (s.historyTextures.length > 0) {
        releaseHistory(s);
      }
      if (radii !== null && writeLightRadii(lighting.lights, radii)) device.queue.writeBuffer(radiusBuffer!, 0, radii);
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
        march.setBindGroup(0, s.bindGroups[index]);
        bindMedium[index]?.(march, frame.uniform, field);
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
          composite.setBindGroup(0, s.historyGroups[index]);
        } else {
          composite.setPipeline(compositePipeline);
          composite.setBindGroup(0, s.compositeGroup!);
        }
        composite.draw(3);
        composite.end();
        if (temporal) {
          historyTo.texture = s.historyTextures[index];
          encoder.copyTextureToTexture(historyFrom, historyTo, historySize);
        }
      }
    },
  };
}

/** A scene's pass over `boxes`: at load, and again when zorzajs/volumes adds one, with `store` for the new grids. */
export function createGpuVolumes(
  r: Renderer, scene: RenderScene, boxes: readonly (VolumeDesc | VolumeField<GpuVolumeDensity>)[], store?: GpuMemory,
): Promise<GpuVolumes> {
  return createGpuVolumePass(r, scene.mem, scene.colorFormat, scene, scene.ambientCube.view, scene.shadows.atlasView, boxes,
    (scene.frameSet & FRAME_VOLUME_GLASS) !== 0, (scene.frameSet & FRAME_VOLUME_FADE) !== 0, store);
}

/** Marks static volume readers for the split and chooses the scene's specialized pipelines. */
export function gpuVolumeMode(readers: Uint8Array, materials: readonly ResolvedMaterial[], opts: SceneOptions): number {
  const glass = readers.includes(1) && (opts.reserveVolumes === true || opts.volumes?.some(v => v.glass) === true);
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
