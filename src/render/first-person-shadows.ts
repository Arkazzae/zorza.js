// A first-person layer's own shadows on WebGPU, loaded only for a layer made with `shadows`.
//
// Every frame a layer is drawn: the maps its casters are drawn into (first-person-shadow-core.ts fits them), then a
// compute pass that multiplies the world's shadow at one place into the layer's copy of the light records, then the
// layer's main pass reads both through a group 0 of its own. The forward shaders are the scene's, unchanged.
//
// The layers of a scene share the atlas, the buffers and the pipelines: one layer is drawn in a submission.

import { LIGHT_FLOATS } from './lights.ts';
import { firstPersonShadowWgsl } from '../../shaders/first-person-shadow.wgsl.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, shaderModule } from '../gpu/pipeline-cache.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import { release } from '../gpu/resources.ts';
import { createDrawList, pushDraw, DRAW_FIELDS, D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, type DrawList, type DrawResources } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { LayerCore } from './first-person-core.ts';
import { claimShared, LayerShadowState, LayerShadowViews, LayerShapes, MAP_BORDER, MAX_LAYER_MAPS, type LayerShadowSettings, type SharedByScene } from './first-person-shadow-core.ts';
import { FRAME_NO_SHADOWS } from './forward-frame.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import { FEATURE_INDICES } from './forward-variants.ts';
import { FEATURE_MORPH, FEATURE_STRETCH } from './materials.ts';
import { F_CAMERA, F_TIME, HookShadowViewStruct, SHADOW_VIEW_HOOK, SHADOW_VIEW_PROJECTION } from './material-layout.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { ensureShadowHook, ensureShadowMorph, ensureShadowStretch, fillShadowDepth, type ShadowPipelines } from './shadow-pipelines.ts';
import { VIEW_STRIDE } from './shadow-views.ts';

/** The bindings of group 0 (bindings.ts FRAME_GROUP) the layer has its own of. */
const LIGHTS = 1, ATLAS = 2;

/** What the layers with shadows of one scene share. */
class SharedShadows {
  private atlas: GPUTexture | null = null;
  private atlasView: GPUTextureView | null = null;
  private passes: GPURenderPassDescriptor[] = [];
  /** The side of an atlas layer and their number: the largest any layer asked for. */
  side = 0;
  private maps = 0;
  private readonly records: GPUBuffer;
  private readonly recordFloats: Float32Array;
  private readonly recordWords: Uint32Array;
  private readonly viewBuffer: GPUBuffer;
  private readonly viewData = new Float32Array(MAX_LAYER_MAPS * VIEW_STRIDE / 4);
  private viewGroups: GPUBindGroup[] = [];
  private readonly place: GPUBuffer;
  private readonly placeData = new Float32Array(4);
  private readonly views = new LayerShadowViews();
  private readonly shapes = new LayerShapes();
  private readonly eye = new Float32Array(3);
  private casters: DrawList = createDrawList(1);
  /** The casters' draw resources, one object with the map's view group put in before each pass. */
  private readonly resources: Partial<DrawResources> = {};
  private drawGroup: GPUBindGroup | null = null;
  private morphGroup: GPUBindGroup | null = null;
  private drawFor: readonly (GPUBuffer | null)[] = [];
  /** The layer's group 0, and the scene's it was made beside. */
  private group: GPUBindGroup | null = null;
  private groupFor: GPUBindGroup | null = null;
  private worldGroup: GPUBindGroup | null = null;
  private readonly worldDesc: GPUComputePassDescriptor = { label: 'first person world shadow' };
  /** The engine's feature words the depth pipelines were asked for. */
  private words = 0;
  private customWords = FEATURE_INDICES;
  /** The words the last request reached, met or not, and whether one is under way. */
  private tried = 0;
  private customTried = FEATURE_INDICES;
  private preparing = false;

  private readonly r: Renderer;
  private readonly scene: RenderScene;
  private readonly depth: ShadowPipelines | null;
  private readonly world: GPUComputePipeline;
  private readonly worldLayout: GPUBindGroupLayout;

  constructor(r: Renderer, scene: RenderScene, depth: ShadowPipelines | null, world: GPUComputePipeline, worldLayout: GPUBindGroupLayout) {
    this.r = r;
    this.scene = scene;
    this.depth = depth;
    this.world = world;
    this.worldLayout = worldLayout;
    const device = r.device, mem = scene.mem, floats = scene.lights.f32.length;
    this.recordFloats = new Float32Array(floats);
    this.recordWords = new Uint32Array(this.recordFloats.buffer);
    this.records = createBuffer(device, mem, 'first person light records', floats * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    // Once, whole: the headers and data a shaped lamp keeps behind the light slots never change. A frame writes the slots.
    device.queue.writeBuffer(this.records, 0, scene.lights.f32);
    this.viewBuffer = createBuffer(device, mem, 'first person shadow views', MAX_LAYER_MAPS * VIEW_STRIDE, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.place = createBuffer(device, mem, 'first person shadow place', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    if (depth !== null) {
      for (let m = 0; m < MAX_LAYER_MAPS; m++) {
        this.viewGroups.push(device.createBindGroup({
          label: 'first person shadow view', layout: depth.viewLayout,
          entries: [{ binding: 0, resource: { buffer: this.viewBuffer, offset: m * VIEW_STRIDE, size: HookShadowViewStruct.size } }],
        }));
      }
    }
  }

  /** Makes the atlas hold a layer's maps. Load time. */
  grow(settings: LayerShadowSettings): void {
    const side = this.depth === null ? 1 : Math.max(this.side, settings.size), maps = Math.max(this.maps, 1 + settings.lights);
    if (side === this.side && maps === this.maps) return;
    if (this.atlas !== null) release(this.scene.mem, this.atlas);
    this.side = side;
    this.maps = maps;
    const atlas = this.atlas = createTexture(this.r.device, this.scene.mem, {
      label: 'first person shadow atlas', size: [side, side, maps], format: DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    }, true);
    this.atlasView = atlas.createView({ dimension: '2d-array' });
    this.passes = Array.from({ length: maps }, (_, m) => ({
      label: 'first person shadow map', colorAttachments: [],
      depthStencilAttachment: {
        view: atlas.createView({ dimension: '2d', baseArrayLayer: m, arrayLayerCount: 1 }),
        depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store',
      },
    }));
    this.group = this.worldGroup = null;
  }

  /**
   * The depth pipelines of every kind of caster the engine has a variant of so far, as load work: what a scene that
   * casts awaits at its load (renderer.ts createRenderScene), asked for here too, since this scene may cast nothing.
   */
  casterPipelines(): Promise<void> {
    const sp = this.depth, table = this.r.forward.features;
    if (sp === null) return Promise.resolve();
    const jobs: Promise<void>[] = [];
    // Load work, also from a frame that finds a new word: nothing waits for it, and no frame counts it as late.
    beginLoad(this.r.cache);
    const morphed = this.scene.dynamic.stores.morph !== null;
    if (morphed) jobs.push(ensureShadowMorph(sp));
    for (let i = this.words; i < table.next; i++) {
      const word = table.words[i];
      if ((word & FEATURE_STRETCH) !== 0 && ((word & FEATURE_MORPH) === 0 || morphed)) jobs.push(ensureShadowStretch(sp, (word & FEATURE_MORPH) !== 0));
    }
    for (let i = this.customWords; i < table.customNext; i++) {
      const hook = this.r.forward.hooks.list[table.customHook[i - FEATURE_INDICES]]!;
      if (hook.castShadows) jobs.push(ensureShadowHook(sp, hook, (table.words[i] & FEATURE_STRETCH) !== 0));
    }
    endLoad(this.r.cache);
    const next = this.tried = table.next, customNext = this.customTried = table.customNext;
    // A cached rejection may still be here when a new kind arrives. Wait for its neighbours too:
    // fillShadowDepth installs every ready pipeline, leaving a gap for the failed one.
    return Promise.allSettled(jobs).then((results) => {
      fillShadowDepth(sp);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      this.words = next;
      this.customWords = customNext;
    });
  }

  /** Before the layer's pass: its maps drawn, its records written and scaled by the world's shadow. */
  prepare(encoder: GPUCommandEncoder, core: LayerCore, state: LayerShadowState): void {
    const r = this.r, scene = this.scene, queue = r.device.queue, frame = r.frame.f32, lights = scene.lights;
    const eye = this.eye;
    eye[0] = frame[F_CAMERA]; eye[1] = frame[F_CAMERA + 1]; eye[2] = frame[F_CAMERA + 2];
    const floats = lights.count * LIGHT_FLOATS;
    for (let i = 0; i < floats; i++) this.recordFloats[i] = lights.f32[i];
    let solids = 0;
    const list = core.list;
    for (let i = 0; i < core.glassStart; i++) solids += list.data[i * DRAW_FIELDS + D_INSTANCE_COUNT];
    if (this.depth === null) solids = 0;
    this.shapes.collect(scene.dynamic, scene.arena, core.order, solids, eye, state.settings);
    state.choose(lights, scene.layers, eye, frame[F_TIME], r.post.cuts, this.shapes);
    this.views.build(state, this.shapes, lights, core.bounds, this.side, core.frame, this.recordWords);
    if (floats > 0) queue.writeBuffer(this.records, 0, this.recordFloats, 0, floats);
    if (this.depth !== null) this.draw(encoder, core, state.settings.size);
    if (scene.shadows.viewCount > 0) this.scale(encoder, state, eye);
  }

  private draw(encoder: GPUCommandEncoder, core: LayerCore, size: number): void {
    const r = this.r, sp = this.depth!, views = this.views, table = r.forward.features;
    // A word the engine gave out since the load: its casters join once their pipelines are made.
    if (!this.preparing && (table.next > this.tried || table.customNext > this.customTried)) {
      this.preparing = true;
      this.casterPipelines().catch((error: unknown) => {
        if (!this.scene.mem.released) r.reportError(`createFirstPersonLayer: could not prepare the layer's shadow casters (${String(error)})`);
      }).finally(() => { this.preparing = false; });
    }
    const list = core.list;
    if (this.casters.capacity < core.glassStart) this.casters = createDrawList(2 * core.glassStart);
    const casters = this.casters, d = list.data;
    casters.count = 0;
    for (let i = 0; i < core.glassStart; i++) {
      const o = i * DRAW_FIELDS;
      // Casters of a hook that casts no shadow, and those whose pipeline is still to come, have none here.
      if (sp.depth.get(d[o + D_PIPELINE]) === undefined) continue;
      pushDraw(casters, d[o + D_PIPELINE], d[o + D_BIND_GROUP], d[o + D_GEOMETRY], d[o + D_FIRST_INSTANCE], d[o + D_INSTANCE_COUNT]);
    }
    const resources = this.casterResources(), data = this.viewData, stride = VIEW_STRIDE / 4, frame = r.frame.f32;
    for (let m = 0; m < this.maps; m++) {
      if (views.drawn[m] === 0) continue;
      data.set(views.viewProj[m], m * stride + SHADOW_VIEW_PROJECTION);
      // A casting vertex hook's time and strides (hooks.ts hookDepthWgsl).
      data[m * stride + SHADOW_VIEW_HOOK] = frame[F_TIME];
      data[m * stride + SHADOW_VIEW_HOOK + 1] = this.scene.materials.count;
      data[m * stride + SHADOW_VIEW_HOOK + 2] = this.scene.fieldLayout?.vec4s ?? 0;
    }
    r.device.queue.writeBuffer(this.viewBuffer, 0, data);
    for (let m = 0; m < this.maps; m++) {
      if (views.drawn[m] === 0) continue;
      resources.frameBindGroup = this.viewGroups[m];
      const pass = encoder.beginRenderPass(this.passes[m]);
      // The map's side of its atlas layer, and no caster in the border, which stays clear: outside reads lit.
      pass.setViewport(0, 0, size, size, 0, 1);
      pass.setScissorRect(MAP_BORDER, MAP_BORDER, size - 2 * MAP_BORDER, size - 2 * MAP_BORDER);
      encodeDraws(pass, casters, 0, casters.count, resources);
      pass.end();
    }
  }

  /**
   * The scene's draw resources with the depth pipelines and the layer's own draw groups, which are made again when the
   * dynamic set's buffers are replaced. Taken over at each call, since an edit adds arena pages and material groups.
   */
  private casterResources(): DrawResources {
    const scene = this.scene, stores = scene.dynamic.stores, morph = stores.morph?.store.buffer ?? null, old = this.drawFor;
    const same = old[0] === stores.recordBuffer && old[1] === stores.transformBuffer && old[2] === stores.jointBuffer
      && old[3] === stores.orderBuffer && old[4] === morph;
    if (!same) {
      this.drawFor = [stores.recordBuffer, stores.transformBuffer, stores.jointBuffer, stores.orderBuffer, morph];
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: stores.recordBuffer } },
        { binding: 1, resource: { buffer: stores.transformBuffer } },
        { binding: 2, resource: { buffer: stores.jointBuffer } },
        { binding: 3, resource: { buffer: stores.orderBuffer } },
      ];
      const device = this.r.device;
      this.drawGroup = device.createBindGroup({ label: 'first person shadow draw', layout: this.r.forward.drawLayout, entries });
      this.morphGroup = morph === null ? null : device.createBindGroup({
        label: 'first person shadow draw.morph', layout: stores.morphLayout!,
        entries: [...entries, { binding: 4, resource: { buffer: stores.morphDeltas! } }, { binding: 5, resource: { buffer: morph } }],
      });
    }
    const resources = Object.assign(this.resources, scene.dynamicResources) as DrawResources;
    resources.pipelines = this.depth!.depth;
    resources.secondaryUv = false;
    // A volume-faded blend's group 3, which no depth pipeline has.
    resources.bindCoverage = undefined;
    resources.drawBindGroup = this.drawGroup!;
    resources.morphDrawBindGroup = this.morphGroup;
    resources.materialBindGroups = scene.materials.shadowBindGroups;
    resources.geometry = scene.arena.geometry;
    return resources;
  }

  /** The compute pass of the world's shadow at one place (shaders/first-person-shadow.wgsl.ts). */
  private scale(encoder: GPUCommandEncoder, state: LayerShadowState, eye: ArrayLike<number>): void {
    const r = this.r, scene = this.scene, place = this.placeData, at = state.point ?? eye, count = scene.lights.count;
    place[0] = at[0]; place[1] = at[1]; place[2] = at[2]; place[3] = count;
    r.device.queue.writeBuffer(this.place, 0, place);
    this.worldGroup ??= r.device.createBindGroup({
      label: 'first person world shadow', layout: this.worldLayout,
      entries: [
        { binding: 0, resource: { buffer: r.frame.buffer } },
        { binding: 1, resource: { buffer: scene.lights.buffer } },
        { binding: 2, resource: scene.shadows.atlasView },
        { binding: 3, resource: r.res.shadowSampler },
        { binding: 4, resource: { buffer: this.records } },
        { binding: 5, resource: { buffer: this.place } },
      ],
    });
    const pass = encoder.beginComputePass(this.worldDesc);
    pass.setPipeline(this.world);
    pass.setBindGroup(0, this.worldGroup);
    pass.dispatchWorkgroups(Math.ceil(count / 64));
    pass.end();
  }

  /** The layer's group 0 from `entries`, the layer's without shadows, made beside the scene's group `beside`. */
  frameGroup(entries: readonly GPUBindGroupEntry[], layout: GPUBindGroupLayout, beside: GPUBindGroup): GPUBindGroup {
    if (this.group === null || this.groupFor !== beside) {
      this.groupFor = beside;
      this.group = this.r.device.createBindGroup({
        label: 'first person shadowed frame', layout,
        entries: entries.map((e) => e.binding === LIGHTS ? { binding: LIGHTS, resource: { buffer: this.records } }
          : e.binding === ATLAS ? { binding: ATLAS, resource: this.atlasView! } : e),
      });
    }
    return this.group;
  }

  release(): void {
    const mem = this.scene.mem;
    if (mem.released) return;
    for (const x of [this.records, this.viewBuffer, this.place, this.atlas!]) release(mem, x);
  }
}

/** The shadows of one layer (LayerCore.shadows). */
export class WebGpuLayerShadows {
  readonly state: LayerShadowState;
  private readonly shared: SharedShadows;
  private readonly done: () => void;

  constructor(state: LayerShadowState, shared: SharedShadows, done: () => void) {
    this.state = state;
    this.shared = shared;
    this.done = done;
  }

  prepare(encoder: GPUCommandEncoder, core: LayerCore): void {
    this.shared.prepare(encoder, core, this.state);
  }

  frameGroup(entries: readonly GPUBindGroupEntry[], layout: GPUBindGroupLayout, beside: GPUBindGroup): GPUBindGroup {
    return this.shared.frameGroup(entries, layout, beside);
  }

  /** The layer is removed: with the last one that has shadows, what they shared is released. */
  release(): void {
    this.done();
  }
}

const scenes = new WeakMap<RenderScene, SharedByScene<SharedShadows>>();

async function createShared(r: Renderer, scene: RenderScene): Promise<SharedShadows> {
  const cache = r.cache;
  // Null on a tier without shadow maps: the layer then draws none of its own.
  const depth = await r.shadowsReady;
  beginLoad(cache);
  try {
    const layout = bindGroupLayout(cache, 'first-person.world-shadow', [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'comparison' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    ]);
    const module = shaderModule(cache, 'first-person.world-shadow', firstPersonShadowWgsl);
    const world = await r.device.createComputePipelineAsync({
      label: 'first-person.world-shadow', layout: pipelineLayout(cache, 'first-person.world-shadow', [layout]), compute: { module, entryPoint: 'main' },
    });
    const shared = new SharedShadows(r, scene, depth, world, layout);
    await shared.casterPipelines();
    return shared;
  } finally {
    endLoad(cache);
  }
}

/** The shadows of a layer of `scene`, everything they need made. Load time. */
export async function createLayerShadows(r: Renderer, scene: RenderScene, settings: LayerShadowSettings): Promise<WebGpuLayerShadows> {
  // A scene with no light that cast when it was made has pipelines that read no shadow view, the layer's neither.
  if ((scene.frameSet & FRAME_NO_SHADOWS) !== 0 && r.shadowsReady !== null) {
    await (await import('./frame-extension.ts')).shadowFrameSet(r, scene, 'createFirstPersonLayer');
  }
  const { shared, done } = await claimShared(scenes, scene, () => createShared(r, scene));
  try {
    shared.grow(settings);
  } catch (error) {
    done();
    throw error;
  }
  return new WebGpuLayerShadows(new LayerShadowState(settings), shared, done);
}
