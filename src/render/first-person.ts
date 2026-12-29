// The first-person layer on WebGPU (zorzajs/first-person; the shared half is first-person-core.ts). The layer takes
// the place of the main pass's call: it takes its instances out of the world's draw list, runs the main pass, and draws
// them in one more pass over its result, with the scene's own forward pipelines. A second frame block holds the layer's
// projection, a narrow depth range keeps the world behind it, and a group 0 of its own binds that block with a light
// grid of one cell. Nothing is compiled for colour. Then their depth is rewritten to what the world's projection gives
// (shaders/first-person-depth.wgsl.ts), and temporal antialiasing draws their velocity in a pass of its own, clipped at
// the layer's near plane.

import { firstPersonDepthWgsl } from '../../shaders/first-person-depth.wgsl.ts';
import velocityDrawWgsl from '../../shaders/taa-velocity-draw.wgsl.ts';
import { editText } from '../../shaders/edit-text.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, beginLoad, endLoad } from '../gpu/pipeline-cache.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { type GpuMemory, COUNT_NONE, record, release } from '../gpu/resources.ts';
import { checkSceneOpen } from './backend.ts';
import type { PipelineTable } from './pipeline-table.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { DrawResources } from './draw-list.ts';
import { variantHook } from './forward-variants.ts';
import { STORE_ORDER } from './dynamic-draws.ts';
import { LAYER_FROM, LayerCore, LayerList, layerViewProjection } from './first-person-core.ts';
import { executeForwardPass, prepareSplit, type ForwardPass } from './forward-pass.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import { LIGHT_FLOATS } from './lights.ts';
import { F_CAMERA, F_CLUSTER_DIMS, F_COUNTS, F_PROJ, F_SHADOW_ATLAS, F_TIME, FRAME_FLOATS, FrameStruct } from './material-layout.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { loadTaa } from './renderer.ts';
import type { RenderTargets } from './targets.ts';
import type { WebGpuLayerShadows } from './first-person-shadows.ts';
import { createTaaMovers, drawMovers, makeMover, moversForScene, type TaaFrame, type TaaMovers } from './taa-frame.ts';
import { VV_CURRENT, VV_HOOK, VV_JITTERED, VV_PREVIOUS } from './taa-math.ts';

/** The movers' vertices are drawn whether or not the instance moved: the eye's motion alone moves the layer's pixels. */
const ALWAYS_MOVING: readonly (readonly [string, string, number])[] = [
  ['o.clip = select(vec4f(2.0, 2.0, 0.5, 1.0), velView.jittered * world, moving || none);', 'o.clip = velView.jittered * world;', 1],
];

/** What the depth lift needs for one depth target. */
interface Lift {
  /** A texture in between, as large as the depth: a pass's attachments share one size. */
  readonly scratch: GPUTexture;
  readonly view: GPUTextureView;
  readonly liftGroup: GPUBindGroup;
  readonly storeGroup: GPUBindGroup;
  /** The depth this was made beside: targets made anew have another. */
  readonly depth: GPUTextureView;
  /** Where the targets live, a view list's memory or the scene's: the scratch goes with them. */
  readonly mem: GpuMemory;
}

/** shaders/decals.wgsl.ts DECAL_DATA_BINDING, not imported: the decals' text is not the layer's to load. */
const DECAL_DATA = 12;

/** Every layer of one scene: a view draws one of them in its own submission, so they share these objects. */
export class WebGpuLayer {
  readonly layers = new LayerList();
  /** The layer of the view being drawn, or of the last one that drew any. */
  core!: LayerCore;
  private readonly r: Renderer;
  private readonly scene: RenderScene;
  private readonly frameBuffer: GPUBuffer;
  private readonly cellBuffer: GPUBuffer;
  private readonly lightBuffer: GPUBuffer;
  private readonly resources: DrawResources;
  private frameGroup!: GPUBindGroup;
  private frameGroupEntries!: GPUBindGroupEntry[];
  /** The scene's group 0 that frameGroup was made beside: an extension that arrives later swaps it. */
  private madeFor: GPUBindGroup | null = null;
  /** In place of the decals' data (zorzajs/decals): no decals, since a weapon takes none of the walls' marks. */
  private readonly noDecals: GPUBuffer;
  private readonly liftPipeline: GPURenderPipeline;
  private readonly storePipeline: GPURenderPipeline;
  private readonly depthLayout: GPUBindGroupLayout;
  private readonly depthParams: GPUBuffer;
  private readonly depthValues = new Float32Array(4);
  /** One for each set of targets that had a lift, so never more than there are targets. */
  private readonly lifts = new Map<RenderTargets, Lift>();
  private readonly liftDesc: GPURenderPassDescriptor;
  private readonly storeDesc: GPURenderPassDescriptor;
  /** By the cache of the temporal frame they draw for: the upscaler's writes another velocity format. */
  private readonly movers = new Map<TaaFrame['cache'], TaaMovers>();
  /** The velocity pass of each temporal frame, its depth as large as that frame. */
  private readonly passes = new Map<TaaFrame, { depth: GPUTexture; mem: GpuMemory; color: GPUTextureView; desc: GPURenderPassDescriptor }>();
  /** Movers being made, so that a layer and a temporal frame that load together make one set. */
  private readonly preparing = new Map<TaaFrame['cache'], Promise<void>>();
  private released = false;
  private readonly drawColor: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' };
  private readonly drawDepth: GPURenderPassDepthStencilAttachment = { view: undefined as unknown as GPUTextureView, depthLoadOp: 'load', depthStoreOp: 'store' };
  private readonly drawDesc: GPURenderPassDescriptor = { label: 'first person', colorAttachments: [this.drawColor], depthStencilAttachment: this.drawDepth };

  private constructor(r: Renderer, scene: RenderScene, lift: GPURenderPipeline, store: GPURenderPipeline, depthLayout: GPUBindGroupLayout) {
    this.r = r;
    this.scene = scene;
    this.liftPipeline = lift;
    this.storePipeline = store;
    this.depthLayout = depthLayout;
    const device = r.device, mem = scene.mem, lights = scene.lights.f32.length / LIGHT_FLOATS;
    this.frameBuffer = createBuffer(device, mem, 'first person frame', FRAME_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.cellBuffer = createBuffer(device, mem, 'first person light cell', 8, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    this.lightBuffer = createBuffer(device, mem, 'first person lights', lights * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    this.depthParams = createBuffer(device, mem, 'first person depth', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.noDecals = createBuffer(device, mem, 'first person no decals', 16, GPUBufferUsage.STORAGE);
    this.resources = { ...scene.dynamicResources };
    this.rebind();
    const depth = (): GPURenderPassDepthStencilAttachment => ({ view: undefined as unknown as GPUTextureView, depthLoadOp: 'load', depthStoreOp: 'store' });
    this.liftDesc = { label: 'first person depth lift', colorAttachments: [], depthStencilAttachment: { ...depth(), depthLoadOp: 'clear', depthClearValue: 0 } };
    this.storeDesc = { label: 'first person depth store', colorAttachments: [], depthStencilAttachment: depth() };
  }

  /** The layer's group 0: the scene's as it is now, with the layer's frame block and lights. */
  private rebind(): void {
    const scene = this.scene, extended = scene.frameExtended;
    this.madeFor = scene.dynamicResources.frameBindGroup;
    const own = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
    this.frameGroupEntries = (extended?.entries ?? scene.frameEntries).map((e) => e.binding === 0 ? own(0, this.frameBuffer)
      : e.binding === 8 ? own(8, this.cellBuffer)
        : e.binding === 9 ? own(9, this.lightBuffer)
          : e.binding === DECAL_DATA ? own(DECAL_DATA, this.noDecals) : e);
    this.frameGroup = this.r.device.createBindGroup({ label: 'first person frame', layout: this.frameLayout(), entries: this.frameGroupEntries });
  }

  private frameLayout(): GPUBindGroupLayout {
    return this.scene.frameExtended?.layout ?? this.r.forward.frameLayout;
  }

  /** Load work: the two depth pipelines and, where temporal antialiasing is loaded, the layer's movers. */
  static async create(r: Renderer, scene: RenderScene): Promise<WebGpuLayer> {
    const cache = r.cache, samples = r.forward.sampleCount;
    beginLoad(cache);
    let pipelines: GPURenderPipeline[], layout: GPUBindGroupLayout;
    try {
      const module = shaderModule(cache, `first-person.depth.x${samples}`, firstPersonDepthWgsl(samples));
      layout = bindGroupLayout(cache, `first-person.depth.x${samples}`, [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: samples > 1 } },
      ]);
      pipelines = await Promise.all(['fs_lift', 'fs_store'].map((entryPoint) => renderPipeline(cache, `first-person.${entryPoint}.x${samples}`, {
        layout: pipelineLayout(cache, `first-person.depth.x${samples}`, [layout]),
        vertex: { module, entryPoint: 'vs_fullscreen' },
        fragment: { module, entryPoint, targets: [] },
        depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'always' },
        multisample: { count: samples },
      })));
    } finally {
      endLoad(cache);
    }
    const layer = new WebGpuLayer(r, scene, pipelines[0], pipelines[1], layout);
    // An upscaler made later, for whichever scene, finds the layer here; it leaves with its scene.
    const layers = r.firstPersonLayers ??= new Set();
    layers.add(layer);
    record(scene.mem, { destroy: () => layers.delete(layer) } as unknown as GPUBuffer, COUNT_NONE, 0);
    // Antialiasing turned on since the scene loaded is still to arrive: its movers are copied, so it comes first.
    if (r.post.settings.taa) await loadTaa(r, r.colorFormat);
    const tf = r.post.taa;
    if (tf !== null) for (const each of tf.under ?? [tf]) await layer.prepareMovers(each);
    return layer;
  }

  /** Adds a layer, which the views that hold its bits draw from the next frame. */
  add(core: LayerCore): void {
    core.refuseStatics(this.scene.dynamic, this.scene.world.chunkVisibility);
    const r = this.r;
    if (this.scene.depth !== undefined) {
      core.refuseReaders((v) => {
        const hook = r.forward.hooks.list[variantHook(r.forward.features, v)];
        return hook?.sceneDepth !== undefined ? hook.name : undefined;
      }, r.reportError);
    }
    this.layers.add(core);
    this.core ??= core;
  }

  /** Takes a layer off: its instances are world objects again. */
  remove(core: LayerCore): void {
    core.shadows?.release();
    core.shadows = null;
    core.active = false;
    this.layers.remove(core);
  }

  /**
   * In place of the main pass (RenderScene.firstPerson): the world's main pass without the layer's instances, then the
   * layer over it. A view into a texture draws them as the world objects they are.
   */
  readonly main: typeof executeForwardPass = (pass, encoder, world, vis, dyn, dynResources, t) => {
    const scene = this.scene, run = scene.occlusion ?? executeForwardPass, frame = this.r.frame.f32, mask = pass.lineMask;
    this.core.active = false;
    this.core.triangles = 0;
    const core = !t.copySource && frame[F_PROJ + 15] === 0 ? this.layers.pick(mask) : null;
    if (core === null) return run(pass, encoder, world, vis, dyn, dynResources, t);
    this.core = core;
    const glass = core.collect(dyn, scene.arena.geometry, frame, mask);
    const empty = core.items === 0 && core.left === 0;
    // With one layer and nothing of it in view there is nothing to take out; another's instances may be in view, once an
    // instance has visibility bits of its own.
    if (empty && (this.layers.layers.length === 1 || dyn.visibility === null)) return run(pass, encoder, world, vis, dyn, dynResources, t);
    const count = core.strip(dyn, this.layers.owner);
    // A water takes the opaque picture again for the glass it finds in the draw list, which the layer's has just left.
    if (glass) dyn.blendedGlassVisible = true;
    dyn.stores.write(STORE_ORDER, 0, dyn.drawOrder.buffer, 0, count * 4);
    if (empty) return run(pass, encoder, world, vis, dyn, dynResources, t);
    core.active = true;
    this.upload(encoder);
    // The layer's glass reads the opaque colour, which only a split main pass makes. A medium splits it too: it is then
    // composited between the parts, before the layer, whatever else is in view.
    if ((glass || pass.volumes !== null) && !pass.split) this.split(pass, t, glass);
    const color = pass.split ? pass.colorB : pass.color, depth = pass.split ? pass.depthB : pass.depth;
    const colorStore = color.storeOp, depthStore = depth.depthStoreOp;
    color.storeOp = 'store';
    depth.depthStoreOp = 'store';
    let triangles: number;
    try {
      triangles = run(pass, encoder, world, vis, dyn, dynResources, t);
    } finally {
      color.storeOp = colorStore;
      depth.depthStoreOp = depthStore;
    }
    this.draw(encoder, pass, color, depth.view, t, colorStore, depthStore!);
    if (depthStore === 'store') this.lift(encoder, t, pass.volumeMemory ?? this.scene.mem);
    return triangles + core.triangles;
  };

  private split(pass: ForwardPass, t: RenderTargets, glass: boolean): void {
    const r = this.r, scene = this.scene, depthStore = pass.depth.depthStoreOp!;
    // A camera view's targets take what they lack from its list's memory, which fpass.volumeMemory names.
    prepareSplit(r.device, r.cache, pass.volumeMemory ?? r.mem, pass, t, pass.post ?? r.post, scene.split, r.knobs, false, glass, glass ? scene.roughGlass?.mipPipeline ?? null : null);
    if (pass.split) pass.depthB.depthStoreOp = depthStore;
  }

  /** The layer's frame block, its lights and its draw order. */
  private upload(encoder: GPUCommandEncoder): void {
    const core = this.core, r = this.r, queue = r.device.queue, scene = this.scene;
    core.buildFrame(r.frame.f32);
    if (core.frameU32[F_CLUSTER_DIMS + 3] !== 0) {
      core.cullLights(scene.lights);
      queue.writeBuffer(this.cellBuffer, 0, core.cell.buffer);
      if (core.cell[1] > 0) queue.writeBuffer(this.lightBuffer, 0, core.lights.buffer, 0, core.cell[1] * 4);
    }
    // Its maps and light records, and the frame block's shadow fields, which the write below takes along.
    const shadows = core.shadows as WebGpuLayerShadows | null;
    shadows?.prepare(encoder, core);
    queue.writeBuffer(this.frameBuffer, 0, core.frame.buffer, 0, scene.fog !== null || scene.dynamic.cutoff ? FRAME_FLOATS * 4 : FrameStruct.size);
    // Edits, growth and extensions of group 0 replace what the scene's resources name.
    if (this.madeFor !== scene.dynamicResources.frameBindGroup) this.rebind();
    Object.assign(this.resources, scene.dynamicResources);
    this.resources.frameBindGroup = shadows?.frameGroup(this.frameGroupEntries, this.frameLayout(), this.madeFor!) ?? this.frameGroup;
  }

  /** The layer's pass over the main pass's result: its solids, then its glass and blended items. */
  private draw(
    encoder: GPUCommandEncoder, pass: ForwardPass, color: GPURenderPassColorAttachment, depth: GPURenderPassDepthStencilAttachment['view'], t: RenderTargets,
    colorStore: GPUStoreOp, depthStore: GPUStoreOp,
  ): void {
    const core = this.core, list = core.list;
    this.drawColor.view = color.view;
    this.drawColor.resolveTarget = color.resolveTarget;
    this.drawColor.storeOp = colorStore;
    this.drawDepth.view = depth;
    this.drawDepth.depthStoreOp = depthStore;
    const colors = this.drawDesc.colorAttachments as GPURenderPassColorAttachment[];
    // Screen-space effects' opaque pipelines write more targets; glass and blended pipelines write the colour alone.
    const extra = (this.resources.pipelines as PipelineTable).inputs?.attachments(t);
    const blended = !pass.skipBlended && list.count > core.glassStart;
    if (extra !== undefined) {
      for (let i = 0; i < extra.length; i++) colors[i + 1] = extra[i];
      // Two passes then: what the first draws has to reach the second, whatever the frame keeps afterwards.
      if (blended) this.drawColor.storeOp = this.drawDepth.depthStoreOp = 'store';
    }
    let p = encoder.beginRenderPass(this.drawDesc);
    p.setViewport(0, 0, t.renderWidth, t.renderHeight, LAYER_FROM, 1);
    encodeDraws(p, list, 0, core.glassStart, this.resources);
    if (extra !== undefined) {
      colors.length = 1;
      if (blended) {
        p.end();
        this.drawColor.storeOp = colorStore;
        this.drawDepth.depthStoreOp = depthStore;
        p = encoder.beginRenderPass(this.drawDesc);
        p.setViewport(0, 0, t.renderWidth, t.renderHeight, LAYER_FROM, 1);
      }
    }
    if (blended) {
      // A split frame's group 3, which the main pass's part B filled.
      const targets = pass.split ? pass.drawTargets : undefined;
      const group = targets?.glass ?? targets?.opaque ?? null;
      if (group !== null) p.setBindGroup(3, group);
      encodeDraws(p, list, core.glassStart, list.count, this.resources, targets);
    }
    p.end();
  }

  /** The layer's depth as the world's projection gives it, for what reads the frame's depth after the layer. */
  private lift(encoder: GPUCommandEncoder, t: RenderTargets, mem: GpuMemory): void {
    const core = this.core, r = this.r;
    // Targets just made for a first reader arrive with the next frame.
    if (!t.depthReadable || (t.depth!.usage & GPUTextureUsage.TEXTURE_BINDING) === 0) return;
    core.cover(t.renderWidth, t.renderHeight);
    const s = core.scissor;
    if (s[2] === 0 || s[3] === 0) return;
    const own = this.bindDepth(t, mem);
    const values = this.depthValues;
    values[0] = LAYER_FROM;
    values[1] = r.frame.f32[F_CAMERA + 3] / (core.near * (1 - LAYER_FROM));
    r.device.queue.writeBuffer(this.depthParams, 0, values);
    for (let k = 0; k < 2; k++) {
      const p = encoder.beginRenderPass(k === 0 ? this.liftDesc : this.storeDesc);
      p.setViewport(0, 0, t.renderWidth, t.renderHeight, 0, 1);
      p.setScissorRect(s[0], s[1], s[2], s[3]);
      p.setPipeline(k === 0 ? this.liftPipeline : this.storePipeline);
      p.setBindGroup(0, k === 0 ? own.liftGroup : own.storeGroup);
      p.draw(3);
      p.end();
    }
  }

  private bindDepth(t: RenderTargets, mem: GpuMemory): Lift {
    const device = this.r.device, depth = t.depthView!;
    let own = this.lifts.get(t);
    if (own === undefined || own.depth !== depth) {
      if (own !== undefined) release(own.mem, own.scratch);
      // A released view list's targets are gone, and its memory took the scratch with it.
      for (const [other, lift] of this.lifts) if (lift.mem.released) this.lifts.delete(other);
      const scratch = createTexture(device, mem, {
        label: 'first person depth', size: [t.width, t.height], format: DEPTH_FORMAT, sampleCount: t.sampleCount,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      }, true);
      const view = scratch.createView();
      const group = (source: GPUTextureView): GPUBindGroup => device.createBindGroup({
        label: 'first person depth', layout: this.depthLayout,
        entries: [{ binding: 0, resource: { buffer: this.depthParams } }, { binding: 1, resource: source }],
      });
      own = { scratch, view, liftGroup: group(depth), storeGroup: group(view), depth, mem };
      this.lifts.set(t, own);
    }
    this.liftDesc.depthStencilAttachment!.view = own.view;
    this.storeDesc.depthStencilAttachment!.view = depth;
    return own;
  }

  private velocityPass(tf: TaaFrame): GPURenderPassDescriptor {
    const color = tf.velocityView!, held = this.passes.get(tf);
    if (held !== undefined && held.color === color) return held.desc;
    // Frames that gave their targets back (a view list released, the upscaler removed) keep nothing here.
    for (const [other, pass] of this.passes) {
      if (other === tf || (other.velocityView !== null && !other.mem.released)) continue;
      release(pass.mem, pass.depth);
      this.passes.delete(other);
    }
    if (held !== undefined) release(held.mem, held.depth);
    // A view list's frame: in the list's memory, released with it. The canvas's: in the scene's, which goes with the scene.
    const mem = tf.mem === this.r.mem ? this.scene.mem : tf.mem;
    const depth = createTexture(this.r.device, mem, {
      label: 'first person velocity depth', size: [tf.width, tf.height], format: DEPTH_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT,
    }, true);
    const desc: GPURenderPassDescriptor = {
      label: 'first person velocity',
      colorAttachments: [{ view: color, loadOp: 'load', storeOp: 'store' }],
      depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'discard' },
    };
    this.passes.set(tf, { depth, mem, color, desc });
    return desc;
  }

  /**
   * The layer's movers for the temporal frame `tf`: that frame's, drawing every vertex, writing a depth of their own.
   * Load work, from createFirstPersonLayer, createUpscaler and the first frame that finds them missing: antialiasing
   * turned on after the layer and camera views' frames keep the camera's vectors until they arrive.
   */
  prepareMovers(tf: TaaFrame): Promise<void> {
    let made = this.preparing.get(tf.cache);
    if (made === undefined) this.preparing.set(tf.cache, made = this.loadMovers(tf));
    return made;
  }

  private requestMovers(tf: TaaFrame): void {
    if (this.preparing.has(tf.cache)) return;
    this.prepareMovers(tf).catch((error: unknown) => {
      if (!this.released && !this.r.mem.released) this.r.reportError(`createFirstPersonLayer: could not prepare the layer's motion (${String(error)})`);
    });
  }

  private async loadMovers(tf: TaaFrame): Promise<void> {
    if (this.released || this.scene.mem.released) return;
    await createTaaMovers(tf, this.r.mem, this.r.forward);
    if (this.released || this.scene.mem.released) return;
    beginLoad(tf.cache);
    let movers: TaaMovers;
    try {
      movers = this.makeMovers(tf.movers!, tf.cache);
      // The plain static and skinned pipelines, then the kinds the scene draws besides them.
      await Promise.all([makeMover(tf, movers, 0), makeMover(tf, movers, 1)]);
      await moversForScene({ ...tf, movers }, this.scene);
    } finally {
      endLoad(tf.cache);
    }
    if (this.released) release(this.scene.mem, movers.viewParams);
    else this.movers.set(tf.cache, movers);
  }

  private makeMovers(main: TaaMovers, cache: TaaFrame['cache']): TaaMovers {
    const device = this.r.device, mem = this.scene.mem;
    const viewParams = createBuffer(device, mem, 'first person movers view', main.viewData.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const viewData = new Float32Array(main.viewData.length);
    const text = editText(velocityDrawWgsl, ALWAYS_MOVING, 'first person movers');
    return {
      ...main, tag: '.layer', write: true, text, module: shaderModule(cache, 'post.taa.movers.layer', text),
      pipelines: new Map(), pending: new Set(), hookPipelines: new Map(), hookPending: new Set(), viewParams, viewData, viewU32: new Uint32Array(viewData.buffer),
      viewGroup: device.createBindGroup({ label: 'first person movers view', layout: main.viewLayout, entries: [{ binding: 0, resource: { buffer: viewParams } }] }),
      desc: null, descDepth: null, descColor: null,
    };
  }

  /**
   * After temporal antialiasing's movers (and the upscaler's): the layer's velocity over the velocity target, with last
   * frame's layer matrices, depth-tested only against itself, since the layer lies over everything.
   */
  velocity(tf: TaaFrame, encoder: GPUCommandEncoder, rw: number, rh: number): void {
    const core = this.core, main = tf.movers, m = this.movers.get(tf.cache);
    if (!core.active || core.glassStart === 0 || main === null || main.prevGroup === null) return;
    if (m === undefined) { this.requestMovers(tf); return; }
    const device = this.r.device;
    const v = m.viewData, from = main.viewData, near = core.near;
    v.set(from);
    layerViewProjection(v, from, core.scale, near, VV_JITTERED, VV_JITTERED);
    layerViewProjection(v, from, core.scale, near, VV_CURRENT, VV_CURRENT);
    // Last frame's with last frame's angle of view, so zooming moves the vectors too.
    layerViewProjection(v, from, core.scales.get(tf) ?? core.scale, near, VV_PREVIOUS, VV_PREVIOUS);
    core.scales.set(tf, core.scale);
    const fr = main.frame, fu = main.frameU32;
    if (fr !== null && fu !== null) { v[VV_HOOK] = fr[F_TIME]; v[VV_HOOK + 1] = fu[F_COUNTS + 3]; v[VV_HOOK + 2] = fr[F_SHADOW_ATLAS + 2]; }
    device.queue.writeBuffer(m.viewParams, 0, v.buffer, v.byteOffset, v.byteLength);
    const p = encoder.beginRenderPass(this.velocityPass(tf));
    p.setViewport(0, 0, rw, rh, 0, 1);
    p.setScissorRect(0, 0, Math.min(rw, tf.width), Math.min(rh, tf.height));
    p.setBindGroup(0, m.viewGroup);
    p.setBindGroup(3, main.prevGroup);
    drawMovers(tf, m, this.scene, p, this.resources, core.list.data, core.glassStart, false, false);
    p.end();
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    if (this.core !== undefined) this.core.active = false;
    this.r.firstPersonLayers!.delete(this);
    const mem = this.scene.mem;
    for (const x of [this.frameBuffer, this.cellBuffer, this.lightBuffer, this.depthParams, this.noDecals]) release(mem, x);
    for (const m of this.movers.values()) release(mem, m.viewParams);
    for (const pass of this.passes.values()) release(pass.mem, pass.depth);
    for (const own of this.lifts.values()) release(own.mem, own.scratch);
  }
}


/** zorzajs/first-person on WebGPU: what the layers of a scene share. A load step. */
export async function createWebGpuLayer(r: Renderer, scene: RenderScene): Promise<WebGpuLayer> {
  const layer = await WebGpuLayer.create(r, scene);
  checkSceneOpen(scene.mem, 'createFirstPersonLayer');
  return layer;
}
