// The forward HDR renderer. createRenderer compiles every pipeline the engine
// will ever use; createRenderScene uploads content and records one pair of
// render bundles per static chunk; renderFrame is the allocation-free
// per-frame path:
//   ambient check → camera + frame uniforms → lights → static chunk culling →
//   dynamic transforms/cull/sort/draw order → joints → shadow passes → the
//   ambient passes on a frame that changed the ambient light (environment.ts) →
//   forward pass (visible bundles + dynamic draws, MSAA resolve) → post chain
//   (post-chain.ts) → output pass.

import type { SceneDepth } from './scene-depth.ts';
import type { initSceneEdits } from './edit-build.ts';
import type { TextureDecoder } from './texture-decode.ts';
import type { Gpu } from '../gpu/gpu.ts';
import { beginLoad, createPipelineCache, endLoad, freeze, issueChecked, shaderChecks, type Issue, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createMemory, releaseScope, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import type { GpuIrradianceGrid } from './irradiance-grid-webgpu.ts';
import type { IrradianceGridSource } from './irradiance-grid.ts';
import { createBufferWithData, replaceBuffer } from '../gpu/resources-webgpu.ts';
import { createMipGenerator, type MipGenerator } from '../gpu/mipmaps.ts';
import type { ViewRecordWriter } from './taa-math.ts';
import { afterSubmitTimer, createGpuTimer, resolveTimer, type GpuTimer } from '../gpu/timestamps.ts';
import { fail } from '../core/assert.ts';
import { DEFAULT_MAX_INSTANCES } from '../core/handle.ts';
import { checkCameraMask, updateCameraSize, type Camera } from '../scene-contract/camera.ts';
import type { MeshDesc, SceneContent } from '../scene-contract/content-types.ts';
import { checkStatics, DEFAULT_CLEAR_COLOR, resolveContent, type ResolvedContent, type ResolvedMaterial, type ResolvedTexture, checkViewContent } from './content-defaults.ts';
import {
  createForwardPipelines, DISPLAY_COLOR_FORMAT, ensureForwardVariants, ensureMorphLayouts, materialLayoutFor, pipelinesFor, type ForwardPipelines,
} from './forward-pipelines.ts';
import { forwardVariantsFor, loadHookTools, usesGeometryHooks, usesScreenHook, planStretch } from './forward-variants.ts';
import {
  F_CAMERA, F_COUNTS, F_EXPOSURE, F_INV_VIEW_PROJ, F_JITTER, F_LAYERS, F_OUTPUT, F_POST, F_PROJ, F_SHADOW_ATLAS, F_TIME, F_VIEW, F_VIEW_PROJ, F_VIEWPORT, LIGHT_LAYERS, type FrameUniforms,
} from './material-layout.ts';
import { createFrameUniforms, uploadFrameUniforms } from './frame-uniforms-webgpu.ts';
import { lightCount, writeLight, type LightList, type Lamped } from './lights.ts';
import { createLightList, uploadLights } from './lights-webgpu.ts';
import {
  checkMaterialOverride, coatCode, declaresCoat, declaresOptional, geometryFeatures, impostorFeatures, materialFeatures, ALPHA_BLEND, FEATURE_GLASS,
  type ExtensionTextures, type MaterialSet, materialHookIds, type MaterialHook, EDITABLE_MATERIALS, materialOptions, needsMaterialOptions,
} from './materials.ts';
import { createMaterialDefaults, createMaterialSet, uploadMaterialParams, type MaterialDefaults } from './materials-webgpu.ts';
import type { MeshArena } from './meshes.ts';
import { createMeshArena } from './meshes-webgpu.ts';
import { loadPositionGrid } from './vertex-layout.ts';
import type { ArenaFree, ArenaPool, ArenaRange } from './arena-pages.ts';
import type { FrameResources } from './environment.ts';
import { createFrameResources, uploadLightmaps, writeEnvironment } from './environment-webgpu.ts';
import { createEnvironmentStore, type Environment, type EnvironmentBinding, type EnvironmentStore } from './environments.ts';
import { buildStaticWorld, cullChunks, planStatics, type StaticWorld, type StaticWorldInput } from './static-world.ts';
import { CULL_HIERARCHY, materialMerges, useHierarchy } from './static-merge.ts';
import type { CutoffDesc } from './cutoff.ts';
import type { StaticChunks } from './static-edits.ts';
import { prepareDynamicAt, roughGlassVisible, spawnStatics, type DynamicSet, type WebGpuDynamicStores, allocateJointRange, IDENTITY_JOINTS, JOINT_FLOATS } from './dynamic-draws.ts';
import { createDynamicSet, enableDynamicMorph, setDynamicJointBuffer } from './dynamic-draws-webgpu.ts';
import { loadMorph } from './morph-load.ts';
import type { DrawResources } from './draw-list.ts';
import type { PipelineTable } from './pipeline-table.ts';
import { CLEARCOAT_TEXTURES, FRAME_GROUP, MATERIAL_GROUP, SPECULAR_TEXTURES } from './bindings.ts';
import type { InstanceFieldLayout, InstanceFieldsDesc } from './instance-fields.ts';
import { initGlassMipPipeline, type GlassMipPipeline } from './glass-mip-pass.ts';
import type { LineRenderer } from './line-pass.ts';
import { createTargets, resizeTargets, setRenderSize, type RenderTargets } from './targets.ts';
import { ALL_VISIBILITY, DEFAULT_VISIBILITY } from '../scene-contract/views.ts';
import {
  createPostChain, executePost, initBloomEffect, initDofEffect, preparePost, PASS_AMBIENT, PASS_COUNT,
  type PostChain,
} from './post-chain.ts';
import { toneMapperId } from './post-settings.ts';
import { displayClearAt } from './material-layout.ts';
import {
  createSplitRequest, executeForwardPass, initForwardPass, prepareBundleBatches, prepareSplit, releaseBundleBatches,
  resizeForwardPass, setClearColor, type ChunkVisibility, type ForwardPass, type LateDraws, type SplitRequest,
} from './forward-pass.ts';
import { executeOutputPass, initOutputPass, resizeOutputPass, type OutputPass } from './output-pass.ts';
import { initDepthResolve } from './post-depth-pass.ts';
import type { ScreenChain } from './screen-chain.ts';
import type { WebGpuWater } from './water-webgpu.ts';
import type { SceneScreen } from './screen-output.ts';
import type { ScreenHookDef, ScreenHookDesc } from './screen-hooks.ts';
import type { ScreenChainPlan } from './screen-chain-plan.ts';
import { copyPassTimes } from './pass-timers.ts';
import { createStats, createStatsHistory, recordFrame, type Stats, type StatsHistory } from './stats.ts';
import type { QualityKnobs } from './quality.ts';
import { F_DIRECTIONAL } from './material-layout.ts';
import { createShadowPipelines, ensureShadowHook, ensureShadowMorph, ensureShadowStretch, fillShadowDepth, type ShadowPipelines } from './shadow-pipelines.ts';
import type { ScreenPassDesc, HookDef, HookDesc } from './hook-core.ts';
import type { ShaderDesc } from './material-shaders.ts';
import { loadCoatText, loadGlassText } from '../../shaders/forward.wgsl.ts';
import { checkSceneOpen, type EditHooks, type FrameTime, type RenderOutputOverride, type SceneCore } from './backend.ts';
// The benchmark's output handoff lives with the backend interface; the bench and its test import it from here.
export { attachRenderOutput, takeRenderOutput, type FrameTime, type RenderOutputOverride } from './backend.ts';
export { forwardVariantsFor } from './forward-variants.ts';
import { createShadowSystem, type ShadowSystem } from './shadow-maps.ts';
import { clustersPossible, createClusterLights, updateClusters, type ClusterLights, type LightCulling } from './cluster-lights.ts';
import { CONDITIONS, FRAME_NO_SHADOWS, FRAME_VOLUME_GLASS, FRAME_VOLUME_FADE, sceneFrameSet } from './forward-frame.ts';
import type { DirectScene } from './direct-pass.ts';
import { recordShadowBundles } from './static-world.ts';
import { createFog, writeFogUniforms, type Fog, type FogDesc, type FogSpace } from './fog.ts';
import {
  createAmbientCube, encodeAmbient, initAmbientPass, prepareAmbient, type AmbientCube, type AmbientPass,
} from './ambient-pass.ts';
import { createAmbient, type Ambient, type AmbientDesc } from './environment.ts';
import type { VolumeDesc } from './volume-fields.ts';
import type { GpuVolumes } from './volume-pass.ts';

/** Default static chunk edge in metres. */
export const DEFAULT_CHUNK_SIZE = 16;
/**
 * The joint rows' usage: GPUBufferUsage.STORAGE | COPY_DST | COPY_SRC (temporal antialiasing copies last frame's,
 * taa-frame.ts), as numbers: no WebGPU global at module load.
 */
const JOINT_USAGE = 0x80 | 0x8 | 0x4;

export const PASS_MAIN = 0;
export const PASS_OUTPUT = 1;
/** All shadow passes of a frame: first begin → last end (shadow-maps.ts). */
export const PASS_SHADOW = 2;

export interface RendererOptions {
  timestamps?: boolean;
  /** A transparent canvas (EngineOptions.transparent): alpha-carrying scene colour, cleared to 0, a premultiplied output. */
  transparent?: boolean;
}

export interface Renderer {
  readonly gpu: Gpu;
  readonly device: GPUDevice;
  readonly cache: PipelineCache;
  readonly mem: GpuMemory;
  readonly knobs: QualityKnobs;
  readonly colorFormat: GPUTextureFormat;
  /** The canvas is composited premultiplied: the scene clears to alpha 0 and keeps its coverage (RendererOptions). */
  readonly transparent: boolean;
  readonly forward: ForwardPipelines;
  /** Depth-only shadow pipelines: null until shadowsReady settles, and always without shadow maps. */
  shadowPipelines: ShadowPipelines | null;
  /** The shadow pipelines issued at the start (null when the tier has no shadow maps); a scene that casts awaits them. */
  readonly shadowsReady: Promise<ShadowPipelines> | null;
  /** Set when startup settles, before any scene exists. */
  output: OutputPass;
  /** Screen hooks by name, for the engine's life (screen-hooks.ts; SceneOptions.screen). */
  readonly screenHooks: Map<string, ScreenHookDef>;
  /** Post chain: dynamic resolution, bloom, depth of field, auto exposure, the post settings and LUT. */
  readonly post: PostChain;
  /** The pipeline that makes scenes' ambient cubes (environment.ts). Set when startup settles. */
  ambient: AmbientPass;
  /**
   * The engine's pipelines every scene needs (output, ambient, mips, the depth resolve) and the compilation reports of their
   * modules: issued by createRenderer, awaited by each createScene. A failure rejects every createScene with its text
   * and is reported once (reportError).
   */
  readonly startup: Promise<void>;
  /**
   * The effects' pipelines once issued (ensureEffects): they settle, failed or not, and never reject. `queue` holds the
   * pipelines of effects nobody asked for, issued one a frame (issueNext). `issueRest` and `issueNext`, called by the
   * frames of the engine or of a view, act on the engine's own chain (a view's renderer shares this record and has a
   * chain of its own).
   */
  readonly effects: {
    bloom: Promise<void> | null; dof: Promise<void> | null; issuedAll: boolean;
    readonly queue: EffectIssue[]; readonly issueRest: () => void; readonly issueNext: () => void;
  };
  /** Reports a problem found during a frame without throwing: the engine's onError (Gpu.onError), else the console. */
  readonly reportError: (message: string) => void;
  readonly mips: MipGenerator;
  readonly frame: FrameUniforms;
  readonly res: FrameResources;
  readonly environments: EnvironmentStore;
  readonly defaults: MaterialDefaults;
  /** Active render targets. A second set is needed only for display fog on compact HDR adapters. */
  targets: RenderTargets;
  readonly hdrTargets: RenderTargets;
  displayTargets: RenderTargets | null;
  readonly fpass: ForwardPass;
  readonly timer: GpuTimer;
  /** A camera view's GPU span (views-webgpu.ts), or null: a single-camera frame's is its timer's. */
  readonly span: ViewSpan | null;
  /** A camera view's record (taa-math.ts), or null: a single camera's is its temporal resolve's, once loaded. */
  readonly record: ViewRecordWriter | null;
  readonly stats: Stats;
  readonly history: StatsHistory;
  readonly canvasTextures: (GPUTexture | null)[];
  readonly canvasViews: (GPUTextureView | null)[];
  canvasSlot: number;
  /** Temporal antialiasing's load (loadTaa), once started; null before. */
  taaLoading: Promise<void> | null;
  readonly submitList: GPUCommandBuffer[];
  /** zorzajs/first-person: the layers of this renderer's scenes, for what arrives later (the upscaler). */
  firstPersonLayers?: Set<import('./first-person.ts').WebGpuLayer>;
}

export async function createRenderer(gpu: Gpu, knobs: QualityKnobs, opts: RendererOptions = {}): Promise<Renderer> {
  const device = gpu.device;
  const cache = createPipelineCache(device);
  const mem = createMemory();
  // rg11b10ufloat has no alpha channel: a transparent canvas keeps its coverage in rgba16float.
  const transparent = opts.transparent ?? false;
  const colorFormat: GPUTextureFormat = gpu.caps.hdrCompact && !transparent ? 'rg11b10ufloat' : 'rgba16float';
  const sampleCount = knobs.msaa;
  const timer = createGpuTimer(device, mem, gpu.caps.timestampQuery && opts.timestamps !== false, PASS_COUNT);
  const frame = createFrameUniforms(device, mem);
  const res = createFrameResources(device, mem);
  const post = createPostChain(device, mem, knobs, res.black.createView(), timer);
  // The engine's pipelines, in three groups; the start awaits none of them, so createEngine resolves once the device is
  // up and the scene's download and build overlap their compilation:
  // - issued early, here: output, ambient, mips and the depth resolve, which every scene needs (startup), and the shadow
  //   depth set, which a scene with a shadow-casting light needs (shadowsReady). createScene awaits them.
  // - needed by a scene: its forward variants, which createScene compiles (ensureForwardVariants). None here.
  // - needed by a setting: bloom with auto exposure, and depth of field (ensureEffects). createScene
  //   awaits those whose setting is on then; the first frame's submit issues those turned on since, then the rest, to
  //   compile in the background. The settings are plain fields: nothing watches a write.
  const forward = createForwardPipelines(cache, colorFormat, sampleCount, gpu.format);
  const mips = createMipGenerator(cache);
  const shadowsReady = knobs.shadowMapSize > 0 ? issueChecked(cache, () => createShadowPipelines(cache, forward)) : null;
  const passes = Promise.all([
    initOutputPass(cache, gpu.format, frame.buffer, timer.writes[PASS_OUTPUT], transparent), initAmbientPass(cache),
    // The scene depth resolve (MSAA): depth of field, temporal antialiasing, soft particles, the split pass and depth
    // screen hooks read the resolved depth.
    knobs.depthOfField && sampleCount > 1 ? initDepthResolve(cache) : Promise.resolve(null),
  ]);
  passes.catch(() => {}); // awaited by startup, after the compilation reports (clearer errors)
  shadowsReady?.catch(() => {}); // awaited by the scenes that cast
  const checks = shaderChecks(cache);
  checks.catch(() => {});
  writeEnvironment(device, res);
  const startup = (async () => {
    await checks;
    const [output, ambient, depth] = await passes;
    await mips.ready;
    return { output, ambient, depth };
  })();
  // Scenes add the forward variants their materials need while they load; the cache is frozen at
  // the first frame (renderFrame), and anything compiled after it is a hitch and is counted.
  const stats = createStats();
  stats.msaa = sampleCount;
  stats.colorFormat = colorFormat;
  stats.timestampQuery = timer.enabled;
  const targets = createTargets(colorFormat, sampleCount, knobs.maxRenderScale, knobs.depthOfField);
  const r: Renderer = {
    gpu, device, cache, mem, knobs, colorFormat, transparent, forward, shadowPipelines: null, shadowsReady, screenHooks: new Map(), post, mips, frame, res,
    output: null as unknown as OutputPass, ambient: null as unknown as AmbientPass,
    startup: startup.then((made) => { r.output = made.output; r.ambient = made.ambient; post.depth = made.depth; }),
    effects: {
      bloom: null, dof: null, issuedAll: false, queue: [],
      issueRest: () => {
        // Those whose setting is on now (turned on after createScene) at once, the rest queued.
        void ensureEffects(r, post.settings.bloom > 0 || post.settings.autoExposure, post.settings.depthOfField);
        void ensureEffects(r, true, true, true);
      },
      issueNext: () => {
        // An effect turned on takes all it still needs at once; otherwise one pipeline.
        const queue = r.effects.queue, left = queue.length;
        issueQueued(queue, post.settings.bloom > 0 || post.settings.autoExposure, post.settings.depthOfField);
        if (queue.length === left) queue.shift()!.run();
      },
    },
    environments: createEnvironmentStore(device, mem, res, mips, knobs.environmentSize, () => { stats.textureBytes = mem.textureBytes; }),
    reportError: (message: string): void => {
      if (gpu.onError !== null) gpu.onError(message);
      else console.error('[zorza]', message);
    },
    defaults: createMaterialDefaults(device, mem, knobs.anisotropy),
    targets, hdrTargets: targets, displayTargets: null,
    fpass: initForwardPass(timer.writes[PASS_MAIN], transparent ? 0 : 1),
    timer, span: null, record: null, stats, history: createStatsHistory(),
    canvasTextures: [null, null, null], canvasViews: [null, null, null], canvasSlot: 0, taaLoading: null,
    submitList: [null as unknown as GPUCommandBuffer],
  };
  shadowsReady?.then((sp) => { r.shadowPipelines = sp; }, () => {});
  // An engine that never makes a scene still hears of a failure, once; each createScene rejects with it too. A lost
  // device has reported itself (gpu.ts).
  Promise.all([r.startup, shadowsReady]).catch((error: unknown) => {
    if (!mem.released && !gpu.lost) r.reportError(error instanceof Error ? error.message : String(error));
  });
  return r;
}

/** A pipeline of an effect nobody asked for yet, waiting for its frame (Renderer.effects.queue). */
interface EffectIssue {
  readonly effect: 'bloom' | 'dof';
  readonly run: () => void;
}

/** Issues, in order, the queued pipelines of the effects wanted. */
function issueQueued(queue: EffectIssue[], bloom: boolean, dof: boolean): void {
  for (let i = 0; i < queue.length;) {
    const q = queue[i];
    if (q.effect === 'bloom' ? bloom : dof) { queue.splice(i, 1); q.run(); } else i++;
  }
}

/**
 * Issues the pipelines of the effects asked for that are not issued yet, as load work (never a late compile), and
 * settles when they exist. Bloom brings auto exposure, as the knobs allow. A failure is reported once and leaves the
 * effect off: preparePost draws without a member that is null. `paced`: each pipeline, with its shader module, waits
 * in the queue for a frame of its own (issueNext); otherwise all are issued now, those already queued included.
 */
export function ensureEffects(r: Renderer, bloom: boolean, dof: boolean, paced = false): Promise<unknown> {
  const e = r.effects, cache = r.cache;
  if (r.mem.released) return Promise.resolve();
  if (!paced) issueQueued(e.queue, bloom, dof);
  const load = (effect: EffectIssue['effect'], init: (issue: Issue) => Promise<void>): Promise<void> => {
    const now: Issue = (make) => issueChecked(cache, make);
    const issue: Issue = paced
      ? (make) => new Promise((resolve, reject) => { e.queue.push({ effect, run: () => { now(make).then(resolve, reject); } }); })
      : now;
    let made: Promise<void>;
    try { made = init(issue); } catch (error) { made = Promise.reject(error); }
    return made.catch((error: unknown) => {
      if (!r.mem.released && !r.gpu.lost) r.reportError(error instanceof Error ? error.message : String(error));
    });
  };
  if (bloom && e.bloom === null && r.knobs.bloomMips > 0) e.bloom = load('bloom', (issue) => initBloomEffect(cache, r.post, r.colorFormat, r.transparent, issue));
  if (dof && e.dof === null && r.knobs.depthOfField) e.dof = load('dof', (issue) => initDofEffect(cache, r.post, issue));
  return Promise.all([bloom ? e.bloom : null, dof ? e.dof : null]);
}

export interface SceneOptions {
  /** Coverage needs to know whether a scene's particle kinds request it. */
  particles?: readonly { readonly volumeFade?: boolean }[];
  /**
   * Fixed set of oriented density boxes, allocated during scene creation.
   * @experimental Volumetric media are unqualified in 0.7.0.
   */
  volumes?: readonly VolumeDesc[];
  /**
   * Makes the scene ready for volumes added later (zorzajs/volumes): glass and volumeFade materials are compiled to
   * read them. Without it they never receive a volume that is added.
   * @experimental
   */
  reserveVolumes?: boolean;
  /**
   * One world-space grid or a weighted set. Lit opaque and masked materials with hooks opt in via HookDesc.receiveIrradianceGrid.
   */
  irradianceGrid?: IrradianceGridSource;
  /**
   * Portable shader hooks its materials may name (MaterialDesc.hook; src/render/hooks.ts HookDesc): WGSL `vertex` and
   * `surface` functions composed into the engine's forward and shadow pipelines. Registered for the engine's life:
   * another scene may give the same name only with the same description. Checked by the portable subset and by
   * the active backend's compiler while the scene loads. WebGL 2 translates the reachable stages to GLSL ES.
   */
  hooks?: readonly HookDesc[];
  /**
   * Custom material definitions its materials may name (MaterialDesc.shader; src/render/material-shaders.ts
   * ShaderDesc; RFC 20 rung 2): WGSL vertex and fragment programs drawn with the engine's instancing, batching, light
   * walk, shadows and fog. Registered for the engine's life with the hooks, by name. WebGPU only so far.
   */
  shaders?: readonly ShaderDesc[];
  /**
   * A screen hook (src/render/screen-hooks.ts ScreenHookDesc): WGSL `distort`, `grade` and `display` functions fused
   * into the output pass, which draws the scene with a pipeline of its own (one per hook, made while the scene loads)
   * and no added pass (a hook with depth draws as a pass of its own). Registered for the engine's life by name, like
   * `hooks`. Not with display-space fog when it grades. Not run under the benchmarks' internal output override. Both
   * backends (WebGL 2: gl/screen-hooks.ts).
   * Given as a list (ScreenPassDesc), it is a chain of passes with named inputs and outputs (screen-chain-plan.ts),
   * planned once here: each a pass of its own.
   */
  screen?: ScreenHookDesc | readonly ScreenPassDesc[];
  /** Values of the screen hook's parameters, by name (scene.screen.params changes them); the others are 0. */
  screenParams?: Readonly<Record<string, number | readonly number[]>>;
  /**
   * Named floats every instance carries beyond `user`, in order (instance-fields.ts): each a type ('f32' up to
   * 'vec4f') or { type, default }, 16 floats at most. Spawns, statics and Scene.setField set them; portable hooks
   * read them (HookDesc.instance).
   */
  instanceFields?: InstanceFieldsDesc;
  /**
   * Which materials the scene has programs for, on which meshes. 'all' (the default): every material on every kind of
   * mesh the scene has (layout, vertex colours, morph targets, second UV set), since `add` and `setMaterial` may
   * combine any two later. A list: each mesh's own materials, the statics' overrides and the [mesh, material] pairs it
   * names, each by index or name, so [] is what is placed. A program serves every mesh of its kind. An `add` or
   * `setMaterial` that asks for a missing one throws and names the entry to add; an edit adds what its meshes and
   * statics use, and what SceneEdit.materialPairs names.
   */
  materialPairs?: 'all' | readonly import('./material-pairs.ts').MaterialPair[];
  /**
   * The scene can be edited after it is built (Scene.edit, RFC 22): the renderer keeps the content's descriptions and
   * builds its buffers so that an edit can grow and write them. Default false: Scene.edit throws.
   */
  editable?: boolean;
  /** Initial dynamic instance capacity (grows on spawn; default 1024). */
  dynamicCapacity?: number;
  /**
   * The most dynamic instances alive at once (default: the larger of 65 535 and dynamicCapacity).
   * It fixes how a handle's 30 bits are split (src/core/handle.ts): 65 535 leaves 14 generation bits,
   * so a slot's handles repeat after 16 383 reuses of that slot; 131 071 leaves 13 bits (8 191 reuses);
   * 1 048 575 leaves 10 (1 023). Spawning beyond it fails.
   */
  maxInstances?: number;
  /** Initial joint capacity beyond the identity block (grows on allocateJoints; default 1024). */
  jointCapacity?: number;
  /** Light list capacity (default max(64, content lights)). */
  maxLights?: number;
  /**
   * How many spot and point lights may have shadows in this scene (a whole number, 0 or more), in place of the tier's 2
   * or 4. 'low' has no shadows whatever it says. The 32 shadow views stay the limit (a spot takes 1, a point light 6,
   * a sun 1 per cascade), and every view costs atlas memory: ShadowDesc.resolution is the way to pay less.
   */
  shadowCasters?: number;
  /** Merge singleton static meshes per chunk and material (default true). */
  mergeStatics?: boolean;
  /**
   * Camera views leave out what is too small or too far (cutoff.ts; off by default). On WebGPU statics are cut a chunk
   * at a time, on WebGL 2 a static instance at a time; shadows and picking see everything.
   */
  cutoff?: CutoffDesc;
  /** Optional per-view occlusion for cluster instances. Supply opaque quads using zorzajs/cluster-lod. */
  clusterVisibility?: import('../core/cluster-lod.ts').ClusterVisibilitySource;
  /** Edge of the static chunk grid in metres (default 16). Chunks are culled and drawn as units. */
  chunkSize?: number;
  /**
   * Keep meshes on the GPU even when every placement of them was merged into static geometry
   * (default false: they are not uploaded twice; spawning one then fails at load).
   */
  keepMergedSources?: boolean;
  /**
   * How fragments find their local lights: 'flat' walks the whole light list, 'clustered' a froxel
   * grid built on the CPU each frame, 'auto' (default) picks clusters from CLUSTER_THRESHOLD local lights. WebGL 2
   * loads them only where maxLights is named, or content lights are, CLUSTER_THRESHOLD or more, or for 'clustered'.
   */
  lightCulling?: LightCulling;
  /**
   * Exponential-squared fog with a live Scene.fog (ARCHITECTURE §17; fog.ts).
   * Choose linear HDR (default) or display sRGB when building the scene. MaterialDesc.fog can exempt a material.
   */
  fog?: FogDesc;
  /**
   * The hemisphere ambient light's first values (ARCHITECTURE §23; environment.ts): sky and ground (linear RGB, default
   * white), intensity (a directional light's units, default 0: off) and direction (towards the sky, default +Y). Every
   * scene has the live record Scene.ambient. When ambient light and the environment are off, both contribute zero.
   */
  ambient?: AmbientDesc;
  /** Shared diffuse and specular environment from this engine. Defaults to its studio. */
  environment?: Environment;
  /**
   * Set true to enable unequal scales and mirrors on every mesh, or set stretch on individual meshes
   * (Instance.scale). Every instance of a listed mesh draws through its stretch twin (ratios 1 until set: 12 multiplies
   * and one load more per vertex than an instance of an unlisted mesh); the stretch and mirror twin pipelines (every
   * material on each layout of them) are compiled while the scene loads, and the dynamic set gets the stretch region
   * (16 B per slot). Instances of unlisted meshes use uniform scale. The default is no listed meshes. Statics placed
   * with three scales get their twins independently of this option. Use 'static' for fixed placements with
   * uniform-only spawns. Editable worlds keep all variants.
   */
  stretch?: boolean | 'static';
  /**
   * The scene draws points and lines (Scene.createLines): their pipelines (WebGPU) or programs (WebGL 2) are made while
   * it loads. Default false: a scene without it makes nothing for them, and Scene.createLines throws.
   */
  lines?: boolean;
  /**
   * False: the picking copies keep no uv0, and MeshHit.uv is 0, 0. Saves 4 B a vertex of the pickable meshes.
   * Default true. From 0.9.0.
   */
  pickUv?: boolean;
  /**
   * Hooks of `hooks` the scene's line sets may name (LineSetOptions.hook; line-hooks.ts): each a vertex hook without a
   * surface function, attributes, instance fields or textures. Their line pipelines are made while the scene loads,
   * beside the others. Needs `lines`.
   */
  lineHooks?: readonly string[];
  /**
   * What every hook of the scene shares, by the names they declare. `textures`: each material naming a hook with that
   * texture, an edit's too, samples this texture of the content (its index in `textures`) and may not give its own in
   * hookTextures. `values`: the start values of HookDesc.shared (0 where none is given; setHookShared writes them).
   */
  hookShared?: { textures?: Readonly<Record<string, number>>; values?: Readonly<Record<string, number | ArrayLike<number>>> };
}

/**
 * What a scene draws beyond its content: its particles (ARCHITECTURE §18, src/fx), which the engine sets after the
 * build. renderFrame prepares it once the camera is final, before it decides whether the main pass splits, and draws
 * it at the end of the main pass; the stats it keeps are written by prepare.
 */
export interface SceneEffects extends LateDraws {
  /** A camera view's mask over the emitters' visibility bits, for the next prepare. */
  mask: number;
  /** Spawns, uploads, culls and sorts for this frame; writes stats.particles. */
  prepare(camera: Camera, t: FrameTime): void;
  /** Set by prepare: something drawn this frame reads part A's depth (a soft particle in view). */
  readonly wantsDepth: boolean;
  /** Set by prepare: this frame's draw calls, triangles, bytes written and CPU ms. */
  readonly draws: number;
  readonly triangles: number;
  readonly uploadBytes: number;
  readonly ms: number;
}

export interface RenderScene {
  readonly backend: 'webgpu';
  /** The engine's unjitter hook, once a temporal view of a view target re-keyed the scene (view-unjitter.ts). */
  unjitter?: number;
  /** Set by createOcclusionCulling (zorzajs/occlusion): draws the main pass in executeForwardPass's place. */
  occlusion?: typeof executeForwardPass;
  /** Set by createDecals (zorzajs/decals): makes its buffer what this frame's camera draws; views of `mask` only. */
  decals?: (camera: Camera, view?: { readonly mask: number }) => void;
  /** Set by createWaters (zorzajs/water); null while it loads. */
  water?: WebGpuWater | null;
  /** Colour attachment format shared by the scene's pipelines and bundles. */
  readonly colorFormat: GPUTextureFormat;
  /** The scene's GPU memory scope (a child of the renderer's): everything the scene created, released by releaseRenderScene. */
  readonly mem: GpuMemory;
  readonly arena: MeshArena<GPUBuffer>;
  readonly materials: MaterialSet<GPUBuffer, GPUBindGroup>;
  /** The scene's instance fields (SceneOptions.instanceFields), or null. */
  readonly fieldLayout: InstanceFieldLayout | null;
  readonly textures: GPUTexture[];
  readonly world: StaticWorld;
  readonly vis: ChunkVisibility;
  /** Per chunk: centre, for ordering blend chunks. */
  readonly chunkCenter: Float32Array;
  /** What the scene's forward pipelines leave out (forward-frame.ts): their set in ForwardPipelines.byFrame. */
  readonly frameSet: number;
  /**
   * What the scene draws with on frames that go straight into the canvas (direct-pass.ts), or null: not prepared, or
   * never drawn that way.
   */
  direct: DirectScene | null;
  /** The variants drawing straight into the canvas compiles, or null when the scene never draws that way. */
  readonly directVariants: Set<number> | null;
  /** Set once preparing `direct` in the background has started: it starts once. */
  directStarted: boolean;
  /**
   * The chunks the last frame drew, nearest its eye first (cullStatic), and how many: this frame's visible chunks start
   * in that order, so sorting them is linear while the camera moves. A camera view keeps its own (views-webgpu.ts).
   */
  nearOrder: Int32Array;
  nearCount: number;
  /** Per chunk, the stamp of the last cull that kept it (cullStatic), and the last stamp given. */
  chunkMark: Uint32Array;
  chunkMarkValue: number;
  /** Moves the near-first insertion sort made since the scene was built (orderNearFirst): a test reads it. */
  chunkSortShifts: number;
  readonly blendDistance: Float32Array;
  readonly dynamic: DynamicSet<WebGpuDynamicStores>;
  readonly hasBlendedGlass: boolean;
  readonly roughGlass: { materials: Uint8Array; mipPipeline: GlassMipPipeline } | null;
  readonly lights: LightList<GPUBuffer>;
  /** Shadow views, atlases and their per-frame state. */
  readonly shadows: ShadowSystem;
  /** Light clusters (group 0 bindings 8 and 9). */
  readonly clusters: ClusterLights;
  /** What asks this scene's frames to split the main pass (forward-pass.ts; test switches for now). */
  readonly split: SplitRequest;
  readonly frameBindGroup: GPUBindGroup;
  /** What group 0 was made from, for a pass that draws with one of its own that holds more (zorzajs/decals). */
  readonly frameEntries: readonly GPUBindGroupEntry[];
  readonly dynamicResources: DrawResources;
  joints: Float32Array;
  jointBuffer: GPUBuffer;
  /** Joints in use or freed below this index; [jointHigh, capacity) has never been handed out or was returned at the top. */
  jointHigh: number;
  /** Freed joint ranges below jointHigh, sorted by first joint, never adjacent (allocateJoints, freeJoints). */
  jointFreeFirst: Int32Array;
  jointFreeCount: Int32Array;
  jointFreeRanges: number;
  /** Highest jointHigh so far: joints above it still hold the identity they were created with. */
  jointPeak: number;
  /** Joint range to upload this frame: [jointDirtyFirst, jointDirtyEnd). */
  jointDirtyFirst: number;
  jointDirtyEnd: number;
  /** Light-layer intensities written to the frame uniform. */
  readonly layers: Float32Array;
  exposure: number;
  envIntensity: number;
  readonly environment: EnvironmentBinding;
  /** Background the scene target is cleared to: linear scene-referred RGB, exposed and tone-mapped like the scene. */
  readonly clearColor: Float64Array;
  /** The fog of a scene built with one (SceneOptions.fog), written to the frame uniform every frame; else null. */
  readonly fog: Fog | null;
  volumes?: GpuVolumes;
  /** The renderer that made the scene, for zorzajs/volumes. */
  renderer?: Renderer;
  /** The materials and particle kinds of a scene made without reserveVolumes (development builds). */
  volumeReaders?: readonly { readonly glass?: unknown; readonly volumeFade?: boolean }[];
  /** The hemisphere (Scene.ambient), compared every frame and put into the ambient cube when it changes. */
  readonly ambient: Ambient;
  /** The scene's ambient cube (group 0 binding 10) and what makes it. */
  readonly ambientCube: AmbientCube;
  readonly irradianceGrid?: GpuIrradianceGrid;
  /** Its particles (set by the engine when the scene has SceneOptions.particles), else null: nothing is prepared or drawn. */
  effects: SceneEffects | null;
  /** Encodes its compute passes into the frame's commands (zorzajs/compute sets it and takes it away); else absent. */
  compute?: ((encoder: GPUCommandEncoder, frame: number) => void) | null;
  /** Its points and lines (SceneOptions.lines), else null. */
  readonly lines: LineRenderer | null;
  /**
   * Its view targets (TextureDesc.target), in content order: the texture, its content index and size. Camera views
   * draw into them (views-webgpu.ts); empty in a scene without.
   */
  onFrame?: NonNullable<SceneCore['onFrame']>;
  /** Set when the scene registers a hook that reads the scene depth (scene-depth.ts). */
  depth?: SceneDepth;
  readonly viewTargets: readonly { readonly index: number; readonly texture: GPUTexture; readonly width: number; readonly height: number }[];
  /** Per view target: the union of the visibility bits of the statics drawn with a material sampling it. */
  readonly viewStaticBits: Uint32Array;
  /**
   * Its screen hook (SceneOptions.screen) with its parameter values and their buffer: in the output pass, or one that
   * reads depth as its own pass before the temporal resolve (screen-output.ts); else null.
   */
  readonly screen: SceneScreen | null;
  /** Its screen pass chain (SceneOptions.screen as a list; screen-chain.ts), else null. */
  readonly chain: ScreenChain | null;
  /** The selected-object outline (createOutline; outline-pass.ts), while something is selected. */
  outline?: import('./outline-pass.ts').OutlineHook | null;
  /** Group 0 of the forward variants where an extension added bindings to it (frame-extension.ts). */
  frameExtended?: { readonly layout: GPUBindGroupLayout; readonly entries: readonly GPUBindGroupEntry[] };
  extensionTextures?: ExtensionTextures;
  firstPerson?: import('./first-person.ts').WebGpuLayer;
  readonly lightmapLayers: number;
  readonly meshCount: number;
  /** The build's material descriptions by content index, for what reads their hints (upscale-reactive.ts). */
  readonly hints?: readonly ResolvedMaterial[];
  readonly staticInstanceCount: number;
  readonly buildMs: number;
  /**
   * What an editable scene (SceneOptions.editable) keeps of its build for scene edits (RFC 22, edit-webgpu.ts): its
   * descriptions by content index as the published edits left them, and what its materials were built with. Null on
   * a scene built without the option.
   */
  readonly edits: SceneEdits | null;
  /** SceneCore.meshArena, meshNames, materialSlot and editHooks: the edit state's, on an editable scene. */
  readonly meshArena?: readonly number[];
  readonly meshNames?: ReadonlyMap<string, number>;
  readonly materialSlot?: readonly number[];
  readonly editHooks?: EditHooks;
}

/** SceneEdits.statics: what the build planned its statics with, and the chunks as the published edits left them. */
export interface SceneStaticEdits {
  /** The live statics by chunk (static-edits.ts); replaced when an edit that touches chunks publishes. */
  chunks: StaticChunks;
  /** The dynamic instance of each static drawn through the dynamic set (chunks.spawned), by content index. */
  readonly handles: Map<number, number>;
  readonly chunkSize: number;
  /** SceneOptions.mergeStatics. */
  readonly merge: boolean;
  /** Whether a material's placements may be merged, read from a material set (the scene's, or a prepare's view of it). */
  readonly mergeable: (set: MaterialSet, material: number, added?: ReadonlyMap<number, ResolvedMaterial>) => boolean;
  /**
   * Whether a material's hook casts no shadow, read from a material set as `mergeable` is: such a material puts its
   * statics in chunks of their own.
   */
  readonly noCast: (set: MaterialSet, material: number) => boolean;
  /** buildStaticWorld's inputs that every chunk an edit records again shares with the build. */
  readonly world: Omit<StaticWorldInput, 'mem' | 'arena' | 'materials' | 'statics' | 'plan' | 'mergedMeshBase' | 'pages'>;
  /** Per chunk an edit recorded again: the GPU objects it made for it (released when the chunk is recorded again). */
  readonly chunkObjects: (OwnedGpuObject[] | undefined)[];
  /** Per chunk an edit recorded again: what its bundles were recorded with (the build's chunks: the world's resources). */
  readonly chunkResources: (DrawResources | undefined)[];
  /** Per chunk an edit recorded again: its merged meshes' arena indices and ranges (given back when it is recorded again). */
  readonly chunkMerged: ({ readonly arena: number; readonly layout: number; readonly format: number; readonly vertex: ArenaRange; readonly index: ArenaRange }[] | undefined)[];
}

export { EDITABLE_MATERIALS } from './materials.ts';

/** RenderScene.edits. */
export interface SceneEdits {
  /**
   * The live descriptions: meshes by content index, materials by slot (materialSlot). Every material index they hold,
   * a mesh's submeshes' and the statics' (statics.chunks), is a slot: a plan's descriptions are translated once, when
   * an edit is prepared.
   */
  readonly meshes: (MeshDesc | undefined)[];
  readonly materials: (ResolvedMaterial | undefined)[];
  readonly textures: (ResolvedTexture | undefined)[];
  /** The build's stretch twins by mesh (forwardVariantsFor). */
  readonly twins: Uint8Array;
  /** createMaterialSet's options as the build passed them. */
  readonly fogSpace: FogSpace | null;
  readonly glassFallback: boolean;
  readonly needsSecondary: boolean;
  readonly hooks: ReadonlyMap<string, MaterialHook>;
  /** What the scene's SceneCore has of an editable one: this state's own arrays, and what a hooked material is checked against. */
  readonly core: Pick<SceneCore, 'meshArena' | 'meshNames' | 'materialSlot' | 'editHooks'>;
  /** The arena's pages (arena-pages.ts): a pool per vertex layout (LAYOUT_*) and per index format (INDEX_*). */
  readonly vertexPools: ArenaPool[];
  readonly indexPools: ArenaPool[];
  /**
   * The page buffers past page 0 by slot (DrawResources.vertexPages, indexPages: page × 2 + layout or format), the same
   * arrays every DrawResources of the scene holds once an edit opens a page.
   */
  readonly vertexPages: (GPUBuffer | null)[];
  readonly indexPages: (GPUBuffer | null)[];
  /** Content mesh index → arena mesh index (SceneCore.meshArena); the names of the meshes edits added. */
  readonly meshArena: number[];
  readonly meshNames: Map<string, number>;
  /** Content material index → slot (SceneCore.materialSlot), and the slots released materials gave back, for edits to take. */
  readonly materialSlot: number[];
  readonly freeMaterialSlots: number[];
  /**
   * Per bind group of the material set: how many live materials draw with it, its full key (MaterialSet.keys) and, for
   * one an edit made, its plain key (MaterialSet.plainGroups); and the groups no live material uses, for edits to take
   * (the sort keys hold a group's index in KEY_BIND_GROUP_BITS).
   */
  readonly groupUsers: number[];
  readonly groupKeys: (string | undefined)[];
  readonly groupPlainKeys: (string | undefined)[];
  readonly freeGroups: number[];
  /** The build's planning of the statics (static-world.ts planStatics), which a scene edit runs again on the chunks it touches. */
  readonly statics: SceneStaticEdits;
  /** The arena entries edits may take again (arena-pages.ts ArenaFree). */
  readonly arenaFree: ArenaFree;
  /**
   * Where each mesh an edit wrote lies in the pools, by content index. `build`: a mesh of the build that an edit
   * uploaded, whose arena entries stay its own.
   */
  readonly meshRanges: ({ readonly vertex: ArenaRange; readonly index: ArenaRange; readonly build?: true } | undefined)[];
}

/**
 * Loads temporal antialiasing (taa-frame.ts) by dynamic import, makes its passes and its copy into `format` (the scene
 * colour's), as load work: the first scene or frame that turns it on. A failure is reported once and leaves it off.
 * The rest of what it does on the start is a call into that module each in the frame and the post chain.
 */
export function loadTaa(r: Renderer, format: GPUTextureFormat): Promise<void> {
  return r.taaLoading ??= import('./taa-frame.ts').then((fns) => fns.loadTaaFrame(r, format))
    .catch((error: unknown) => {
      if (!r.mem.released) r.reportError(`engine.post.taa: could not load (${String(error)})`);
    });
}

/**
 * Prepares what `scene` draws straight into the canvas with, in the background (direct-pass.ts): PostSettings.directOutput
 * was turned on after the scene's load. Its frames draw the HDR way until it is ready. A failure is reported once.
 */
function loadDirect(r: Renderer, scene: RenderScene): void {
  scene.directStarted = true;
  void import('./direct-pass.ts').then((code) => code.prepareDirect(r, scene)).catch((error: unknown) => {
    if (!scene.mem.released && !r.gpu.lost) r.reportError(`engine.post.directOutput: could not prepare (${String(error)})`);
  });
}

export async function createRenderScene(r: Renderer, content: SceneContent, opts: SceneOptions = {}, decoder?: Promise<TextureDecoder>, initEdits?: typeof initSceneEdits): Promise<RenderScene> {
  // Temporal antialiasing on when the scene loads is ready for its first frame (loadTaa).
  if (r.post.settings.taa) await loadTaa(r, r.colorFormat);
  // A build that fails part-way releases what it created.
  checkSceneOpen(r.mem, 'createScene');
  const environment = r.environments.acquire(opts.environment);
  const mem = createMemory(r.mem);
  try {
    if (opts.editable === true && initEdits === undefined) initEdits = (await import('./edit-build.ts')).initSceneEdits;
    await loadPositionGrid(content.meshes, opts.editable);
    const scene = await buildRenderScene(r, resolveContent(content), opts, mem, environment, decoder, initEdits);
    scene.renderer = r;
    // development only {
    scene.volumeReaders = opts.reserveVolumes ? [] : [...content.materials ?? [], ...opts.particles ?? []];
    // } development only
    if (opts.volumes) {
      const { createGpuVolumes, volumeDrawBinding } = await import('./volume-pass.ts');
      checkSceneOpen(mem, 'createScene');
      scene.volumes = await createGpuVolumes(r, scene, opts.volumes);
      if (scene.volumes.caps.fade) scene.dynamicResources.bindCoverage = volumeDrawBinding(r.forward.features);
      // development only {
      (await import('./volume-warning.ts')).warnUnfadedBlends(content, scene.volumes.fields);
      // } development only
    }
    scene.depth?.bind(scene);
    // Temporal antialiasing's movers of the scene's kinds (morph targets, stretched instances), as load work.
    checkSceneOpen(mem, 'createScene');
    await r.post.taa?.forScene(scene);
    return scene;
  } catch (e) {
    environment.users--;
    releaseScope(mem);
    throw e;
  }
}

async function buildRenderScene(
  r: Renderer, content: ResolvedContent, opts: SceneOptions, mem: GpuMemory, environment: EnvironmentBinding, decoder?: Promise<TextureDecoder>, initEdits?: typeof initSceneEdits,
): Promise<RenderScene> {
  const t0 = performance.now();
  const device = r.device;
  // Validate statics up front so planning and upload never see bad references.
  checkStatics(content);
  // Visibility bits (camera views, src/scene-contract/views.ts) and view targets (TextureDesc.target); an edit keeps them (view-edits.ts).
  const viewTargetIndices = checkViewContent(content);
  const views = viewTargetIndices.length > 0 ? await import('./view-notes.ts') : null;
  if (views !== null) checkSceneOpen(mem, 'createScene');
  views?.checkTargetCount(viewTargetIndices);
  const fog = opts.fog === undefined ? null : createFog(opts.fog);
  const fogSpace = fog?.space ?? null;
  const colorFormat = fogSpace === 'srgb' ? DISPLAY_COLOR_FORMAT : r.colorFormat;
  const ambient = createAmbient(opts.ambient);
  const glassFallback = r.knobs.opaqueColor === 'previous';
  // What only a material that is not plain needs (material-options.ts) loads now, beside the first modules below, and is
  // awaited before the first material is checked.
  const options = needsMaterialOptions(content, opts.editable === true)
    ? import('./material-options.ts').then(m => (materialOptions.m = m.OPTIONS).glass(content.materials)) : undefined;
  options?.catch(() => {}); // awaited below
  // The optional material family (lobes.ts) loads before any material's feature words are read, and fits them.
  if (content.materials.some(declaresOptional)) {
    content = await import('./lobes.ts').then(m => m.openGpuLobes(content, opts, fogSpace, glassFallback, device));
    checkSceneOpen(mem, 'createScene');
  }
  const readers = Uint8Array.from(content.materials, m => materialFeatures(m) & FEATURE_GLASS ? 1 : 0);
  const volumeMode = !glassFallback && fogSpace !== 'srgb' && opts.volumes
    ? (await import('./volume-pass.ts')).gpuVolumeMode(readers, content.materials, opts) : 0;
  // Glass: its forward text loads now, awaited before the check below, so a destroy while it loads compiles nothing.
  const glassText = readers.includes(1) ? loadGlassText() : undefined;
  glassText?.catch(() => {}); // awaited below
  // A coat: its code and its forward text load now (coat.ts, shaders/coat.wgsl.ts). Over glass its glass text loads too,
  // and its material gets what fits the device's stage (coat.ts fitCoatGlass).
  if (content.materials.some(declaresCoat)) {
    const [coat] = await Promise.all([import('./coat.ts'), loadCoatText()]);
    coatCode.m = coat.COAT;
    content = await coatCode.m.gpu(content, fogSpace, glassFallback, (volumeMode & FRAME_VOLUME_GLASS) !== 0, device);
    checkSceneOpen(mem, 'createScene');
  }
  const readsTargets = (m: number): boolean => readers[m] !== 0;
  // Forward variants for every feature word the content can draw with (any of its materials on any of
  // its meshes' layouts and geometry features), compiled while the textures decode and upload.
  const roughMaterials = glassFallback || !readers.includes(1) ? null : Uint8Array.from(content.materials, (m, i) =>
    readers[i] === 1 && m.roughness > 0 && (m.ior ?? 1.5) > 1 ? 1 : 0);
  // Portable hooks (hooks.ts) and definitions (material-shaders.ts openSceneHooks): registered for the engine's life, then
  // each material's hook id; a hooked material's words get custom variants.
  // The hook modules load only for a scene that uses hooks (loadHookTools); one without them has none to register.
  const geometryHooks = usesGeometryHooks(opts, content.materials);
  const screenHook = usesScreenHook(opts);
  const [tools, screenTools] = geometryHooks || screenHook ? await Promise.all([
    geometryHooks ? loadHookTools() : null, screenHook ? import('./screen-hooks.ts') : null,
  ]) : [null, null];
  if (screenTools !== null) checkSceneOpen(mem, 'createScene');
  let hookMap: ReadonlyMap<string, HookDef> = new Map(), lineHooks: HookDef[] = [];
  if (tools !== null) {
    await options;
    checkSceneOpen(mem, 'createScene');
    ({ hooks: hookMap, content } = await tools.shaders.openSceneHooks(r.forward.hooks, device, opts, content, fogSpace, () => checkSceneOpen(mem, 'createScene')));
    lineHooks = tools.lines.lineHooksOf(opts, hookMap);
  }
  const hookOf = materialHookIds(content.materials, hookMap, fogSpace, glassFallback);
  const vertexHooked = (m: number): boolean => hookOf[m] !== 0 && r.forward.hooks.list[hookOf[m]]!.vertex;
  // After the hooks: by whether its material has a vertex stage, a wall merges, or stays instanced and takes twins.
  const { listed, twins, stretchMaterials, own: optionsList } = await planStretch(content, opts, readsTargets, vertexHooked);
  const depth = tools?.streams.markSceneDepth(hookMap, content, readers) ? await (await import('./scene-depth.ts')).createSceneDepth(r, mem) : undefined;
  // Instance fields: the scene's layout, of which every hook its materials name that reads fields reads the first ones.
  // The words WGSL and GLSL reserve, which a field may not be named, load only for a scene that declares fields.
  let fieldLayout = opts.instanceFields === undefined ? null
    : (await import('./instance-fields.ts')).packInstanceFields(opts.instanceFields);
  // A screen hook (screen-hooks.ts): checked, compiled on the device the first time its name is seen, kept for the engine's life.
  screenTools?.checkScreenParamsHook(opts);
  const screenNames = new Set(screenTools?.SCREEN_ENGINE_NAMES);
  // A list of passes is planned whole; its code loads only for it.
  let chainCode: typeof import('./screen-chain.ts') | null = null, chainPlan: ScreenChainPlan | null = null;
  if (Array.isArray(opts.screen)) {
    chainCode = await import('./screen-chain.ts');
    chainPlan = await chainCode.planSceneChain(device, opts.screen as readonly ScreenPassDesc[], fogSpace, screenNames,
      r.screenHooks, (d, environment) => screenTools!.checkScreenHookCompiles(device, d, environment), r.post.settings.taa, !glassFallback);
    checkSceneOpen(mem, 'createScene');
  }
  const screenDef = screenTools === null || opts.screen === undefined || Array.isArray(opts.screen) ? null
    : await screenTools.sceneScreenHook(r.screenHooks, opts.screen as ScreenHookDesc, fogSpace, screenNames, (d) => screenTools.checkScreenHookCompiles(device, d));
  const screenValues = screenDef === null ? null : screenTools!.screenParamValues(screenDef, opts.screenParams);
  tools?.streams.checkHookedGeometry(content, hookOf, twins, r.forward.hooks.list, fieldLayout);
  // Baked impostors (MaterialDesc.impostor) draw on impostor quads only; the check loads only for a scene with one.
  if (content.materials.some(m => impostorFeatures(m) !== 0)) {
    (await import('./impostor-checks.ts')).checkImpostorContent(content.meshes, content.statics, content.materials);
  }
  tools?.streams.checkHookTextureBudget(content.materials, hookOf, r.forward.hooks.list, device.limits.maxSampledTexturesPerShaderStage ?? 16,
    tools.streams.gpuStockTextures(FRAME_GROUP, MATERIAL_GROUP, SPECULAR_TEXTURES, CLEARCOAT_TEXTURES, fogSpace, glassFallback, (volumeMode & FRAME_VOLUME_FADE) !== 0));
  const pairs = opts.materialPairs !== undefined && opts.materialPairs !== 'all' ? new (await import('./material-pairs.ts')).Pairs(opts.materialPairs, content, twins) : undefined;
  const variants = forwardVariantsFor(content, r.forward, fogSpace, twins, glassFallback, hookOf, stretchMaterials, pairs?.used);
  // Meshes with morph targets add the morph group 2 layout and the morph depth pipelines (made once, by the
  // first such scene); content without them creates nothing more.
  const morphed = content.meshes.some(m => m.morph !== undefined);
  const stretched = twins.some(t => t !== 0), stretchedMorph = content.meshes.some((m, i) => twins[i] !== 0 && m.morph !== undefined);
  // Fields and stretch ratios share the region behind the transform slots (instance-fields.ts).
  if (stretched && fieldLayout !== null) fieldLayout = (await import('./instance-fields-stretched.ts')).stretchedFields(fieldLayout);
  // What the scene can never take, so its pipelines can leave it out (forward-frame.ts): no cluster grid, no light with
  // a shadow view, no lightmaps, and its environment's one path. Every view of the scene draws with these pipelines.
  const lightCapacity = Math.max(opts.maxLights ?? 64, content.lights.length);
  // Shaped lights (zorzajs/lights) bring their own code: a light of theirs carries the loader.
  const lamp = await (content.lights.find(l => (l as Lamped).lamp) as Lamped | undefined)?.lamp!(content, opts);
  // A scene with a shadow-casting light awaits the shadow pipelines issued at the start; one without never uses them.
  const casts = r.shadowsReady !== null && content.lights.some(l => l.castShadows === true);
  const irradianceGrid = opts.irradianceGrid === undefined ? undefined
    : await (await import('./irradiance-grid-webgpu.ts')).loadGpuIrradianceGrid(device, mem, opts.irradianceGrid, r.forward);
  const cutoff = opts.cutoff === undefined ? null : (await import('./cutoff.ts')).createCutoffs(opts.cutoff, opts.shaders, CONDITIONS);
  const frameSet = sceneFrameSet({
    clusters: clustersPossible(opts.lightCulling ?? 'auto', Math.max(1, lightCapacity)),
    shadows: casts,
    lightmaps: content.lightmaps !== undefined,
    ggx: environment.ggx,
  }) | volumeMode | (irradianceGrid?.mode ?? 0) | lamp?.m! | cutoff?.fade! | chainPlan?.frame!;
  if ((frameSet & (FRAME_VOLUME_GLASS | FRAME_VOLUME_FADE)) !== 0) {
    r.forward.volumeText ??= await import('../../shaders/volume-glass.wgsl.ts');
  }
  // A scene that can draw straight into its opaque canvas. Its pipelines and bundles for that are built now with
  // PostSettings.directOutput on, else in the background by the first frame that finds it on (loadDirect).
  const directVariants = !r.transparent && r.knobs.maxRenderScale >= 1 && opts.editable !== true && fogSpace !== 'srgb' && opts.lines !== true && chainPlan?.inputs === undefined
    ? variants : null;
  const directCode = directVariants !== null && r.post.settings.directOutput ? await import('./direct-pass.ts') : null;
  if (glassText !== undefined) await glassText;
  if (options !== undefined) await options;
  checkSceneOpen(mem, 'createScene');
  beginLoad(r.cache);
  if (morphed) ensureMorphLayouts(r.forward);
  const scenePipelines = pipelinesFor(r.forward, frameSet);
  scenePipelines.inputs = chainPlan?.inputs;
  const jobs = [ensureForwardVariants(r.forward, variants, frameSet)];
  const directCompiled = directCode?.compileDirect(r.forward, variants, frameSet) ?? null;
  if (directCompiled !== null) jobs.push(directCompiled);
  // morph.ts itself, for the scene's deltas and blocks below.
  const morphLoad = morphed ? loadMorph() : null;
  // The depth pipelines of what it casts: morph targets, stretched casters (4, and 4 for morph targets), made once by the
  // first such scene, and hooked casters, with the vertex hook composed (once per hook), so shadows follow the deformation.
  if (casts) {
    jobs.push(r.shadowsReady!.then((sp) => issueChecked(r.cache, () => {
      r.shadowPipelines = sp;
      const depth: Promise<unknown>[] = [];
      if (morphed) depth.push(ensureShadowMorph(sp));
      if (stretched) depth.push(ensureShadowStretch(sp, false));
      if (stretchedMorph) depth.push(ensureShadowStretch(sp, true));
      tools?.streams.hookedCasters(hookMap.values(), hookOf, stretchMaterials, stretched, (h, s) => depth.push(ensureShadowHook(sp, h, s)));
      return Promise.all(depth).then(() => {});
    })));
  }
  // The effects whose setting is on draw in the first frame (ensureEffects).
  const settings = r.post.settings;
  const effectsReady = ensureEffects(r, settings.bloom > 0 || settings.autoExposure, settings.depthOfField);
  const roughGlassReady = roughMaterials?.includes(1)
    ? initGlassMipPipeline(r.cache, colorFormat).then(mipPipeline => ({ materials: roughMaterials, mipPipeline })) : null;
  // A screen hook's output pipeline, made once per hook and shared (screen-output.ts).
  const screenReady = screenValues === null ? null : Promise.all([import('./screen-output.ts'), r.startup]).then(([m]) =>
    issueChecked(r.cache, () => m.screenOutputPipeline(r.cache, r.output, screenValues, r.post, r.forward.sampleCount, colorFormat)));
  const chainReady = chainPlan === null ? null : r.startup.then(() =>
    chainCode!.compileSceneChain(r.cache, chainPlan, colorFormat, r.output.canvasFormat, r.transparent, r.post, r.forward.sampleCount));
  // The engine's own (startup: output, ambient, mips) are awaited with the scene's: a failure there rejects here.
  const compiling = Promise.all([roughGlassReady, screenReady, chainReady, casts ? import('./shadow-pass.ts') : null, r.startup, effectsReady, ...jobs] as const).finally(() => endLoad(r.cache));
  compiling.catch(() => {}); // awaited below
  // The block-compressed texture code only for content that has such a texture, requested before the texture upload
  // so that both arrive in one round.
  const blocks = content.textures.some((t) => t.compressed) ? import('./texture-blocks.ts') : null;
  const textures = content.textures.length === 0 ? []
    : await import('./texture-upload.ts').then((upload) => upload.uploadScene(r, mem, content, fogSpace, colorFormat, decoder, blocks));
  checkSceneOpen(mem, 'createScene');
  const materials = createMaterialSet(
    device, mem, r.forward.materialLayout, r.defaults, content.materials, content.textures, textures, (f) => materialLayoutFor(r.forward, f),
    fogSpace, glassFallback, content.meshes, hookMap,
    // An editable scene's materials have room for more, so an edit that adds some moves no block (RFC 22).
    opts.editable === true ? Math.max(EDITABLE_MATERIALS, 2 * content.materials.length) : content.materials.length,
  );
  // A static's material override must fit the UVs its mesh was packed with; checked here because merging
  // hides which material a mesh came with. Overrides out of range are reported by the static world.
  for (const [i, s] of content.statics.entries()) {
    if (!s.materials) continue;
    const subs = content.meshes[s.mesh].submeshes;
    const count = content.materials.length;
    for (let k = 0; k < subs.length; k++) {
      const m = s.materials[k], own = subs[k].material;
      if (m >= 0 && m < count && own >= 0 && own < count) checkMaterialOverride(materials, own, m, `static ${i}: submesh ${k}`, geometryFeatures(content.meshes[s.mesh]));
    }
  }
  // A shader module this scene's variants were the first to need reports its errors here, with line numbers.
  await shaderChecks(r.cache);
  const [roughGlass, screenPipeline, chainMaker, shadowFrame] = await compiling;
  checkSceneOpen(mem, 'createScene');
  // The depth pipelines of every variant whose word the engine's table numbered so far (this scene's among them).
  if (r.shadowPipelines !== null) fillShadowDepth(r.shadowPipelines);

  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (!(chunkSize > 0)) fail('chunkSize must be positive');
  const noCast = materials.noCastOf!.includes(1) ? (m: number) => materials.noCastOf![m] !== 0 : null;
  const plan = planStatics(
    content.meshes, content.statics, chunkSize, opts.mergeStatics !== false, (m, attributes) => (hookMap.size > 0 || !attributes?.length) && materialMerges(materials.alphaOf[m], vertexHooked(m), materials.featuresOf[m], content.materials[m]), readsTargets,
    noCast,
  );
  // Meshes whose every placement was merged need no GPU copy of their own.
  const allMeshes = [...content.meshes, ...plan.mergedMeshes];
  const skip = new Uint8Array(allMeshes.length);
  if (!opts.keepMergedSources && plan.merged.length > 0) {
    const used = new Uint8Array(content.meshes.length);
    for (const si of plan.instanced) used[content.statics[si].mesh] = 1;
    for (const si of plan.spawned) used[content.statics[si].mesh] = 1;
    const merged = new Uint8Array(content.meshes.length);
    for (const g of plan.merged) for (const si of g.sources) merged[content.statics[si].mesh] = 1;
    for (let i = 0; i < content.meshes.length; i++) skip[i] = merged[i] && !used[i] ? 1 : 0;
  }
  const allTwins = new Uint8Array(allMeshes.length);
  allTwins.set(twins);
  const arena = createMeshArena(device, mem, allMeshes, content.materials.length, skip, stretched ? allTwins : undefined, opts.editable === true);
  // The hooks' bounds, and the streams of those that read mesh vertex attributes (hook-streams.ts).
  const hookStreams = tools?.streams.hookDrawStreams(tools.streams.openHookStreams(materials, arena, allMeshes, hookMap.values(), opts.editable === true,
    // COPY_DST: a scene edit's vertex update writes a changed attribute's runs into the stream (edit-updates.ts).
    (label, bytes) => createBufferWithData(device, mem, label, bytes, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST)), r.forward.features.customHook);
  const morph = morphLoad !== null ? (await morphLoad).createMorphMeshes(device, mem, allMeshes, arena) : null;

  const lights = createLightList(device, mem, lamp?.n ?? lightCapacity);
  lamp ? lamp.f(lights) : content.lights.forEach((l, i) => writeLight(lights, i, l));
  // Shadow atlas and light clusters exist before group 0 is created: bundles capture it.
  lights.casters = opts.shadowCasters;
  const shadows = createShadowSystem(device, mem, casts ? r.shadowPipelines : null, r.knobs, lights, r.res.shadowAtlasView, r.timer.writes[PASS_SHADOW], shadowFrame);
  if ((frameSet & FRAME_NO_SHADOWS) !== 0 && shadows.viewCount > 0) fail('createScene: shadow views exist in a scene whose pipelines left shadows out');
  // Casters a vertex hook moves with time: every view drawn each frame, without the static cache, the time in its uniform.
  tools?.streams.bindLiveHooks(materials, shadows, content.materials, hookMap, fieldLayout?.vec4s ?? 0);
  const clusters = createClusterLights(device, mem, lightCapacity, opts.lightCulling ?? 'auto', r.res.emptyClusterGrid, r.res.emptyClusterLights);
  const lightmaps = content.lightmaps ? uploadLightmaps(device, mem, content.lightmaps) : r.res.emptyLightmaps;
  // The ambient cube exists before group 0 too, and is never replaced: bundles capture group 0.
  const ambientCube = createAmbientCube(device, mem, r.ambient, environment.irradiance, r.timer.writes[PASS_AMBIENT]);

  const jointCount = IDENTITY_JOINTS + (opts.jointCapacity ?? 1024);
  const joints = new Float32Array(jointCount * JOINT_FLOATS);
  for (let j = 0; j < jointCount; j++) joints[j * 12] = joints[j * 12 + 5] = joints[j * 12 + 10] = 1;
  const jointBuffer = createBufferWithData(device, mem, 'joints', joints, JOINT_USAGE);
  // Static skinned meshes draw in bind pose from a separate, never-reallocated identity block.
  const staticJoints = createBufferWithData(device, mem, 'joints.static', joints.subarray(0, IDENTITY_JOINTS * JOINT_FLOATS), GPUBufferUsage.STORAGE);

  const frameEntries: GPUBindGroupEntry[] = [
    { binding: 0, resource: { buffer: r.frame.buffer } },
    { binding: 1, resource: { buffer: lights.buffer } },
    { binding: 2, resource: shadows.atlasView },
    { binding: 3, resource: r.res.shadowSampler },
    { binding: 4, resource: environment.specular },
    { binding: 5, resource: r.res.envSampler },
    { binding: 6, resource: lightmaps.createView({ dimension: '2d-array' }) },
    { binding: 7, resource: { buffer: irradianceGrid?.buffer ?? r.res.emptyProbes } },
    { binding: 8, resource: { buffer: clusters.gridBuffer } },
    { binding: 9, resource: { buffer: clusters.listBuffer } },
    { binding: 10, resource: ambientCube.view },
    { binding: 11, resource: environment.brdf },
  ];
  const frameBindGroup = device.createBindGroup({ label: 'frame', layout: r.forward.frameLayout, entries: frameEntries });

  const world = buildStaticWorld({
    device, mem, forward: r.forward, pipelines: scenePipelines, colorFormat, arena, materials, frameBindGroup, jointBuffer: staticJoints,
    statics: content.statics, plan, mergedMeshBase: content.meshes.length, morph, morphLayout: r.forward.morphDrawLayout,
    ...(hookStreams !== undefined ? { hookStreams } : {}),
    fields: fieldLayout,
  });
  if (useHierarchy(world.chunkCount, CULL_HIERARCHY.chunks)) {
    world.tree = new (await import('./cull-tree.ts')).ChunkTree(world.chunkAabb, world.chunkCount);
  }
  // Points and lines (SceneOptions.lines): their code arrives with the first scene that has them, and their pipelines
  // compile as part of the load, shared through the cache.
  const lines = opts.lines === true ? await (await import('./line-pass.ts')).createLineRenderer({
    device, cache: r.cache, mem, frameLayout: r.forward.frameLayout, frameGroup: frameBindGroup, colorFormat, sampleCount: r.targets.sampleCount,
    fog: fogSpace === null ? 'none' : fogSpace === 'srgb' ? 'display' : 'linear', hooks: lineHooks,
  }) : null;
  checkSceneOpen(mem, 'createScene');
  const filler = world.opaqueBundles.find(b => b !== null) ?? world.blendBundles.find(b => b !== null);
  if (filler) prepareBundleBatches(r.fpass, world.chunkCount, filler[0]);
  const chunkCenter = new Float32Array(world.chunkCount * 3);
  for (let c = 0; c < world.chunkCount; c++) for (let k = 0; k < 3; k++) {
    chunkCenter[c * 3 + k] = (world.chunkAabb[c * 6 + k] + world.chunkAabb[c * 6 + 3 + k]) * 0.5;
  }

  // The statics spawned into the dynamic set come on top of the initial capacity and of the game's maximum, in slots
  // the handle split already has (DynamicSet.reserved): the split stays the game's, unless there are very many
  // (createDynamicSetOn).
  const spawned = plan.spawned.length;
  let spawnedItems = 0;
  for (const si of plan.spawned) spawnedItems += content.meshes[content.statics[si].mesh].submeshes.length;
  const capacity = Math.max(1, opts.dynamicCapacity ?? 1024);
  const dynamic = createDynamicSet(
    device, mem, r.forward.drawLayout, jointBuffer, capacity + spawned, capacity + spawnedItems,
    opts.maxInstances ?? Math.max(DEFAULT_MAX_INSTANCES, capacity), r.forward.features,
    listed.some(l => l !== 0) ? { arena, listed } : null, spawned, fieldLayout,
  );
  if (morph !== null) enableDynamicMorph(dynamic, morph, r.forward.morphDrawLayout!);
  dynamic.cutoff = cutoff;
  if (pairs !== undefined) dynamic.pairs = pairs;
  // View targets: which materials sample each (bit t of a material's word in content order), and the visibility bits of
  // the statics that draw with them, which camera views are planned against (views-webgpu.ts).
  const viewTargets = viewTargetIndices.map((index) => ({ index, texture: textures[index], width: content.textures[index].target!.width, height: content.textures[index].target!.height }));
  const viewStaticBits = views?.noteViewTargets(content, viewTargetIndices, dynamic) ?? new Uint32Array(0);
  // The shadow pass binds group 1 with its own layout: for KHR_materials_specular materials, groups without their textures.
  if (shadows.viewCount > 0) recordShadowBundles(world, device, r.shadowPipelines!.depth, shadows.currentGroup!, materials.shadowBindGroups);
  shadowFrame?.bindShadowScene(shadows, world, dynamic, arena, materials.shadowBindGroups, r.forward.drawLayout, hookStreams);
  if (spawned > 0) spawnStatics(dynamic, arena, materials, content.statics, plan.spawned);
  // The statics spawned stretch-capable; SceneOptions.stretch's list alone makes the game's spawns so, as on WebGL 2.
  if (optionsList) listed.set(optionsList);
  const layers = new Float32Array(LIGHT_LAYERS).fill(1);
  const edits = initEdits === undefined ? null : initEdits({
    content, materials, arena, dynamic, twins, fogSpace, glassFallback, hookMap, fieldLayout, plan, chunkSize, noCast,
    merge: opts.mergeStatics !== false,
    world: {
      device, forward: r.forward, pipelines: scenePipelines, colorFormat, frameBindGroup, jointBuffer: staticJoints, morph, morphLayout: r.forward.morphDrawLayout,
      ...(hookStreams !== undefined ? { hookStreams } : {}), fields: fieldLayout,
    },
  });
  const screen = screenPipeline?.(mem) ?? null;
  const chain = chainMaker?.(mem, r.output.frameBuffer, r) ?? null;
  // The dynamic set's resources under the scene's pipelines and, when the direct path is on, under its own.
  const dynamicResources = (pipelines: PipelineTable): DrawResources => ({
    pipelines, materialBindGroups: materials.bindGroups, frameBindGroup,
    drawBindGroup: dynamic.stores.bindGroup, morphDrawBindGroup: dynamic.stores.morphBindGroup,
    geometry: arena.geometry, vertexBuffers: arena.vertexBuffers, indexBuffers: arena.indexBuffers, secondaryUv: arena.vertexBuffers.length > 2,
    ...(hookStreams !== undefined ? { hookStreams } : {}),
  });
  const built: RenderScene = {
    backend: 'webgpu',
    mem, colorFormat, arena, materials, fieldLayout, textures, world, chunkCenter, frameSet,
    nearOrder: new Int32Array(world.chunkCount), nearCount: 0, chunkMark: new Uint32Array(world.chunkCount), chunkMarkValue: 0, chunkSortShifts: 0,
    vis: { visible: new Int32Array(world.chunkCount), visibleCount: 0, blend: new Int32Array(world.chunkCount), blendCount: 0 },
    blendDistance: new Float32Array(world.chunkCount),
    dynamic, lights, shadows, clusters, split: createSplitRequest(), frameBindGroup, frameEntries,
    hasBlendedGlass: !glassFallback && materials.alphaOf.some((a, i) => a === ALPHA_BLEND && readers[i] === 1),
    roughGlass,
    dynamicResources: dynamicResources(scenePipelines),
    depth,
    direct: null, directVariants, directStarted: false,
    joints, jointBuffer, jointHigh: IDENTITY_JOINTS, jointDirtyFirst: 0, jointDirtyEnd: 0,
    jointFreeFirst: new Int32Array(16), jointFreeCount: new Int32Array(16), jointFreeRanges: 0, jointPeak: IDENTITY_JOINTS,
    layers, exposure: 1, envIntensity: 1, environment, clearColor: Float64Array.from(DEFAULT_CLEAR_COLOR), fog, ambient, ambientCube, irradianceGrid, effects: null, lines, screen, chain, viewTargets, viewStaticBits,
    lightmapLayers: content.lightmaps ? content.lightmaps.layersPerAtlas : 0,
    meshCount: content.meshes.length,
    hints: content.materials,
    staticInstanceCount: content.statics.length,
    buildMs: performance.now() - t0,
    edits,
    ...edits?.core,
  };
  // The screen-space effects draw the main pass themselves, split after the opaque surfaces.
  chainPlan?.inputs?.install(built);
  if (directCompiled !== null) built.direct = directCode!.directScene(r, built);
  return built;
}


/**
 * Allocates `count` joint matrices (identity) for one skinned instance: the
 * first freed range that fits (first fit, the rest of it stays free), else
 * new joints at the top; grows the joint buffer only when neither has room.
 * A reused range is reset to identity and marked for upload. Allocation-free
 * unless the buffer grows.
 */
export function allocateJoints(r: Renderer, scene: RenderScene, count: number): number {
  return allocateJointRange(scene, count, (joints) => {
    scene.jointBuffer = replaceBuffer(r.device, scene.mem, scene.jointBuffer, 'joints', joints.byteLength, JOINT_USAGE);
    r.device.queue.writeBuffer(scene.jointBuffer, 0, joints);
    setDynamicJointBuffer(scene.dynamic, scene.jointBuffer);
  });
}

/** Canvas texture views are cached per swap-chain texture object. */
function canvasView(r: Renderer): GPUTextureView {
  const tex = r.gpu.context.getCurrentTexture();
  for (let k = 0; k < 3; k++) if (r.canvasTextures[k] === tex) return r.canvasViews[k]!;
  const view = tex.createView();
  const s = r.canvasSlot;
  r.canvasTextures[s] = tex;
  r.canvasViews[s] = view;
  r.canvasSlot = (s + 1) % 3;
  return view;
}

/**
 * Culls static chunks, accumulates the visible static draws/triangles, orders the visible opaque chunks near to
 * far and the visible blend chunks far to near (insertion sort: few chunks): by distance from the eye, or along
 * the view axis under the orthographic projection, where every view ray is parallel.
 */
function cullStatic(scene: RenderScene, camera: Camera, planes: Float32Array, mask = ALL_VISIBILITY): void {
  const world = scene.world, vis = scene.vis;
  vis.visibleCount = cullChunks(world, planes, vis.visible);
  // A camera view's mask (views-webgpu.ts) keeps the chunks whose statics' bits it admits; a single-camera frame admits
  // all.
  mask >>>= 0;
  const bits = world.chunkVisibility;
  if (mask !== ALL_VISIBILITY && (bits !== null || (mask & DEFAULT_VISIBILITY) === 0)) {
    let n = 0;
    for (let i = 0; i < vis.visibleCount; i++) {
      const c = vis.visible[i];
      if ((((bits === null ? DEFAULT_VISIBILITY : bits[c]) & mask) >>> 0) !== 0) vis.visible[n++] = c;
    }
    vis.visibleCount = n;
  }
  const cutoff = scene.dynamic.cutoff;
  if (cutoff !== null) vis.visibleCount = cutoff.chunks(world.chunkAabb, world.chunkCount, vis.visible, vis.visibleCount);
  // The camera goes across the call, not its coordinates: a double passed to a function not inlined is boxed.
  orderNearFirst(scene, camera);
  vis.blendCount = 0;
  const ex = camera.position[0], ey = camera.position[1], ez = camera.position[2];
  const ortho = camera.proj[15] !== 0, fx = -camera.view[2], fy = -camera.view[6], fz = -camera.view[10];
  for (let i = 0; i < vis.visibleCount; i++) {
    const c = vis.visible[i];
    if (world.blendBundles[c] === null) continue;
    const dx = scene.chunkCenter[c * 3] - ex, dy = scene.chunkCenter[c * 3 + 1] - ey, dz = scene.chunkCenter[c * 3 + 2] - ez;
    const d = ortho ? dx * fx + dy * fy + dz * fz : dx * dx + dy * dy + dz * dz;
    let j = vis.blendCount++;
    while (j > 0 && scene.blendDistance[j - 1] < d) {
      vis.blend[j] = vis.blend[j - 1];
      scene.blendDistance[j] = scene.blendDistance[j - 1];
      j--;
    }
    vis.blend[j] = c;
    scene.blendDistance[j] = d;
  }
}

/**
 * Puts this frame's visible chunks (scene.vis.visible, from the cull in index order) nearest the eye first, the order
 * the forward pass draws opaque chunks in, so early depth testing rejects what nearer chunks cover: GPUs without
 * hidden-surface removal rely on depth testing to limit overdraw.
 * The chunks the last frame also drew keep its order (scene.nearOrder), the new ones follow, and an insertion sort by
 * this frame's distances finishes: under a moving camera the list is nearly sorted, so the work is linear in the
 * visible count. The cull itself runs in index order, where neighbouring chunks are neighbours on the ground and its
 * plane tests' branches predict. Nothing else is touched per chunk of the scene. scene.blendDistance is the scratch for
 * the keys: the blend list that uses it is built after. Allocation-free once the scene's chunk count is known.
 */
function orderNearFirst(scene: RenderScene, camera: Camera): void {
  const count = scene.world.chunkCount, vis = scene.vis, list = vis.visible, k = vis.visibleCount;
  if (scene.chunkMark.length !== count) {
    scene.chunkMark = new Uint32Array(count);
    scene.chunkMarkValue = 0;
  }
  if (scene.nearOrder.length !== count) {
    scene.nearOrder = new Int32Array(count);
    scene.nearCount = 0;
  }
  const mark = scene.chunkMark, near = scene.nearOrder;
  // Two stamps a frame: `seen` for this frame's visible chunks, `taken` once one is placed.
  const seen = scene.chunkMarkValue + 1, taken = seen + 1;
  scene.chunkMarkValue = taken;
  for (let i = 0; i < k; i++) mark[list[i]] = seen;
  // Last frame's order, kept for the chunks still visible, written into near, then the newly visible ones after them.
  let n = 0;
  for (let i = 0; i < scene.nearCount; i++) {
    const c = near[i];
    if (mark[c] === seen) { near[n++] = c; mark[c] = taken; }
  }
  for (let i = 0; i < k; i++) {
    const c = list[i];
    if (mark[c] === seen) near[n++] = c;
  }
  const key = scene.blendDistance, center = scene.chunkCenter;
  const ex = camera.position[0], ey = camera.position[1], ez = camera.position[2];
  const ortho = camera.proj[15] !== 0, fx = -camera.view[2], fy = -camera.view[6], fz = -camera.view[10];
  let shifts = 0;
  for (let i = 0; i < n; i++) {
    const c = near[i];
    const dx = center[c * 3] - ex, dy = center[c * 3 + 1] - ey, dz = center[c * 3 + 2] - ez;
    const d = ortho ? dx * fx + dy * fy + dz * fz : dx * dx + dy * dy + dz * dz;
    let j = i;
    while (j > 0 && key[j - 1] > d) { near[j] = near[j - 1]; key[j] = key[j - 1]; j--; }
    shifts += i - j;
    near[j] = c; key[j] = d;
  }
  scene.nearCount = n;
  for (let i = 0; i < n; i++) list[i] = near[i];
  scene.chunkSortShifts += shifts;
}

const displayClearColor = new Float64Array(3);
/** What displayClearColor was made from (tone mapper, exposure, clear r g b): NaN until the first frame that needs it. */
const displayClearSeen = new Float64Array(5).fill(NaN);
/** renderFrame's eye and orthographic view axis for prepareDynamicAt. */
const dynamicEyeAxis = new Float64Array(6);
const viewCopySrc = { texture: undefined as unknown as GPUTexture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } };
const viewCopyDst = { texture: undefined as unknown as GPUTexture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } };
const viewCopySize = { width: 1, height: 1, depthOrArrayLayers: 1 };

/** A view's span timer and the two empty passes that write its timestamps (views-webgpu.ts). */
export interface ViewSpan {
  readonly timer: GpuTimer;
  /** Writes the span's opening timestamps. */
  begin(encoder: GPUCommandEncoder): void;
  /** Writes its closing ones and returns the timer, to resolve in place of the frame's. */
  end(encoder: GPUCommandEncoder): GpuTimer;
}

/**
 * Where one camera view of a multi-view frame draws (views-webgpu.ts renderViews); a single-camera frame has none and
 * draws the whole canvas.
 */
export interface ViewDestination {
  /** The view's size in output pixels: the camera's aspect and what its targets are sized for. */
  readonly width: number;
  readonly height: number;
  /** Where in the destination it draws, in output pixels from the top left. */
  readonly x: number;
  readonly y: number;
  /** Its camera's visibility mask (src/scene-contract/views.ts). */
  readonly mask: number;
  /**
   * A texture target (TextureDesc.target): the view's resolved scene colour, scene-linear, is copied into it at (x, y),
   * with no post or output pass. Null: the canvas, through the view's post chain and output pass.
   */
  readonly texture: GPUTexture | null;
  /** On the canvas: whether this view clears it (the frame's first canvas view) or loads what earlier views drew. */
  readonly clear: boolean;
  /** The view was cut, or made, this frame: a pass chain's history starts afresh. */
  readonly fresh?: boolean;
}

/**
 * Renders one frame of `scene` from `camera` into the canvas, or, as one view of a multi-view frame, into `view`'s
 * destination (renderViews passes a renderer whose targets, passes and post chain are the view's). Allocation-free.
 */
export function renderFrame(r: Renderer, scene: RenderScene, camera: Camera, t: FrameTime, output?: RenderOutputOverride, view?: ViewDestination): void {
  const device = r.device, stats = r.stats;
  const c0 = performance.now();
  // A bad write to Scene.ambient is reported once (r.reportError) and the cube keeps its last valid light.
  const ambientCube = scene.ambientCube;
  prepareAmbient(device, ambientCube, scene.ambient, scene.envIntensity, r.res.envVersion, r.reportError);
  if (scene.mem.released || r.mem.released) return;
  if (!r.cache.frozen) freeze(r.cache);
  const canvas = r.gpu.canvas;
  const w = view === undefined ? canvas.width : view.width, h = view === undefined ? canvas.height : view.height;
  const volumes = scene.volumes;
  updateCameraSize(camera, w, h);
  // What this frame draws: a view's mask, or without one the camera's. Signed, so that no frame boxes it.
  // development only {
  if (view === undefined) checkCameraMask(camera.mask);
  // } development only
  const mask = (view ?? camera).mask | 0;
  // The scene depth is wanted by the screen hook, or by a read that waits (zorzajs/readback).
  // A water in view reads the opaque depth inside the split its prepare asks for, and nothing after the main pass.
  const wet = scene.water?.prepare(camera, view, t.time);
  // A camera view's post chain made no depth resolve for a water that came after it.
  if (wet && r.post.depth === null && r.forward.sampleCount > 1) r.post.depth = scene.water!.resolve();
  // The screen hook's own pass has a condition of its own: a read that waits wants the depth, not the hook.
  const hooked = scene.screen?.values.def.depth === true && !view?.texture && !output;
  const hookDepth = scene.onFrame?.(r, view) || hooked;
  const drawVolumes = volumes?.prepare(camera) === true;
  // Straight into the canvas (direct-pass.ts) when the scene can and nothing this frame needs the HDR scene colour: no
  // camera view or bench output, screen hook, background, particles, line set, glass, split request or post effect, full render
  // scale. Decided each frame; the HDR targets are then left as they are (made by the first frame that needs them).
  const sd = (scene.dynamic.sky ?? scene.occlusion ?? scene.firstPerson) === undefined ? scene.direct : null;
  if (scene.direct === null && r.post.settings.directOutput && scene.directVariants !== null && !scene.directStarted) loadDirect(r, scene);
  const sp = scene.split;
  const direct = !drawVolumes && sd !== null && !(view || output || scene.outline) && scene.screen === null && scene.chain === null && scene.effects === null
    && scene.lines === null && !scene.hasBlendedGlass && !sp.force && !sp.depth && !sp.show && !sp.skipBlended && !hookDepth
    && sd.code.settingsOk(r.post, r.knobs.maxRenderScale);
  stats.direct = direct;
  const targets = scene.colorFormat === r.colorFormat ? r.hdrTargets
    : (r.displayTargets ??= createTargets(scene.colorFormat, r.knobs.msaa, r.knobs.maxRenderScale, r.knobs.depthOfField));
  if (targets.remake && targets.frame !== t.frame) targets.canvasWidth = 0;
  targets.frame = t.frame;
  // The pass chain, in a view it has passes for.
  const chain = scene.chain !== null && !output && (!view?.texture || scene.chain.plan.textureViews) ? scene.chain : null;
  const screenDepth = (chain !== null && chain.claim(targets, !!view?.texture)) || hookDepth || (scene.outline?.depth as boolean);
  if ((drawVolumes || wet || screenDepth) && !targets.depthReadable) {
    targets.depthReadable = true;
    targets.canvasWidth = 0;
  }
  // A depth hook's pass (screen-depth-pass.ts) reads a copy of the scene colour, made with the targets.
  const screenPass = hooked && scene.screen!.depthPass || null;
  if (screenPass && !targets.screenHook) {
    targets.screenHook = true;
    targets.canvasWidth = 0;
  }
  // Temporal antialiasing turned on (never on the direct way): its code loads once (loadTaa), and the frames after draw
  // it. Prepared views load their own temporal pass when requested.
  if (r.post.settings.taa && view === undefined) void loadTaa(r, targets.colorFormat);
  if (direct) sd!.code.resize(device, r.mem, sd!.pass, w, h, targets);
  else if (targets !== r.targets || w !== targets.canvasWidth || h !== targets.canvasHeight) {
    resizeTargets(device, r.mem, targets, w, h);
    resizeForwardPass(r.fpass, targets);
    r.targets = targets;
    r.post.outputDirty = true;
  }
  // Returning from another view can change format without resizing either set of targets.
  stats.colorFormat = targets.colorFormat;
  const displayColor = scene.fog?.space === 'srgb';
  // Render scale (dynamic resolution), lazily allocated post targets, post uniform: the HDR way's.
  if (!direct) preparePost(device, r.mem, r.post, targets, r.timer, camera, t, stats, displayColor, screenDepth);
  // A depth hook runs as its own pass in the post chain, before the temporal resolve, at the view's origin.
  if (screenPass !== null) { screenPass.x = view?.x ?? 0; screenPass.y = view?.y ?? 0; }
  r.post.screenPass = screenPass;
  // Without a temporal resolve a texture view copies its colour at full size.
  if (view !== undefined && view.texture !== null && !r.post.taaOn) {
    setRenderSize(targets, w, h); r.post.scale = 1; r.post.needsDepth = screenDepth; r.post.flags = 0;
  }
  // Particles (ARCHITECTURE §18) with the final camera: whether a soft one in view reads part A's depth decides the split.
  const fx = scene.effects;
  if (fx !== null) {
    // A view has set the same mask (views-webgpu.ts).
    fx.mask &= mask;
    fx.prepare(camera, t);
  }
  const rw = direct ? w : targets.renderWidth, rh = direct ? h : targets.renderHeight;

  const f = r.frame.f32, u = r.frame.u32;
  f.set(camera.viewProj, F_VIEW_PROJ);
  f.set(camera.proj, F_PROJ);
  f.set(camera.invViewProj, F_INV_VIEW_PROJ);
  // The previous view may have stopped before its resolve. Start with the camera's unjittered projection.
  f[F_JITTER] = f[F_JITTER + 1] = 0;
  // The view's record, written before culling: the resolve reads it, and culling takes its planes.
  const taa = r.post.taa, record = r.record ?? (taa === null ? null : taa.record), resolve = !direct && r.post.taaOn;
  record?.write(scene, camera, t.frame, rw, rh, view === undefined ? 0 : view.x, view === undefined ? 0 : view.y, w, h,
    resolve && taa !== null, view !== undefined);
  const planes = record === null ? camera.planes : record.planes;
  // The canvas's targets go with the scene, a view's with its list.
  const chainRun = chain === null ? null : chain.begin(targets, view === undefined ? scene.mem : r.mem, view, t.frame, camera,
    r.post.cuts, resolve && !!record?.visibilityValid, r.post.taaOn ? r.post.taa : null);
  r.post.passes = chainRun;
  taa?.begin(record!, scene, camera, rw, rh, f, stats.taa, resolve);
  f.set(camera.view, F_VIEW);
  f[F_CAMERA] = camera.position[0]; f[F_CAMERA + 1] = camera.position[1]; f[F_CAMERA + 2] = camera.position[2]; f[F_CAMERA + 3] = camera.near;
  f[F_TIME] = t.time; f[F_TIME + 1] = t.dt; f[F_TIME + 2] = t.frame % 4096; f[F_TIME + 3] = ambientCube.lit ? 1 : 0;
  f[F_VIEWPORT] = rw; f[F_VIEWPORT + 1] = rh; f[F_VIEWPORT + 2] = 1 / rw; f[F_VIEWPORT + 3] = 1 / rh;
  f[F_OUTPUT] = w; f[F_OUTPUT + 1] = h; f[F_OUTPUT + 2] = 1 / w; f[F_OUTPUT + 3] = 1 / h;
  for (let i = 0; i < LIGHT_LAYERS; i++) f[F_LAYERS + i] = scene.layers[i];
  f[F_EXPOSURE] = scene.exposure; f[F_EXPOSURE + 1] = scene.envIntensity; f[F_EXPOSURE + 2] = scene.environment.maxMip; f[F_EXPOSURE + 3] = direct ? 1 : r.post.scale;
  const ps = r.post.settings;
  const toneMapper = toneMapperId(ps.toneMapper);
  f[F_POST] = ps.bloom; f[F_POST + 1] = ps.dither; f[F_POST + 2] = toneMapper;
  f[F_POST + 3] = scene.environment.ggx ? 1 : 0;
  u[F_COUNTS] = scene.lights.count; u[F_COUNTS + 1] = scene.lightmapLayers; u[F_COUNTS + 2] = t.frame; u[F_COUNTS + 3] = scene.materials.count;
  // The instance fields' stride, in a word no other text reads (instance-fields.ts); a scene without fields writes none.
  if (scene.fieldLayout !== null) f[F_SHADOW_ATLAS + 2] = scene.fieldLayout.vec4s;
  const sl = scene.lights;
  let directional = 0;
  for (let k = 0; k < sl.directionalCount; k++) if (sl.directional[k] < sl.count) u[F_DIRECTIONAL + 1 + directional++] = sl.directional[k];
  u[F_DIRECTIONAL] = directional;
  uploadLights(device, scene.lights);
  // The frame uniform is uploaded once shadows and clusters have written their fields (below).
  const c1 = performance.now();
  scene.dynamic.cutoff?.view(camera, h, f);
  cullStatic(scene, camera, planes, mask);
  const c2 = performance.now();

  const dyn = scene.dynamic;
  // Blended draws sort by distance from the eye, or along the view axis under the orthographic projection.
  // The eye and axis go in a scratch array, not as arguments: a double passed to a function not inlined is boxed.
  const v = camera.view, eye = camera.position, ortho = camera.proj[15] !== 0, ea = dynamicEyeAxis;
  ea[0] = eye[0]; ea[1] = eye[1]; ea[2] = eye[2];
  ea[3] = ortho ? -v[2] : 0; ea[4] = ortho ? -v[6] : 0; ea[5] = ortho ? -v[10] : 0;
  prepareDynamicAt(dyn, scene.arena, planes, ea, scene.hasBlendedGlass, mask);
  dyn.clusterDraws?.prepare(dyn, scene.arena.geometry, camera, w, h, mask, device, scene.dynamicResources);
  // Whether the main pass splits this frame (docs/design/20-custom-shaders.md#frame-slots-and-split-main-pass).
  const glassInView = dyn.glassStart < dyn.opaqueEnd || dyn.blendedGlassVisible;
  const rough = glassInView && !scene.split.skipBlended ? scene.roughGlass : null;
  const glassMipPipeline = rough !== null && roughGlassVisible(dyn, rough.materials)
    ? rough.mipPipeline : null;
  if (!direct) {
    r.fpass.volumes = drawVolumes || volumes?.fadeGroup !== undefined || (glassInView && volumes?.glassGroup !== undefined) ? volumes! : null;
    // This renderer's resolve, not the canvas's: a camera view's is off (above) while the canvas frames keep theirs.
    r.fpass.volumeHistoryFrames = r.post.taaOn ? r.post.taa!.frames : -1;
    // What would draw over the volumes in part B: glass and blended items in view, the scene's particles and lines (not
    // culled yet), a coverage reader. Without them the volumes composite after the one main pass.
    const overVolume = volumes?.fadeGroup !== undefined || volumes?.glassGroup !== undefined || dyn.glassStart < dyn.list.count
      || scene.vis.blendCount > 0 || fx !== null || scene.lines !== null;
    r.fpass.reader = scene.depth?.frame(scene);
    prepareSplit(device, r.cache, r.mem, r.fpass, targets, r.post, scene.split, r.knobs, fx !== null && fx.wantsDepth, glassInView, glassMipPipeline,
      overVolume, chain?.keepsPicture(!!view?.texture));
    r.fpass.late = fx;
    r.fpass.water = scene.water;
    r.fpass.lines = scene.lines;
    r.fpass.lineMask = mask;
    if (r.post.outputDirty) {
      resizeOutputPass(device, r.output, targets, r.post.inputs, r.fpass.shown);
      r.post.outputDirty = false;
    }
    // The main pass keeps its depth only on frames something reads the scene depth.
    r.fpass.depth.depthStoreOp = drawVolumes || r.post.needsDepth || output?.depth ? 'store' : 'discard';
    if (output?.depth && r.fpass.split) r.fpass.depthB.depthStoreOp = 'store';
  }
  scene.dynamicResources.drawBindGroup = dyn.stores.bindGroup; // replaced when the dynamic set grows
  scene.dynamicResources.morphDrawBindGroup = dyn.stores.morphBindGroup;
  if (sd !== null) { sd.resources.drawBindGroup = dyn.stores.bindGroup; sd.resources.morphDrawBindGroup = dyn.stores.morphBindGroup; }
  const jointFirst = scene.jointDirtyFirst, jointEnd = scene.jointDirtyEnd;
  let uploadBytes = dyn.uploadBytes;
  if (volumes !== undefined) { uploadBytes += volumes.uploadBytes; volumes.uploadBytes = 0; }
  if (scene.jointDirtyEnd > scene.jointDirtyFirst) {
    const first = scene.jointDirtyFirst * JOINT_FLOATS * 4, bytes = (scene.jointDirtyEnd - scene.jointDirtyFirst) * JOINT_FLOATS * 4;
    device.queue.writeBuffer(scene.jointBuffer, first, scene.joints.buffer, first, bytes);
    uploadBytes += bytes;
    scene.jointDirtyFirst = 0; scene.jointDirtyEnd = 0;
  }
  // Material values changed since the last frame (Material's setters and setTextureTransform): the changed blocks.
  uploadBytes += uploadMaterialParams(device, scene.materials);
  if (scene.materials.shadowsStale) { scene.shadows.staticValid.fill(0); scene.materials.shadowsStale = false; }
  // The screen hook's parameters, when scene.screen.params changed them.
  const screen = scene.screen;
  if (screen !== null && screen.values.dirty) {
    if (screen.buffer !== null) { device.queue.writeBuffer(screen.buffer, 0, screen.values.data); uploadBytes += screen.values.data.byteLength; }
    screen.values.dirty = false;
  }
  if (scene.chain !== null) uploadBytes += scene.chain.upload();
  // After prepareDynamic (it records which instances moved): shadow views, then light clusters.
  scene.shadows.frame?.prepareShadows(scene.shadows, scene.lights, camera.shadowCamera ?? camera, scene.layers, jointFirst, jointEnd, f);
  updateClusters(device, scene.clusters, scene.lights, camera, f, u);
  scene.decals?.(camera, view);
  if (scene.fog !== null) writeFogUniforms(f, scene.fog);
  uploadFrameUniforms(device, r.frame, scene.fog !== null || !!scene.dynamic.cutoff);
  const c3 = performance.now();

  const encoder = device.createCommandEncoder();
  // A view's span runs from an empty pass before its first pass to one after its last (shadows write the engine's own
  // queries, so a view's passes do not give it).
  r.span?.begin(encoder);
  scene.compute?.(encoder, t.frame);
  const clear = scene.clearColor;
  let targetClear: ArrayLike<number> = clear;
  if (displayColor || direct) targetClear = displayClearAt(displayClearColor, displayClearSeen, toneMapper, scene);
  if (direct) {
    // Straight into the canvas: the clear colour as the output pass would show it (exposed, tone-mapped, sRGB).
    const c = sd!.pass.color.clearValue as GPUColorDict;
    c.r = targetClear[0]; c.g = targetClear[1]; c.b = targetClear[2];
  } else setClearColor(r.fpass, r.transparent ? null : targetClear);
  const shadowPasses = scene.shadows.frame?.encodeShadows(scene.shadows, encoder) ?? 0;
  const ambientMade = ambientCube.dirty;
  if (ambientMade) encodeAmbient(r.ambient, ambientCube, encoder);
  const dynTriangles = direct ? sd!.code.draw(sd!.pass, r.fpass, encoder, canvasView(r), sd!, scene.vis, dyn)
    : (scene.firstPerson?.main ?? scene.occlusion ?? executeForwardPass)(r.fpass, encoder, scene.world, scene.vis, dyn, scene.dynamicResources, targets);
  if (direct) {
    // Nothing more: the canvas holds the frame.
  } else if (output) {
    output.encode(encoder, canvasView(r), targets.sceneView!, output.depth ? targets.depthView! : undefined);
  } else if (view !== undefined && view.texture !== null) {
    // The view's resolved scene colour, scene-linear, into its target: what a later view's material samples.
    if (r.post.taaOn || chainRun !== null) executePost(r.post, encoder, targets);
    viewCopySrc.texture = targets.scene!;
    viewCopyDst.texture = view.texture; viewCopyDst.origin.x = view.x; viewCopyDst.origin.y = view.y;
    viewCopySize.width = w; viewCopySize.height = h;
    encoder.copyTextureToTexture(viewCopySrc, viewCopyDst, viewCopySize);
  } else {
    executePost(r.post, encoder, targets);
    const display = chainRun?.display ?? null;
    // With passes after it, the output pass draws into the chain's target, and the chain puts the result on the canvas.
    if (display === null) executeOutputPass(r.output, encoder, canvasView(r), screen, view);
    else {
      executeOutputPass(r.output, encoder, display, screen);
      chainRun!.finish(encoder, targets, canvasView(r), view);
    }
    // The selection's outline, over the canvas: it enters no target a later frame reads.
    scene.outline?.(encoder, r, camera, view);
  }
  // Timer slots written this frame; a pass that did not run must not feed the span.
  r.timer.frameMask = (1 << PASS_MAIN) | (output || direct ? 0 : (1 << PASS_OUTPUT) | r.post.passMask) | (shadowPasses > 0 ? 1 << PASS_SHADOW : 0)
    | (direct ? 0 : r.fpass.timerMask) | (ambientMade ? 1 << PASS_AMBIENT : 0);
  const sampled = r.span === null ? r.timer : r.span.end(encoder);
  if (sampled.enabled) resolveTimer(sampled, encoder, t.frame);
  r.submitList[0] = encoder.finish();
  device.queue.submit(r.submitList);
  if (sampled.enabled) afterSubmitTimer(sampled);
  // The effects not issued yet compile from here, in the background: those turned on since createScene at once, which
  // show a few frames later, then the rest, one pipeline a frame, so turning one on later costs no hitch and no frame
  // pays for them all. One on at createScene compiled with its scene.
  if (!r.effects.issuedAll) { r.effects.issuedAll = true; r.effects.issueRest(); } else if (r.effects.queue.length > 0) r.effects.issueNext();
  const c4 = performance.now();

  let staticDraws = 0, staticTriangles = 0;
  for (let i = 0; i < scene.vis.visibleCount; i++) {
    const c = scene.vis.visible[i];
    staticDraws += scene.world.chunkDraws[c];
    staticTriangles += scene.world.chunkTriangles[c];
  }
  const cpu = stats.cpuMs;
  cpu.frame = c1 - c0;
  cpu.transforms = dyn.msTransforms;
  cpu.cull = (c2 - c1) + dyn.msCull;
  cpu.sort = dyn.msSort;
  cpu.drawList = dyn.msWrite;
  cpu.encode = c4 - c3;
  cpu.render = c4 - c0;
  let fxDraws = 0, fxTriangles = 0;
  if (fx !== null) {
    // Prepared between c0 and c1: its own split, not the frame setup's.
    cpu.frame -= fx.ms;
    cpu.particles = fx.ms; fxDraws = fx.draws; fxTriangles = fx.triangles; uploadBytes += fx.uploadBytes;
  } else if (cpu.particles !== 0 || stats.particles.emitters !== 0) {
    cpu.particles = 0;
    const sp = stats.particles;
    sp.emitters = 0; sp.live = 0; sp.drawn = 0; sp.spawned = 0; sp.dropped = 0; sp.sorted = 0; sp.draws = 0; sp.uploadBytes = 0;
  }
  stats.uploadBytes = uploadBytes + 0;
  stats.width = w; stats.height = h;
  stats.chunks = scene.world.chunkCount;
  stats.chunksVisible = scene.vis.visibleCount;
  stats.staticDraws = staticDraws;
  stats.staticDrawsTotal = scene.world.totalDraws;
  stats.dynamicDraws = dyn.list.count;
  stats.drawCalls = staticDraws + dyn.list.count + fxDraws + r.fpass.lineDraws;
  stats.bundlesExecuted = scene.vis.visibleCount + scene.vis.blendCount;
  stats.staticTriangles = staticTriangles;
  stats.staticTrianglesTotal = scene.world.totalTriangles;
  stats.dynamicTriangles = dynTriangles;
  stats.triangles = staticTriangles + dynTriangles + fxTriangles;
  stats.staticInstances = scene.world.records;
  stats.dynamicInstances = dyn.alive;
  stats.instancesAlive = dyn.alive;
  stats.instanceSlots = dyn.count - 1;
  stats.instanceSlotsFree = dyn.freeCount;
  stats.instancesSpawned = dyn.spawned;
  stats.instancesRemoved = dyn.removed;
  stats.dynamicSortRebuilds = dyn.rebuilds;
  stats.instanceGenerationWraps = dyn.wraps;
  dyn.spawned = 0; dyn.removed = 0;
  stats.dynamicVisible = dyn.visibleItems;
  stats.dynamicMoved = dyn.transformsUploaded;
  stats.culled = dyn.culled;
  stats.instances = scene.world.records + dyn.visibleItems;
  stats.staticMeshesMerged = scene.world.mergedStatics;
  stats.lights = lightCount(scene.lights);
  stats.textureBytes = r.mem.textureBytes;
  stats.targetBytes = r.mem.targetBytes;
  stats.bufferBytes = r.mem.bufferBytes;
  stats.pipelines = r.cache.pipelineCount;
  stats.lateCompiles = r.cache.lateCreations;
  stats.gpuErrors = r.gpu.errorCount;
  copyPassTimes(stats.gpuMs, r.timer.ms);
  stats.opaqueColor = r.fpass.split ? 1 : 0;
  stats.opaqueDepth = r.fpass.opaqueDepth ? 1 : 0;
  stats.opaqueColorBytes = targets.opaqueColorBytes;
  const sh = scene.shadows, cl = scene.clusters;
  cpu.shadow = sh.ms;
  cpu.cluster = cl.ms;
  stats.shadowViews = sh.viewCount;
  stats.shadowViewsUpdated = sh.updated;
  stats.shadowStaticRenders = sh.staticRenders;
  stats.shadowDraws = sh.draws;
  stats.shadowPasses = sh.passes;
  stats.shadowCacheHits = sh.hits;
  stats.shadowCacheMisses = sh.misses;
  stats.shadowViewsIdle = sh.idleTotal;
  stats.shadowCacheHitRate = sh.hits + sh.misses > 0 ? sh.hits / (sh.hits + sh.misses) : 0;
  stats.shadowBytes = sh.bytes;
  stats.clustered = cl.used ? 1 : 0;
  stats.clusterEntries = cl.entries;
  stats.clusterOverflow = cl.overflow;
  stats.clusterUploadBytes = cl.uploadBytes;
  stats.gpuMs.total = sampled.spanMs;
  stats.renderScale = direct ? 1 : r.post.scale;
  stats.renderWidth = rw; stats.renderHeight = rh;
  stats.renderScaleMin = r.post.dynres.minSeen;
  stats.renderScaleChanges = r.post.dynres.changes;
  stats.gpuSamples = sampled.samples;
  stats.gpuSampleFrame = sampled.sampleFrame;
  stats.gpuSampleView = sampled.sampleFrame === 0 ? null : sampled.view;
  stats.gpuSpanBeginNs = sampled.beginNs;
  stats.gpuSpanEndNs = sampled.endNs;
  stats.gpuSamplesDropped = sampled.dropped;
  stats.gpuSamplesExpired = sampled.expired;
}

/**
 * Closes the frame's stats after the caller has filled update/total CPU time.
 * Takes the clock object rather than two numbers: doubles passed as call
 * arguments are boxed when V8 does not inline the call.
 */
export function finishFrameStats(r: Renderer, clock: { frame: number; frameMs: number }): void {
  r.stats.frame = clock.frame;
  r.stats.frameMs = clock.frameMs;
  recordFrame(r.stats, r.history);
}

/**
 * Releases what a scene owns (its scope: every buffer and texture it created, grown ones included)
 * and drops the references the renderer kept to its bundles and to the last command buffer, which
 * may have drawn it. Shared objects (pipelines, layouts, the frame uniform, the environment, its irradiance
 * cube and the stand-ins) are the renderer's and stay; the scene's ambient cube is its own.
 */
export function releaseRenderScene(r: Renderer, scene: RenderScene): void {
  if (scene.mem.released) return;
  if (r.post.taa?.scene === scene) r.post.taa.scene = null;
  releaseBundleBatches(r.fpass);
  r.fpass.late = null;
  r.fpass.lines = null;
  r.fpass.volumes = null;
  if (scene.lines !== null) scene.lines.ops.destroyLineRenderer(scene.lines);
  scene.effects = null;
  r.submitList[0] = null as unknown as GPUCommandBuffer;
  releaseScope(scene.mem);
  scene.environment.users--;
}

/** Releases everything the renderer owns (its scope, the canvas views it cached). Release its scenes first. */
export function releaseRenderer(r: Renderer): void {
  r.timer.released = true;
  releaseBundleBatches(r.fpass);
  r.fpass.late = null;
  r.fpass.lines = null;
  r.submitList[0] = null as unknown as GPUCommandBuffer;
  r.canvasTextures.fill(null);
  r.canvasViews.fill(null);
  r.environments.close();
  r.effects.queue.length = 0;
  releaseScope(r.mem);
}
