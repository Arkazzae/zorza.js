// The forward HDR renderer. createRenderer compiles every pipeline the engine
// will ever use; createRenderScene uploads content and records one pair of
// render bundles per static chunk; renderFrame is the allocation-free
// per-frame path:
//   ambient check → camera + frame uniforms → lights → static chunk culling →
//   dynamic transforms/cull/sort/draw order → joints → shadow passes → the
//   ambient passes on a frame that changed the ambient light (ambient.ts) →
//   forward pass (visible bundles + dynamic draws, MSAA resolve) → post chain
//   (post-chain.ts) → output pass.

import type { Gpu } from '../gpu/gpu.ts';
import { beginLoad, createPipelineCache, endLoad, freeze, shaderChecks, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createMemory, createBufferWithData, releaseScope, replaceBuffer, type GpuMemory } from '../gpu/resources.ts';
import { createMipGenerator, type MipGenerator } from '../gpu/mipmaps.ts';
import { afterSubmitTimer, createGpuTimer, resolveTimer, type GpuTimer } from '../gpu/timestamps.ts';
import { fail } from '../core/assert.ts';
import { DEFAULT_MAX_INSTANCES } from '../core/handle.ts';
import { updateCamera, type Camera } from '../scene/camera.ts';
import type { SceneContent } from './content-types.ts';
import { DEFAULT_MATERIALS, resolveContent, type ResolvedContent } from './content-defaults.ts';
import {
  createForwardPipelines, DISPLAY_COLOR_FORMAT, ensureForwardVariants, ensureMorphLayouts, featureIndex, materialLayoutFor,
  variantOf, type ForwardPipelines,
} from './forward-pipelines.ts';
import {
  createFrameUniforms, uploadFrameUniforms, F_CAMERA, F_COUNTS, F_EXPOSURE, F_INV_VIEW_PROJ, F_LAYERS, F_OUTPUT, F_POST, F_PROJ,
  F_TIME, F_VIEW, F_VIEW_PROJ, F_VIEWPORT, LIGHT_LAYERS, type FrameUniforms,
} from './frame-uniforms.ts';
import { createLightList, uploadLights, writeLight, type LightList } from './lights.ts';
import {
  alphaClass, checkMaterialOverride, createMaterialDefaults, createMaterialSet, geometryFeatures, materialFeatures, uploadTextures, ALPHA_BLEND,
  FEATURE_GLASS, FEATURE_LOW, FEATURE_MIRROR, FEATURE_STRETCH, uploadMaterialParams, type MaterialDefaults, type MaterialSet,
} from './materials.ts';
import { createMeshArena, LAYOUT_SKINNED, LAYOUT_STATIC, type MeshArena } from './meshes.ts';
import { createFrameResources, uploadLightmaps, writeEnvironment, type FrameResources } from './environment.ts';
import { createEnvironmentStore, type Environment, type EnvironmentBinding, type EnvironmentStore } from './environments.ts';
import { buildStaticWorld, cullChunks, planStatics, spawnStatics, staticReadsTargets, type StaticWorld } from './static-world.ts';
import { checkStaticScale, stretchMeshes } from './stretch-plan.ts';
import { staticAxes } from './static-merge.ts';
import { createDynamicSet, enableDynamicMorph, prepareDynamic, roughGlassVisible, setDynamicJointBuffer, type DynamicSet } from './dynamic-draws.ts';
import { createMorphMeshes } from './morph.ts';
import type { DrawResources } from './draw-list.ts';
import { initGlassMipPipeline, type GlassMipPipeline } from './glass-mip-pass.ts';
import { createTargets, resizeTargets, type RenderTargets } from './targets.ts';
import {
  createPostChain, executePost, initPostPipelines, preparePost, PASS_AMBIENT, PASS_BLOOM, PASS_COUNT, PASS_DEPTH, PASS_DOF, PASS_GLASS,
  type PostChain,
} from './post-chain.ts';
import { toneMapperId } from './post-settings.ts';
import { sceneToDisplay } from './post-tonemap.ts';
import {
  createSplitRequest, DEFAULT_CLEAR_COLOR, executeForwardPass, initForwardPass, prepareBundleBatches, prepareSplit, releaseBundleBatches,
  resizeForwardPass, setClearColor, type ChunkVisibility, type ForwardPass, type LateDraws, type SplitRequest,
} from './forward-pass.ts';
import { executeOutputPass, initOutputPass, resizeOutputPass, type OutputPass } from './output-pass.ts';
import { createStats, createStatsHistory, recordFrame, type Stats, type StatsHistory } from './stats.ts';
import type { QualityKnobs } from './quality.ts';
import { F_DIRECTIONAL } from './frame-uniforms.ts';
import { createShadowPipelines, ensureShadowMorph, ensureShadowStretch, fillShadowDepth, type ShadowPipelines } from './shadow-pipelines.ts';
import { bindShadowScene, createShadowSystem, encodeShadows, prepareShadows, type ShadowSystem } from './shadow-maps.ts';
import { createClusterLights, updateClusters, type ClusterLights, type LightCulling } from './cluster-lights.ts';
import { recordShadowBundles } from './static-world.ts';
import { createFog, writeFogUniforms, type Fog, type FogDesc, type FogSpace } from './fog.ts';
import {
  createAmbient, createAmbientCube, encodeAmbient, initAmbientPass, prepareAmbient, type Ambient, type AmbientCube, type AmbientDesc,
  type AmbientPass,
} from './ambient.ts';

/** Joints 0..255 stay identity: unrigged skinned instances use them (uint8 joint indices). */
export const IDENTITY_JOINTS = 256;
export const JOINT_FLOATS = 12;
/** Default static chunk edge in metres. */
export const DEFAULT_CHUNK_SIZE = 16;

export const PASS_MAIN = 0;
export const PASS_OUTPUT = 1;
/** All shadow passes of a frame: first begin → last end (shadow-maps.ts). */
export const PASS_SHADOW = 2;

export interface RendererOptions {
  timestamps?: boolean;
}

export interface Renderer {
  readonly gpu: Gpu;
  readonly device: GPUDevice;
  readonly cache: PipelineCache;
  readonly mem: GpuMemory;
  readonly knobs: QualityKnobs;
  readonly colorFormat: GPUTextureFormat;
  readonly forward: ForwardPipelines;
  /** Depth-only shadow pipelines (null when the tier has no shadow maps). */
  readonly shadowPipelines: ShadowPipelines | null;
  readonly output: OutputPass;
  /** Post chain: dynamic resolution, bloom, depth of field, auto exposure, the post settings and LUT. */
  readonly post: PostChain;
  /** The pipeline that makes scenes' ambient cubes (ambient.ts). */
  readonly ambient: AmbientPass;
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
  readonly stats: Stats;
  readonly history: StatsHistory;
  readonly canvasTextures: (GPUTexture | null)[];
  readonly canvasViews: (GPUTextureView | null)[];
  canvasSlot: number;
  readonly submitList: GPUCommandBuffer[];
}

export async function createRenderer(gpu: Gpu, knobs: QualityKnobs, opts: RendererOptions = {}): Promise<Renderer> {
  const device = gpu.device;
  const cache = createPipelineCache(device);
  const mem = createMemory();
  const colorFormat: GPUTextureFormat = gpu.caps.hdrCompact ? 'rg11b10ufloat' : 'rgba16float';
  const sampleCount = knobs.msaa;
  const timer = createGpuTimer(device, mem, gpu.caps.timestampQuery && opts.timestamps !== false, PASS_COUNT);
  const frame = createFrameUniforms(device, mem);
  const res = createFrameResources(device, mem);
  const post = createPostChain(device, mem, knobs, res.black.createView(), timer);
  // Every pipeline is issued before any await, so the driver compiles them all at once while this
  // thread fills the environment cube; then their compilation reports and results are awaited.
  const { forward, ready: forwardReady } = createForwardPipelines(cache, colorFormat, sampleCount);
  const compiled = Promise.all([
    forwardReady,
    initOutputPass(cache, gpu.format, frame.buffer, timer.writes[PASS_OUTPUT]),
    createMipGenerator(cache),
    initPostPipelines(cache, mem, post, colorFormat, sampleCount),
    knobs.shadowMapSize > 0 ? createShadowPipelines(cache, forward) : Promise.resolve(null),
    initAmbientPass(cache),
  ]);
  compiled.catch(() => {}); // awaited below, after the compilation reports (clearer errors)
  writeEnvironment(device, res);
  await shaderChecks(cache);
  const [, output, mips, , shadowPipelines, ambient] = await compiled;
  // Scenes add the forward variants their materials need while they load; the cache is frozen at
  // the first frame (renderFrame), and anything compiled after it is a hitch and is counted.
  const stats = createStats();
  stats.msaa = sampleCount;
  stats.colorFormat = colorFormat;
  stats.timestampQuery = timer.enabled;
  const targets = createTargets(colorFormat, sampleCount, knobs.maxRenderScale, knobs.depthOfField);
  return {
    gpu, device, cache, mem, knobs, colorFormat, forward, shadowPipelines, output, post, ambient, mips, frame, res,
    environments: createEnvironmentStore(device, mem, res, mips, knobs.environmentSize, () => { stats.textureBytes = mem.textureBytes; }),
    reportError: (message: string): void => {
      if (gpu.onError !== null) gpu.onError(message);
      else console.error('[zorza]', message);
    },
    defaults: createMaterialDefaults(device, mem, knobs.anisotropy),
    targets, hdrTargets: targets, displayTargets: null,
    fpass: initForwardPass(timer.writes[PASS_MAIN]),
    timer, stats, history: createStatsHistory(),
    canvasTextures: [null, null, null], canvasViews: [null, null, null], canvasSlot: 0,
    submitList: [null as unknown as GPUCommandBuffer],
  };
}

export interface SceneOptions {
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
  /** Merge singleton static meshes per chunk and material (default true). */
  mergeStatics?: boolean;
  /** Edge of the static chunk grid in metres (default 16). Chunks are culled and drawn as units. */
  chunkSize?: number;
  /**
   * Keep meshes on the GPU even when every placement of them was merged into static geometry
   * (default false: they are not uploaded twice; spawning one then fails at load).
   */
  keepMergedSources?: boolean;
  /**
   * How fragments find their local lights: 'flat' walks the whole light list, 'clustered' a froxel
   * grid built on the CPU each frame, 'auto' (default) picks clusters from CLUSTER_THRESHOLD local lights.
   */
  lightCulling?: LightCulling;
  /**
   * Exponential-squared fog with a live Scene.fog (ARCHITECTURE §17; fog.ts).
   * Choose linear HDR (default) or display sRGB when building the scene. MaterialDesc.fog can exempt a material.
   */
  fog?: FogDesc;
  /**
   * The hemisphere ambient light's first values (ARCHITECTURE §23; ambient.ts): sky and ground (linear RGB, default
   * white), intensity (a directional light's units, default 0: off) and direction (towards the sky, default +Y). Every
   * scene has the live record Scene.ambient whatever is given here; a scene whose ambient light and environment are
   * both off draws exactly what it did before the record existed.
   */
  ambient?: AmbientDesc;
  /** Shared diffuse and specular environment from this engine. Defaults to its studio. */
  environment?: Environment;
  /**
   * Meshes (indices or names; true: every mesh) whose dynamic instances may take a per-axis scale, mirrors included
   * (Scene.setScale). Every instance of a listed mesh draws through its stretch twin (ratios 1 until set: 12 multiplies
   * and one load more per vertex than an instance of an unlisted mesh); the stretch and mirror twin pipelines (every
   * material on each layout of them) are compiled while the scene loads, and the dynamic set gets the stretch region
   * (16 B per slot). Instances of unlisted meshes keep the uniform path untouched. Default: none, and a scene without it
   * creates, uploads and draws exactly what it did before. Statics placed with three scales get their twins without
   * being listed.
   */
  stretch?: boolean | readonly (number | string)[];
}

/**
 * What a scene draws beyond its content: its particles (ARCHITECTURE §18, src/fx), which the engine sets after the
 * build. renderFrame prepares it once the camera is final, before it decides whether the main pass splits, and draws
 * it at the end of the main pass; the stats it keeps are written by prepare.
 */
export interface SceneEffects extends LateDraws {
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
  /** Colour attachment format shared by the scene's pipelines and bundles. */
  readonly colorFormat: GPUTextureFormat;
  /** The scene's GPU memory scope (a child of the renderer's): everything the scene created, released by releaseRenderScene. */
  readonly mem: GpuMemory;
  readonly arena: MeshArena;
  readonly materials: MaterialSet;
  readonly textures: GPUTexture[];
  readonly world: StaticWorld;
  readonly vis: ChunkVisibility;
  /** Per chunk: centre, for ordering blend chunks. */
  readonly chunkCenter: Float32Array;
  readonly blendDistance: Float32Array;
  readonly dynamic: DynamicSet;
  readonly hasBlendedGlass: boolean;
  readonly roughGlass: { materials: Uint8Array; mipPipeline: GlassMipPipeline } | null;
  readonly lights: LightList;
  /** Shadow views, atlases and their per-frame state. */
  readonly shadows: ShadowSystem;
  /** Light clusters (group 0 bindings 8 and 9). */
  readonly clusters: ClusterLights;
  /** What asks this scene's frames to split the main pass (forward-pass.ts; test switches for now). */
  readonly split: SplitRequest;
  readonly frameBindGroup: GPUBindGroup;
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
  /** The hemisphere (Scene.ambient), compared every frame and put into the ambient cube when it changes. */
  readonly ambient: Ambient;
  /** The scene's ambient cube (group 0 binding 10) and what makes it. */
  readonly ambientCube: AmbientCube;
  /** Its particles (set by the engine when the scene has SceneOptions.particles), else null: nothing is prepared or drawn. */
  effects: SceneEffects | null;
  readonly lightmapLayers: number;
  readonly meshCount: number;
  readonly staticInstanceCount: number;
  readonly buildMs: number;
}

export async function createRenderScene(r: Renderer, content: SceneContent, opts: SceneOptions = {}): Promise<RenderScene> {
  // A build that fails part-way releases what it created.
  const environment = r.environments.acquire(opts.environment);
  const mem = createMemory(r.mem);
  try {
    return await buildRenderScene(r, resolveContent(content), opts, mem, environment);
  } catch (e) {
    environment.users--;
    releaseScope(mem);
    throw e;
  }
}

async function buildRenderScene(
  r: Renderer, content: ResolvedContent, opts: SceneOptions, mem: GpuMemory, environment: EnvironmentBinding,
): Promise<RenderScene> {
  const t0 = performance.now();
  const device = r.device;
  // Validate statics up front so planning and upload never see bad references.
  for (const [i, s] of content.statics.entries()) {
    if (!(s.mesh >= 0 && s.mesh < content.meshes.length)) fail(`static ${i}: mesh ${s.mesh} out of range`);
    checkStaticScale(s.scale, i);
    // The lightmap UV and the vertex colours share uv.zw (ARCHITECTURE §5): a mesh has one or the other.
    const mesh = content.meshes[s.mesh];
    if (s.lightmap && mesh.vertexColors === true) {
      fail(`static ${i}: mesh ${s.mesh} (${mesh.name}) has vertex colours in uv.zw, where a lightmap UV would be, so it cannot take a lightmap`);
    }
    if (s.morphWeights !== undefined && mesh.morph === undefined) fail(`static ${i}: morph weights given for mesh ${s.mesh}, which has no morph targets`);
  }
  const fog = opts.fog === undefined ? null : createFog(opts.fog);
  const fogSpace = fog?.space ?? null;
  const colorFormat = fogSpace === 'srgb' ? DISPLAY_COLOR_FORMAT : r.colorFormat;
  const ambient = createAmbient(opts.ambient);
  // Meshes whose instances may take a per-axis scale: the listed ones, and those of instanced statics placed with one.
  const { listed, twins } = stretchMeshes(content, opts.stretch, opts.mergeStatics !== false);
  // Statics with a material that reads group 3 (the engine's glass) are spawned into the dynamic set (static-world.ts);
  // one placed with a per-axis or negative scale lists its mesh there, so its slot has ratios (its twins included).
  const readers = Uint8Array.from(content.materials, m => ((materialFeatures(m) & FEATURE_GLASS) !== 0 ? 1 : 0));
  const readsTargets = (m: number): boolean => readers[m] === 1;
  for (const s of content.statics) {
    if (staticAxes(s.scale) !== null && staticReadsTargets(content.meshes, s, readsTargets)) { listed[s.mesh] = 1; twins[s.mesh] = 1; }
  }
  // Forward variants for every feature word the content can draw with (any of its materials on any of
  // its meshes' layouts and geometry features), compiled while the textures decode and upload.
  const glassFallback = r.knobs.opaqueColor === 'previous';
  const roughMaterials = glassFallback || !readers.includes(1) ? null : Uint8Array.from(content.materials, (m, i) =>
    readsTargets(i) && m.roughnessFactor > 0 && (m.ior ?? 1.5) > 1 ? 1 : 0);
  const variants = forwardVariantsFor(content, r.forward, fogSpace, twins, glassFallback);
  // Meshes with morph targets add the morph group 2 layout and the morph depth pipelines (made once, by the
  // first such scene); content without them creates nothing more.
  const morphed = content.meshes.some(m => m.morph !== undefined);
  const stretched = twins.some(t => t !== 0), stretchedMorph = content.meshes.some((m, i) => twins[i] !== 0 && m.morph !== undefined);
  beginLoad(r.cache);
  if (morphed) ensureMorphLayouts(r.forward);
  const jobs = [ensureForwardVariants(r.forward, variants)];
  if (morphed && r.shadowPipelines !== null) jobs.push(ensureShadowMorph(r.shadowPipelines));
  // Stretched casters add the stretch depth pipelines (4, and 4 for morph targets), made once by the first such scene.
  if (stretched && r.shadowPipelines !== null) jobs.push(ensureShadowStretch(r.shadowPipelines, false));
  if (stretchedMorph && r.shadowPipelines !== null) jobs.push(ensureShadowStretch(r.shadowPipelines, true));
  const roughGlassReady = roughMaterials?.includes(1)
    ? initGlassMipPipeline(r.cache, colorFormat).then(mipPipeline => ({ materials: roughMaterials, mipPipeline })) : null;
  const compiling = Promise.all([roughGlassReady, ...jobs] as const).finally(() => endLoad(r.cache));
  compiling.catch(() => {}); // awaited below
  const textures = await uploadTextures(device, mem, r.mips, content.textures, r.knobs.textureMaxSize);
  const materials = createMaterialSet(
    device, mem, r.forward.materialLayout, r.defaults, content.materials, content.textures, textures, (f) => materialLayoutFor(r.forward, f),
    fogSpace, glassFallback, content.meshes.some(m => m.secondaryUv !== undefined),
  );
  if (materials.secondaryOf) {
    for (const [i, mesh] of content.meshes.entries()) {
      if (mesh.secondaryUv) continue;
      for (const { material } of mesh.submeshes) {
        if (materials.secondaryOf[material]) fail(`mesh ${i} (${mesh.name}): material ${material} needs the mesh's secondary UV stream`);
      }
    }
  }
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
  const [roughGlass] = await compiling;
  // The depth pipelines of every variant whose word the engine's table numbered so far (this scene's among them).
  if (r.shadowPipelines !== null) fillShadowDepth(r.shadowPipelines);

  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (!(chunkSize > 0)) fail('chunkSize must be positive');
  const plan = planStatics(content.meshes, content.statics, chunkSize, opts.mergeStatics !== false, m => materials.alphaOf[m] !== ALPHA_BLEND, readsTargets);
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
  const arena = createMeshArena(device, mem, allMeshes, content.materials.length, skip, stretched ? allTwins : undefined);
  const morph = morphed ? createMorphMeshes(device, mem, allMeshes, arena) : null;

  const lights = createLightList(device, mem, Math.max(opts.maxLights ?? 64, content.lights.length));
  content.lights.forEach((l, i) => writeLight(lights, i, l));
  // Shadow atlas and light clusters exist before group 0 is created: bundles capture it.
  const shadows = createShadowSystem(device, mem, r.shadowPipelines, r.knobs, lights, r.res.shadowAtlasView, r.timer.writes[PASS_SHADOW]);
  const clusters = createClusterLights(device, mem, lights.capacity, opts.lightCulling ?? 'auto', r.res.emptyClusterGrid, r.res.emptyClusterLights);
  const lightmaps = content.lightmaps ? uploadLightmaps(device, mem, content.lightmaps) : r.res.emptyLightmaps;
  // The ambient cube exists before group 0 too, and is never replaced: bundles capture group 0.
  const ambientCube = createAmbientCube(device, mem, r.ambient, environment.irradiance, r.timer.writes[PASS_AMBIENT]);

  const jointCount = IDENTITY_JOINTS + (opts.jointCapacity ?? 1024);
  const joints = new Float32Array(jointCount * JOINT_FLOATS);
  for (let j = 0; j < jointCount; j++) joints[j * 12] = joints[j * 12 + 5] = joints[j * 12 + 10] = 1;
  const jointBuffer = createBufferWithData(device, mem, 'joints', joints, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  // Static skinned meshes draw in bind pose from a separate, never-reallocated identity block.
  const staticJoints = createBufferWithData(device, mem, 'joints.static', joints.subarray(0, IDENTITY_JOINTS * JOINT_FLOATS), GPUBufferUsage.STORAGE);

  const frameBindGroup = device.createBindGroup({
    label: 'frame', layout: r.forward.frameLayout,
    entries: [
      { binding: 0, resource: { buffer: r.frame.buffer } },
      { binding: 1, resource: { buffer: lights.buffer } },
      { binding: 2, resource: shadows.atlasView },
      { binding: 3, resource: r.res.shadowSampler },
      { binding: 4, resource: environment.specular },
      { binding: 5, resource: r.res.envSampler },
      { binding: 6, resource: lightmaps.createView({ dimension: '2d-array' }) },
      { binding: 7, resource: { buffer: r.res.emptyProbes } },
      { binding: 8, resource: { buffer: clusters.gridBuffer } },
      { binding: 9, resource: { buffer: clusters.listBuffer } },
      { binding: 10, resource: ambientCube.view },
      { binding: 11, resource: environment.brdf },
    ],
  });

  const world = buildStaticWorld({
    device, mem, forward: r.forward, colorFormat, arena, materials, frameBindGroup, jointBuffer: staticJoints,
    statics: content.statics, plan, mergedMeshBase: content.meshes.length, morph, morphLayout: r.forward.morphDrawLayout,
  });
  const filler = world.opaqueBundles.find(b => b !== null) ?? world.blendBundles.find(b => b !== null);
  if (filler) prepareBundleBatches(r.fpass, world.chunkCount, filler[0]);
  const chunkCenter = new Float32Array(world.chunkCount * 3);
  for (let c = 0; c < world.chunkCount; c++) for (let k = 0; k < 3; k++) {
    chunkCenter[c * 3 + k] = (world.chunkAabb[c * 6 + k] + world.chunkAabb[c * 6 + 3 + k]) * 0.5;
  }

  // The statics spawned into the dynamic set come on top of the initial capacity, and count against the maximum, which
  // stays the game's (raising it could cross a power of two and take a generation bit from every handle, core/handle.ts).
  const spawned = plan.spawned.length;
  let spawnedItems = 0;
  for (const si of plan.spawned) spawnedItems += content.meshes[content.statics[si].mesh].submeshes.length;
  const capacity = Math.max(1, opts.dynamicCapacity ?? 1024);
  const dynamic = createDynamicSet(
    device, mem, r.forward.drawLayout, jointBuffer, capacity + spawned, capacity + spawnedItems,
    opts.maxInstances ?? Math.max(DEFAULT_MAX_INSTANCES, capacity), r.forward.features,
    listed.some(l => l !== 0) ? { arena, listed } : null,
  );
  if (morph !== null) enableDynamicMorph(dynamic, morph, r.forward.morphDrawLayout!);
  // The shadow pass binds group 1 with its own layout: for KHR_materials_specular materials, groups without their textures.
  if (shadows.viewCount > 0) recordShadowBundles(world, device, r.shadowPipelines!.depth, shadows.currentGroup!, materials.shadowBindGroups);
  bindShadowScene(shadows, world, dynamic, arena, materials.shadowBindGroups, r.forward.drawLayout);
  if (spawned > 0) spawnStatics(dynamic, arena, materials, content.statics, plan.spawned);
  const layers = new Float32Array(LIGHT_LAYERS).fill(1);
  return {
    mem, colorFormat, arena, materials, textures, world, chunkCenter,
    vis: { visible: new Int32Array(world.chunkCount), visibleCount: 0, blend: new Int32Array(world.chunkCount), blendCount: 0 },
    blendDistance: new Float32Array(world.chunkCount),
    dynamic, lights, shadows, clusters, split: createSplitRequest(), frameBindGroup,
    hasBlendedGlass: !glassFallback && materials.alphaOf.some((a, i) => a === ALPHA_BLEND && readsTargets(i)),
    roughGlass,
    dynamicResources: {
      pipelines: r.forward.pipelines, materialBindGroups: materials.bindGroups, frameBindGroup,
      drawBindGroup: dynamic.bindGroup, morphDrawBindGroup: dynamic.morphBindGroup,
      geometry: arena.geometry, vertexBuffers: arena.vertexBuffers, indexBuffers: arena.indexBuffers, secondaryUv: arena.vertexBuffers.length > 2,
    },
    joints, jointBuffer, jointHigh: IDENTITY_JOINTS, jointDirtyFirst: 0, jointDirtyEnd: 0,
    jointFreeFirst: new Int32Array(16), jointFreeCount: new Int32Array(16), jointFreeRanges: 0, jointPeak: IDENTITY_JOINTS,
    layers, exposure: 1, envIntensity: 1, environment, clearColor: Float64Array.from(DEFAULT_CLEAR_COLOR), fog, ambient, ambientCube, effects: null,
    lightmapLayers: content.lightmaps ? content.lightmaps.layersPerAtlas : 0,
    meshCount: content.meshes.length,
    staticInstanceCount: content.statics.length,
    buildMs: performance.now() - t0,
  };
}

/**
 * Forward variants a scene's content can draw with: each material's alpha mode and sidedness, on each vertex layout
 * of its meshes, with the feature word of the material on each kind of geometry of that layout (vertex colours,
 * morph targets, and the stretch and mirror twins of the meshes `twins` marks) the meshes have (spawn may put any
 * material on any mesh; merged statics keep their sources' colours), and in a scene with fog (`fog`) with the fog bit
 * unless the material opts out, on the twins as on the rest. A word with a bit above 11 gets its index from the
 * engine's table here, at load, so the static world and every spawn find it there; content with such a word needs
 * `fp`.
 */
export function forwardVariantsFor(
  content: SceneContent, fp: ForwardPipelines | null = null, fog: FogSpace | null = null, twins?: ArrayLike<number>, glassFallback = false,
): Set<number> {
  // The geometry's half of the word with the layout in bit 0, which no geometry feature uses (bit 0 is TEX_BASE).
  const kinds = new Set<number>();
  for (const m of content.meshes) kinds.add(geometryFeatures(m) | (m.layout === 'skinned' ? LAYOUT_SKINNED : LAYOUT_STATIC));
  if (twins !== undefined) {
    for (const [i, m] of content.meshes.entries()) {
      if (!twins[i]) continue;
      const k = geometryFeatures(m) | FEATURE_STRETCH | (m.layout === 'skinned' ? LAYOUT_SKINNED : LAYOUT_STATIC);
      kinds.add(k);
      kinds.add(k | FEATURE_MIRROR);
    }
  }
  const out = new Set<number>();
  for (const [i, m] of (content.materials ?? DEFAULT_MATERIALS).entries()) {
    const features = materialFeatures(m, fog, glassFallback);
    for (const k of kinds) {
      const word = features | (k & ~1);
      const index = (word & ~FEATURE_LOW) === 0 ? word
        : fp !== null ? featureIndex(fp.features, word, `material ${i} (${m.name})`)
          : fail('forwardVariantsFor: content with morph targets, fog, additive materials, glass or stretch twins needs the forward pipelines');
      out.add(variantOf(index, k & 1, alphaClass(m, glassFallback), m.doubleSided ? 1 : 0));
    }
  }
  return out;
}

/**
 * Allocates `count` joint matrices (identity) for one skinned instance: the
 * first freed range that fits (first fit, the rest of it stays free), else
 * new joints at the top; grows the joint buffer only when neither has room.
 * A reused range is reset to identity and marked for upload. Allocation-free
 * unless the buffer grows.
 */
export function allocateJoints(r: Renderer, scene: RenderScene, count: number): number {
  if (!(count > 0 && Number.isInteger(count))) fail(`allocateJoints: count must be a positive integer, got ${count}`);
  const ff = scene.jointFreeFirst, fc = scene.jointFreeCount;
  for (let i = 0; i < scene.jointFreeRanges; i++) {
    if (fc[i] < count) continue;
    const first = ff[i];
    if (fc[i] === count) {
      for (let k = i + 1; k < scene.jointFreeRanges; k++) { ff[k - 1] = ff[k]; fc[k - 1] = fc[k]; }
      scene.jointFreeRanges--;
    } else { ff[i] += count; fc[i] -= count; }
    resetJoints(scene, first, count);
    return first;
  }
  const first = scene.jointHigh;
  // Joints given back at the top and handed out again still hold their last owner's matrices.
  if (first < scene.jointPeak) resetJoints(scene, first, Math.min(count, scene.jointPeak - first));
  const capacity = scene.joints.length / JOINT_FLOATS;
  if (first + count > capacity) {
    const next = Math.max(capacity * 2, first + count);
    const joints = new Float32Array(next * JOINT_FLOATS);
    joints.set(scene.joints);
    for (let j = capacity; j < next; j++) joints[j * 12] = joints[j * 12 + 5] = joints[j * 12 + 10] = 1;
    scene.joints = joints;
    scene.jointBuffer = replaceBuffer(r.device, scene.mem, scene.jointBuffer, 'joints', joints.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    r.device.queue.writeBuffer(scene.jointBuffer, 0, joints);
    setDynamicJointBuffer(scene.dynamic, scene.jointBuffer);
  }
  scene.jointHigh += count;
  if (scene.jointHigh > scene.jointPeak) scene.jointPeak = scene.jointHigh;
  return first;
}

function resetJoints(scene: RenderScene, first: number, count: number): void {
  const j = scene.joints;
  for (let k = first * JOINT_FLOATS, end = (first + count) * JOINT_FLOATS; k < end; k++) j[k] = 0;
  for (let k = first; k < first + count; k++) j[k * 12] = j[k * 12 + 5] = j[k * 12 + 10] = 1;
  markJoints(scene, first, count);
}

/**
 * Returns joints [first, first + count) to the allocator (merged with free
 * neighbours; a range that ends at the top lowers it). A range outside the
 * allocated joints or overlapping a free one is ignored, so freeing twice is
 * harmless. Instances still drawing with these joints keep reading whatever
 * the next owner writes. Allocation-free unless the free list grows.
 */
export function freeJoints(scene: RenderScene, first: number, count: number): void {
  if (!(count > 0) || !(first >= IDENTITY_JOINTS) || first + count > scene.jointHigh || !Number.isInteger(first) || !Number.isInteger(count)) return;
  const end = first + count;
  let ff = scene.jointFreeFirst, fc = scene.jointFreeCount, n = scene.jointFreeRanges;
  // Insertion point: the first free range starting after `first`.
  let i = 0;
  while (i < n && ff[i] < first) i++;
  if (i > 0 && ff[i - 1] + fc[i - 1] > first) return; // overlaps the range before
  if (i < n && ff[i] < end) return; // overlaps the range after
  const joinPrev = i > 0 && ff[i - 1] + fc[i - 1] === first;
  const joinNext = i < n && ff[i] === end;
  if (joinPrev && joinNext) {
    fc[i - 1] += count + fc[i];
    for (let k = i + 1; k < n; k++) { ff[k - 1] = ff[k]; fc[k - 1] = fc[k]; }
    n--;
  } else if (joinPrev) fc[i - 1] += count;
  else if (joinNext) { ff[i] = first; fc[i] += count; }
  else {
    if (n >= ff.length) {
      const nf = new Int32Array(ff.length * 2), nc = new Int32Array(ff.length * 2);
      nf.set(ff); nc.set(fc);
      scene.jointFreeFirst = ff = nf; scene.jointFreeCount = fc = nc;
    }
    for (let k = n; k > i; k--) { ff[k] = ff[k - 1]; fc[k] = fc[k - 1]; }
    ff[i] = first; fc[i] = count;
    n++;
  }
  // A free range that reaches the top is given back to it.
  if (n > 0 && ff[n - 1] + fc[n - 1] === scene.jointHigh) { scene.jointHigh = ff[n - 1]; n--; }
  scene.jointFreeRanges = n;
}

/** Marks joints [first, first + count) for upload this frame. */
export function markJoints(scene: RenderScene, first: number, count: number): void {
  if (scene.jointDirtyEnd <= scene.jointDirtyFirst) { scene.jointDirtyFirst = first; scene.jointDirtyEnd = first + count; return; }
  if (first < scene.jointDirtyFirst) scene.jointDirtyFirst = first;
  if (first + count > scene.jointDirtyEnd) scene.jointDirtyEnd = first + count;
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
 * Culls static chunks, accumulates the visible static draws/triangles and
 * orders the visible blend chunks far to near (insertion sort: few chunks): by distance from the eye, or along
 * the view axis under the orthographic projection, where every view ray is parallel.
 */
function cullStatic(scene: RenderScene, camera: Camera): void {
  const world = scene.world, vis = scene.vis;
  vis.visibleCount = cullChunks(world, camera.planes, vis.visible);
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

export interface FrameTime {
  time: number;
  dt: number;
  frame: number;
}

const displayClearColor = new Float64Array(3);

/** Internal alternate output for benchmark runs with single-sample HDR targets. */
export interface RenderOutputOverride {
  readonly depth: boolean;
  encode(encoder: GPUCommandEncoder, canvas: GPUTextureView, color: GPUTextureView, depth?: GPUTextureView): void;
}

// Engine creation consumes this internal handoff before the first await.
const outputOverrides = new WeakMap<object, RenderOutputOverride>();

export function attachRenderOutput(options: object, output: RenderOutputOverride): void {
  outputOverrides.set(options, output);
}

export function takeRenderOutput(options: object): RenderOutputOverride | undefined {
  const output = outputOverrides.get(options);
  if (output) outputOverrides.delete(options);
  return output;
}

/** Renders one frame of `scene` from `camera` into the canvas. Allocation-free. */
export function renderFrame(r: Renderer, scene: RenderScene, camera: Camera, t: FrameTime, output?: RenderOutputOverride): void {
  const device = r.device, stats = r.stats;
  const c0 = performance.now();
  // A bad write to Scene.ambient is reported once (r.reportError) and the cube keeps its last valid light.
  const ambientCube = scene.ambientCube;
  prepareAmbient(device, ambientCube, scene.ambient, scene.envIntensity, r.res.envVersion, r.reportError);
  if (!r.cache.frozen) freeze(r.cache);
  const canvas = r.gpu.canvas;
  const w = canvas.width, h = canvas.height;
  const targets = scene.colorFormat === r.colorFormat ? r.hdrTargets
    : (r.displayTargets ??= createTargets(scene.colorFormat, r.knobs.msaa, r.knobs.maxRenderScale, r.knobs.depthOfField));
  if (targets !== r.targets || w !== targets.canvasWidth || h !== targets.canvasHeight) {
    resizeTargets(device, r.mem, targets, w, h);
    resizeForwardPass(r.fpass, targets);
    r.targets = targets;
    stats.colorFormat = targets.colorFormat;
    r.post.outputDirty = true;
  }
  updateCamera(camera, w / h);
  const displayColor = scene.fog?.space === 'srgb';
  // Render scale (dynamic resolution), lazily allocated post targets, post uniform.
  preparePost(device, r.mem, r.post, targets, r.timer, camera.fovY, camera.near, t.dt, t.frame, stats.frameMs, displayColor, camera.proj[15] !== 0);
  // Particles (ARCHITECTURE §18) with the final camera: whether a soft one in view reads part A's depth decides the split.
  const fx = scene.effects;
  if (fx !== null) fx.prepare(camera, t);
  const rw = targets.renderWidth, rh = targets.renderHeight;

  const f = r.frame.f32, u = r.frame.u32;
  f.set(camera.viewProj, F_VIEW_PROJ);
  f.set(camera.view, F_VIEW);
  f.set(camera.proj, F_PROJ);
  f.set(camera.invViewProj, F_INV_VIEW_PROJ);
  f[F_CAMERA] = camera.position[0]; f[F_CAMERA + 1] = camera.position[1]; f[F_CAMERA + 2] = camera.position[2]; f[F_CAMERA + 3] = camera.near;
  f[F_TIME] = t.time; f[F_TIME + 1] = t.dt; f[F_TIME + 2] = t.frame % 4096; f[F_TIME + 3] = ambientCube.lit ? 1 : 0;
  f[F_VIEWPORT] = rw; f[F_VIEWPORT + 1] = rh; f[F_VIEWPORT + 2] = 1 / rw; f[F_VIEWPORT + 3] = 1 / rh;
  f[F_OUTPUT] = w; f[F_OUTPUT + 1] = h; f[F_OUTPUT + 2] = 1 / w; f[F_OUTPUT + 3] = 1 / h;
  for (let i = 0; i < LIGHT_LAYERS; i++) f[F_LAYERS + i] = scene.layers[i];
  f[F_EXPOSURE] = scene.exposure; f[F_EXPOSURE + 1] = scene.envIntensity; f[F_EXPOSURE + 2] = scene.environment.maxMip; f[F_EXPOSURE + 3] = r.post.scale;
  const ps = r.post.settings;
  const toneMapper = toneMapperId(ps.toneMapper);
  f[F_POST] = ps.bloom; f[F_POST + 1] = ps.dither; f[F_POST + 2] = toneMapper;
  f[F_POST + 3] = scene.environment.ggx ? 1 : 0;
  u[F_COUNTS] = scene.lights.count; u[F_COUNTS + 1] = scene.lightmapLayers; u[F_COUNTS + 2] = t.frame; u[F_COUNTS + 3] = scene.materials.count;
  const sl = scene.lights;
  let directional = 0;
  for (let k = 0; k < sl.directionalCount; k++) if (sl.directional[k] < sl.count) u[F_DIRECTIONAL + 1 + directional++] = sl.directional[k];
  u[F_DIRECTIONAL] = directional;
  uploadLights(device, scene.lights);
  // The frame uniform is uploaded once shadows and clusters have written their fields (below).
  const c1 = performance.now();
  cullStatic(scene, camera);
  const c2 = performance.now();

  const dyn = scene.dynamic;
  // Blended draws sort by distance from the eye, or along the view axis under the orthographic projection.
  const v = camera.view, ortho = camera.proj[15] !== 0;
  prepareDynamic(
    device, dyn, scene.arena, camera.planes, camera.position[0], camera.position[1], camera.position[2], scene.hasBlendedGlass,
    ortho ? -v[2] : 0, ortho ? -v[6] : 0, ortho ? -v[10] : 0,
  );
  // Whether the main pass splits this frame (ARCHITECTURE §20, Frame slots); allocates only on its first frame and on resize.
  const glassInView = dyn.glassStart < dyn.opaqueEnd || dyn.blendedGlassVisible;
  const rough = glassInView && !scene.split.skipBlended ? scene.roughGlass : null;
  const glassMipPipeline = rough !== null && roughGlassVisible(dyn, rough.materials)
    ? rough.mipPipeline : null;
  prepareSplit(device, r.cache, r.mem, r.fpass, targets, r.post, scene.split, r.knobs, fx !== null && fx.wantsDepth, glassInView, glassMipPipeline);
  r.fpass.late = fx;
  if (r.post.outputDirty) {
    resizeOutputPass(device, r.output, targets, r.post.inputs, r.fpass.shown);
    r.post.outputDirty = false;
  }
  // The main pass keeps its depth only on frames something reads the scene depth.
  r.fpass.depth.depthStoreOp = r.post.needsDepth || output?.depth ? 'store' : 'discard';
  if (output?.depth && r.fpass.split) r.fpass.depthB.depthStoreOp = 'store';
  scene.dynamicResources.drawBindGroup = dyn.bindGroup; // replaced when the dynamic set grows
  scene.dynamicResources.morphDrawBindGroup = dyn.morphBindGroup;
  const jointsDirty = scene.jointDirtyEnd > scene.jointDirtyFirst;
  let uploadBytes = dyn.uploadBytes;
  if (scene.jointDirtyEnd > scene.jointDirtyFirst) {
    const first = scene.jointDirtyFirst * JOINT_FLOATS * 4, bytes = (scene.jointDirtyEnd - scene.jointDirtyFirst) * JOINT_FLOATS * 4;
    device.queue.writeBuffer(scene.jointBuffer, first, scene.joints.buffer, first, bytes);
    uploadBytes += bytes;
    scene.jointDirtyFirst = 0; scene.jointDirtyEnd = 0;
  }
  // Material placements moved since the last frame (Scene.setTextureTransform): one range.
  uploadBytes += uploadMaterialParams(device, scene.materials);
  // After prepareDynamic (it records which instances moved): shadow views, then light clusters.
  prepareShadows(scene.shadows, scene.lights, camera, scene.layers, jointsDirty, f);
  updateClusters(device, scene.clusters, scene.lights, camera, f, u);
  if (scene.fog !== null) writeFogUniforms(f, scene.fog);
  uploadFrameUniforms(device, r.frame, scene.fog !== null);
  const c3 = performance.now();

  const encoder = device.createCommandEncoder();
  const clear = scene.clearColor;
  const targetClear = displayColor ? sceneToDisplay(displayClearColor, toneMapper, scene.exposure, clear[0], clear[1], clear[2]) : clear;
  setClearColor(r.fpass, targetClear[0], targetClear[1], targetClear[2]);
  const shadowPasses = encodeShadows(scene.shadows, encoder);
  const ambientMade = ambientCube.dirty;
  if (ambientMade) encodeAmbient(r.ambient, ambientCube, encoder);
  const dynTriangles = executeForwardPass(r.fpass, encoder, scene.world, scene.vis, dyn, scene.dynamicResources, targets);
  if (output) {
    output.encode(encoder, canvasView(r), targets.sceneView!, output.depth ? targets.depthView! : undefined);
  } else {
    executePost(r.post, encoder, targets);
    executeOutputPass(r.output, encoder, canvasView(r));
  }
  // Timer slots written this frame; a pass that did not run must not feed the span.
  r.timer.frameMask = (1 << PASS_MAIN) | (output ? 0 : (1 << PASS_OUTPUT) | r.post.passMask) | (shadowPasses > 0 ? 1 << PASS_SHADOW : 0) | r.fpass.timerMask
    | (ambientMade ? 1 << PASS_AMBIENT : 0);
  resolveTimer(r.timer, encoder);
  r.submitList[0] = encoder.finish();
  device.queue.submit(r.submitList);
  afterSubmitTimer(r.timer);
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
  stats.drawCalls = staticDraws + dyn.list.count + fxDraws;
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
  stats.lights = scene.lights.count;
  stats.textureBytes = r.mem.textureBytes;
  stats.targetBytes = r.mem.targetBytes;
  stats.bufferBytes = r.mem.bufferBytes;
  stats.pipelines = r.cache.pipelineCount;
  stats.lateCompiles = r.cache.lateCreations;
  stats.gpuErrors = r.gpu.errorCount;
  stats.gpuMs.main = r.timer.ms[PASS_MAIN];
  stats.gpuMs.output = r.timer.ms[PASS_OUTPUT];
  stats.gpuMs.bloom = r.timer.ms[PASS_BLOOM];
  stats.gpuMs.dof = r.timer.ms[PASS_DOF];
  stats.gpuMs.depth = r.timer.ms[PASS_DEPTH];
  stats.gpuMs.shadow = r.timer.ms[PASS_SHADOW];
  stats.gpuMs.glass = r.timer.ms[PASS_GLASS];
  stats.gpuMs.ambient = r.timer.ms[PASS_AMBIENT];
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
  stats.gpuMs.total = r.timer.spanMs;
  stats.renderScale = r.post.scale;
  stats.renderWidth = rw; stats.renderHeight = rh;
  stats.renderScaleMin = r.post.dynres.minSeen;
  stats.renderScaleChanges = r.post.dynres.changes;
  stats.gpuSamples = r.timer.samples;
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
  releaseBundleBatches(r.fpass);
  r.fpass.late = null;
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
  r.submitList[0] = null as unknown as GPUCommandBuffer;
  r.canvasTextures.fill(null);
  r.canvasViews.fill(null);
  r.environments.close();
  releaseScope(r.mem);
}
