// Camera views on WebGPU (plan 0.6.0, camera views and destinations): one frame draws an ordered list of views of a
// scene, each a camera into the canvas or a view target (TextureDesc.target), inside a rectangle of output pixels.
// src/scene-contract/views.ts plans the list (rectangles, which targets each view samples, what to resolve before it); this
// module gives each view what a frame draws with and draws them in order.
//
// Each view draws as a single-camera frame does, with renderFrame, through a renderer of its own: an object whose
// prototype is the engine's renderer and whose targets, forward pass, post chain, output pass, timer and memory scope
// are the view's. So a view sees its camera's aspect, culling, light clusters, shadow cascades, post-processing and the
// sizes its rectangle gives, and the engine's pipelines, caches, frame uniform and stats. Each view is its own
// submission: the frame uniform, the clusters and the draw order are written for a view before it is encoded, and
// queue writes run in order with submissions, so every view reads its own. The scene's update, edits and uploads
// happened before the first view (Engine.frameViews); later views find nothing left to upload.
//
// A canvas view runs its post chain and output pass into its rectangle (viewport and scissor), the frame's first
// canvas view clearing the canvas and later ones loading it, so a view leaves the pixels outside its rectangle as it
// found them. A target view renders at its full size and copies its resolved scene colour, scene-linear (no exposure,
// tone mapping or display conversion), into its rectangle of the target: that copy is the resolve a later view's
// material sampling the target waits for, as it is in an earlier submission. What a view draws: the statics and
// instances whose visibility bits its camera's mask admits; shadows and light channels ignore the masks.
//
// The resources of the views (targets, post textures and buffers) live in a memory scope of the list's, released with
// it (releaseRenderViews). A list is planned again when the canvas changes size or an instance starts drawing with a
// material that samples a target with bits the plan did not know (dynamic-draws.ts targetBits): a list that would now
// sample a target it draws into, or sample it before it is drawn, then fails before anything is drawn.
//
// Particles move once a frame, with the first view drawn; each view culls, sorts and draws them for its own camera
// (src/fx/particle-system.ts). Not yet: per-pass GPU times; a view has a span only (renderer.ts).

import { fail } from '../core/assert.ts';
import { beginLoad, endLoad, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createMemory, releaseScope, type GpuMemory } from '../gpu/resources.ts';
import type { GpuViewSample } from '../gpu/gpu-sample.ts';
import { watchView } from '../gpu/view-watch.ts';
import { createGpuTimer, type GpuTimer } from '../gpu/timestamps.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { enterView, leaveView, viewHistory, type ViewHistory } from './temporal-view.ts';
import { planViews, setViewMask, sumParticles } from './view-plan.ts';
import { ALL_VISIBILITY, CANVAS, type ViewDesc, type ViewPlan, type ViewRect } from '../scene-contract/views.ts';
import { initForwardPass, type ForwardPass } from './forward-pass.ts';
import type { OutputPass } from './output-pass.ts';
import { createPostChain, initBloomEffect, initDofEffect, PASS_COUNT, type PostChain } from './post-chain.ts';
import { renderFrame, type FrameTime, type Renderer, type RenderScene, type ViewDestination, type ViewSpan } from './renderer.ts';
import { initDepthResolve } from './post-depth-pass.ts';
import { createTargets } from './targets.ts';
import { createViewRecord, type ViewRecordWriter } from './taa-math.ts';
import { temporalViewCopy } from '../../shaders/taa-view-copy.wgsl.ts';

/** One camera view: its camera, its destination (CANVAS or a view target's ordinal), rectangle and mask. */
export interface RenderViewSpec extends ViewDesc {
  readonly pointerMatrix?: Float32Array;
  readonly camera: Camera;
  /** backend.ts ViewSpec.lent. */
  readonly lent?: { readonly width: number; readonly height: number; readonly texture: unknown };
  /** Whether this frame's draw leaves the scene's volumes out (CameraView.volumes), read every frame. */
  readonly hideVolumes?: boolean;
  /** backend.ts ViewSpec.clip and .values. */
  readonly clip?: { enter(): void; leave(): void };
  readonly values?: { enter(): void; leave(): void };
}

interface ViewSlot {
  readonly r: Renderer;
  readonly dest: { width: number; height: number; x: number; y: number; mask: number; texture: GPUTexture | null; clear: boolean; fresh: boolean };
  readonly history: ViewHistory;
  /** The view's GPU span (live), or null with timestamps off (ViewList.gpu). */
  readonly gpu: GpuViewSample | null;
  /** The view's record (ViewList.record), written by its frames. */
  readonly record: ViewRecordWriter;
  /**
   * The chunks the view's last frame drew, nearest its camera first, and how many (renderer.ts orderNearFirst): each
   * camera starts its sort from its own last order, so it stays linear however far apart the cameras are. renderViews
   * lends them to the scene while the view draws.
   */
  order: { nearOrder: Int32Array; nearCount: number };
}

export interface RenderViews {
  scene: RenderScene | null;
  readonly specs: readonly RenderViewSpec[];
  plan: ViewPlan;
  readonly slots: readonly ViewSlot[];
  /** The views' resources: a child scope of the renderer's, released with the list. */
  readonly mem: GpuMemory;
  /** What the plan was made for: the canvas size and the dynamic instances' target bits (targetBitsVersion). */
  canvasWidth: number;
  canvasHeight: number;
  bitsVersion: number;
  released: boolean;
  setMask(index: number, mask: number): void;
}

/** The plan's inputs: each target's size, and the union of the bits of its static and dynamic samplers. */
function planFor(r: Renderer, scene: RenderScene, specs: readonly RenderViewSpec[]): ViewPlan {
  const canvas = r.gpu.canvas;
  const targets = [...scene.viewTargets, ...specs.flatMap((v) => v.lent ?? [])].map((t) => ({ width: t.width, height: t.height }));
  const dyn = scene.dynamic.targetBits;
  const samplers = Uint32Array.from(scene.viewStaticBits, (b, t) => (b | (dyn[t] ?? 0)) >>> 0);
  return planViews(specs, { width: canvas.width, height: canvas.height }, targets, samplers);
}

/**
 * Prepares an ordered list of camera views of `scene` (load time, or when the game changes the list or a mask): checks
 * and plans it (planViews, which fails naming the view), then makes each view's targets, passes and post chain. A list
 * that fails keeps nothing, so the game keeps drawing with the last list that did not.
 */
export async function prepareRenderViews(r: Renderer, scene: RenderScene, specs: readonly RenderViewSpec[]): Promise<RenderViews> {
  if (!Array.isArray(specs) || specs.length === 0) fail('views: give at least one view');
  specs.forEach((v, i) => {
    if (v === null || typeof v !== 'object' || v.camera === null || typeof v.camera !== 'object') fail(`view ${i}: needs a camera`);
  });
  // Keep the plan's own inputs. A resize or a new target sampler while the pipelines
  // load must still make the first frame replan before any view draws.
  const { width: canvasWidth, height: canvasHeight } = r.gpu.canvas;
  const bitsVersion = scene.dynamic.targetBitsVersion;
  const plan = planFor(r, scene, specs);
  if (specs.some((v) => v.destination !== CANVAS) && scene.colorFormat !== r.colorFormat) {
    fail('views: a scene with display-space fog has no scene-linear colour to give a view target');
  }
  const mem = createMemory(r.mem);
  try {
    const slots: ViewSlot[] = [];
    beginLoad(r.cache);
    try {
      for (let i = 0; i < specs.length; i++) {
        watchView?.(mem, i);
        slots.push(await makeSlot(r, scene, specs[i], i, plan.rects[i], mem));
      }
      watchView?.(mem, -1);
      // A list with a temporal view: the materials showing a view target sample it without the frame's jitter.
      if (scene.viewTargets.length > 0 && specs.some((v) => v.temporalScale !== undefined)) {
        await (await import('./view-unjitter-webgpu.ts')).unjitterScene(r, scene);
      }
    } finally {
      endLoad(r.cache);
    }
    const list: RenderViews = {
      scene, specs, plan, slots, mem, canvasWidth, canvasHeight, bitsVersion, released: false,
      setMask: (index, mask) => setViewMask(list, index, mask),
    };
    return list;
  } catch (e) {
    releaseScope(mem);
    throw e;
  }
}

// A view's span is its timer and two empty passes that write its timestamps.
function viewSpan(timer: GpuTimer): ViewSpan {
  const querySet = timer.querySet!;
  const begin: GPUComputePassDescriptor = { label: 'view span begin', timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } };
  const end: GPUComputePassDescriptor = { label: 'view span end', timestampWrites: { querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 } };
  return {
    timer,
    begin(encoder) { encoder.beginComputePass(begin).end(); },
    end(encoder) {
      encoder.beginComputePass(end).end();
      timer.frameMask = 3;
      return timer;
    },
  };
}

/** A view's renderer: the engine's, with the view's targets, forward pass, post chain, output pass, timer and memory. */
async function makeSlot(r: Renderer, scene: RenderScene, spec: RenderViewSpec, index: number, rect: ViewRect, mem: GpuMemory): Promise<ViewSlot> {
  const toTarget = spec.destination !== CANVAS;
  const temporal = spec.temporalScale !== undefined;
  const knobs = r.knobs, sampleCount = r.forward.sampleCount;
  // A target view keeps its full size and copies its colour out (COPY_SRC); a canvas view renders at the render scale.
  const targets = createTargets(scene.colorFormat, sampleCount, toTarget ? 1 : knobs.maxRenderScale, temporal || knobs.depthOfField, toTarget);
  targets.copyDepth = temporal;
  // A canvas view of a scene whose screen hook reads depth runs its pass (screen-depth-pass.ts) on these targets.
  targets.screenHook = !toTarget && scene.screen?.values.def.depth === true;
  // The view's passes write no timestamps of their own; its span does (renderer.ts).
  const timer = createGpuTimer(r.device, mem, false, PASS_COUNT);
  const span = r.timer.enabled ? viewSpan(createGpuTimer(r.device, mem, true, 2, index)) : null;
  const fpass: ForwardPass = initForwardPass(undefined, r.transparent ? 0 : 1);
  // The bundle batch arrays are scratch the renderer sized for the scene (scene build): views draw one after another.
  (fpass as { batches: GPURenderBundle[][] }).batches = r.fpass.batches;
  fpass.pending = r.fpass.pending;
  // The scene's volume pass keeps targets for each view's (volume-pass.ts TargetSlot), released with the list.
  fpass.volumeMemory = mem;
  const own = createPostChain(r.device, mem, knobs, r.post.black, timer, r.post);
  // Inherit live settings. A texture presents linear radiance to its consumer, so resolve only the
  // temporal signal and keep exposure, bloom and lens blur for the final canvas.
  const settings = temporal ? Object.assign(Object.create(r.post.settings), { taa: true }) : r.post.settings;
  if (temporal && toTarget) {
    own.dynresConfig.maxScale = 1;
    Object.assign(settings, { renderScale: spec.temporalScale, dynamicResolution: false, bloom: 0, autoExposure: false, depthOfField: false });
  }
  const post: PostChain = { ...own, settings };
  fpass.post = post;
  await initPostPipelines(r.cache, post, scene.colorFormat, sampleCount, r.transparent);
  const color: GPURenderPassColorAttachment = { ...r.output.color };
  const output: OutputPass = { ...r.output, bindGroup: null, color, desc: { label: 'output view', colorAttachments: [color] } };
  const view = Object.create(r) as Renderer;
  const record = createViewRecord();
  // The targets are in the scene's colour format, so they are also what renderFrame takes for a scene whose format is
  // not the renderer's (display-space fog): the frame draws into the targets made here, depth copy included.
  Object.assign(view, {
    mem, targets, hdrTargets: targets, displayTargets: targets, fpass, post, output, timer, span, record,
  });
  // For whatever reads the view's depth: its resolve, a screen pass, an outline made before or after the list.
  if (post.depth === null && sampleCount > 1) post.depth = await initDepthResolve(r.cache);
  if (temporal) {
    const { loadTaaFrame } = await import('./taa-frame.ts');
    const copy = toTarget && spec.temporalScale === 1 ? temporalViewCopy : undefined;
    await loadTaaFrame(view, scene.colorFormat, copy);
    if (post.taa !== null) {
      post.taa.viewScale = spec.temporalScale!;
      await post.taa.forScene(scene);
      // First-person layers made before the view move in it from its first frame.
      for (const layer of r.firstPersonLayers ?? []) await layer.prepareMovers(post.taa);
    }
  }
  return {
    r: view,
    dest: { width: rect.width, height: rect.height, x: rect.x, y: rect.y, mask: (spec.mask ?? ALL_VISIBILITY) >>> 0, texture: null, clear: false, fresh: false },
    history: viewHistory(spec.temporalScale),
    gpu: span?.timer ?? null,
    record,
    order: { nearOrder: new Int32Array(scene.nearOrder.length), nearCount: 0 },
  };
}

/**
 * Draws the prepared views in order, each from its camera (one frame's simulation, already updated). Plans the list
 * again first when the canvas changed size or a dynamic instance started sampling a target with new bits, and fails
 * before drawing if the list no longer holds. Allocation-free on frames that plan nothing.
 */
export function renderViews(r: Renderer, views: RenderViews, t: FrameTime): void {
  const scene = views.scene;
  if (scene === null) fail('frameViews: the view list was released');
  const canvas = r.gpu.canvas, dyn = scene.dynamic;
  if (canvas.width !== views.canvasWidth || canvas.height !== views.canvasHeight || dyn.targetBitsVersion !== views.bitsVersion) {
    const plan = planFor(r, scene, views.specs);
    views.plan = plan;
    views.canvasWidth = canvas.width; views.canvasHeight = canvas.height; views.bitsVersion = dyn.targetBitsVersion;
    for (let i = 0; i < views.slots.length; i++) {
      const d = views.slots[i].dest, rect = plan.rects[i];
      // A view whose rectangle changes size starts its history again.
      if (d.width !== rect.width || d.height !== rect.height) views.slots[i].history.frames = 0;
    }
  }
  r.post.taa?.views?.(views);
  // The first view uploads this frame's poses. Every mover pass needs the previous poses; the camera's own resolve
  // keeps those it last drew.
  const own = r.post.taa;
  if (own !== null && own.width !== 0 && own.scene === scene) own.snapshot(scene, true);
  for (let i = 0; i < views.slots.length; i++) views.slots[i].r.post.taa?.snapshot(scene);
  const stats = r.stats;
  let draws = 0, triangles = 0, staticDraws = 0, dynamicDraws = 0, firstCanvas = true;
  let visible = 0, moved = 0, culled = 0, uploads = 0, dynamicTriangles = 0, staticTriangles = 0, particles = 0;
  for (let i = 0; i < views.slots.length; i++) {
    const slot = views.slots[i], spec = views.specs[i], rect = views.plan.rects[i], d = slot.dest;
    d.width = rect.width; d.height = rect.height; d.x = rect.x; d.y = rect.y;
    d.texture = spec.destination === CANVAS ? null : (spec.lent?.texture as GPUTexture | undefined) ?? scene.viewTargets[spec.destination].texture;
    d.clear = spec.destination === CANVAS && firstCanvas;
    watchView?.(views.mem, i, t.frame);
    if (spec.destination === CANVAS) firstCanvas = false;
    d.fresh = slot.history.frames === 0;
    // A view below full scale resolves into its whole rectangle: its jitter sequence lengthens with the ratio.
    const taa = slot.r.post.taa;
    if (taa !== null) taa.outputWidth = taa.viewScale > 0 && taa.viewScale < 1 ? rect.width : 0;
    shareLut(r.post, slot.r.post);
    if (scene.effects !== null) scene.effects.mask = d.mask;
    const saved = enterView(stats, slot.history);
    // The view's chunk order in place of the scene's (a single-camera frame's), then back: a sort that reallocates for a
    // new chunk count leaves its arrays with the view.
    const sceneOrder = scene.nearOrder, sceneCount = scene.nearCount, own = slot.order;
    scene.nearOrder = own.nearOrder; scene.nearCount = own.nearCount;
    try {
      scene.shadows.others = views.slots.length - 1;
      if (scene.volumes !== undefined) scene.volumes.hidden = spec.hideVolumes === true;
      spec.values?.enter();
      spec.clip?.enter();
      renderFrame(slot.r, scene, spec.camera, t, undefined, d as ViewDestination);
      spec.pointerMatrix?.set(spec.camera.invViewProj);
    } finally {
      scene.shadows.others = 0;
      spec.clip?.leave();
      spec.values?.leave();
      if (scene.volumes !== undefined) scene.volumes.hidden = false;
      leaveView(stats, saved, slot.history);
      own.nearOrder = scene.nearOrder; own.nearCount = scene.nearCount;
      scene.nearOrder = sceneOrder; scene.nearCount = sceneCount;
    }
    if (views.released) return;
    slot.history.frames++;
    sumParticles(i, stats.particles);
    draws += stats.drawCalls; triangles += stats.triangles; staticDraws += stats.staticDraws; dynamicDraws += stats.dynamicDraws;
    visible += stats.dynamicVisible; moved += stats.dynamicMoved; culled += stats.culled;
    particles += stats.cpuMs.particles; uploads += stats.uploadBytes; dynamicTriangles += stats.dynamicTriangles; staticTriangles += stats.staticTriangles;
  }
  // The frame's counts are every view's; the sizes and per-pass times are the last view's. Memory is the engine's (a
  // view's renderer reports its own scope).
  stats.drawCalls = draws; stats.triangles = triangles; stats.staticDraws = staticDraws; stats.dynamicDraws = dynamicDraws;
  stats.dynamicVisible = visible; stats.dynamicMoved = moved; stats.culled = culled;
  stats.instances = stats.staticInstances + visible;
  stats.uploadBytes = uploads; stats.dynamicTriangles = dynamicTriangles; stats.staticTriangles = staticTriangles;
  stats.cpuMs.particles = particles;
  stats.textureBytes = r.mem.textureBytes; stats.targetBytes = r.mem.targetBytes; stats.bufferBytes = r.mem.bufferBytes;
}

/** The engine's colour LUT (Engine.setColorLut), which every view's output pass grades with. */
function shareLut(from: PostChain, to: PostChain): void {
  if (to.lutView === from.lutView) return;
  to.lut = from.lut; to.lutDesc = from.lutDesc; to.lutView = from.lutView; to.lutSize = from.lutSize; to.lutNeutral = from.lutNeutral;
  to.inputs.lutView = from.lutView;
  to.outputDirty = true;
}

/** Resets view `index`'s history (a camera cut): only that view's. */
export function cutRenderView(views: RenderViews, index: number): void {
  if (!(Number.isInteger(index) && index >= 0 && index < views.slots.length)) fail(`cutView: view ${index} out of range (the list has ${views.slots.length})`);
  views.slots[index].history.frames = 0;
  views.slots[index].record.invalidate('cut');
}

/** A view's history (frames drawn since made or cut), for checks. */
export function renderViewHistory(views: RenderViews, index: number): Readonly<ViewHistory> {
  return views.slots[index].history;
}

/** Releases what the views made (their targets, post textures and buffers). Safe to call twice. */
export function releaseRenderViews(views: RenderViews): void {
  if (views.released) return;
  views.released = true;
  const scene = views.scene;
  views.scene = null;
  for (const slot of views.slots) {
    slot.record.invalidate('released');
    if (scene !== null) slot.r.post.taa?.releaseScene(scene);
  }
  for (const slot of views.slots) {
    const span = slot.r.span;
    if (span !== null) span.timer.released = true;
  }
  releaseScope(views.mem);
}

/** Compiles every post pipeline the knobs allow. Load time. `transparent`: a transparent canvas's variants. */
async function initPostPipelines(cache: PipelineCache, chain: PostChain, colorFormat: GPUTextureFormat, sampleCount: number, transparent = false): Promise<void> {
  const k = chain.knobs;
  const [, , depth] = await Promise.all([
    initBloomEffect(cache, chain, colorFormat, transparent), initDofEffect(cache, chain),
    k.depthOfField && sampleCount > 1 ? initDepthResolve(cache) : Promise.resolve(null),
  ]);
  chain.depth = depth;
}
