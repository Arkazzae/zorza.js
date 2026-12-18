// The one preallocated stats record (ARCHITECTURE §7), updated every frame.
// Plain numeric fields so automation can JSON it. performance.now() is
// coarsened to 0.1 ms without cross-origin isolation and GPU timestamps to 65.5 µs, so
// per-frame values are noisy: rings of the last RING frames feed means and
// percentiles, refreshed every PERCENTILE_EVERY frames (numeric TypedArray
// sort on a scratch copy: no comparator, no allocation).

const RING = 240;
const PERCENTILE_EVERY = 30;

/** CPU ms per system; `cpuMs` holds the last frame, `cpuMean` the ring mean. */
export interface CpuSplit {
  /** Game update callback. */
  update: number;
  /** Camera, frame uniforms and light upload. */
  frame: number;
  /** Dirty dynamic transform and record uploads (plus the one-off re-sort after spawning). */
  transforms: number;
  /** Static chunk culling, then the fused dynamic pass: cull opaque items, write draw order, merge runs into draws. */
  cull: number;
  /** Blended items: cull, distance keys, radix sort. */
  sort: number;
  /** Blended draw build and the draw-order upload. */
  drawList: number;
  /** Command encoding, bundle execution and submit. */
  encode: number;
  /** Everything the renderer did this frame. */
  render: number;
  /** update + render. */
  total: number;
  /** Shadow views: fitting, per-view chunk and caster culling, change detection, view uploads. */
  shadow: number;
  /** Clustered light assignment and the changed-range upload of the cluster buffers. */
  cluster: number;
  /** Instance lifecycle: the removal flush, the attachment resolver and the anchor projection. */
  lifecycle: number;
  /** Particles (ARCHITECTURE §18): spawning, emitter culling, the CPU sort of sorted kinds and the uploads. */
  particles: number;
}

const SPLIT_COUNT = 13;
/** GPU passes with a ring of their own (StatsHistory.pass). */
const PASS_RINGS = 8;

/** Particles of the frame's scene (ARCHITECTURE §18); all 0 in a scene without SceneOptions.particles. */
export interface ParticleStats {
  /** Emitters that exist, removed ones whose particles still live included. */
  emitters: number;
  /** Particles alive (to 1/240 s: a particle counts until the bucket of its death time is passed; one the ground kills counts to the end of its life). */
  live: number;
  /** Particles the GPU drew this frame: the windows of the emitters in view (sorted kinds: their live particles). */
  drawn: number;
  /** Spawned this frame, and dropped this frame because their emitter's ring was full. */
  spawned: number;
  dropped: number;
  /** Particles of sorted kinds placed and sorted on the CPU this frame. */
  sorted: number;
  /** Draw calls this frame (one per emitter in view with particles). */
  draws: number;
  /** Bytes written with writeBuffer this frame: new particles, sorted orders, the particle clock. */
  uploadBytes: number;
}

export interface Stats {
  frame: number;
  tier: string;
  width: number;
  height: number;
  msaa: number;
  colorFormat: string;
  /**
   * Whether the last frame was drawn straight into the canvas (PostSettings.directOutput), tone-mapped in its solids'
   * fragments with no HDR scene target and no output pass; false when it drew the HDR way.
   */
  direct: boolean;
  /** Interval between the last two frames (wall clock). */
  frameMs: number;
  frameMsP50: number;
  frameMsP95: number;
  frameMsP99: number;
  cpuMs: CpuSplit;
  cpuMean: CpuSplit;
  cpuMsP50: number;
  cpuMsP95: number;
  cpuMsMax: number;
  /**
   * GPU time from timestamp queries (0 when unavailable), a few frames late.
   * main/output: begin→end of each pass; total: first begin → last end (passes overlap on tile GPUs).
   * On a frame that splits the main pass, main spans part A's beginning to part B's end and glass the gap
   * between them (timer slot 6, docs/design/20-custom-shaders.md#frame-slots-and-split-main-pass); glass is 0 on other frames. ambient: the six
   * passes that make the scene's ambient cube (timer slot 7, ARCHITECTURE §23), on the frames that make it; 0 on
   * other frames.
   */
  gpuMs: { main: number; output: number; total: number; shadow: number; bloom: number; dof: number; depth: number; glass: number; ambient: number };
  /** Ring means of the per-pass GPU times (each pass's value is one readback, so single frames are noisy). */
  gpuPassMean: { main: number; output: number; shadow: number; bloom: number; dof: number; depth: number; glass: number; ambient: number };
  gpuMsMean: number;
  gpuMsP50: number;
  gpuMsP95: number;
  timestampQuery: boolean;
  gpuSamples: number;
  /** Clock frame behind gpuMs, zero if no timestamp has arrived. */
  gpuSampleFrame?: number;
  /** View index behind gpuMs. Single-camera frames use 0. No measurement is null. */
  gpuSampleView?: number | null;
  /** Internal resolution (dynamic resolution): fraction of the canvas, and the rendered size. */
  renderScale: number;
  renderWidth: number;
  renderHeight: number;
  /** Lowest render scale used so far, and how many times the dynamic-resolution controller changed the scale. */
  renderScaleMin: number;
  renderScaleChanges: number;
  /** Draw calls issued this frame (inside executed bundles plus dynamic). */
  drawCalls: number;
  staticDraws: number;
  /** Static draws in all chunks, visible or not. */
  staticDrawsTotal: number;
  dynamicDraws: number;
  chunks: number;
  chunksVisible: number;
  bundlesExecuted: number;
  triangles: number;
  staticTriangles: number;
  staticTrianglesTotal: number;
  dynamicTriangles: number;
  instances: number;
  staticInstances: number;
  /** Live dynamic instances, visible submesh items, and instances whose transform was uploaded. */
  dynamicInstances: number;
  dynamicVisible: number;
  dynamicMoved: number;
  culled: number;
  staticMeshesMerged: number;
  lights: number;
  /** Bytes written with writeBuffer this frame (transforms, records, draw order, joints). */
  uploadBytes: number;
  /** Asset textures; render targets are in targetBytes (MSAA targets are transient on tile GPUs but WebGPU still allocates them). */
  textureBytes: number;
  targetBytes: number;
  bufferBytes: number;
  pipelines: number;
  lateCompiles: number;
  gpuErrors: number;
  /** CPU ms of the last createScene (upload, merge, bundle recording). */
  sceneBuildMs: number;
  /** Set by the host page: ms from navigation start to the first rendered frames. */
  readyMs: number;
  /** Shadow views allocated (a spot is 1, a point light 6, a cascaded directional light one per cascade). */
  shadowViews: number;
  /** Views whose live tile was rewritten this frame (cache copy + dynamic casters). */
  shadowViewsUpdated: number;
  /** Views whose static casters were re-rendered into the cache this frame (cache misses). */
  shadowStaticRenders: number;
  /** Draw calls in shadow passes this frame (inside executed bundles plus dynamic casters). */
  shadowDraws: number;
  shadowPasses: number;
  /** Since scene start: view-frames that reused cached static depth / that re-rendered it / that cost nothing at all. */
  shadowCacheHits: number;
  shadowCacheMisses: number;
  shadowViewsIdle: number;
  /** shadowCacheHits / (hits + misses). */
  shadowCacheHitRate: number;
  /** Bytes of the live and cached shadow atlases. */
  shadowBytes: number;
  /** 1 when the clustered light walk was used this frame, 0 for the flat loop. */
  clustered: number;
  clusterEntries: number;
  /** Light-cluster pairs dropped because the index list was full (the frame falls back to the flat loop). */
  clusterOverflow: number;
  clusterUploadBytes: number;
  /** Instance lifecycle (ARCHITECTURE §15): live instances, slots allocated (null slot excluded) and free for reuse. */
  instancesAlive: number;
  instanceSlots: number;
  instanceSlotsFree: number;
  /** Spawned and removed this frame, and rebuilds of the sorted dynamic list since scene start. */
  instancesSpawned: number;
  instancesRemoved: number;
  dynamicSortRebuilds: number;
  /** Times since scene start a slot's generation wrapped: from then on a handle kept that long could name a newer instance (§15). */
  instanceGenerationWraps: number;
  /** Attachment rows, rows the resolver looked at this frame (0 when no parent moved) and rows it recomputed. */
  attachments: number;
  attachmentsVisited: number;
  attachmentsResolved: number;
  /**
   * Rows recomputed this frame under a stretched parent whose true transform has shear, which the child's rotation and
   * per-axis scale leave out (ARCHITECTURE §15, Attachments): never silent.
   */
  attachmentsSheared: number;
  /** HTML labels registered and shown after this frame's projection. */
  anchors: number;
  anchorsVisible: number;
  /** 1 on frames that split the main pass (docs/design/20-custom-shaders.md#frame-slots-and-split-main-pass; never under knobs.opaqueColor 'previous'). */
  opaqueColor: number;
  /** 1 on frames that made part A's depth single-sampled between the parts for a part-B reader. */
  opaqueDepth: number;
  /** Bytes of the opaqueColor target, every level (0 until an opaque colour capture; also in targetBytes). */
  opaqueColorBytes: number;
  /** Particles (ARCHITECTURE §18). Their draws, triangles and bytes are also in drawCalls, triangles and uploadBytes. */
  particles: ParticleStats;
  /**
   * Temporal antialiasing this frame (PostSettings.taa; zero when it did not run): frames since its history started
   * afresh (0 on such a frame) and the projection's sub-pixel jitter in pixels of the render target.
   */
  taa: { historyFrames: number; jitterX: number; jitterY: number };
}

export interface StatsHistory {
  readonly frame: Float64Array;
  readonly gpu: Float64Array;
  /** RING samples per CPU split field. */
  readonly split: Float64Array;
  /** RING samples per GPU pass (main, output, shadow, bloom, dof, depth, glass, ambient). */
  readonly pass: Float64Array;
  readonly scratch: Float64Array;
  /** The ring means as recordFrame computes them: CPU splits, GPU passes, then the GPU total. */
  readonly means: Float64Array;
  index: number;
  filled: number;
}

function split(): CpuSplit {
  return { update: 0, frame: 0, transforms: 0, cull: 0, sort: 0, drawList: 0, encode: 0, render: 0, total: 0, shadow: 0, cluster: 0, lifecycle: 0, particles: 0 };
}

export function createStats(): Stats {
  return {
    frame: 0, tier: '', width: 0, height: 0, msaa: 0, colorFormat: '', direct: false,
    frameMs: 0, frameMsP50: 0, frameMsP95: 0, frameMsP99: 0,
    cpuMs: split(), cpuMean: split(), cpuMsP50: 0, cpuMsP95: 0, cpuMsMax: 0,
    gpuMs: { main: 0, output: 0, total: 0, shadow: 0, bloom: 0, dof: 0, depth: 0, glass: 0, ambient: 0 },
    gpuPassMean: { main: 0, output: 0, shadow: 0, bloom: 0, dof: 0, depth: 0, glass: 0, ambient: 0 }, gpuMsMean: 0, gpuMsP50: 0, gpuMsP95: 0, timestampQuery: false, gpuSamples: 0, gpuSampleFrame: 0, gpuSampleView: null,
    renderScale: 1, renderWidth: 0, renderHeight: 0, renderScaleMin: 1, renderScaleChanges: 0,
    drawCalls: 0, staticDraws: 0, staticDrawsTotal: 0, dynamicDraws: 0, chunks: 0, chunksVisible: 0, bundlesExecuted: 0,
    triangles: 0, staticTriangles: 0, staticTrianglesTotal: 0, dynamicTriangles: 0,
    instances: 0, staticInstances: 0, dynamicInstances: 0, dynamicVisible: 0, dynamicMoved: 0, culled: 0, staticMeshesMerged: 0,
    lights: 0, uploadBytes: 0, textureBytes: 0, targetBytes: 0, bufferBytes: 0, pipelines: 0, lateCompiles: 0, gpuErrors: 0,
    sceneBuildMs: 0, readyMs: 0,
    shadowViews: 0, shadowViewsUpdated: 0, shadowStaticRenders: 0, shadowDraws: 0, shadowPasses: 0,
    shadowCacheHits: 0, shadowCacheMisses: 0, shadowViewsIdle: 0, shadowCacheHitRate: 0, shadowBytes: 0,
    clustered: 0, clusterEntries: 0, clusterOverflow: 0, clusterUploadBytes: 0,
    instancesAlive: 0, instanceSlots: 0, instanceSlotsFree: 0, instancesSpawned: 0, instancesRemoved: 0, dynamicSortRebuilds: 0, instanceGenerationWraps: 0,
    attachments: 0, attachmentsVisited: 0, attachmentsResolved: 0, attachmentsSheared: 0, anchors: 0, anchorsVisible: 0,
    opaqueColor: 0, opaqueDepth: 0, opaqueColorBytes: 0,
    particles: { emitters: 0, live: 0, drawn: 0, spawned: 0, dropped: 0, sorted: 0, draws: 0, uploadBytes: 0 },
    taa: { historyFrames: 0, jitterX: 0, jitterY: 0 },
  };
}

export function createStatsHistory(): StatsHistory {
  return {
    frame: new Float64Array(RING), gpu: new Float64Array(RING), split: new Float64Array(RING * SPLIT_COUNT),
    pass: new Float64Array(RING * PASS_RINGS),
    scratch: new Float64Array(RING), means: new Float64Array(SPLIT_COUNT + PASS_RINGS + 1), index: 0, filled: 0,
  };
}

/** Sorts the `filled` samples of one ring into scratch, Infinity after them. */
function sortRing(h: StatsHistory, ring: Float64Array, offset: number): void {
  const n = h.filled, s = h.scratch;
  for (let i = 0; i < RING; i++) s[i] = i < n ? ring[offset + i] : Infinity;
  s.sort();
}

/** Where the p-quantile of `n` sorted samples is (n ≥ 1). */
function rank(n: number, p: number): number {
  return Math.min(n - 1, Math.floor(p * n));
}

/** The means of `count` consecutive rings of `ring` into h.means from `first`. */
function ringMeans(h: StatsHistory, ring: Float64Array, count: number, first: number): void {
  const n = h.filled;
  for (let k = 0; k < count; k++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += ring[k * RING + i];
    h.means[first + k] = n > 0 ? sum / n : 0;
  }
}

/** Pushes the frame's samples and refreshes means and percentiles periodically. */
export function recordFrame(stats: Stats, h: StatsHistory): void {
  const i = h.index;
  h.frame[i] = stats.frameMs;
  h.gpu[i] = stats.gpuMs.total;
  const cpu = stats.cpuMs;
  h.split[0 * RING + i] = cpu.update;
  h.split[1 * RING + i] = cpu.frame;
  h.split[2 * RING + i] = cpu.transforms;
  h.split[3 * RING + i] = cpu.cull;
  h.split[4 * RING + i] = cpu.sort;
  h.split[5 * RING + i] = cpu.drawList;
  h.split[6 * RING + i] = cpu.encode;
  h.split[7 * RING + i] = cpu.render;
  h.split[8 * RING + i] = cpu.total;
  h.split[9 * RING + i] = cpu.shadow;
  h.split[10 * RING + i] = cpu.cluster;
  h.split[11 * RING + i] = cpu.lifecycle;
  h.split[12 * RING + i] = cpu.particles;
  h.pass[i] = stats.gpuMs.main;
  h.pass[RING + i] = stats.gpuMs.output;
  h.pass[2 * RING + i] = stats.gpuMs.shadow;
  h.pass[3 * RING + i] = stats.gpuMs.bloom;
  h.pass[4 * RING + i] = stats.gpuMs.dof;
  h.pass[5 * RING + i] = stats.gpuMs.depth;
  h.pass[6 * RING + i] = stats.gpuMs.glass;
  h.pass[7 * RING + i] = stats.gpuMs.ambient;
  h.index = (i + 1) % RING;
  if (h.filled < RING) h.filled++;
  if (stats.frame % PERCENTILE_EVERY !== 0) return;
  // Each value goes from a typed array straight into its field. A helper that returns a double hands it back boxed
  // (16 B) wherever V8 does not inline the call, and the 30 values here did so every PERCENTILE_EVERY frames. One
  // sort serves each ring's percentiles. h.filled is at least 1 here.
  const n = h.filled, s = h.scratch, mu = h.means;
  sortRing(h, h.frame, 0);
  stats.frameMsP50 = s[rank(n, 0.5)];
  stats.frameMsP95 = s[rank(n, 0.95)];
  stats.frameMsP99 = s[rank(n, 0.99)];
  ringMeans(h, h.split, SPLIT_COUNT, 0);
  ringMeans(h, h.pass, PASS_RINGS, SPLIT_COUNT);
  ringMeans(h, h.gpu, 1, SPLIT_COUNT + PASS_RINGS);
  const m = stats.cpuMean;
  m.update = mu[0];
  m.frame = mu[1];
  m.transforms = mu[2];
  m.cull = mu[3];
  m.sort = mu[4];
  m.drawList = mu[5];
  m.encode = mu[6];
  m.render = mu[7];
  m.total = mu[8];
  m.shadow = mu[9];
  m.cluster = mu[10];
  m.lifecycle = mu[11];
  m.particles = mu[12];
  const g = stats.gpuPassMean;
  g.main = mu[SPLIT_COUNT];
  g.output = mu[SPLIT_COUNT + 1];
  g.shadow = mu[SPLIT_COUNT + 2];
  g.bloom = mu[SPLIT_COUNT + 3];
  g.dof = mu[SPLIT_COUNT + 4];
  g.depth = mu[SPLIT_COUNT + 5];
  g.glass = mu[SPLIT_COUNT + 6];
  g.ambient = mu[SPLIT_COUNT + 7];
  stats.gpuMsMean = mu[SPLIT_COUNT + PASS_RINGS];
  sortRing(h, h.split, 8 * RING);
  stats.cpuMsP50 = s[rank(n, 0.5)];
  stats.cpuMsP95 = s[rank(n, 0.95)];
  stats.cpuMsMax = s[rank(n, 1)];
  sortRing(h, h.gpu, 0);
  stats.gpuMsP50 = s[rank(n, 0.5)];
  stats.gpuMsP95 = s[rank(n, 0.95)];
}
