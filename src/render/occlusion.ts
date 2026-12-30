// GPU occlusion culling of static instances (zorzajs/occlusion, plan 0.9.0 V2), WebGPU only. Nothing of it is in the
// engine's start: the renderer calls RenderScene.occlusion, when set, in place of the main pass (executeForwardPass).
//
// A culled frame runs an early pass of what was seen last, a depth pyramid from it, a late pass of what the pyramid
// does not hide, then the ordinary pass (docs/architecture/rendering-pipeline.md); an earlier frame can only change what the frame costs,
// never the picture.
//
// The static chunks' draws whose shape the engine knows are grouped by pipeline, material and geometry into one indexed
// indirect draw each, whose instances a compute pass picks. Chunks share record buffers in sources: the build's chunks
// one, each chunk a scene edit recorded its own. The candidates of all sources lie in one pool, so one early and one
// late dispatch cull them all; the draws are a source's, in bundles of its own.
//
// A source keeps its ranges of the pool while it lives: records, indirect draws and places in the instance lists. A
// change is noticed as the next culled frame starts, before anything is encoded, and only the sources it touches are
// written and recorded again. A chunk that leaves a source has its candidates emptied where they are. Ranges of
// removed sources are reused, first fit; when none fits, or most of a pool is holes, everything is laid out again.
//
// What a change removes leaves the pool at once. What it adds or records again waits, and a frame takes waiting sources
// in, and records a view's bundles of them, for about a millisecond. Until a view has a source's bundles, it draws
// that source's chunks as without the culling: their own bundles, their candidates not admitted. So a chunk is drawn
// one way or the other, never both and never neither.

import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { fail } from '../core/assert.ts';
import { CULL_UNIFORM_BYTES, occlusionBoxWgsl, occlusionCullWgsl, occlusionDepthWgsl, occlusionReduceWgsl, PYRAMID_LEVELS } from '../../shaders/occlusion.wgsl.ts';
import { createDrawList, DRAW_FIELDS, pushDraw, type DrawList, type DrawResources } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import { BASE_VARIANTS, variantHook, variantWord2 } from './forward-variants.ts';
import { executeForwardPass, type ForwardPass } from './forward-pass.ts';
import { DEPTH_FORMAT, pipelinesFor } from './forward-pipelines.ts';
import { F_VIEW_PROJ } from './material-layout.ts';
import { INSTANCE_FLOATS, I_TRANSFORM } from './instance-layout.ts';
import { FEATURE_GLASS, FEATURE_IMPOSTOR, FEATURE_VOLUME_FADE, optional } from './materials.ts';
import { createOcclusionStats, type HiddenStatic, type OcclusionOptions, type OcclusionStats } from './occlusion-stats.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import type { StaticCuller } from './screen-inputs.ts';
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
// What a scene that edits change is given beyond what it holds as its buffers grow, so that commits find free ranges:
// records, indirect draws, places in the instance lists, chunks. Under 1 MB a view. A zone of many chunks asks for
// several draws each.
const SLACK: Readonly<Room> = { records: 4096, groups: 2048, order: 256 * REGION, chunks: 128 };
// A view whose culling hides under 1 in 32 of the instances it sees for IDLE_FRAMES frames draws without it, and counts
// again every PROBE_EVERY frames with the compute passes alone; 1 in 16 hidden turns it back on. Without the counters
// option the result is read back every SAMPLE_EVERY frames.
const IDLE_FRAMES = 30, PROBE_EVERY = 30, SAMPLE_EVERY = 4;

/** One indirect draw: the instances of one source that share a pipeline, a material and a geometry. */
interface Group {
  variant: number;
  bindGroup: number;
  geometry: number;
  occluder: boolean;
  count: number;
  /** How many of them chunks still in the source hold. */
  live: number;
}

/** The chunks that share record buffers, as last grouped. */
interface Source {
  /** What its first chunk's draws bind: a material table that grows records the chunks with new ones. */
  resources: DrawResources;
  readonly instances: GPUBuffer;
  readonly transforms: GPUBuffer;
  readonly chunks: Set<number>;
  /** The candidates of its records, group numbers counted from its first; a chunk that left has its own emptied. */
  data: Uint32Array<ArrayBuffer>;
  testable: number;
  groups: Group[];
  /** Its ranges of the pool and their sizes: records, indirect draws, places in the instance lists. */
  base: number;
  first: number;
  orderBase: number;
  records: number;
  draws: number;
  places: number;
  /** The update that gave it these record places, whose history starts empty, and the last that changed its draws. */
  born: number;
  stamp: number;
  /** The box dispatch's span. */
  span: GPUBuffer | null;
}

/** Ranges of one of the pool's arrays: what is past `end` is free, and so are the holes below it. */
class Ranges {
  end = 0;
  room = 0;
  private holes: [number, number][] = [];
  private free = 0;

  /** Whether most of what the dispatches and buffers span is holes. */
  get sparse(): boolean { return this.free * 2 > this.end; }

  /** The first hole that takes `size`, else the space after the end; −1 when neither does. */
  take(size: number): number {
    if (size === 0) return 0;
    for (let i = 0; i < this.holes.length; i++) {
      const [at, length] = this.holes[i];
      if (length < size) continue;
      if (length === size) this.holes.splice(i, 1);
      else this.holes[i] = [at + size, length - size];
      this.free -= size;
      return at;
    }
    if (this.end + size > this.room) return -1;
    this.end += size;
    return this.end - size;
  }

  give(at: number, size: number): void {
    if (size === 0) return;
    const holes = this.holes;
    let i = 0;
    while (i < holes.length && holes[i][0] < at) i++;
    holes.splice(i, 0, [at, size]);
    this.free += size;
    // Holes that touch are one, and one that reaches the end is no hole.
    for (let k = Math.max(0, i - 1); k < holes.length - 1 && k <= i; ) {
      if (holes[k][0] + holes[k][1] !== holes[k + 1][0]) { k++; continue; }
      holes[k][1] += holes[k + 1][1];
      holes.splice(k + 1, 1);
    }
    const last = holes[holes.length - 1];
    if (last && last[0] + last[1] === this.end) {
      this.end = last[0];
      this.free -= last[1];
      holes.pop();
    }
  }

  clear(): void {
    this.end = this.free = 0;
    this.holes = [];
  }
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
  const boxes = bindGroupLayout(cache, 'occlusion.boxes', [storage(0, 'storage'), storage(1), storage(2), storage(3, 'uniform')]);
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
  readonly counters: GPUBuffer;
  readonly levels: GPUBuffer;
  /** Frames of this view; whether it is suspended, since when its results have been low (0: they are not), and the frame it last turned either way. */
  frames: number;
  suspended: boolean;
  lowSince: number;
  turned: number;
  /** The update of the pool its buffers and bundles were made for, and the room they have. */
  version: number;
  room: Room;
  /** Made again when the pool outgrows them: the admitted chunks, the history, arguments and lists, readbacks. */
  sized: GPUBuffer[];
  admitted: GPUBuffer;
  visible: GPUBuffer;
  /** Indirect arguments and instance lists of the early and the late phase. */
  args: readonly GPUBuffer[];
  order: readonly GPUBuffer[];
  cull: readonly GPUBindGroup[];
  /** Each source's early and late bundle as this view last recorded them, and each phase's as executeBundles takes them. */
  readonly drawn: Map<Source, Drawn>;
  bundles: GPURenderBundle[][];
  /** Per chunk: whether this view draws it through the pool, and what the ordinary pass draws of it beside that. */
  covered: Uint8Array;
  kept: (GPURenderBundle[] | null)[];
  /** Chunks drawn as without the culling because their sources wait, and whether any source does. */
  waiting: number;
  behind: boolean;
  pyramid: GPUBuffer | null;
  read: GPUBindGroup | null;
  levelGroups: GPUBindGroup[];
  source: GPUBindGroup | null;
  sourceView: GPUTextureView | null;
  /** The render size the level uniforms were written for. */
  width: number;
  height: number;
  levelCount: number;
  /** Where each level lies in its pyramid and how large it is, as the cull uniform takes it. */
  readonly table: Uint32Array;
  /** The memory scope its buffers are in: the view's, or the scene's. */
  readonly mem: GpuMemory;
  readbacks: { buffer: GPUBuffer; state: 'free' | 'encoded' | 'mapping'; frame: number; of: number; groups: number }[];
  /** The passes of the two phases, rewritten each frame from the main pass's. */
  readonly earlyDesc: GPURenderPassDescriptor;
  readonly lateDesc: GPURenderPassDescriptor;
  readonly cullDesc: GPUComputePassDescriptor;
  readonly buildDesc: GPUComputePassDescriptor;
  /** The main pass's timer without its beginning, which the early cull writes; undefined in an untimed pass. */
  timer: GPURenderPassTimestampWrites | undefined;
  /** The first extra target the two phases' passes were given (screen-space effects), null without them. */
  extra: GPUTextureView | null;
}

/** A view's bundles of a source, good while the source's stamp is theirs. */
interface Drawn {
  readonly stamp: number;
  readonly born: number;
  /** Early and late, a bundle for every RECORD_GROUPS of the source's groups that draws in the phase. */
  readonly bundles: readonly GPURenderBundle[][];
  /** How many of the source's groups are recorded; the view draws the source through them once all are. */
  next: number;
}

/** The workgroups a dispatch takes in one dimension at most (WebGPU's default maxComputeWorkgroupsPerDimension). */
const MAX_GROUPS = 65535;

/**
 * `count` invocations of a record shader of 64 a group, in rows of at most `row` groups: more than 4,194,240 records do
 * not fit in one. The shaders number them id.x + id.y * num_workgroups.x * 64.
 */
function dispatch(pass: GPUComputePassEncoder, count: number, row: number): void {
  const groups = Math.ceil(count / 64), rows = Math.max(1, Math.ceil(groups / row));
  pass.dispatchWorkgroups(Math.ceil(groups / rows), rows);
}

/** Groups a bundle holds at most: the steps a source's recording is spread over frames by. */
const RECORD_GROUPS = 32;

/** What the pool's buffers have room for. */
interface Room {
  records: number;
  order: number;
  groups: number;
  chunks: number;
}

/** One scene's occlusion culling: the instance groups, and for every view its buffers, bundles and pyramid. */
export class Occlusion implements StaticCuller {
  readonly stats: OcclusionStats = createOcclusionStats();
  /**
   * Fault injection for the tests that show the comparison catches holes; never set it otherwise. `stale` keeps the
   * pyramid as it is; `limit` drops every instance of a group past this many.
   */
  readonly fault = { stale: false, limit: NONE, row: MAX_GROUPS };
  private readonly host: Renderer;
  private readonly scene: RenderScene;
  private readonly device: GPUDevice;
  private readonly pipelines: Pipelines;
  private readonly joints: GPUBuffer;
  private readonly instances: GPUBuffer;
  private readonly transforms: GPUBuffer;
  private readonly counters: boolean;
  /** By record buffer. */
  private readonly sources = new Map<GPUBuffer, Source>();
  /** The pool's indirect draws by number, undefined where a number is free. */
  private readonly draws: (Group | undefined)[] = [];
  private readonly recordRanges = new Ranges();
  private readonly drawRanges = new Ranges();
  private readonly placeRanges = new Ranges();
  private chunkRoom = 0;
  private candidates!: GPUBuffer;
  private startsBuffer!: GPUBuffer;
  /** The indirect arguments with no instances, by draw number. */
  private template = new Uint32Array(5);
  private version = 0;
  /** Per chunk: what it was grouped from, its source, and the draws its list then held. */
  private readonly seenList: DrawList[] = [];
  private readonly seenBundle: (GPURenderBundle[] | null)[] = [];
  private readonly sourceOf: (Source | undefined)[] = [];
  private readonly seenDraws: Uint32Array[] = [];
  /** Per chunk: the bundle of its opaque draws that stay out of the indirect ones, or null. */
  private kept: (GPURenderBundle[] | null)[] = [];
  /** Sources not yet taken in, first come first. */
  private readonly waiting = new Set<Source>();
  /** CPU milliseconds a frame spends taking waiting sources in; at least one is taken. */
  budget = 1;
  private spent = 0;
  /**
   * Whether the culling was made before the scene was first drawn and has drawn nothing since: then the first view
   * records everything in its first frame, which is behind the loading screen.
   */
  private loading: boolean;
  /** What the last update() took, charged to the frame it ran in. */
  private updated = 0;
  /** The views served this frame: one that comes again begins the next. */
  private readonly served = new Set<ForwardPass>();
  private chunkData = new Uint32Array(1);
  private readonly uniformData = new ArrayBuffer(CULL_UNIFORM_BYTES);
  private readonly uf: Float32Array<ArrayBuffer>;
  private readonly uu: Uint32Array<ArrayBuffer>;
  private readonly zeros = new Uint32Array(COUNTERS);
  private readonly levelData = new Uint32Array(PYRAMID_LEVELS * 64);
  private readonly views = new WeakMap<ForwardPass, ViewState>();
  private readonly made: ViewState[] = [];
  private frame = 0;
  /** The view drawn last, which readHidden reads. */
  private last: ViewState | null = null;
  // What begin() changed of the main pass, for end() to put back; the view a suspended frame counts after it.
  private culled: GPURenderPassDescriptor | null = null;
  private colorLoad: GPULoadOp = 'clear';
  private depthLoad: GPULoadOp = 'clear';
  private timed: GPURenderPassTimestampWrites | undefined;
  private probed: ViewState | null = null;
  private probedDepth: GPURenderPassDepthStencilAttachment | null = null;
  private probedStore: GPUStoreOp = 'store';
  private probedVis: { readonly visible: Int32Array; readonly visibleCount: number } | null = null;
  private probedTargets: RenderTargets | null = null;

  private constructor(host: Renderer, scene: RenderScene, pipelines: Pipelines, counters: boolean) {
    this.host = host;
    this.scene = scene;
    this.device = host.device;
    this.pipelines = pipelines;
    this.counters = counters;
    // Every cull of the static chunks gives out a stamp, the views' too (renderer.ts orderNearFirst).
    this.loading = scene.chunkMarkValue === 0;
    this.uf = new Float32Array(this.uniformData);
    this.uu = new Uint32Array(this.uniformData);
    // The build's buffers: the first of their labels, which a scene edit's chunks take again.
    this.instances = named(scene.mem.owned.keys(), 'static instances');
    this.transforms = named(scene.mem.owned.keys(), 'static transforms');
    this.joints = named(scene.mem.owned.keys(), 'joints.static');
    // At creation everything is taken in, a load step.
    this.update();
    for (const source of this.waiting) this.take(source);
    this.layout();
    this.tally();
  }

  /** Whether a chunk was recorded, added or removed since the pool was laid out. */
  private changed(): boolean {
    const { casterLists, opaqueBundles, chunkCount } = this.scene.world;
    if (chunkCount !== this.seenList.length) return true;
    for (let c = 0; c < chunkCount; c++) if (casterLists[c] !== this.seenList[c] || opaqueBundles[c] !== this.seenBundle[c]) return true;
    return false;
  }

  /**
   * Brings the pool to the chunks as they are. Between frames' encoding, never inside a pass: what it releases, the
   * frames before have been submitted with.
   */
  private update(): void {
    const { world } = this.scene, st = this.scene.edits?.statics;
    this.version++;
    this.kept.length = world.chunkCount;
    for (let c = 0; c < world.chunkCount; c++) {
      const list = world.casterLists[c], listed = list !== this.seenList[c];
      if (!listed && world.opaqueBundles[c] === this.seenBundle[c]) continue;
      this.seenList[c] = list;
      this.seenBundle[c] = world.opaqueBundles[c];
      let source = this.sourceOf[c];
      // Draws recorded again bind something new, or (a view list moves materials to other programs) are other ones:
      // the source waits to be taken in again.
      if (!listed) {
        if (source) this.takeOut(source);
        this.seenDraws[c] = list.data.slice(0, list.count * DRAW_FIELDS);
        continue;
      }
      // By the draws it had, which seenDraws still holds.
      if (source) this.leave(source, c);
      this.seenDraws[c] = list.data.slice(0, list.count * DRAW_FIELDS);
      this.kept[c] = null;
      source = undefined;
      if (list.count > 0) {
        // A chunk a scene edit recorded has buffers of its own.
        const own = st?.chunkObjects[c] as GPUBuffer[] | undefined;
        const key = own?.length ? named(own, 'static instances') : this.instances;
        source = this.sources.get(key);
        if (!source) {
          const transforms = key === this.instances ? this.transforms : named(own!, 'static transforms');
          this.sources.set(key, source = {
            resources: world.resources, instances: key, transforms, chunks: new Set(), data: new Uint32Array(0), testable: 0, groups: [],
            base: 0, first: 0, orderBase: 0, records: 0, draws: 0, places: 0, born: 0, stamp: 0, span: null,
          });
          this.waiting.add(source);
        } else this.takeOut(source);
        source.chunks.add(c);
      }
      this.sourceOf[c] = source;
    }
    if (this.candidates === undefined) return;
    if (world.chunkCount > this.chunkRoom || this.recordRanges.sparse) this.layout();
    this.tally();
  }

  private tally(): void {
    let candidates = 0, groups = 0;
    for (const source of this.sources.values()) { candidates += source.testable; groups += source.groups.length; }
    this.stats.candidates = candidates;
    this.stats.groups = groups;
  }

  /** Empties a source's ranges of the pool at once and has it wait; its chunks are drawn as without the culling. */
  private takeOut(source: Source): void {
    if (this.waiting.has(source)) return;
    this.free(source);
    source.data = new Uint32Array(0);
    source.testable = 0;
    source.groups = [];
    source.stamp = this.version;
    this.waiting.add(source);
  }

  /** Takes a waiting source into the pool: grouped, placed and written. Before the first layout it is only grouped. */
  private take(source: Source): void {
    this.waiting.delete(source);
    this.rebind(source);
    this.group(source);
    source.stamp = ++this.version;
    if (this.candidates === undefined) return;
    if (this.place(source)) this.write([source]);
    else this.layout();
  }

  /** What the source's draws bind, and the bundles of its chunks' other draws with it. */
  private rebind(source: Source): void {
    const { world } = this.scene, st = this.scene.edits?.statics;
    for (const c of source.chunks) { source.resources = st?.chunkResources[c] ?? world.resources; break; }
    for (const c of source.chunks) {
      const list = world.casterLists[c], d = list.data, others = createDrawList(list.count);
      for (let o = 0; o < list.count * DRAW_FIELDS; o += DRAW_FIELDS) {
        if (!this.testable(d[o], d[o + 2])) pushDraw(others, d[o], d[o + 1], d[o + 2], d[o + 3], d[o + 4]);
      }
      this.kept[c] = others.count === 0 ? null : [this.bundle(`static.occlusion.chunk${c}`, others, source.resources)];
    }
  }

  /** Takes a chunk out of its source: its candidates are emptied where they are, and a source left bare is freed. */
  private leave(source: Source, chunk: number): void {
    source.chunks.delete(chunk);
    if (source.chunks.size === 0) {
      this.free(source);
      this.sources.delete(source.instances);
      this.waiting.delete(source);
      release(this.scene.mem, source.span);
      return;
    }
    // Its draws name its records; those of neighbouring draws are written as one run.
    const u = source.data, seen = this.seenDraws[chunk], records = u.length / CANDIDATE_WORDS;
    let from = 0, to = 0;
    for (let o = 0; o < seen.length; o += DRAW_FIELDS) {
      const first = seen[o + 3], end = Math.min(records, first + seen[o + 4]);
      if (first !== to) {
        this.empty(source.base + from, to - from);
        from = first;
      }
      to = Math.max(first, end);
      for (let k = first; k < end; k++) {
        if (u[k * CANDIDATE_WORDS + 3] === NONE) continue;
        // A group that no chunk of the source draws any more names a mesh and a material the edit may have freed: every
        // view records the source again without it.
        if (--source.groups[u[k * CANDIDATE_WORDS + 3]].live === 0) source.stamp = this.version;
        u[k * CANDIDATE_WORDS + 3] = NONE;
        source.testable--;
      }
    }
    this.empty(source.base + from, to - from);
  }

  /** Marks records of the pool as holding nothing, which the cull skips. */
  private empty(at: number, records: number): void {
    if (records === 0 || this.candidates === undefined) return;
    const data = new Uint32Array(records * CANDIDATE_WORDS);
    for (let o = 3; o < data.length; o += CANDIDATE_WORDS) data[o] = NONE;
    this.device.queue.writeBuffer(this.candidates, at * CANDIDATE_WORDS * 4, data);
  }

  private free(source: Source): void {
    this.empty(source.base, source.records);
    this.draws.fill(undefined, source.first, source.first + source.draws);
    this.template.fill(0, source.first * 5, (source.first + source.draws) * 5);
    this.recordRanges.give(source.base, source.records);
    this.drawRanges.give(source.first, source.draws);
    this.placeRanges.give(source.orderBase, source.places);
    source.records = source.draws = source.places = 0;
  }

  /** Keeps the source's ranges when what it holds now fits them, else takes others; false when there are none. */
  private place(source: Source): boolean {
    const [records, draws, places] = sizes(source);
    if (records <= source.records && draws <= source.draws && places <= source.places) return true;
    this.free(source);
    const base = this.recordRanges.take(records), first = this.drawRanges.take(draws), orderBase = this.placeRanges.take(places);
    if (base < 0 || first < 0 || orderBase < 0) return false;
    Object.assign(source, { base, first, orderBase, records, draws, places, born: this.version });
    return true;
  }

  /** Lays every source out again, one after another, in buffers that have grown if they had to. */
  private layout(): void {
    const { mem, world } = this.scene, device = this.device;
    const total = [0, 0, 0];
    for (const source of this.sources.values()) sizes(source).forEach((n, i) => { total[i] += n; });
    const edited = this.scene.edits !== null;
    const grown = (room: number, need: number, key: keyof Room, least: number): number =>
      (need <= room ? room : Math.max(least, Math.ceil((edited ? need * 1.5 + SLACK[key] : need) / least) * least));
    const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const records = this.recordRanges, draws = this.drawRanges, places = this.placeRanges;
    const recordRoom = grown(records.room, total[0], 'records', REGION), drawRoom = grown(draws.room, total[1], 'groups', 16);
    if (this.candidates === undefined || recordRoom !== records.room) {
      release(mem, this.candidates ?? null);
      records.room = recordRoom;
      this.candidates = createBuffer(device, mem, 'occlusion candidates', Math.max(REGION, recordRoom) * CANDIDATE_WORDS * 4, STORAGE | GPUBufferUsage.COPY_SRC);
    }
    if (this.startsBuffer === undefined || drawRoom !== draws.room) {
      release(mem, this.startsBuffer ?? null);
      draws.room = drawRoom;
      this.startsBuffer = createBuffer(device, mem, 'occlusion starts', Math.max(16, drawRoom) * 8, STORAGE);
      this.template = new Uint32Array(Math.max(16, drawRoom) * (ARGS_BYTES / 4));
    }
    places.room = grown(places.room, total[2], 'order', REGION);
    this.chunkRoom = grown(this.chunkRoom, world.chunkCount, 'chunks', 16);
    if (this.chunkData.length < this.chunkRoom) this.chunkData = new Uint32Array(this.chunkRoom);
    records.clear(); draws.clear(); places.clear();
    this.draws.length = 0;
    this.template.fill(0);
    for (const source of this.sources.values()) {
      const [r, d, p] = sizes(source);
      Object.assign(source, { base: records.take(r), first: draws.take(d), orderBase: places.take(p), records: r, draws: d, places: p, born: this.version, stamp: this.version });
    }
    this.write([...this.sources.values()]);
    this.stats.layouts++;
  }

  /**
   * Writes these sources' candidates, instance list starts and arguments, and has their world boxes computed, in a
   * submit of its own: an encoder left open would bind buffers that a later source, edit or release() destroys.
   */
  private write(sources: readonly Source[]): void {
    const device = this.device, geometry = this.scene.arena.geometry;
    let encoder: GPUCommandEncoder | undefined, boxes: GPUComputePassEncoder | undefined;
    for (const source of sources) {
      if (source.records === 0) continue;
      // What the range holds past the source's own records is empty.
      const data = new Uint32Array(source.records * CANDIDATE_WORDS);
      for (let o = 3; o < data.length; o += CANDIDATE_WORDS) data[o] = NONE;
      data.set(source.data);
      for (let o = 3; o < data.length; o += CANDIDATE_WORDS) if (data[o] !== NONE) data[o] += source.first;
      device.queue.writeBuffer(this.candidates, source.base * CANDIDATE_WORDS * 4, data);
      const starts = new Uint32Array(source.draws * 2);
      let place = source.orderBase;
      this.draws.fill(undefined, source.first, source.first + source.draws);
      this.template.fill(0, source.first * 5, (source.first + source.draws) * 5);
      source.groups.forEach((g, i) => {
        starts[i * 2] = place;
        starts[i * 2 + 1] = source.base;
        place += Math.ceil(g.count / REGION) * REGION;
        const at = source.first + i;
        this.draws[at] = g;
        this.template[at * 5] = geometry.indexCount[g.geometry];
        this.template[at * 5 + 2] = geometry.firstIndex[g.geometry];
        this.template[at * 5 + 3] = geometry.baseVertex[g.geometry];
      });
      device.queue.writeBuffer(this.startsBuffer, source.first * 8, starts);
      if (boxes === undefined) {
        encoder = device.createCommandEncoder({ label: 'occlusion boxes' });
        boxes = encoder.beginComputePass({ label: 'occlusion boxes' });
        boxes.setPipeline(this.pipelines.box);
      }
      source.span ??= createBuffer(device, this.scene.mem, 'occlusion span', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const length = source.data.length / CANDIDATE_WORDS;
      device.queue.writeBuffer(source.span, 0, Uint32Array.of(source.base, length, 0, 0));
      boxes.setBindGroup(0, device.createBindGroup({
        label: 'occlusion boxes', layout: this.pipelines.boxes,
        entries: [this.candidates, source.instances, source.transforms, source.span].map((b, binding) => ({ binding, resource: { buffer: b } })),
      }));
      dispatch(boxes, length, this.fault.row);
    }
    if (boxes === undefined) return;
    boxes.end();
    device.queue.submit([encoder!.finish()]);
  }

  /** A source's draws: the testable ones by what they bind, the others a bundle a chunk. */
  private group(source: Source): void {
    const { world, arena } = this.scene, geometry = arena.geometry, forward = this.host.forward;
    let records = 0;
    for (const c of source.chunks) {
      const d = world.casterLists[c].data;
      for (let i = 0; i < world.casterLists[c].count; i++) records = Math.max(records, d[i * DRAW_FIELDS + 3] + d[i * DRAW_FIELDS + 4]);
    }
    const byKey = new Map<string, Group>();
    const groupOf = new Array<Group | undefined>(records);
    const chunkOf = new Uint32Array(records);
    for (const c of source.chunks) {
      const list = world.casterLists[c], d = list.data;
      const others = createDrawList(list.count);
      for (let i = 0; i < list.count; i++) {
        const o = i * DRAW_FIELDS;
        const variant = d[o], bindGroup = d[o + 1], g = d[o + 2], first = d[o + 3], count = d[o + 4];
        if (!this.testable(variant, g)) { pushDraw(others, variant, bindGroup, g, first, count); continue; }
        const key = `${variant} ${bindGroup} ${g}`;
        let group = byKey.get(key);
        if (!group) byKey.set(key, group = { variant, bindGroup, geometry: g, occluder: ((variant % 6) >> 1) === 0, count: 0, live: 0 });
        group.count += count;
        group.live += count;
        for (let k = first; k < first + count; k++) { groupOf[k] = group; chunkOf[k] = c; }
      }
      this.kept[c] = others.count === 0 ? null : [this.bundle(`static.occlusion.chunk${c}`, others, source.resources)];
    }
    // Occluders first, then by state, as a chunk orders its draws.
    source.groups = [...byKey.values()].sort((a, b) => Number(b.occluder) - Number(a.occluder)
      || drawOrder(forward, a.variant) - drawOrder(forward, b.variant) || a.bindGroup - b.bindGroup || a.geometry - b.geometry);
    const index = new Map(source.groups.map((g, i) => [g, i]));
    const data = new ArrayBuffer(records * CANDIDATE_WORDS * 4);
    const f = new Float32Array(data), u = new Uint32Array(data);
    let testable = 0;
    for (let k = 0; k < records; k++) {
      const o = k * CANDIDATE_WORDS, group = groupOf[k];
      if (!group) { u[o + 3] = NONE; continue; }
      testable++;
      // The mesh's box; the box shader moves it into the world.
      const mesh = geometry.mesh[group.geometry];
      for (let a = 0; a < 3; a++) { f[o + a] = arena.aabbs[mesh * 6 + a]; f[o + 4 + a] = arena.aabbs[mesh * 6 + 3 + a]; }
      u[o + 3] = index.get(group)!;
      u[o + 7] = chunkOf[k] | (group.occluder ? OCCLUDER : 0) | (arena.twinGeometry[mesh] >= 0 ? SYMMETRIC : 0);
    }
    // With nothing to test it takes no place in the pool.
    source.testable = testable;
    source.data = testable === 0 ? new Uint32Array(0) : u;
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
    // A surface drawn without a depth test shows through what hides its box (render-states.ts).
    if (optional.m?.render?.of(variantWord2(this.host.forward.features, variant))?.test === false) return false;
    return (word & (FEATURE_GLASS | FEATURE_IMPOSTOR | FEATURE_VOLUME_FADE)) === 0;
  }

  private bundle(label: string, list: DrawList, resources: DrawResources): GPURenderBundle {
    const enc = this.device.createRenderBundleEncoder({
      label, colorFormats: this.formats(), depthStencilFormat: DEPTH_FORMAT, sampleCount: this.host.forward.sampleCount,
    });
    encodeDraws(enc, list, 0, list.count, resources);
    return enc.finish();
  }

  /** What the statics' pipelines of the scene's frame set write: the colour, and the extra targets of screen-space effects. */
  private formats(): GPUTextureFormat[] {
    return pipelinesFor(this.host.forward, this.scene.frameSet).inputs?.formats(this.scene.colorFormat) ?? [this.scene.colorFormat];
  }

  private createView(pass: ForwardPass): ViewState {
    const mem = pass.volumeMemory ?? this.scene.mem;
    const device = this.device;
    const uniform = createBuffer(device, mem, 'occlusion uniform', CULL_UNIFORM_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const counters = createBuffer(device, mem, 'occlusion counters', COUNTERS * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
    const levels = createBuffer(device, mem, 'occlusion levels', PYRAMID_LEVELS * 256, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const color = (): GPURenderPassColorAttachment => ({ view: undefined as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store' });
    const depth = (): GPURenderPassDepthStencilAttachment => ({ view: undefined as unknown as GPUTextureView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' });
    const earlyDesc: GPURenderPassDescriptor = { label: 'forward early', colorAttachments: [color()], depthStencilAttachment: depth() };
    const lateDesc: GPURenderPassDescriptor = {
      label: 'forward late', colorAttachments: [{ ...color(), loadOp: 'load' }], depthStencilAttachment: { view: undefined as unknown as GPUTextureView, depthLoadOp: 'load', depthStoreOp: 'store' },
    };
    const cullDesc: GPUComputePassDescriptor = { label: 'occlusion early cull' };
    const buildDesc: GPUComputePassDescriptor = { label: 'occlusion pyramid and late cull' };
    const s: ViewState = {
      uniform, counters, levels, frames: 0, suspended: false, lowSince: 0, turned: 0, version: -1, room: { records: 0, order: 0, groups: 0, chunks: 0 }, sized: [],
      admitted: counters, visible: counters, args: [], order: [], cull: [], drawn: new Map(), bundles: [[], []], covered: new Uint8Array(0), kept: [], waiting: 0, behind: false, pyramid: null, read: null, levelGroups: [], source: null,
      sourceView: null, width: 0, height: 0, levelCount: 0, table: new Uint32Array(PYRAMID_LEVELS * 4), mem, readbacks: [], earlyDesc, lateDesc, cullDesc, buildDesc,
      timer: undefined, extra: null,
    };
    // Only release() walks this list, and the views of released lists took their buffers with them.
    for (let k = this.made.length - 1; k >= 0; k--) if (this.made[k].mem.released) this.made.splice(k, 1);
    this.made.push(s);
    return s;
  }

  /** Buffers of a view that the pool has outgrown are made again, and everything is recorded into them anew. */
  private grow(s: ViewState): boolean {
    const have = s.room;
    const room: Room = { records: this.recordRanges.room, order: this.placeRanges.room, groups: this.drawRanges.room, chunks: this.chunkRoom };
    if (have.records >= room.records && have.order >= room.order && have.groups >= room.groups && have.chunks >= room.chunks) return false;
    // The frames that used the old ones are submitted, so they may go now, as a scene edit's own buffers do.
    for (const b of s.sized) release(s.mem, b);
    s.sized = [];
    s.drawn.clear();
    const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const buffer = (label: string, size: number, usage: number = STORAGE): GPUBuffer => {
      s.sized.push(createBuffer(this.device, s.mem, label, size, usage));
      return s.sized[s.sized.length - 1];
    };
    s.admitted = buffer('occlusion chunks', room.chunks * 4);
    s.visible = buffer('occlusion history', Math.max(REGION, room.records) * 4, STORAGE | GPUBufferUsage.COPY_SRC);
    s.args = ['early', 'late'].map(p => buffer(`occlusion ${p} arguments`, Math.max(16, room.groups) * ARGS_BYTES, STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC));
    s.order = ['early', 'late'].map(p => buffer(`occlusion ${p} instances`, Math.max(REGION, room.order) * 4));
    s.readbacks = Array.from({ length: READBACKS }, () => ({
      buffer: buffer('occlusion readback', COUNTERS * 4 + Math.max(16, room.groups) * ARGS_BYTES * 2, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
      state: 'free' as const, frame: 0, of: 0, groups: 0,
    }));
    Object.assign(have, room);
    return true;
  }

  /**
   * A source in the pool whose bundles the view has not, or has of an earlier state: that of the nearest such chunk in
   * view (`visible` lists them nearest first; near chunks hide the most), else any.
   */
  private stale(s: ViewState, visible: Int32Array, count: number): Source | undefined {
    const behind = (source: Source): boolean => !this.waiting.has(source) && !this.recorded(s, source);
    for (let i = 0; i < count; i++) {
      const source = this.sourceOf[visible[i]];
      if (source !== undefined && behind(source)) return source;
    }
    for (const source of this.sources.values()) if (behind(source)) return source;
    return undefined;
  }

  /** Whether the view has bundles of all the source draws now. */
  private recorded(s: ViewState, source: Source): boolean {
    const drawn = s.drawn.get(source);
    return drawn !== undefined && drawn.stamp === source.stamp && drawn.next >= source.groups.length;
  }

  /**
   * Brings a view towards the pool: records bundles of the sources it lacks and takes waiting ones in, until the
   * frame's time for that is spent; what is left is drawn as without the culling and comes in later frames.
   */
  private catchUp(s: ViewState, pass: ForwardPass, visible: Int32Array, count: number): void {
    if (this.served.has(pass)) {
      this.served.clear();
      this.spent = 0;
    }
    this.served.add(pass);
    this.spent += this.updated;
    this.updated = 0;
    // A frame of play, a view's first one too, takes the budget: what is not recorded yet is drawn as without the culling.
    const budget = this.loading ? Infinity : this.budget;
    this.loading = false;
    let fresh = this.grow(s);
    let last = performance.now();
    for (;;) {
      let source = this.stale(s, visible, count);
      if (!source) {
        source = this.waiting.values().next().value;
        if (!source) break;
        this.take(source);
        fresh = this.grow(s) || fresh;
      } else {
        let drawn = s.drawn.get(source);
        if (drawn?.stamp !== source.stamp) {
          // Records that changed hands start with no history.
          if (!fresh && source.records > 0 && drawn?.born !== source.born) {
            this.device.queue.writeBuffer(s.visible, source.base * 4, new Uint32Array(source.records));
          }
          s.drawn.set(source, drawn = { stamp: source.stamp, born: source.born, bundles: [[], []], next: 0 });
        }
        const from = drawn.next, to = drawn.next = Math.min(source.groups.length, from + RECORD_GROUPS);
        for (let phase = 0; phase < 2; phase++) {
          const bundle = this.record(source, phase, s.args[phase], s.order[phase], from, to);
          if (bundle !== null) drawn.bundles[phase].push(bundle);
        }
      }
      const now = performance.now();
      this.spent += now - last;
      last = now;
      if (this.spent >= budget) break;
    }
    this.tally();
    this.cover(s);
  }

  /** Which chunks the view draws through the pool and which as without the culling, with the bundles and groups of that. */
  private cover(s: ViewState): void {
    const { world } = this.scene;
    const current = new Set<Source>();
    for (const source of s.drawn.keys()) if (!this.sources.has(source.instances)) s.drawn.delete(source);
    for (const source of this.sources.values()) if (!this.waiting.has(source) && this.recorded(s, source)) current.add(source);
    if (s.covered.length < s.room.chunks) s.covered = new Uint8Array(s.room.chunks);
    s.covered.fill(0);
    s.kept.length = world.chunkCount;
    let waiting = 0;
    for (let c = 0; c < world.chunkCount; c++) {
      const source = this.sourceOf[c];
      if (source !== undefined && current.has(source)) {
        s.covered[c] = 1;
        s.kept[c] = this.kept[c];
      } else {
        s.kept[c] = world.opaqueBundles[c];
        if (source !== undefined) waiting++;
      }
    }
    s.waiting = waiting;
    s.behind = current.size < this.sources.size;
    s.bundles = [0, 1].map(phase => [...current].flatMap(source => s.drawn.get(source)!.bundles[phase] ?? []));
    s.cull = [0, 1].map(phase => this.device.createBindGroup({
      label: 'occlusion cull', layout: this.pipelines.cull,
      entries: [s.uniform, this.candidates, this.startsBuffer, s.admitted, s.visible, s.args[phase], s.order[phase], s.counters]
        .map((b, binding) => ({ binding, resource: { buffer: b } })),
    }));
    s.version = this.version;
  }

  /** The indirect draws of one phase of a source's groups `from` to `to` as a bundle, encoded by encodeDraws with each draw turned indirect. */
  private record(source: Source, phase: number, args: GPUBuffer, order: GPUBuffer, from: number, to: number): GPURenderBundle | null {
    const forward = this.host.forward;
    const draws = (i: number): boolean => source.groups[i].live > 0 && (phase === 1 || source.groups[i].occluder);
    let some = false;
    for (let i = from; i < to && !some; i++) some = draws(i);
    if (source.testable === 0 || !some) return null;
    const device = this.device;
    const enc = device.createRenderBundleEncoder({
      label: `static.occlusion.${phase === 0 ? 'early' : 'late'}`, colorFormats: this.formats(), depthStencilFormat: DEPTH_FORMAT, sampleCount: forward.sampleCount,
    });
    const binds: GPUBindGroup[] = [];
    const indirect = {
      setPipeline: (p: GPURenderPipeline) => enc.setPipeline(p),
      // Group 2 is each draw's own (its region of the instance list), set below.
      setBindGroup: (i: number, b: GPUBindGroup) => { if (i !== 2) enc.setBindGroup(i, b); },
      // Indirect draws carry the full base vertex in the argument buffer. Bind from zero even when
      // encodeDraws supplies a window offset for the equivalent direct draw.
      setVertexBuffer: (slot: number, b: GPUBuffer) => enc.setVertexBuffer(slot, b),
      setIndexBuffer: (b: GPUBuffer, format: GPUIndexFormat) => enc.setIndexBuffer(b, format),
      // encodeDraws passes the draw's number as its first instance.
      drawIndexed: (_count: number, _instances: number, _first: number, _base: number, draw: number) => {
        enc.setBindGroup(2, binds[draw]);
        enc.drawIndexedIndirect(args, (source.first + draw) * ARGS_BYTES);
      },
    } as unknown as GPURenderBundleEncoder;
    const list: DrawList = createDrawList(source.groups.length);
    let place = source.orderBase;
    source.groups.forEach((g, i) => {
      const size = Math.ceil(g.count / REGION) * REGION, at = place;
      place += size;
      if (i < from || i >= to || !draws(i)) return;
      binds[i] = device.createBindGroup({
        label: 'draw.static.occlusion', layout: forward.drawLayout,
        entries: [
          { binding: 0, resource: { buffer: source.instances } },
          { binding: 1, resource: { buffer: source.transforms } },
          { binding: 2, resource: { buffer: this.joints } },
          { binding: 3, resource: { buffer: order, offset: at * 4, size: size * 4 } },
        ],
      });
      pushDraw(list, g.variant, g.bindGroup, g.geometry, i, 1);
    });
    encodeDraws(indirect, list, 0, list.count, source.resources);
    return enc.finish();
  }

  /**
   * In place of executeForwardPass (RenderScene.occlusion): the early and the late phase of the statics, then the main
   * pass with what they drew loaded and their draws left out of the chunks' bundles.
   */
  readonly execute: typeof executeForwardPass = (pass, encoder, world, vis, dyn, dynResources, t) => {
    const kept = this.begin(pass, encoder, vis, t, null);
    const bundles = world.opaqueBundles, shared = world as { opaqueBundles: readonly (GPURenderBundle[] | null)[] };
    if (kept !== null) shared.opaqueBundles = kept;
    let drawn: ReturnType<typeof executeForwardPass>;
    try {
      drawn = executeForwardPass(pass, encoder, world, vis, dyn, dynResources, t);
    } finally {
      shared.opaqueBundles = bundles;
      this.restore();
    }
    this.count(encoder);
    return drawn;
  };

  /**
   * The statics' two phases, before a main pass that this sets to load them; returns the chunks' bundles without their
   * draws, or null when the frame is drawn whole. `colors`: the main pass's attachments where it writes more than the
   * scene colour (screen-space effects, render/screen-inputs.ts). end() follows the main pass.
   */
  begin(
    pass: ForwardPass, encoder: GPUCommandEncoder, vis: { readonly visible: Int32Array; readonly visibleCount: number },
    t: RenderTargets, colors: GPURenderPassDescriptor['colorAttachments'] | null,
  ): readonly (GPURenderBundle[] | null)[] | null {
    // A view into a texture (a mirror, a screen in the world) is drawn whole: its targets are its own, and a pyramid and
    // history for it would cost what its few pixels save.
    if (t.copySource) return null;
    // The pyramid samples the main pass's depth: targets made for that arrive with the next frame.
    if ((t.depth!.usage & GPUTextureUsage.TEXTURE_BINDING) === 0) {
      t.depthReadable = t.remake = true;
      return null;
    }
    let s = this.views.get(pass);
    if (!s) this.views.set(pass, s = this.createView(pass));
    this.last = s;
    s.frames++;
    this.collect(s);
    this.stats.suspended = s.suspended;
    this.reportPyramid(s);
    // A suspended view goes on taking in what it lacks between its probes: a probe counts only once nothing is missing.
    const asleep = s.suspended && s.frames % PROBE_EVERY !== 0;
    if (asleep && !s.behind) return null;
    if (this.changed()) {
      const start = performance.now();
      this.update();
      this.updated = performance.now() - start;
    }
    if (s.version !== this.version || s.behind) this.catchUp(s, pass, vis.visible, vis.visibleCount);
    else if (this.served.has(pass)) {
      this.served.clear();
      this.spent = 0;
    }
    this.stats.waiting = s.waiting;
    if (asleep) return null;
    if (this.stats.candidates === 0) return null;
    const main = pass.split ? pass.descA : pass.desc, timed = main.timestampWrites;
    // The main pass's timer spans all of it: the early cull's beginning to the late phase's end. A view of a list has
    // queries only while zorzajs/pass-times runs, and others when it runs again, so they are read from the pass.
    if (s.timer?.querySet !== timed?.querySet) {
      s.cullDesc.timestampWrites = timed && { querySet: timed.querySet, beginningOfPassWriteIndex: timed.beginningOfPassWriteIndex };
      s.timer = timed && { querySet: timed.querySet, endOfPassWriteIndex: timed.endOfPassWriteIndex };
    }
    if (s.suspended) {
      // A suspended view's count: the frame drawn as without the culling, its depth kept, then the late cull alone, whose
      // history the first culled frame after it draws from.
      const last = pass.split ? pass.depthB : pass.desc.depthStencilAttachment!;
      this.probed = s;
      this.probedDepth = last;
      this.probedStore = last.depthStoreOp!;
      this.probedVis = vis;
      this.probedTargets = t;
      last.depthStoreOp = 'store';
      return null;
    }
    const color = (main.colorAttachments as GPURenderPassColorAttachment[])[0], depth = main.depthStencilAttachment!;
    if (colors !== null) this.extraTargets(s, colors as GPURenderPassColorAttachment[]);
    this.prepare(s, vis, t);
    this.phases(encoder, s, t, color, depth);

    this.culled = main;
    this.colorLoad = color.loadOp;
    this.depthLoad = depth.depthLoadOp!;
    this.timed = timed;
    color.loadOp = 'load';
    depth.depthLoadOp = 'load';
    // The end the pass has this frame: a split main pass's part A ends on another query than the one pass.
    if (s.timer) s.timer.endOfPassWriteIndex = timed!.endOfPassWriteIndex;
    main.timestampWrites = s.timer;
    return s.kept;
  }

  /** After the main pass: what begin() set is put back, and a suspended view counts. */
  end(encoder: GPUCommandEncoder): void {
    this.restore();
    this.count(encoder);
  }

  private restore(): void {
    const main = this.culled;
    if (main !== null) {
      (main.colorAttachments as GPURenderPassColorAttachment[])[0].loadOp = this.colorLoad;
      main.depthStencilAttachment!.depthLoadOp = this.depthLoad;
      main.timestampWrites = this.timed;
      this.culled = null;
    }
    if (this.probedDepth !== null) this.probedDepth.depthStoreOp = this.probedStore;
    this.probedDepth = null;
  }

  private count(encoder: GPUCommandEncoder): void {
    const s = this.probed;
    if (s === null) return;
    this.probed = null;
    this.prepare(s, this.probedVis!, this.probedTargets!);
    this.late(encoder, s);
  }

  /** Gives the two phases' passes the extra targets of the main pass, again when those are new (a resize). */
  private extraTargets(s: ViewState, colors: readonly GPURenderPassColorAttachment[]): void {
    if (s.extra === colors[1].view) return;
    s.extra = colors[1].view as GPUTextureView;
    for (const [desc, loadOp] of [[s.earlyDesc, 'clear'], [s.lateDesc, 'load']] as const) {
      const to = desc.colorAttachments as GPURenderPassColorAttachment[];
      to.length = 1;
      for (let k = 1; k < colors.length; k++) to.push({ view: colors[k].view, loadOp, storeOp: 'store', clearValue: colors[k].clearValue });
    }
  }

  /** What both phases and a probe read: the admitted chunks, the reset counts, the pyramid's size and the uniform. */
  private prepare(s: ViewState, vis: { readonly visible: Int32Array; readonly visibleCount: number }, t: RenderTargets): void {
    const queue = this.device.queue;
    this.frame++;
    this.chunkData.fill(0);
    for (let i = 0; i < vis.visibleCount; i++) this.chunkData[vis.visible[i]] = s.covered[vis.visible[i]];
    queue.writeBuffer(s.admitted, 0, this.chunkData, 0, this.scene.world.chunkCount);
    queue.writeBuffer(s.args[0], 0, this.template, 0, this.drawRanges.end * 5);
    queue.writeBuffer(s.args[1], 0, this.template, 0, this.drawRanges.end * 5);
    queue.writeBuffer(s.counters, 0, this.zeros);
    this.sizePyramid(s, t);
    this.uniforms(s);
    queue.writeBuffer(s.uniform, 0, this.uniformData);
  }

  private phases(encoder: GPUCommandEncoder, s: ViewState, t: RenderTargets, color: GPURenderPassColorAttachment, depth: GPURenderPassDepthStencilAttachment): void {
    const early = (s.earlyDesc.colorAttachments as GPURenderPassColorAttachment[])[0], late = (s.lateDesc.colorAttachments as GPURenderPassColorAttachment[])[0];
    early.view = late.view = color.view;
    early.clearValue = color.clearValue;
    s.earlyDesc.depthStencilAttachment!.view = s.lateDesc.depthStencilAttachment!.view = depth.view;
    const c = encoder.beginComputePass(s.cullDesc);
    c.setPipeline(this.pipelines.early);
    c.setBindGroup(0, s.cull[0]);
    c.setBindGroup(1, s.read);
    dispatch(c, this.recordRanges.end, this.fault.row);
    c.end();

    let p = encoder.beginRenderPass(s.earlyDesc);
    setSceneViewport(p, t);
    if (s.bundles[0].length > 0) p.executeBundles(s.bundles[0]);
    p.end();

    this.late(encoder, s);

    p = encoder.beginRenderPass(s.lateDesc);
    setSceneViewport(p, t);
    p.executeBundles(s.bundles[1]);
    p.end();
  }

  /** The pyramid of the depth there is, the late cull against it, and the counts copied out. */
  private late(encoder: GPUCommandEncoder, s: ViewState): void {
    const c = encoder.beginComputePass(s.buildDesc);
    if (!this.fault.stale) this.build(c, s);
    c.setPipeline(this.pipelines.late);
    c.setBindGroup(0, s.cull[1]);
    c.setBindGroup(1, s.read);
    dispatch(c, this.recordRanges.end, this.fault.row);
    c.end();
    if (this.counters || s.suspended || s.frames % SAMPLE_EVERY === 0) this.copyCounters(encoder, s);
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
    f[40] = s.width; f[41] = s.height; f[42] = s.levelCount; f[43] = this.recordRanges.end;
    this.uu[44] = this.fault.limit;
    // The uniform's array is every view's: each puts its own pyramid's table in it.
    this.uu.set(s.table, 48);
  }

  /** The figures of the view being drawn; a view without a pyramid yet leaves the last ones. */
  private reportPyramid(s: ViewState): void {
    if (s.levelCount === 0) return;
    this.stats.pyramidWidth = (s.width + 1) >> 1; this.stats.pyramidHeight = (s.height + 1) >> 1; this.stats.pyramidLevels = s.levelCount;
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
      s.read = device.createBindGroup({ label: 'occlusion pyramid', layout: this.pipelines.read, entries: [{ binding: 0, resource: { buffer: pyramid } }] });
      s.levelGroups = Array.from({ length: PYRAMID_LEVELS }, (_, k) => device.createBindGroup({
        label: 'occlusion level', layout: this.pipelines.level,
        entries: [{ binding: 0, resource: { buffer: pyramid } }, { binding: 1, resource: { buffer: s.levels, offset: k * 256, size: k === 0 ? 16 : 32 } }],
      }));
      resized = true;
    }
    if (resized || s.width !== t.renderWidth || s.height !== t.renderHeight) {
      s.width = t.renderWidth; s.height = t.renderHeight;
      const u = s.table, levels = this.levelData;
      let offset = 0, w = (s.width + 1) >> 1, h = (s.height + 1) >> 1, count = 0;
      levels[0] = s.width; levels[1] = s.height; levels[2] = w; levels[3] = h;
      u.fill(0);
      for (;;) {
        u[count * 4] = offset; u[count * 4 + 1] = w; u[count * 4 + 2] = h;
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
    }
    this.reportPyramid(s);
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
    const args = Math.max(1, this.drawRanges.end) * ARGS_BYTES;
    encoder.copyBufferToBuffer(s.counters, 0, to.buffer, 0, COUNTERS * 4);
    encoder.copyBufferToBuffer(s.args[0], 0, to.buffer, COUNTERS * 4, args);
    encoder.copyBufferToBuffer(s.args[1], 0, to.buffer, COUNTERS * 4 + args, args);
    to.state = 'encoded';
    to.groups = this.drawRanges.end;
    to.frame = this.frame;
    to.of = s.behind ? 0 : s.frames;
  }

  /** Maps what earlier frames submitted; never waits. */
  private collect(s: ViewState): void {
    for (const r of s.readbacks) {
      if (r.state !== 'encoded') continue;
      r.state = 'mapping';
      const frame = r.frame, of = r.of;
      r.buffer.mapAsync(GPUMapMode.READ).then(() => {
        // Released since: with the scene, or for a larger one.
        if (s.mem.released || !s.readbacks.includes(r)) return;
        const words = new Uint32Array(r.buffer.getMappedRange());
        // Counts from before the view last turned say nothing about it now.
        if (of > s.turned) this.weigh(s, of, words[0] - words[1], words[2]);
        if (this.counters && frame >= this.stats.frame) {
          const st = this.stats;
          st.frame = frame;
          st.admitted = words[0]; st.outside = words[1]; st.hidden = words[2]; st.drawnEarly = words[3]; st.drawnLate = words[4]; st.keptNear = words[5];
          let triangles = 0;
          for (let i = 0; i < r.groups; i++) {
            const at = COUNTERS + i * 5, late = COUNTERS + (Math.max(1, r.groups) + i) * 5;
            triangles += (words[at] / 3) * words[at + 1] + (words[late] / 3) * words[late + 1];
          }
          // A probe draws nothing with what it counts.
          if (s.suspended) st.drawnEarly = st.drawnLate = triangles = 0;
          st.triangles = triangles;
        }
        r.buffer.unmap();
        r.state = 'free';
      }, () => { r.state = 'free'; });
    }
  }

  /** Suspends a view whose culling has long hidden next to nothing, and takes it up again when a probe finds more. */
  private weigh(s: ViewState, frame: number, seen: number, hidden: number): void {
    if (s.suspended) {
      if (hidden * 16 < seen || hidden === 0) return;
      s.suspended = false;
    } else {
      if (hidden * 32 >= seen) { s.lowSince = 0; return; }
      if (s.lowSince === 0) s.lowSince = frame;
      if (frame - s.lowSince < IDLE_FRAMES) return;
      s.suspended = true;
    }
    s.lowSince = 0;
    s.turned = s.frames;
  }

  /**
   * The instances the late cull of the view drawn last found hidden. Copies the history and the boxes and waits for
   * the GPU: for diagnostics, not for every frame.
   */
  async readHidden(): Promise<HiddenStatic[]> {
    const s = this.last, out: HiddenStatic[] = [];
    if (s === null || !this.stats.active || s.mem.released) return out;
    const records = this.recordRanges.end;
    if (s.version !== this.version || records === 0) return out;
    const history = records * 4, boxes = records * CANDIDATE_WORDS * 4, draws = this.draws.slice();
    const to = createBuffer(this.device, s.mem, 'occlusion hidden readback', history + boxes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const encoder = this.device.createCommandEncoder({ label: 'occlusion hidden' });
    encoder.copyBufferToBuffer(s.visible, 0, to, 0, history);
    encoder.copyBufferToBuffer(this.candidates, 0, to, history, boxes);
    this.device.queue.submit([encoder.finish()]);
    try {
      await to.mapAsync(GPUMapMode.READ);
      const data = to.getMappedRange();
      const seen = new Uint32Array(data, 0, history / 4), u = new Uint32Array(data, history), f = new Float32Array(data, history);
      for (let k = 0; k < records; k++) {
        const o = k * CANDIDATE_WORDS;
        if (seen[k] !== 2 || u[o + 3] === NONE) continue;
        out.push({ record: k, geometry: draws[u[o + 3]]!.geometry, min: [f[o], f[o + 1], f[o + 2]], max: [f[o + 4], f[o + 5], f[o + 6]] });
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
    const { mem } = this.scene;
    if (!mem.released) {
      release(mem, this.candidates);
      release(mem, this.startsBuffer);
      for (const source of this.sources.values()) release(mem, source.span);
    }
    // A released view list took its buffers with it.
    for (const v of this.made) {
      if (v.mem.released) continue;
      for (const b of [v.uniform, v.counters, v.levels, v.pyramid, ...v.sized]) release(v.mem, b);
      v.readbacks = [];
    }
    this.made.length = 0;
    this.sources.clear();
    this.stats.active = false;
    this.stats.reason = 'removed';
  }
}

/** What the source takes of the pool: records, indirect draws, places in the instance lists. */
function sizes(source: Source): [number, number, number] {
  let places = 0;
  for (const g of source.groups) places += Math.ceil(g.count / REGION) * REGION;
  return [source.data.length / CANDIDATE_WORDS, source.groups.length, places];
}

/** The buffer of that label among a scene's or a chunk's objects (static-world.ts, renderer.ts make one of each). */
function named(objects: Iterable<{ readonly label?: string }>, label: string): GPUBuffer {
  for (const o of objects) if (o.label === label) return o as GPUBuffer;
  return fail(`createOcclusionCulling: the scene has no '${label}' buffer`);
}
