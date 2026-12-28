// GPU occlusion culling of static instances (zorzajs/occlusion, plan 0.9.0 V2), WebGPU only. Nothing of it is in the
// engine's start: the renderer calls RenderScene.occlusion, when set, in place of the main pass (executeForwardPass).
//
// The static chunks' draws whose shape the engine knows are grouped by pipeline, material and geometry into one indexed
// indirect draw each, whose instances a compute pass picks. The CPU keeps choosing chunks as it does without this
// (frustum, view mask, cutoffs); the GPU then works per instance:
//
//   1. early pass: the solid opaque instances this view saw last frame are drawn into the main pass's targets;
//   2. a pyramid of the farthest depth is built from that, and every other instance of an admitted chunk is drawn
//      unless its box lies behind the pyramid (late pass); what was seen is kept for the next frame's early pass;
//   3. the ordinary main pass loads those targets and draws the rest: what stayed in the chunks' bundles (hooked,
//      vertex-hooked, morphed, impostor, glass and volume-faded draws), dynamic instances, blended items.
//
// Nothing is left out on the strength of an earlier frame: a cut, a teleport, a door or a new instance changes what is
// drawn early, and so the cost, never the picture. Alpha-masked draws never occlude; shadows do not read any of this.

import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createBuffer, createBufferWithData } from '../gpu/resources-webgpu.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { fail } from '../core/assert.ts';
import { CULL_UNIFORM_BYTES, occlusionBoxWgsl, occlusionCullWgsl, occlusionDepthWgsl, occlusionReduceWgsl, PYRAMID_LEVELS } from '../../shaders/occlusion.wgsl.ts';
import { createDrawList, DRAW_FIELDS, pushDraw, type DrawList } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import { BASE_VARIANTS, variantHook } from './forward-variants.ts';
import { executeForwardPass, type ForwardPass } from './forward-pass.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import { F_VIEW_PROJ } from './material-layout.ts';
import { INSTANCE_FLOATS, I_TRANSFORM } from './instance-layout.ts';
import { FEATURE_GLASS, FEATURE_IMPOSTOR, FEATURE_VOLUME_FADE } from './materials.ts';
import { createOcclusionStats, type HiddenStatic, type OcclusionOptions, type OcclusionStats } from './occlusion-stats.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { drawOrder } from './static-world.ts';
import { setSceneViewport, type RenderTargets } from './targets.ts';

const NONE = 0xffffffff;
const OCCLUDER = 0x1000000, SYMMETRIC = 0x2000000;
const CANDIDATE_WORDS = 8;
/** A group's region of the order buffer starts on 256 bytes, the alignment of a storage binding's offset. */
const REGION = 64;
const ARGS_BYTES = 20;
const COUNTERS = 8;
const COMPUTE = 4;
const READBACKS = 3;

/** One indirect draw: the instances that share a pipeline, a material and a geometry. */
interface Group {
  variant: number;
  bindGroup: number;
  geometry: number;
  occluder: boolean;
  count: number;
  start: number;
}

interface Pipelines {
  readonly early: GPUComputePipeline;
  readonly late: GPUComputePipeline;
  readonly depth: GPUComputePipeline;
  readonly reduce: GPUComputePipeline;
  readonly box: GPUComputePipeline;
  readonly boxes: GPUBindGroupLayout;
  readonly cull: GPUBindGroupLayout;
  readonly read: GPUBindGroupLayout;
  readonly source: GPUBindGroupLayout;
  readonly level: GPUBindGroupLayout;
}

const pipelineSets = new WeakMap<PipelineCache, Map<boolean, Promise<Pipelines>>>();

function makePipelines(cache: PipelineCache, multisampled: boolean): Promise<Pipelines> {
  const device = cache.device;
  const storage = (binding: number, type: GPUBufferBindingType = 'read-only-storage'): GPUBindGroupLayoutEntry =>
    ({ binding, visibility: COMPUTE, buffer: { type } });
  const cull = bindGroupLayout(cache, 'occlusion.cull', [
    storage(0, 'uniform'), storage(1), storage(2), storage(3), storage(4, 'storage'), storage(5, 'storage'), storage(6, 'storage'), storage(7, 'storage'),
  ]);
  const read = bindGroupLayout(cache, 'occlusion.pyramid', [storage(0)]);
  const source = bindGroupLayout(cache, `occlusion.depth${multisampled ? '.ms' : ''}`, [
    { binding: 0, visibility: COMPUTE, texture: { sampleType: 'depth', multisampled } },
  ]);
  const level = bindGroupLayout(cache, 'occlusion.level', [storage(0, 'storage'), storage(1, 'uniform')]);
  const make = (key: string, module: string, code: string, entryPoint: string, layouts: GPUBindGroupLayout[]): Promise<GPUComputePipeline> => {
    cache.pipelineCount++;
    return device.createComputePipelineAsync({
      label: key, layout: pipelineLayout(cache, key, layouts), compute: { module: shaderModule(cache, module, code), entryPoint },
    });
  };
  const empty = bindGroupLayout(cache, 'occlusion.none', []);
  const boxes = bindGroupLayout(cache, 'occlusion.boxes', [storage(0, 'storage'), storage(1), storage(2)]);
  return Promise.all([
    make('occlusion.cull.early', 'occlusion.cull', occlusionCullWgsl, 'cs_early', [cull, read]),
    make('occlusion.cull.late', 'occlusion.cull', occlusionCullWgsl, 'cs_late', [cull, read]),
    make(multisampled ? 'occlusion.depth.ms' : 'occlusion.depth', multisampled ? 'occlusion.depth.ms' : 'occlusion.depth', occlusionDepthWgsl(multisampled), 'cs_depth', [source, level]),
    make('occlusion.reduce', 'occlusion.reduce', occlusionReduceWgsl, 'cs_reduce', [empty, level]),
    make('occlusion.boxes', 'occlusion.boxes', occlusionBoxWgsl(INSTANCE_FLOATS, I_TRANSFORM), 'cs_box', [boxes]),
  ]).then(([early, late, depth, reduce, box]) => ({ early, late, depth, reduce, box, boxes, cull, read, source, level }));
}

/** The buffers, bind groups and bundles of one view: one forward pass's. */
interface ViewState {
  readonly uniform: GPUBuffer;
  readonly admitted: GPUBuffer;
  readonly visible: GPUBuffer;
  readonly counters: GPUBuffer;
  /** Indirect arguments and instance lists of the early and the late phase. */
  readonly args: readonly GPUBuffer[];
  readonly order: readonly GPUBuffer[];
  readonly cull: readonly GPUBindGroup[];
  readonly bundles: readonly GPURenderBundle[][];
  readonly levels: GPUBuffer;
  pyramid: GPUBuffer | null;
  read: GPUBindGroup | null;
  levelGroups: GPUBindGroup[];
  source: GPUBindGroup | null;
  sourceView: GPUTextureView | null;
  /** The render size the level uniforms were written for. */
  width: number;
  height: number;
  levelCount: number;
  /** The memory scope its buffers are in: the view's, or the scene's. */
  readonly mem: GpuMemory;
  readonly readbacks: { buffer: GPUBuffer; state: 'free' | 'encoded' | 'mapping'; frame: number }[];
  /** The passes of the two phases, rewritten each frame from the main pass's. */
  readonly earlyDesc: GPURenderPassDescriptor;
  readonly lateDesc: GPURenderPassDescriptor;
  readonly cullDesc: GPUComputePassDescriptor;
  readonly buildDesc: GPUComputePassDescriptor;
  /** The main pass's timer without its beginning, which the early cull writes; undefined in an untimed pass. */
  timer: GPURenderPassTimestampWrites | undefined;
}

/** One scene's occlusion culling: the instance groups, and for every view its buffers, bundles and pyramid. */
export class Occlusion {
  readonly stats: OcclusionStats = createOcclusionStats();
  /**
   * Fault injection for the tests that show the comparison catches holes; never set it otherwise. `stale` keeps the
   * pyramid as it is; `limit` drops every instance of a group past this many.
   */
  readonly fault = { stale: false, limit: NONE };
  private readonly host: Renderer;
  private readonly scene: RenderScene;
  private readonly device: GPUDevice;
  private readonly pipelines: Pipelines;
  private readonly groups: Group[];
  private occluders = 0;
  private readonly records: number;
  private readonly instances: GPUBuffer;
  private readonly transforms: GPUBuffer;
  private readonly joints: GPUBuffer;
  private readonly candidates: GPUBuffer;
  private readonly starts: GPUBuffer;
  private readonly orderEntries: number;
  private readonly counters: boolean;
  /** Per chunk: the bundle of its opaque draws that stay out of the indirect ones, or null. */
  private readonly kept: (GPURenderBundle[] | null)[] = [];
  private readonly chunkData: Uint32Array<ArrayBuffer>;
  /** Per chunk: the bundle the groups were made from. A chunk recorded again since is drawn by its new one, untested. */
  private readonly built: (GPURenderBundle[] | null)[];
  private readonly uniformData = new ArrayBuffer(CULL_UNIFORM_BYTES);
  private readonly uf: Float32Array<ArrayBuffer>;
  private readonly uu: Uint32Array<ArrayBuffer>;
  private readonly zeros = new Uint32Array(COUNTERS);
  private readonly levelData = new Uint32Array(PYRAMID_LEVELS * 64);
  private template: Uint32Array<ArrayBuffer>;
  private readonly views = new WeakMap<ForwardPass, ViewState>();
  private readonly owned: { mem: GpuMemory; buffers: GPUBuffer[] }[] = [];
  private frame = 0;
  /** The view drawn last, which readHidden reads. */
  private last: ViewState | null = null;

  private constructor(host: Renderer, scene: RenderScene, pipelines: Pipelines, counters: boolean) {
    this.host = host;
    this.scene = scene;
    this.device = host.device;
    this.pipelines = pipelines;
    this.counters = counters;
    this.uf = new Float32Array(this.uniformData);
    this.uu = new Uint32Array(this.uniformData);
    const { world, arena, mem } = scene;
    const geometry = arena.geometry, forward = host.forward;
    const n = world.records;
    this.records = n;
    this.instances = named(mem, 'static instances');
    this.transforms = named(mem, 'static transforms');
    this.joints = named(mem, 'joints.static');

    // Group every chunk's opaque and masked draws of a known shape by what they bind; the others keep a chunk bundle.
    const byKey = new Map<string, Group>();
    const groupOf = new Array<Group | undefined>(n);
    const chunkOf = new Uint32Array(n);
    this.built = world.opaqueBundles.slice();
    for (let c = 0; c < world.chunkCount; c++) {
      const list = world.casterLists[c], d = list.data;
      const others = createDrawList(list.count);
      for (let i = 0; i < list.count; i++) {
        const o = i * DRAW_FIELDS;
        const variant = d[o], bindGroup = d[o + 1], g = d[o + 2], first = d[o + 3], count = d[o + 4];
        if (!this.testable(variant, g)) { pushDraw(others, variant, bindGroup, g, first, count); continue; }
        const key = `${variant} ${bindGroup} ${g}`;
        let group = byKey.get(key);
        if (!group) byKey.set(key, group = { variant, bindGroup, geometry: g, occluder: ((variant % 6) >> 1) === 0, count: 0, start: 0 });
        group.count += count;
        for (let k = first; k < first + count; k++) { groupOf[k] = group; chunkOf[k] = c; }
      }
      this.kept.push(others.count === 0 ? null : [this.bundle(`static.occlusion.chunk${c}`, others)]);
    }
    // Occluders first, then by state, as a chunk orders its draws.
    this.groups = [...byKey.values()].sort((a, b) => Number(b.occluder) - Number(a.occluder)
      || drawOrder(forward, a.variant) - drawOrder(forward, b.variant) || a.bindGroup - b.bindGroup || a.geometry - b.geometry);
    let entries = 0;
    for (const g of this.groups) { g.start = entries; entries += Math.ceil(g.count / REGION) * REGION; if (g.occluder) this.occluders++; }
    this.orderEntries = Math.max(REGION, entries);
    const index = new Map(this.groups.map((g, i) => [g, i]));

    const data = new ArrayBuffer(Math.max(1, n) * CANDIDATE_WORDS * 4);
    const f = new Float32Array(data), u = new Uint32Array(data);
    let candidates = 0;
    for (let k = 0; k < Math.max(1, n); k++) {
      const o = k * CANDIDATE_WORDS, group = groupOf[k];
      if (!group) { u[o + 3] = NONE; continue; }
      candidates++;
      // The mesh's box; the box shader moves it into the world.
      const mesh = geometry.mesh[group.geometry];
      for (let a = 0; a < 3; a++) { f[o + a] = arena.aabbs[mesh * 6 + a]; f[o + 4 + a] = arena.aabbs[mesh * 6 + 3 + a]; }
      u[o + 3] = index.get(group)!;
      u[o + 7] = chunkOf[k] | (group.occluder ? OCCLUDER : 0) | (arena.twinGeometry[mesh] >= 0 ? SYMMETRIC : 0);
    }
    const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    this.candidates = createBufferWithData(this.device, mem, 'occlusion candidates', u, STORAGE | GPUBufferUsage.COPY_SRC);
    this.starts = createBufferWithData(this.device, mem, 'occlusion starts', Uint32Array.from(this.groups.length ? this.groups.map(g => g.start) : [0]), STORAGE);
    this.owned.push({ mem, buffers: [this.candidates, this.starts] });
    this.chunkData = new Uint32Array(Math.max(1, world.chunkCount));
    this.template = new Uint32Array(Math.max(1, this.groups.length) * (ARGS_BYTES / 4));
    this.groups.forEach((g, i) => {
      this.template[i * 5] = geometry.indexCount[g.geometry];
      this.template[i * 5 + 2] = geometry.firstIndex[g.geometry];
      this.template[i * 5 + 3] = geometry.baseVertex[g.geometry];
    });
    this.boxes();
    this.stats.candidates = candidates;
    this.stats.groups = this.groups.length;
  }

  /** Compiles the compute pipelines as load work, then groups the world's static draws. */
  static async create(host: Renderer, scene: RenderScene, options: OcclusionOptions): Promise<Occlusion> {
    const multisampled = host.forward.sampleCount > 1, cache = host.cache;
    let bySamples = pipelineSets.get(cache);
    if (!bySamples) pipelineSets.set(cache, bySamples = new Map());
    let pipelines = bySamples.get(multisampled);
    beginLoad(cache);
    try {
      if (!pipelines) bySamples.set(multisampled, pipelines = makePipelines(cache, multisampled));
    } finally {
      endLoad(cache);
    }
    const [made] = await Promise.all([pipelines, shaderChecks(cache)]);
    if (scene.mem.released) fail('createOcclusionCulling: the scene was destroyed');
    return new Occlusion(host, scene, made, options.counters === true);
  }

  /**
   * A shape the mesh's box holds and whose depth is the mesh's own: no vertex hook (a material shader is one), morph
   * target, impostor, glass or volume fade. A surface or light hook only colours; a discard leaves no depth to hide with.
   */
  private testable(variant: number, geometry: number): boolean {
    if (this.scene.arena.geometry.morph[geometry] !== 0) return false;
    const hook = variantHook(this.host.forward.features, variant);
    if (hook !== 0 && this.host.forward.hooks.list[hook]!.vertex) return false;
    const word = this.host.forward.features.words[(variant / BASE_VARIANTS) | 0];
    return (word & (FEATURE_GLASS | FEATURE_IMPOSTOR | FEATURE_VOLUME_FADE)) === 0;
  }

  private bundle(label: string, list: DrawList): GPURenderBundle {
    const enc = this.device.createRenderBundleEncoder({
      label, colorFormats: [this.scene.colorFormat], depthStencilFormat: DEPTH_FORMAT, sampleCount: this.host.forward.sampleCount,
    });
    encodeDraws(enc, list, 0, list.count, this.scene.world.resources);
    return enc.finish();
  }

  /** Writes the candidates' world boxes, once. */
  private boxes(): void {
    const group = this.device.createBindGroup({
      label: 'occlusion boxes', layout: this.pipelines.boxes,
      entries: [this.candidates, this.instances, this.transforms].map((b, binding) => ({ binding, resource: { buffer: b } })),
    });
    const encoder = this.device.createCommandEncoder({ label: 'occlusion boxes' });
    const pass = encoder.beginComputePass({ label: 'occlusion boxes' });
    pass.setPipeline(this.pipelines.box);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(Math.max(1, this.records) / 64));
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  private createView(pass: ForwardPass): ViewState {
    const mem = pass.volumeMemory ?? this.scene.mem;
    const device = this.device, groups = Math.max(1, this.groups.length);
    const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const made: GPUBuffer[] = [];
    this.owned.push({ mem, buffers: made });
    const buffer = (label: string, size: number, usage: number = STORAGE): GPUBuffer => {
      made.push(createBuffer(device, mem, label, size, usage));
      return made[made.length - 1];
    };
    const uniform = buffer('occlusion uniform', CULL_UNIFORM_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const admitted = buffer('occlusion chunks', this.chunkData.byteLength);
    const visible = buffer('occlusion history', Math.max(1, this.records) * 4, STORAGE | GPUBufferUsage.COPY_SRC);
    const counters = buffer('occlusion counters', COUNTERS * 4, STORAGE | GPUBufferUsage.COPY_SRC);
    const args = ['early', 'late'].map(p => buffer(`occlusion ${p} arguments`, groups * ARGS_BYTES, STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC));
    const order = ['early', 'late'].map(p => buffer(`occlusion ${p} instances`, this.orderEntries * 4));
    const cull = [0, 1].map(phase => device.createBindGroup({
      label: 'occlusion cull', layout: this.pipelines.cull,
      entries: [uniform, this.candidates, this.starts, admitted, visible, args[phase], order[phase], counters].map((b, binding) => ({ binding, resource: { buffer: b } })),
    }));
    const bundles = [0, 1].map(phase => this.record(phase, args[phase], order[phase]));
    const levels = buffer('occlusion levels', PYRAMID_LEVELS * 256, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const color = (): GPURenderPassColorAttachment => ({ view: undefined as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store' });
    const depth = (): GPURenderPassDepthStencilAttachment => ({ view: undefined as unknown as GPUTextureView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' });
    const earlyDesc: GPURenderPassDescriptor = { label: 'forward early', colorAttachments: [color()], depthStencilAttachment: depth() };
    const lateDesc: GPURenderPassDescriptor = {
      label: 'forward late', colorAttachments: [{ ...color(), loadOp: 'load' }], depthStencilAttachment: { view: undefined as unknown as GPUTextureView, depthLoadOp: 'load', depthStoreOp: 'store' },
    };
    const cullDesc: GPUComputePassDescriptor = { label: 'occlusion early cull' };
    const buildDesc: GPUComputePassDescriptor = { label: 'occlusion pyramid and late cull' };
    // The main pass's timer spans all of it: the early cull's beginning to the late phase's end.
    const timed = (pass.split ? pass.descA : pass.desc).timestampWrites;
    if (timed) {
      cullDesc.timestampWrites = { querySet: timed.querySet, beginningOfPassWriteIndex: timed.beginningOfPassWriteIndex };
    }
    const readbacks = this.counters ? Array.from({ length: READBACKS }, () => ({
      buffer: buffer('occlusion readback', COUNTERS * 4 + groups * ARGS_BYTES * 2, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
      state: 'free' as const, frame: 0,
    })) : [];
    return {
      uniform, admitted, visible, counters, args, order, cull, bundles, levels, pyramid: null, read: null, levelGroups: [], source: null, sourceView: null,
      width: 0, height: 0, levelCount: 0, mem, readbacks, earlyDesc, lateDesc, cullDesc, buildDesc,
      timer: timed && { querySet: timed.querySet, endOfPassWriteIndex: timed.endOfPassWriteIndex },
    };
  }

  /** The phase's indirect draws as one bundle, encoded by encodeDraws with each draw turned indirect. */
  private record(phase: number, args: GPUBuffer, order: GPUBuffer): GPURenderBundle[] {
    const { world, colorFormat } = this.scene, forward = this.host.forward;
    const draws = phase === 0 ? this.occluders : this.groups.length;
    if (draws === 0) return [];
    const device = this.device;
    const binds = this.groups.slice(0, draws).map(g => device.createBindGroup({
      label: 'draw.static.occlusion', layout: forward.drawLayout,
      entries: [
        { binding: 0, resource: { buffer: this.instances } },
        { binding: 1, resource: { buffer: this.transforms } },
        { binding: 2, resource: { buffer: this.joints } },
        { binding: 3, resource: { buffer: order, offset: g.start * 4, size: Math.ceil(g.count / REGION) * REGION * 4 } },
      ],
    }));
    const list: DrawList = createDrawList(draws);
    for (let i = 0; i < draws; i++) pushDraw(list, this.groups[i].variant, this.groups[i].bindGroup, this.groups[i].geometry, i, 1);
    const enc = device.createRenderBundleEncoder({
      label: `static.occlusion.${phase === 0 ? 'early' : 'late'}`, colorFormats: [colorFormat], depthStencilFormat: DEPTH_FORMAT, sampleCount: forward.sampleCount,
    });
    const indirect = {
      setPipeline: (p: GPURenderPipeline) => enc.setPipeline(p),
      // Group 2 is each draw's own (its region of the instance list), set below.
      setBindGroup: (i: number, b: GPUBindGroup) => { if (i !== 2) enc.setBindGroup(i, b); },
      setVertexBuffer: (slot: number, b: GPUBuffer) => enc.setVertexBuffer(slot, b),
      setIndexBuffer: (b: GPUBuffer, format: GPUIndexFormat) => enc.setIndexBuffer(b, format),
      // encodeDraws passes the draw's number as its first instance.
      drawIndexed: (_count: number, _instances: number, _first: number, _base: number, draw: number) => {
        enc.setBindGroup(2, binds[draw]);
        enc.drawIndexedIndirect(args, draw * ARGS_BYTES);
      },
    } as unknown as GPURenderBundleEncoder;
    encodeDraws(indirect, list, 0, draws, world.resources);
    return [enc.finish()];
  }

  /**
   * In place of executeForwardPass (RenderScene.occlusion): the early and the late phase of the statics, then the main
   * pass with what they drew loaded and their draws left out of the chunks' bundles.
   */
  readonly execute: typeof executeForwardPass = (pass, encoder, world, vis, dyn, dynResources, t) => {
    // A view into a texture (a mirror, a screen in the world) is drawn whole: its targets are its own, and a pyramid and
    // history for it would cost what its few pixels save.
    if (t.copySource) return executeForwardPass(pass, encoder, world, vis, dyn, dynResources, t);
    // The pyramid samples the main pass's depth: targets made for that arrive with the next frame. They keep their size
    // until then, which later passes of this one read.
    if ((t.depth!.usage & GPUTextureUsage.TEXTURE_BINDING) === 0) {
      t.depthReadable = true;
      queueMicrotask(() => { t.canvasWidth = 0; });
      return executeForwardPass(pass, encoder, world, vis, dyn, dynResources, t);
    }
    if (this.groups.length === 0) return executeForwardPass(pass, encoder, world, vis, dyn, dynResources, t);
    let s = this.views.get(pass);
    if (!s) this.views.set(pass, s = this.createView(pass));
    this.last = s;
    const main = pass.split ? pass.descA : pass.desc;
    const color = (main.colorAttachments as GPURenderPassColorAttachment[])[0], depth = main.depthStencilAttachment!;
    this.cull(encoder, s, vis, t, color, depth);

    // Recorded again since the groups were made (a view list moves materials to other programs): drawn as it is now.
    for (let c = 0; c < world.chunkCount; c++) if (world.opaqueBundles[c] !== this.built[c]) this.kept[c] = world.opaqueBundles[c];
    const load = color.loadOp, depthLoad = depth.depthLoadOp, timed = main.timestampWrites, bundles = world.opaqueBundles;
    const shared = world as { opaqueBundles: (GPURenderBundle[] | null)[] };
    color.loadOp = 'load';
    depth.depthLoadOp = 'load';
    // The end the pass has this frame: a split main pass's part A ends on another query than the one pass.
    if (s.timer) s.timer.endOfPassWriteIndex = timed!.endOfPassWriteIndex;
    main.timestampWrites = s.timer;
    shared.opaqueBundles = this.kept;
    try {
      return executeForwardPass(pass, encoder, world, vis, dyn, dynResources, t);
    } finally {
      color.loadOp = load;
      depth.depthLoadOp = depthLoad;
      main.timestampWrites = timed;
      shared.opaqueBundles = bundles;
    }
  };

  private cull(
    encoder: GPUCommandEncoder, s: ViewState, vis: { readonly visible: Int32Array; readonly visibleCount: number }, t: RenderTargets,
    color: GPURenderPassColorAttachment, depth: GPURenderPassDepthStencilAttachment,
  ): void {
    const queue = this.device.queue;
    this.frame++;
    if (this.counters) this.collect(s);
    this.chunkData.fill(0);
    const bundles = this.scene.world.opaqueBundles;
    for (let i = 0; i < vis.visibleCount; i++) {
      const c = vis.visible[i];
      if (bundles[c] === this.built[c]) this.chunkData[c] = 1;
    }
    queue.writeBuffer(s.admitted, 0, this.chunkData);
    queue.writeBuffer(s.args[0], 0, this.template);
    queue.writeBuffer(s.args[1], 0, this.template);
    queue.writeBuffer(s.counters, 0, this.zeros);
    this.sizePyramid(s, t);
    this.uniforms(s);
    queue.writeBuffer(s.uniform, 0, this.uniformData);

    const early = (s.earlyDesc.colorAttachments as GPURenderPassColorAttachment[])[0], late = (s.lateDesc.colorAttachments as GPURenderPassColorAttachment[])[0];
    early.view = late.view = color.view;
    early.clearValue = color.clearValue;
    s.earlyDesc.depthStencilAttachment!.view = s.lateDesc.depthStencilAttachment!.view = depth.view;
    const dispatch = Math.ceil(this.records / 64);
    let c = encoder.beginComputePass(s.cullDesc);
    c.setPipeline(this.pipelines.early);
    c.setBindGroup(0, s.cull[0]);
    c.setBindGroup(1, s.read);
    c.dispatchWorkgroups(dispatch);
    c.end();

    let p = encoder.beginRenderPass(s.earlyDesc);
    setSceneViewport(p, t);
    if (s.bundles[0].length > 0) p.executeBundles(s.bundles[0]);
    p.end();

    c = encoder.beginComputePass(s.buildDesc);
    if (!this.fault.stale) this.build(c, s);
    c.setPipeline(this.pipelines.late);
    c.setBindGroup(0, s.cull[1]);
    c.setBindGroup(1, s.read);
    c.dispatchWorkgroups(dispatch);
    c.end();
    if (this.counters) this.copyCounters(encoder, s);

    p = encoder.beginRenderPass(s.lateDesc);
    setSceneViewport(p, t);
    p.executeBundles(s.bundles[1]);
    p.end();
  }

  /** The cull uniform: the matrix the frame rasterises with (jitter included), its five planes and the sizes. */
  private uniforms(s: ViewState): void {
    const f = this.uf, frame = this.host.frame.f32;
    for (let i = 0; i < 16; i++) f[i] = frame[F_VIEW_PROJ + i];
    // Left, right, bottom, top and near (reverse-Z: z ≤ w) from the rows of the column-major matrix.
    for (let p = 0; p < 5; p++) {
      const row = p >> 1, sign = p === 4 || (p & 1) ? -1 : 1;
      for (let c = 0; c < 4; c++) f[16 + p * 4 + c] = f[c * 4 + 3] + sign * f[c * 4 + row];
    }
    f[40] = s.width; f[41] = s.height; f[42] = s.levelCount; f[43] = this.records;
    this.uu[44] = this.fault.limit;
  }

  private sizePyramid(s: ViewState, t: RenderTargets): void {
    const device = this.device, mem = s.mem;
    let resized = false;
    // Allocated for the targets' full size, so that dynamic resolution moves no memory.
    let need = 0;
    for (let w = (t.width + 1) >> 1, h = (t.height + 1) >> 1; ; w = (w + 1) >> 1, h = (h + 1) >> 1) {
      need += w * h;
      if (w === 1 && h === 1) break;
    }
    if (s.pyramid === null || s.pyramid.size < need * 4) {
      if (s.pyramid !== null) release(mem, s.pyramid);
      const pyramid = s.pyramid = createBuffer(device, mem, 'occlusion pyramid', need * 4, GPUBufferUsage.STORAGE);
      this.owned.push({ mem, buffers: [pyramid] });
      s.read = device.createBindGroup({ label: 'occlusion pyramid', layout: this.pipelines.read, entries: [{ binding: 0, resource: { buffer: pyramid } }] });
      s.levelGroups = Array.from({ length: PYRAMID_LEVELS }, (_, k) => device.createBindGroup({
        label: 'occlusion level', layout: this.pipelines.level,
        entries: [{ binding: 0, resource: { buffer: pyramid } }, { binding: 1, resource: { buffer: s.levels, offset: k * 256, size: k === 0 ? 16 : 32 } }],
      }));
      resized = true;
    }
    if (resized || s.width !== t.renderWidth || s.height !== t.renderHeight) {
      s.width = t.renderWidth; s.height = t.renderHeight;
      const u = this.uu, levels = this.levelData;
      let offset = 0, w = (s.width + 1) >> 1, h = (s.height + 1) >> 1, count = 0;
      levels[0] = s.width; levels[1] = s.height; levels[2] = w; levels[3] = h;
      u.fill(0, 48, 48 + PYRAMID_LEVELS * 4);
      for (;;) {
        u[48 + count * 4] = offset; u[49 + count * 4] = w; u[50 + count * 4] = h;
        count++;
        if ((w === 1 && h === 1) || count === PYRAMID_LEVELS) break;
        const next = offset + w * h, nw = (w + 1) >> 1, nh = (h + 1) >> 1;
        const at = count * 64;
        levels[at] = offset; levels[at + 1] = w; levels[at + 2] = h;
        levels[at + 4] = next; levels[at + 5] = nw; levels[at + 6] = nh;
        offset = next; w = nw; h = nh;
      }
      s.levelCount = count;
      device.queue.writeBuffer(s.levels, 0, levels);
      this.stats.pyramidWidth = (s.width + 1) >> 1; this.stats.pyramidHeight = (s.height + 1) >> 1; this.stats.pyramidLevels = count;
    }
    if (s.sourceView !== t.depthView) {
      s.sourceView = t.depthView;
      s.source = device.createBindGroup({ label: 'occlusion depth', layout: this.pipelines.source, entries: [{ binding: 0, resource: t.depthView! }] });
    }
  }

  private build(c: GPUComputePassEncoder, s: ViewState): void {
    let w = (s.width + 1) >> 1, h = (s.height + 1) >> 1;
    c.setPipeline(this.pipelines.depth);
    c.setBindGroup(0, s.source);
    c.setBindGroup(1, s.levelGroups[0]);
    c.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    c.setPipeline(this.pipelines.reduce);
    c.setBindGroup(0, this.emptyGroup());
    for (let k = 1; k < s.levelCount; k++) {
      w = (w + 1) >> 1; h = (h + 1) >> 1;
      c.setBindGroup(1, s.levelGroups[k]);
      c.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    }
  }

  private none: GPUBindGroup | null = null;
  private emptyGroup(): GPUBindGroup {
    return this.none ??= this.device.createBindGroup({ layout: bindGroupLayout(this.host.cache, 'occlusion.none', []), entries: [] });
  }

  private copyCounters(encoder: GPUCommandEncoder, s: ViewState): void {
    const to = s.readbacks.find(r => r.state === 'free');
    if (!to) return;
    const args = Math.max(1, this.groups.length) * ARGS_BYTES;
    encoder.copyBufferToBuffer(s.counters, 0, to.buffer, 0, COUNTERS * 4);
    encoder.copyBufferToBuffer(s.args[0], 0, to.buffer, COUNTERS * 4, args);
    encoder.copyBufferToBuffer(s.args[1], 0, to.buffer, COUNTERS * 4 + args, args);
    to.state = 'encoded';
    to.frame = this.frame;
  }

  /** Maps what earlier frames submitted; never waits. */
  private collect(s: ViewState): void {
    for (const r of s.readbacks) {
      if (r.state !== 'encoded') continue;
      r.state = 'mapping';
      const frame = r.frame;
      r.buffer.mapAsync(GPUMapMode.READ).then(() => {
        const words = new Uint32Array(r.buffer.getMappedRange());
        if (frame >= this.stats.frame) {
          const st = this.stats;
          st.frame = frame;
          st.admitted = words[0]; st.outside = words[1]; st.hidden = words[2]; st.drawnEarly = words[3]; st.drawnLate = words[4]; st.keptNear = words[5];
          let triangles = 0;
          for (let i = 0; i < this.groups.length; i++) {
            const at = COUNTERS + i * 5, late = COUNTERS + (this.groups.length + i) * 5;
            triangles += (words[at] / 3) * words[at + 1] + (words[late] / 3) * words[late + 1];
          }
          st.triangles = triangles;
        }
        r.buffer.unmap();
        r.state = 'free';
      }, () => { r.state = 'free'; });
    }
  }

  /**
   * The instances the late cull of the view drawn last found hidden. Copies the history and the boxes and waits for
   * the GPU: for diagnostics, not for every frame.
   */
  async readHidden(): Promise<HiddenStatic[]> {
    const s = this.last, out: HiddenStatic[] = [];
    if (s === null || !this.stats.active || s.mem.released) return out;
    const history = s.visible.size;
    const to = createBuffer(this.device, s.mem, 'occlusion hidden readback', history + this.candidates.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const encoder = this.device.createCommandEncoder({ label: 'occlusion hidden' });
    encoder.copyBufferToBuffer(s.visible, 0, to, 0, history);
    encoder.copyBufferToBuffer(this.candidates, 0, to, history, this.candidates.size);
    this.device.queue.submit([encoder.finish()]);
    try {
      await to.mapAsync(GPUMapMode.READ);
      const data = to.getMappedRange();
      const seen = new Uint32Array(data, 0, history / 4), u = new Uint32Array(data, history), f = new Float32Array(data, history);
      for (let k = 0; k < this.records; k++) {
        const o = k * CANDIDATE_WORDS;
        if (seen[k] !== 2 || u[o + 3] === NONE) continue;
        out.push({ record: k, geometry: this.groups[u[o + 3]].geometry, min: [f[o], f[o + 1], f[o + 2]], max: [f[o + 4], f[o + 5], f[o + 6]] });
      }
      to.unmap();
    } catch (error) {
      // The scene was destroyed while the GPU was at work: nothing is left to report.
      if (!s.mem.released) throw error;
    } finally {
      if (!s.mem.released) release(s.mem, to);
    }
    return out;
  }

  /** Releases the buffers of the culling and of every view it drew. */
  release(): void {
    // A released view list took its buffers with it.
    for (const { mem, buffers } of this.owned) if (!mem.released) for (const b of buffers) release(mem, b);
    this.owned.length = 0;
    this.stats.active = false;
    this.stats.reason = 'removed';
  }
}

/** The scene's buffer of that label (static-world.ts, renderer.ts make one of each). */
function named(mem: GpuMemory, label: string): GPUBuffer {
  for (const o of mem.owned.keys()) if (o.label === label) return o as GPUBuffer;
  return fail(`createOcclusionCulling: the scene has no '${label}' buffer`);
}
