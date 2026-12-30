// A scene on the WebGL 2 renderer. Everything that is not GPU work is the WebGPU scene's own code: content
// resolution and checks, the arena's tables (meshes.ts buildMeshArena), the material tables and texture-set keys
// (materials.ts), the feature words and variant numbers (forward-variants.ts), the dynamic set (dynamic-draws.ts)
// with its spawn, cull, sort and draw lists, the lights and the joint allocator (renderer.ts allocateJointRange).
// What differs is where the bytes go: GL buffers for the arena, tables (tables.ts) for the records, transforms,
// draw order, joints and material parameters, GL textures and sampler objects for the material texture sets.
//
// Statics are spawned into the dynamic set, every one of them (the WebGPU scene does this for statics whose
// material reads the scene colour): the GL renderer has no static chunks yet, so they cull and draw per instance.
// The lights are a table of the same records (lights.ts), rewritten in the dirty range a frame finds; the ambient
// cube is filled on the CPU (environment.ts here); the lights that cast shadows get their views and the atlas
// (shadows.ts, deciding through shadow-views.ts as the WebGPU scene does). Content this renderer cannot draw yet
// fails here, at load, naming what and where (programs.ts unsupportedFeatures): display-space fog on the 8-bit
// profile, and the material features unsupportedFeatures lists. Particles are made after the scene, by the engine
// (src/fx/particles-gl.ts), and set as its effects.

import type { GlWater } from './water.ts';
import type { TextureDecoder } from '../texture-decode.ts';
import { checkSceneOpen, type EditHooks, type SceneCore, CLUSTER_THRESHOLD } from '../backend.ts';
import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import type { TextureSampledAs } from '../../gpu/texture-levels.ts';
import {
  type GlBuffer, type GlTexture, type GpuMemory,
} from '../../gpu/resources.ts';
import { createGlBuffer } from '../../gpu/resources-gl.ts';
import { createAmbient, type Ambient } from '../environment.ts';
import type { GlIrradianceGrid } from './irradiance-grid.ts';
import { createGlAmbientCube, type GlAmbientCube } from './environment.ts';
import type { LightCulling } from '../cluster-lights.ts';
import { checkStatics, DEFAULT_CLEAR_COLOR, type ResolvedContent, type ResolvedMaterial, type ResolvedTexture, checkViewContent, viewTargetIndices } from '../content-defaults.ts';
import { checkLightmapSet } from '../environment.ts';
import { createFog, type Fog } from '../fog.ts';
export { resolveContent } from '../content-defaults.ts';
import { createDynamicSetOn, spawnStatics, type DynamicSet, IDENTITY_JOINTS, JOINT_FLOATS } from '../dynamic-draws.ts';
import { fitGlStaticBounds, planGlStatics, spawnMergedStatics } from './static-plan.ts';
import { CULL_HIERARCHY, useHierarchy } from '../static-merge.ts';
import { loadMorph } from '../morph-load.ts';
import { LIGHT_LAYERS } from '../material-layout.ts';
import { createLightRecords, LIGHT_FLOATS, writeLight, type LightList, type Lamped, type LoadedLamps } from '../lights.ts';
import {
  ALPHA_BLEND, buildResolvedMaterialTables, checkMaterialOverride, coatCode, declaresCoat, declaresOptional, optional, FEATURE_CLEARCOAT, FEATURE_GLASS,
  FEATURE_THICKNESS_MAP,
  FEATURE_TRANSMISSION_MAP, geometryFeatures, impostorFeatures, materialFeatures, materialFeatures2, materialGroupKeys, materialHookGroup, materialHookIds, materialHookTextures, materialOptions, materialSamplerState, needsMaterialOptions, samplerKey, type MaterialHook, type MaterialSet,
  maskTextures, type MaterialTables, type SamplerState,
  type ExtensionTextures,
} from '../materials.ts';
import { buildMeshArena, INDEX_U32, LAYOUT_SKINNED, type MeshArena } from '../meshes.ts';
import { loadPositionGrid } from '../vertex-layout.ts';
import { forwardVariantsFor, type FeatureTable, hookTools, usesGeometryHooks, planStretch, variantHook } from '../forward-variants.ts';
import { D_PIPELINE, DRAW_FIELDS } from '../draw-list.ts';
import type { QualityKnobs } from '../quality.ts';
import type { FrameTime, SceneOptions } from '../renderer.ts';
import type { Camera } from '../../scene-contract/camera.ts';
import { createSplitRequest, type SplitRequest } from '../environment.ts';
import { DEFAULT_MAX_INSTANCES } from '../../core/handle.ts';
import { createGlDynamicStores, type GlDynamicStores } from './dynamic-tables.ts';
import {
  dropVariants, ensureVariant, finishVariants, GL_CASTERS, glVariantTable, loadVariantText, optionsOf, startVariants, unsupportedFeatures, type GlProgramBatch, type GlPrograms, type GlVariant, type GlVariantTable,
  fragmentSamplers,
  GL_CLUSTERS,
} from './programs.ts';
import type { GlEnvironmentBinding } from './environments.ts';
import type { GlVolumeHost, GlVolumes } from './volume-pass.ts';
import type { HookDef } from '../hook-core.ts';
import { loadGlHookTools } from './hook-tools-gl.ts';
import type { InstanceFieldLayout } from '../instance-fields.ts';
import type { GlLineRenderer } from './lines.ts';
import { createGlShadows, type GlShadows } from './shadows.ts';
import { createGlTable, writeGlTable, type GlTable } from './tables.ts';

/** A texture set: what a WebGPU material bind group binds, for the textures the GL programs sample. */
export interface GlMaterialGroup {
  /** The base colour, normal, ORM and emissive textures; null where the material has none (its program samples none). */
  readonly base: GlTexture | null;
  readonly normal: GlTexture | null;
  readonly orm: GlTexture | null;
  readonly emissive: GlTexture | null;
  /** KHR_materials_specular's weight and colour textures (one texture for both when one image holds them), or null. */
  readonly specular: GlTexture | null;
  readonly specularColor: GlTexture | null;
  /** Glass's transmission (R) and thickness (G) maps, or null (FEATURE_TRANSMISSION_MAP, FEATURE_THICKNESS_MAP). */
  readonly transmission: GlTexture | null;
  readonly thickness: GlTexture | null;
  /**
   * KHR_materials_clearcoat's strength (R) and roughness (G) maps, linear, and its normal map, each null where its word
   * samples none (coat.ts glCoatMaps; WebGPU binds them at 19–21), or null for a material without a coat.
   */
  readonly coat: readonly (GlTexture | null)[] | null;
  /** Its hook's textures in binding order (MaterialDesc.hookTextures; materials.ts materialHookTextures), null for white. */
  /** A texture of a material family may bring its own sampler (material-states.ts, the occlusion map). */
  readonly hookTextures: readonly (GlTexture & { readonly sampler?: WebGLSampler } | null)[];
  readonly sampler: WebGLSampler;
}

/** What a scene needs from the renderer that builds it. */
export interface GlSceneHost {
  readonly record: Gl;
  readonly programs: GlPrograms;
  readonly features: FeatureTable;
  /** The renderer's memory scope (the scene's is a child of it). */
  readonly mem: GpuMemory;
  /** Largest texture side (tier, and the context's limit). */
  readonly textureMaxSize: number;
  /** The tier's knobs, shadowMapSize within the context's limit: the shadow views and atlas (shadows.ts). */
  readonly knobs: QualityKnobs;
  /** MAX_TEXTURE_SIZE of the context: the most rows a table can have. */
  readonly maxTableRows: number;
  /** Anisotropy of the tier, applied when EXT_texture_filter_anisotropic is offered. */
  readonly anisotropy: number;
  /** Sampler objects by samplerKey, shared by the renderer's scenes. */
  readonly samplers: Map<string, WebGLSampler>;
  /**
   * Whether a scene built now draws its glass as the fallback (FEATURE_GLASS_FALLBACK: blended, no refraction) instead
   * of refracting the frame's opaqueColor: under knobs.opaqueColor 'previous' (read live, as WebGPU's scenes read it),
   * and on the 8-bit profile, whose compressed capture bilinear taps and mips would bend.
   */
  glassFallback(): boolean;
}

/**
 * What the renderer reaches of a scene's particles (src/fx/particles-gl.ts), as WebGPU's SceneEffects: the frame's
 * prepare and the draw at the end of the main pass, with what they cost.
 */
export interface GlSceneEffects {
  /** A camera view's mask over the emitters' visibility bits, for the next prepare. */
  mask: number;
  /** Spawns, uploads, culls and sorts for this frame; writes stats.particles. */
  prepare(camera: Camera, t: FrameTime): void;
  /**
   * Draws the frame's visible emitters. Expects the frame block bound, the scene's lights and ambient cube at their
   * units, the scene target bound with depth testing on and `vao` an empty vertex array; leaves blending off and depth
   * writes on. `depth`: part A's single-sampled depth this frame (soft kinds fade against it), else null (they draw as
   * their hard twins). Allocation-free.
   */
  draw(vao: WebGLVertexArrayObject, depth: GlTexture | null): void;
  readonly wantsDepth: boolean;
  readonly draws: number;
  readonly triangles: number;
  readonly uploadBytes: number;
  readonly ms: number;
}

export interface GlRenderScene {
  readonly backend: 'webgl2';
  /** The engine's unjitter hook, once a temporal view of a view target re-keyed the scene (view-unjitter.ts). */
  unjitter?: number;
  volumes?: GlVolumes;
  /** What the renderer makes a volume pass with, for zorzajs/volumes. */
  volumeHost?: GlVolumeHost;
  /** The materials and particle kinds of a scene made without reserveVolumes (development builds). */
  volumeReaders?: readonly { readonly glass?: unknown; readonly volumeFade?: boolean }[];
  /** Runs its compute passes' CPU functions before the frame draws (zorzajs/compute sets it); else absent. */
  compute?: ((frame: number) => void) | null;
  /** The scene's memory scope: everything the scene created, released with it. */
  readonly mem: GpuMemory;
  readonly arena: MeshArena<GlBuffer>;
  /**
   * Vertex arrays by (stream × 2 + layout) × 2 + index format (null until a draw needs one), and three words per array:
   * the base vertex, vertex slot and index slot it points at. Stream 0 is the arena's alone; stream k > 0 adds
   * hookStreams[k − 1]'s attributes (bindRow).
   */
  readonly vaos: (WebGLVertexArrayObject | null)[];
  readonly vaoAt: Int32Array;
  /**
   * Vertex buffers by GeometryTable.vertexSlot (page × 2 + layout): the arena's two, then the pages an editable scene's
   * edits open (arena-pages.ts). Index pages are in arena.indexBuffers, by indexSlot.
   */
  readonly vertexPages: (GlBuffer | null)[];
  /**
   * The streams of the scene's hooks that read mesh vertex attributes (hook-streams.ts): each hook's per-layout buffer
   * (null for a layout without a mesh that has them, and past those one beside each vertex page an edit wrote such a mesh
   * into, by vertex slot), at the slot hookSlot gives its id (slot k is stream k + 1).
   */
  readonly hookStreams: readonly { readonly def: HookDef; readonly buffers: readonly (GlBuffer | null)[] }[];
  /** By hook id: its stream (1, 2, …), or 0 for a hook without attributes. */
  readonly hookSlot: Uint8Array;
  readonly materials: MaterialSet<GlTable, GlMaterialGroup>;
  readonly textures: GlTexture[];
  /** The format each texture was uploaded as (texture-decode.ts decodeTextures), by index: a scene edit's texture sets check it. */
  readonly textureFormats: GPUTextureFormat[];
  /** SceneCore.meshArena, meshNames, materialSlot and editHooks: an editable scene's, set by gl/edit-gl.ts initGlEdits. */
  readonly meshArena?: readonly number[];
  readonly meshNames?: ReadonlyMap<string, number>;
  readonly materialSlot?: readonly number[];
  readonly editHooks?: EditHooks;
  /** The baked lightmaps (SceneContent.lightmaps: an RGBA16F 2D array, layer atlas × lightmapLayers + light layer), else null. */
  readonly lightmaps: GlTexture | null;
  readonly dynamic: DynamicSet<GlDynamicStores>;
  /** The records and their table (4 texels a light, RGBA32UI: the records mix f32 and u32 words). */
  readonly lights: LightList<GlTable>;
  /** Shadow views, atlas and their per-frame state. */
  readonly shadows: GlShadows;
  /** The light culling mode Scene.lightCulling reads and writes, with `build` and `layer` in a scene with clusters. */
  readonly clusters: { mode: LightCulling } & Partial<import('./clusters.ts').GlClusters>;
  readonly layers: Float32Array;
  joints: Float32Array;
  readonly jointTable: GlTable;
  jointHigh: number;
  jointFreeFirst: Int32Array;
  jointFreeCount: Int32Array;
  jointFreeRanges: number;
  jointPeak: number;
  jointDirtyFirst: number;
  jointDirtyEnd: number;
  exposure: number;
  envIntensity: number;
  readonly clearColor: Float64Array;
  /** The scene's fog (SceneOptions.fog, in scene-linear HDR; display-space fog is refused), else null. */
  readonly fog: Fog | null;
  readonly ambient: Ambient;
  readonly ambientCube: GlAmbientCube;
  readonly irradianceGrid?: GlIrradianceGrid;
  /** Its particles (SceneOptions.particles; src/fx/particles-gl.ts), set by the engine once they are made, else null. */
  effects: GlSceneEffects | null;
  /** Set by createWaters (zorzajs/water); null while it loads. */
  water?: GlWater | null;
  /**
   * Its morph targets (a scene with a mesh that has some, else null): the deltas as the pack stores them, four u32
   * words a texel, and the dynamic set's blocks (morph.ts), both read by the morph programs' vertex stages.
   */
  readonly morph: { readonly deltas: GlTable; readonly blocks: GlTable } | null;
  /** The environment it was built with (SceneOptions.environment, default the studio), counted while it lives. */
  readonly environment: GlEnvironmentBinding;
  /** Its points and lines (SceneOptions.lines), else null: their programs are linked while it loads. */
  readonly lines: GlLineRenderer | null;
  /** Its view targets (TextureDesc.target) in content order, which camera views draw into (gl/views-gl.ts); else empty. */
  onFrame?: NonNullable<SceneCore['onFrame']>;
  /** Set by createDecals (zorzajs/decals): updates and binds its textures for this frame's camera. */
  decals?: (camera: Camera, view?: { readonly mask: number } | null) => void;
  /** The unit that hook binds the decals' data to, and the data: a pass without decals binds its own there. */
  decalData?: { readonly unit: number; readonly texture: WebGLTexture };
  /**
   * Set where entries hold texture units (free-units.ts): moves them off what the groups an edit adds would bind, or
   * refuses the edit.
   */
  moveUnits?: (where: string, added: readonly GlMaterialGroup[], addedHooks: readonly number[]) => void;
  /** Set by the same: what those entries take of a fragment stage's textures. */
  extensionTextures?: ExtensionTextures;
  /** Set with what holds texture units: binds their textures again, for draws after a pass that bound over them. */
  rebind?: () => void;
  /** Set by createReflectionProbes (zorzajs/reflection-probes): binds its textures before the draws. */
  reflections?: () => void;
  /** Set for a scene with a hook that reads the scene depth: whether this frame's blended draws call for it. */
  readsDepth?: () => boolean;
  readonly viewTargets: readonly { readonly index: number; readonly texture: GlTexture; readonly width: number; readonly height: number }[];
  /** Per view target: the union of the visibility bits of the statics drawn with a material sampling it (content-defaults.ts). */
  readonly viewStaticBits: Uint32Array;
  /** The scene's instance fields (SceneOptions.instanceFields; instance-fields.ts), or null: hooks read them. */
  readonly fieldLayout: InstanceFieldLayout | null;
  firstPerson?: import('./first-person.ts').GlLayer;
  /** A blended material is glass: its items in view split the frame too (dynamic-draws.ts blendedGlassVisible). */
  readonly hasBlendedGlass: boolean;
  /** By material, 1 for rough glass: a frame with one in view builds opaqueColor's mip chain. Null without any. */
  readonly roughGlass: Uint8Array | null;
  readonly forwardMode: number;
  /** What asks its frames to split the main pass (gl/renderer.ts renderFrame; test switches for now). */
  readonly split: SplitRequest;
  /** Its variant table (GlPrograms.variants, or customVariants with a custom environment), what its draws name. */
  readonly variants: Readonly<GlVariantTable>;
  /** The variants by number, as the WebGPU scene's pipelines (Scene.setMaterial checks a variant exists). */
  readonly dynamicResources: { readonly pipelines: readonly (GlVariant | undefined)[] };
  readonly meshCount: number;
  readonly staticInstanceCount: number;
  readonly lightmapLayers: number;
  readonly buildMs: number;
}

const GL_REFUSES = 'which the WebGL 2 renderer does not draw yet; use the WebGPU backend for it';

/** Content and options the renderer cannot draw yet: fails naming the first one found. */
function checkContent(content: ResolvedContent, opts: SceneOptions, rangeCompressed: boolean, glassFallback: boolean): void {
  // Display-space fog writes display RGB into the scene target, which only the float one holds as such.
  if (opts.fog !== undefined && opts.fog !== null && (opts.fog as { space?: unknown }).space === 'srgb' && rangeCompressed) {
    fail("createScene: SceneOptions.fog.space 'srgb' (display-space fog) needs float colour targets, which WebGL 2 renders only with EXT_color_buffer_float");
  }
  for (const [i, m] of content.materials.entries()) {
    const problem = unsupportedFeatures(materialFeatures(m, null, glassFallback), materialFeatures2(m));
    if (problem !== null) fail(`createScene: material ${i} (${m.name}) needs ${problem}, ${GL_REFUSES}`);
  }
}


/**
 * Which materials are rough glass, whose tap reads opaqueColor's mip chain (renderer.ts roughMaterials on WebGPU), or
 * null when none is.
 */
function roughGlassOf(content: ResolvedContent): Uint8Array | null {
  const rough = Uint8Array.from(content.materials, m =>
    (materialFeatures(m) & FEATURE_GLASS) !== 0 && m.roughness > 0 && (m.ior ?? 1.5) > 1 ? 1 : 0);
  return rough.includes(1) ? rough : null;
}

/**
 * The texture set of material `m` (its feature word `word`) over the scene's textures, their formats and descriptions
 * by index, as a build makes it and a scene edit makes one for a key the set lacks. A texture fits a slot when its
 * sampled format does, as on WebGPU (materials-webgpu.ts createMaterialSet): base colour and emissive share rgba8unorm-srgb,
 * normal (rg8unorm) and ORM (rgba8unorm) have their own.
 */
export function makeGlMaterialGroup(
  host: GlSceneHost, m: ResolvedMaterial, word: number, textures: readonly (GlTexture | undefined)[],
  formats: readonly (GPUTextureFormat | undefined)[], descs: readonly (Pick<ResolvedTexture, 'name' | 'usage' | 'target'> | undefined)[],
  hooks: ReadonlyMap<string, MaterialHook> | null = null,
): GlMaterialGroup {
  const pick = (index: number | undefined | null, usage: string, want: string): GlTexture | null => {
    if (index == null) return null;
    const texture = textures[index], format = formats[index];
    if (texture === undefined || format === undefined) fail(`material ${m.name}: texture ${index} is not in the scene`);
    // A view target (TextureDesc.target) holds the scene colour's float format: a colour slot samples it as linear.
    const target = descs[index]?.target !== undefined && (usage === 'color' || usage === 'emissive');
    // A block-compressed texture fills the slot its upload recorded (TextureSampledAs), any other one of its own format.
    if (!target && ((texture as TextureSampledAs).sampledAs ?? format) !== want) fail(`texture ${descs[index]?.name} (${descs[index]?.usage}, ${format}) cannot be used as ${usage} (${want}); a slot takes a 2D picture of its own usage, and a typed 3D or array texture (texels) goes to a hook (MaterialDesc.hook, HookDesc.textureTypes, MaterialDesc.hookTextures)`);
    return texture;
  };
  const group: GlMaterialGroup = {
    base: pick(m.colorTexture, 'color', 'rgba8unorm-srgb'), normal: pick(m.normalTexture, 'normal', 'rg8unorm'),
    orm: pick(m.ormTexture, 'orm', 'rgba8unorm'), emissive: pick(m.emissiveTexture, 'emissive', 'rgba8unorm-srgb'),
    // An unlit material samples no specular texture (its program declares none).
    specular: m.unlit ? null : pick(m.specular?.strengthTexture, 'specular', 'rgba8unorm-srgb'),
    specularColor: m.unlit ? null : pick(m.specular?.colorTexture, 'specular', 'rgba8unorm-srgb'),
    // Glass maps are linear, as on WebGPU (materials-webgpu.ts makeMaterialGroup: whiteLinear's format).
    transmission: word & FEATURE_TRANSMISSION_MAP ? pick(m.glass?.transmissionTexture, 'transmission', 'rgba8unorm') : null,
    thickness: word & FEATURE_THICKNESS_MAP ? pick(m.glass?.thicknessTexture, 'thickness', 'rgba8unorm') : null,
    coat: word & FEATURE_CLEARCOAT ? coatCode.m!.glMaps(m.clearcoat!, word, pick) : null,
    // Its hook's textures (MaterialDesc.hookTextures): any texture of the scene, as on WebGPU (materials.ts
    // makeMaterialGroup), sampled with the material's sampler; null for white.
    // A material of the optional family has no hook: its maps take those units (shaders/gl/lobes.glsl.ts).
    hookTextures: optional.m?.glMaps?.(m, pick, host, samplerFor) ?? materialHookTextures(m, hooks).map(t => (t === null ? null : textures[t] ?? fail(`material ${m.name}: texture ${t} is not in the scene`))),
    sampler: samplerFor(host, materialSamplerState(m)),
  };
  // A coat over glass binds its maps elsewhere (gl/coat-glass.ts coatGlassGroup).
  return (word & (FEATURE_GLASS | FEATURE_CLEARCOAT)) === (FEATURE_GLASS | FEATURE_CLEARCOAT) ? host.programs.coatGlass!.group(group) : group;
}

/**
 * Material i's group keys as WebGPU keys them (materials.ts materialGroupKeys), with its hook's group and textures: the
 * sort keys take the group's number, so both backends must number the groups alike.
 */
export function glGroupKeys(
  m: ResolvedMaterial, i: number, tables: Pick<MaterialTables, 'featuresOf' | 'features2Of' | 'alphaOf' | 'doubleSidedOf'>, hooks: ReadonlyMap<string, MaterialHook> | null,
): [string, string] {
  return materialGroupKeys(m, i, tables, materialSamplerState(m), materialHookGroup(m, hooks), materialHookTextures(m, hooks));
}

const WRAP = { 'repeat': 'REPEAT', 'clamp-to-edge': 'CLAMP_TO_EDGE', 'mirror-repeat': 'MIRRORED_REPEAT' } as const;

/** The sampler object of a sampler state (materials-webgpu.ts samplerDescriptor's choices, in GL terms). */
export function samplerFor(host: GlSceneHost, s: SamplerState): WebGLSampler {
  const key = samplerKey(s);
  const known = host.samplers.get(key);
  if (known !== undefined) return known;
  const gl = host.record.gl;
  const sampler = gl.createSampler() ?? fail('createScene: WebGL could not create a sampler (context lost?)');
  const linear = s.magFilter === 'linear' && s.minFilter === 'linear';
  const mip = s.mipmapFilter === 'none' ? (linear ? 'linear' : 'nearest') : s.mipmapFilter;
  const min = s.minFilter === 'linear'
    ? (mip === 'linear' ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR_MIPMAP_NEAREST)
    : (mip === 'linear' ? gl.NEAREST_MIPMAP_LINEAR : gl.NEAREST_MIPMAP_NEAREST);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl[WRAP[s.addressModeU]]);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl[WRAP[s.addressModeV]]);
  gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, s.magFilter === 'linear' ? gl.LINEAR : gl.NEAREST);
  gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, min);
  if (s.mipmapFilter === 'none') gl.samplerParameterf(sampler, gl.TEXTURE_MAX_LOD, linear ? 0 : 0.25);
  const aniso = linear && mip === 'linear' ? Math.max(1, Math.min(16, host.anisotropy | 0)) : 1;
  const ext = aniso > 1 ? gl.getExtension('EXT_texture_filter_anisotropic') : null;
  if (ext !== null) gl.samplerParameterf(sampler, ext.TEXTURE_MAX_ANISOTROPY_EXT, aniso);
  host.samplers.set(key, sampler);
  return sampler;
}

/**
 * Builds a scene, and gives with it the content it draws (`content`, where a material may have given up maps to fit the
 * context's stage) and its hooks by name.
 */
export async function buildGlScene(
  host: GlSceneHost, mem: GpuMemory, content: ResolvedContent, opts: SceneOptions, environment: GlEnvironmentBinding, decoder: Promise<TextureDecoder>,
): Promise<{ readonly scene: GlRenderScene; readonly content: ResolvedContent; readonly hooks: ReadonlyMap<string, HookDef> }> {
  const t0 = performance.now(), low = host.programs.low;
  const glassFallback = host.glassFallback();
  // What only a material that is not plain needs (material-options.ts), as on WebGPU (renderer.ts).
  const options = needsMaterialOptions(content, opts.editable === true)
    ? import('../material-options.ts').then(m => { materialOptions.m = m.OPTIONS; }) : undefined;
  options?.catch(() => {}); // awaited below
  // The optional material family (lobes.ts) loads before any material's feature words are read, and fits them.
  if (content.materials.some(declaresOptional)) {
    content = await import('./lobes.ts').then(m => m.openGlLobes(content, host.record, low?.tight, opts, glassFallback, environment.ggx));
    checkSceneOpen(mem, 'createScene');
  }
  checkContent(content, opts, host.programs.rangeCompressed, glassFallback);
  checkStatics(content);
  await loadPositionGrid(content.meshes, opts.editable);
  // Visibility bits and view targets (camera views, content-defaults.ts): checked; an edit keeps them (view-edits.ts).
  const targets = checkViewContent(content);
  if (targets.length > 0) {
    const views = await import('../view-notes.ts');
    checkSceneOpen(mem, 'createScene');
    views.checkTargetCount(targets);
  }
  // Baked impostors: on impostor quads only (impostor-checks.ts), as on WebGPU; the check loads only for a scene with one.
  if (content.materials.some(m => impostorFeatures(m) !== 0)) {
    (await import('../impostor-checks.ts')).checkImpostorContent(content.meshes, content.statics, content.materials);
  }
  // Lightmaps are checked before anything is made (their counts, data and the context's limits).
  if (content.lightmaps) checkLightmapSet(content.lightmaps, host.record.caps.maxTextureSize, host.record.caps.maxArrayLayers);
  const { listed, twins, stretchMaterials } = await planStretch(content, opts, null);
  const stretched = twins.includes(1);
  // Every program the content can draw with (the engine's feature table numbers the words), and the line programs,
  // go to the driver at once and compile while the textures decode and the tables fill (programs.ts startVariants).
  const fog = opts.fog === undefined ? null : createFog(opts.fog);
  // A coat: its code loads now (coat.ts). Over glass its text loads too, and its material gets what fits the context's
  // stage (coat.ts fitCoatGlass); where every material has to be fitted (LowLimits.tight), it is one of them below.
  if (content.materials.some(declaresCoat)) {
    coatCode.m = (await import('../coat.ts')).COAT;
    content = await coatCode.m.gl(content, host.programs, low?.tight ? null : host.record.gl, fog?.space ?? null, glassFallback, environment.ggx,
      !glassFallback && fog?.space !== 'srgb' && !!(opts.reserveVolumes || opts.volumes?.some(v => v.glass)), () => import('./coat-glass.ts'));
    checkSceneOpen(mem, 'createScene');
  }
  // The hook modules load only for a scene that uses hooks (forward-variants.ts); one without them has none to register.
  const tools = usesGeometryHooks(opts, content.materials) ? await loadGlHookTools() : null;
  let hookMap = new Map<string, HookDef>(), lineHooks: HookDef[] = [];
  if (tools !== null) {
    await options;
    hookMap = tools.gl.registerGlHooks(host.programs.hooks, opts.hooks ?? []);
    // Rung-2 definitions draw with their compat stand-in here (material-shaders.ts compatContent): a hook, or nothing.
    content = tools.shaders.compatContent(content, opts, host.programs.hooks, fog, host.record);
    ({ hooks: hookMap, content } = tools.streams.shareHooks(hookMap, content, opts.hookShared));
    // The hooks the scene's line sets may name (SceneOptions.lineHooks), checked as on WebGPU (line-hooks.ts).
    lineHooks = tools.lines.lineHooksOf(opts, hookMap);
  }
  // On a context below what WebGL 2 promises, what the scene samples is counted against it before anything compiles.
  if (low !== undefined) {
    content = (await import('./unit-fit.ts')).fitGlScene(low, host.record, content, opts, hookMap, fog?.space ?? null, glassFallback, environment.ggx);
  }
  // The line code loads only for a scene with SceneOptions.lines (line-draw.ts; the WebGPU side is line-pass.ts).
  const lineDraw = opts.lines === true ? await import('./line-draw.ts') : null;
  // The impostor text loads only for a scene with an impostor material (shaders/gl/impostor-draw.glsl.ts), before its
  // programs start, and goes to the program set (GlPrograms.impostorText).
  if (content.materials.some(m => impostorFeatures(m) !== 0)) {
    host.programs.impostorText ??= (await import('../../../shaders/gl/impostor-draw.glsl.ts')).impostorForwardGlsl;
  }
  // Load both the common slot updates and GL storage before any morph blocks are created.
  const morphStorage = content.meshes.some(m => m.morph !== undefined)
    ? (await Promise.all([loadMorph(), import('./morph-tables.ts')]))[1] : null;
  // Instance fields: the scene's layout, of which every hook its materials name that reads fields reads the first ones,
  // as on WebGPU (renderer.ts), with the words WGSL and GLSL reserve loaded only for a scene that declares fields.
  let fieldLayout = opts.instanceFields === undefined ? null
    : (await import('../instance-fields.ts')).packInstanceFields(opts.instanceFields);
  const hookOf = materialHookIds(content.materials, hookMap, fog?.space ?? null, glassFallback);
  if (stretched && fieldLayout !== null) fieldLayout = (await import('../instance-fields-stretched.ts')).stretchedFields(fieldLayout);
  tools?.streams.checkHookedGeometry(content, hookOf, twins, host.programs.hooks.list, fieldLayout);
  const gl = host.record.gl;
  tools?.streams.checkHookTextureBudget(content.materials, hookOf, host.programs.hooks.list, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS),
    m => fragmentSamplers(optionsOf(materialFeatures(m, fog?.space ?? null, glassFallback), 0, 0, environment.ggx, 0, materialFeatures2(m))));
  const pairs = opts.materialPairs !== undefined && opts.materialPairs !== 'all' ? new (await import('../material-pairs.ts')).Pairs(opts.materialPairs, content, twins) : undefined;
  const variants = [...forwardVariantsFor(content, host, fog?.space ?? null, twins, glassFallback, hookOf, stretchMaterials, pairs?.used)];
  const roughGlass = glassFallback ? null : roughGlassOf(content);
  const volumeMode = opts.volumes && !glassFallback && fog?.space !== 'srgb'
    ? (await import('./volume-pass.ts')).glVolumeMode(host, content.materials, opts, hookOf, environment.ggx) : 0;
  if (volumeMode !== 0) host.programs.volumeGlass ??= await import('../../../shaders/gl/volume-glass.glsl.ts');
  const irradianceGrid = opts.irradianceGrid === undefined ? undefined
    : await (await import('./irradiance-grid.ts')).loadGlIrradianceGrid(host.record, mem, opts.irradianceGrid,
      host.programs, host.features, variants, environment.ggx, volumeMode);
  // The block-compressed texture code only for content that has such a texture, requested beside the texture upload.
  const blocks = content.textures.some((t) => t.compressed) ? import('../texture-blocks.ts') : null;
  const casts = host.programs.shadows && content.lights.some(l => l.castShadows);
  // Clustered lamps (clusters.ts) for a scene that asks for them, or names or holds lamps enough: the default light
  // capacity alone does not, so a scene of a few lamps downloads nothing for them. A cell counts in 12 bits, so from
  // 4,096 lights every lamp is walked.
  const named = Math.max(opts.maxLights ?? 0, content.lights.length);
  const clustering = opts.lightCulling !== 'flat' && named <= 4095 && (opts.lightCulling === 'clustered' || named >= CLUSTER_THRESHOLD)
    ? import('./clusters.ts') : null;
  const texturesNeeded = content.textures.length || content.lightmaps;
  const needsMip = roughGlass !== null && host.programs.glassMipText === undefined;
  // The glass, coat and custom environment text of the forward programs, beside the other code the scene waits for.
  const text = loadVariantText(host.features, variants, environment.ggx);
  const [upload, shadowFrame, mip, clusterCode] = await Promise.all([
    texturesNeeded ? import('./texture-upload.ts') : null,
    casts ? import('./shadow-pass.ts') : null,
    needsMip ? import('../../../shaders/gl/down13.glsl.ts') : null,
    clustering,
    blocks,
    text,
    options,
  ]);
  checkSceneOpen(mem, 'createScene');
  if (shadowFrame) host.programs.shadowCode = shadowFrame;
  if (mip) host.programs.glassMipText = mip.GLASS_MIP_FRAGMENT_GLSL;
  if (clusterCode) host.programs.clusters = clusterCode.clusterGlsl;
  // Shaped lights (zorzajs/lights) bring their own code and forward text.
  const lamp = await (content.lights.find(l => (l as Lamped).lamp) as Lamped | undefined)?.lamp!(content, opts, host.programs);
  const cutoff = opts.cutoff === undefined ? null : (await import('../cutoff.ts')).createCutoffs(opts.cutoff, opts.shaders, host.programs);
  const forwardMode = volumeMode | (irradianceGrid?.mode ?? 0) | (casts ? GL_CASTERS : 0) | (clusterCode ? GL_CLUSTERS : 0) | lamp?.m! | cutoff?.fade!;
  const batch = startVariants(host.programs, host.features, variants, 'createScene: the content', environment.ggx, roughGlass !== null, forwardMode);
  try {
    if (lineDraw !== null) batch.others.push(...lineDraw.startGlLinePrograms(host.record.gl, host.programs.rangeCompressed, fog !== null, fog?.space === 'srgb', lineHooks));
    const scene = await fillGlScene(host, mem, content, opts, decoder, { batch, upload, blocks, shadowFrame, variants, listed, twins, stretched, t0, fog, environment, roughGlass, forwardMode, irradianceGrid, glassFallback, hookMap, fieldLayout, lineHooks, lineDraw, morphStorage, lamp, cutoff, clusterCode, pairs });
    return { scene, content, hooks: hookMap };
  } catch (error) {
    dropVariants(host.programs, batch);
    throw error;
  }
}

/** What buildGlScene worked out before the scene's programs went to the driver. */
interface GlScenePlan {
  readonly batch: GlProgramBatch;
  readonly upload: typeof import('./texture-upload.ts') | null;
  readonly blocks: Promise<typeof import('../texture-blocks.ts')> | null;
  readonly shadowFrame: GlShadows['frame'];
  readonly variants: readonly number[];
  readonly listed: Uint8Array;
  readonly twins: Uint8Array;
  readonly stretched: boolean;
  readonly t0: number;
  readonly fog: Fog | null;
  readonly environment: GlEnvironmentBinding;
  readonly roughGlass: Uint8Array | null;
  readonly forwardMode: number;
  readonly irradianceGrid?: GlIrradianceGrid;
  readonly glassFallback: boolean;
  /** The scene's hooks by name (SceneOptions.hooks), for the material tables. */
  readonly hookMap: ReadonlyMap<string, HookDef>;
  /** Its instance fields (SceneOptions.instanceFields), or null. */
  readonly fieldLayout: InstanceFieldLayout | null;
  /** The hooks its line sets may name (SceneOptions.lineHooks), whose line programs the batch's others hold. */
  readonly lineHooks: readonly HookDef[];
  /** The line code, loaded for a scene with SceneOptions.lines, else null. */
  readonly lineDraw: typeof import('./line-draw.ts') | null;
  readonly morphStorage: typeof import('./morph-tables.ts') | null;
  readonly lamp: LoadedLamps | undefined;
  readonly cutoff: import('../cutoff.ts').Cutoffs | null;
  readonly clusterCode: typeof import('./clusters.ts') | null;
  /** SceneOptions.materialPairs as a list, else undefined. */
  readonly pairs: import('../material-pairs.ts').Pairs | undefined;
}

/** The rest of buildGlScene, while its programs compile; a failure leaves the batch to buildGlScene to drop. */
async function fillGlScene(
  host: GlSceneHost, mem: GpuMemory, content: ResolvedContent, opts: SceneOptions, decoder: Promise<TextureDecoder>, plan: GlScenePlan,
): Promise<GlRenderScene> {
  const { batch, upload, blocks, shadowFrame, variants, listed, twins, stretched, t0, fog, environment, roughGlass, forwardMode, irradianceGrid, glassFallback, hookMap, fieldLayout, lineHooks, lineDraw, morphStorage, lamp, cutoff, clusterCode, pairs } = plan;
  const gl = host.record.gl;
  const { textures, formats } = upload ? await upload.uploadGlTextureList(host, mem, content.textures, decoder, blocks) : { textures: [], formats: [] };
  checkSceneOpen(mem, 'createScene');
  const lightmaps = content.lightmaps ? upload!.uploadGlLightmaps(host.record, mem, content.lightmaps) : null;
  const editable = opts.editable === true;
  const tables = buildResolvedMaterialTables(content.materials, textures.length, fog?.space ?? null, glassFallback, content.meshes, hookMap, editable);
  for (const [i, s] of content.statics.entries()) {
    if (!s.materials) continue;
    const subs = content.meshes[s.mesh].submeshes, count = content.materials.length;
    for (let k = 0; k < subs.length; k++) {
      const m = s.materials[k], own = subs[k].material;
      if (m >= 0 && m < count && own >= 0 && own < count) checkMaterialOverride(tables, own, m, `static ${i}: submesh ${k}`, geometryFeatures(content.meshes[s.mesh]));
    }
  }
  // Texture sets keyed exactly as the WebGPU bind groups are, so bindGroupOf and the sort keys agree.
  const n = content.materials.length;
  const bindGroupOf = new Uint16Array(n), keys = new Map<string, number>(), groups: GlMaterialGroup[] = [];
  for (let i = 0; i < n; i++) {
    const m = content.materials[i];
    const [, fullKey] = glGroupKeys(m, i, tables, hookMap);
    let g = keys.get(fullKey);
    if (g === undefined) {
      g = groups.length;
      keys.set(fullKey, g);
      groups.push(makeGlMaterialGroup(host, m, tables.featuresOf[i], textures, formats, content.textures, hookMap));
    }
    bindGroupOf[i] = g;
  }
  const params = createGlTable(host.record, mem, 'material params', 'float', tables.data.length / 4, host.maxTableRows);
  writeGlTable(gl, params, 0, tables.data.buffer, tables.data.byteOffset, tables.data.byteLength);
  const materials: MaterialSet<GlTable, GlMaterialGroup> = {
    params, count: n, bindGroups: groups, shadowBindGroups: groups, keys, featuresOf: tables.featuresOf, features2Of: tables.features2Of, bindGroupOf, alphaOf: tables.alphaOf,
    maskTextures: maskTextures(content.materials, tables.alphaOf),
    doubleSidedOf: tables.doubleSidedOf, uvFold: tables.uvFold, uv: tables.uv, uvBakeOf: tables.uvBakeOf, names: tables.names,
    data: tables.data, shared: tables.shared, dirtyFirst: 0, dirtyEnd: 0, version: 0, animatedOf: tables.animatedOf, unseen: tables.unseen, unseenIdentity: tables.unseenIdentity,
    // The hooks' fields, as materials-webgpu.ts createMaterialSet carries them: the dynamic set picks a hooked material's
    // custom variant through hookOf.
    hookOf: tables.hookOf, noCastOf: tables.noCastOf,
    ...(tables.hookParamsOf ? { hookParamsOf: tables.hookParamsOf } : {}),
    ...(tables.secondaryOf ? { secondaryOf: tables.secondaryOf } : {}),
  };

  // The statics in chunks (gl/static-plan.ts): merged per chunk and material, each merged mesh after the content's.
  const placing = planGlStatics(content, tables, hookMap.size > 0 ? host.programs.hooks.list : [], opts.chunkSize ?? 16, opts.mergeStatics !== false && opts.editable !== true,
    opts.keepMergedSources === true, twins);
  const data = buildMeshArena(placing.meshes, n, placing.skip, stretched ? placing.twins : undefined);
  const vertexBuffer = (label: string, bytes: Uint8Array): GlBuffer => {
    const b = createGlBuffer(host.record, mem, label, bytes.byteLength, gl.ARRAY_BUFFER);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, bytes);
    return b;
  };
  const vertexBuffers = data.vertices.map((d, k) => (d.byteLength === 0 ? null : vertexBuffer(k === LAYOUT_SKINNED ? 'vertices.skinned' : 'vertices.static', d)));
  // The secondary UV streams (meshes.ts: one per layout that has a mesh with one, every vertex of the layout).
  if (data.secondary !== null) {
    for (const [layout, bytes] of data.secondary.entries()) {
      if (bytes !== null) vertexBuffers[2 + layout] = vertexBuffer(`vertices.secondaryUv.${layout}`, bytes);
    }
  }
  const indexBuffers = data.indices.map((d, k) => {
    if (d.byteLength === 0) return null;
    // Bound to ELEMENT_ARRAY_BUFFER outside any vertex array: unbind the current one so its state is untouched.
    gl.bindVertexArray(null);
    const b = createGlBuffer(host.record, mem, k === INDEX_U32 ? 'indices.u32' : 'indices.u16', d.byteLength, gl.ELEMENT_ARRAY_BUFFER);
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, d);
    return b;
  });
  const arena: MeshArena<GlBuffer> = { ...data.tables, vertexBuffers, indexBuffers };
  // The hooks' bounds, and the streams of those that read mesh vertex attributes (hook-streams.ts).
  const hooked = hookMap.size > 0 ? hookTools().streams : null, hookSlot = new Uint8Array(host.programs.hooks.list.length);
  const hookStreams = hooked?.openHookStreams(materials, arena, placing.meshes, hookMap.values(), editable, vertexBuffer) ?? [];
  hookStreams.forEach((s, k) => { hookSlot[s.def.id] = k + 1; });

  const lightCapacity = Math.max(1, opts.maxLights ?? 64, content.lights.length);
  const records = lamp?.n ?? lightCapacity;
  const lightTable = createGlTable(host.record, mem, 'lights', 'uint',
    records * (LIGHT_FLOATS / 4) + (clusterCode?.glClusterTexels(lightCapacity, records) ?? 0), host.maxTableRows);
  const lights = createLightRecords(records, lightTable);
  lamp ? lamp.f(lights) : content.lights.forEach((l, i) => writeLight(lights, i, l));

  const jointCount = IDENTITY_JOINTS + (opts.jointCapacity ?? 1024);
  const joints = new Float32Array(jointCount * JOINT_FLOATS);
  for (let j = 0; j < jointCount; j++) joints[j * 12] = joints[j * 12 + 5] = joints[j * 12 + 10] = 1;
  const jointTable = createGlTable(host.record, mem, 'joints', 'float', jointCount * 3, host.maxTableRows);
  writeGlTable(gl, jointTable, 0, joints.buffer, 0, joints.byteLength);

  // The instances the statics are: one a static, or one an instanced static and one a merged mesh.
  const instancedStatics = placing.plan === null ? content.statics.map((_, i) => i) : placing.plan.instanced;
  const merged = placing.plan?.merged ?? [];
  const spawned = instancedStatics.length + merged.length;
  let spawnedItems = merged.length;
  for (const si of instancedStatics) spawnedItems += content.meshes[content.statics[si].mesh].submeshes.length;
  const capacity = Math.max(1, opts.dynamicCapacity ?? 1024);
  const dynamic = createDynamicSetOn(
    (records, transforms, order) => createGlDynamicStores(host.record, mem, host.maxTableRows, records, transforms, order),
    capacity + spawned, capacity + spawnedItems, opts.maxInstances ?? Math.max(DEFAULT_MAX_INSTANCES, capacity), host.features,
    stretched ? { arena, listed } : null, spawned, fieldLayout,
  );
  if (pairs !== undefined) dynamic.pairs = pairs;
  // Morph targets: the deltas in a table, the blocks in another that grows with them (before the statics spawn, so
  // theirs are written with their weights).
  const morph = morphStorage?.createGlMorph(host, mem, content, arena, dynamic) ?? null;
  // The statics of a mesh with twins spawn on its stretch rows, stretch-capable, so their axes and mirrors apply. Then
  // the list is SceneOptions.stretch's again: it alone makes the game's spawns stretch-capable, as on WebGPU (none
  // with 'static'), and an unlisted mesh's spawns draw on its own rows. The statics keep their rows and ratios.
  const own = listed.slice();
  listed.set(twins);
  const slots = instancedStatics.length > 0 ? spawnStatics(dynamic, arena, materials, content.statics, instancedStatics) : [];
  // A mesh far from its origin (its ball round the origin over twice its own radius): placed at its centre.
  if (editable || instancedStatics.some((i) => arena.cullRadius[content.statics[i].mesh] > 2 * arena.bounds[content.statics[i].mesh * 4 + 3])) {
    (await import('./static-centre.ts')).centreStatics(dynamic, arena, materials, host.programs.hooks.list, placing.meshes, slots);
  }
  if (merged.length > 0) spawnMergedStatics(dynamic, arena, materials, merged, content.meshes.length, placing.plan!.chunkCasts, placing.plan!.chunkVisibility, placing.mergedAt);
  listed.set(own);
  dynamic.cutoff = cutoff;
  // Enough static instances: culled by spatial groups (cull-tree.ts), loaded then.
  if (useHierarchy(spawned, CULL_HIERARCHY.instances)) dynamic.groups = new (await import('../cull-tree.ts')).InstanceGroups(dynamic);
  const targetIndices = viewTargetIndices(content);
  const viewStaticBits = targetIndices.length > 0 ? (await import('../view-notes.ts')).noteViewTargets(content, targetIndices, dynamic) : new Uint32Array(0);
  // After the lights (it writes their shadow words) and the statics (their box fits the cascades).
  lights.casters = opts.shadowCasters;
  const shadows = createGlShadows(host.record, mem, host.knobs, lights, shadowFrame);
  if (shadows.viewCount > 0) fitGlStaticBounds(shadows.bounds, dynamic, arena, materials);
  shadowFrame?.bindGlShadows(host.record, mem, shadows, dynamic, arena, host.maxTableRows);
  // Casters a vertex hook moves with time: every active view is drawn each frame (shadow-views.ts `animated`), and the
  // depth programs read the time and the material stride (gl/hooks.ts hookDepthGlsl).
  hooked?.bindLiveHooks(materials, shadows, content.materials, hookMap, fieldLayout?.vec4s ?? 0);
  const ambientCube = createGlAmbientCube(host.record, mem);
  // The programs, waited for last, so the work above overlapped their compiling; every variant then finds its own.
  await finishVariants(host.programs, batch, host.mem);
  checkSceneOpen(mem, 'createScene');
  for (const v of variants) ensureVariant(host.programs, host.features, v, 'createScene: the content', environment.ggx, forwardMode);
  // Last: nothing after it can fail, so a failed load leaves no programs behind (the scope holds only buffers).
  batch.othersDone = true;
  const lines = lineDraw !== null
    ? lineDraw.createGlLineRenderer(host.record, mem, host.programs.rangeCompressed, fog !== null, fog?.space === 'srgb', batch.others, lineHooks) : null;

  return {
    backend: 'webgl2', mem, arena, vaos: new Array<WebGLVertexArrayObject | null>(4 * (1 + hookStreams.length)).fill(null),
    vaoAt: new Int32Array(12 * (1 + hookStreams.length)), vertexPages: vertexBuffers.slice(0, 2), hookStreams, hookSlot, materials, textures, textureFormats: [...formats], dynamic, lights, shadows,
    clusters: clusterCode?.createGlClusters(gl, mem, lights, lightCapacity, opts.lightCulling ?? 'auto') ?? { mode: opts.lightCulling ?? 'auto' },
    layers: new Float32Array(LIGHT_LAYERS).fill(1),
    joints, jointTable, jointHigh: IDENTITY_JOINTS, jointFreeFirst: new Int32Array(16), jointFreeCount: new Int32Array(16), jointFreeRanges: 0,
    jointPeak: IDENTITY_JOINTS, jointDirtyFirst: 0, jointDirtyEnd: 0,
    exposure: 1, envIntensity: 1, clearColor: Float64Array.from(DEFAULT_CLEAR_COLOR), fog, ambient: createAmbient(opts.ambient),
    ambientCube, irradianceGrid, effects: null, lines, split: createSplitRequest(), morph, environment, fieldLayout, viewStaticBits,
    viewTargets: targetIndices.map((index) => ({ index, texture: textures[index], width: content.textures[index].target!.width, height: content.textures[index].target!.height })),
    hasBlendedGlass: !glassFallback && materials.alphaOf.some((a, i) => a === ALPHA_BLEND && (materials.featuresOf[i] & FEATURE_GLASS) !== 0),
    roughGlass, forwardMode, readsDepth: hooked?.markSceneDepth(hookMap, content, null)
      ? () => hooked.drawsReadDepth(dynamic, DRAW_FIELDS, D_PIPELINE, (v) => host.programs.hooks.list[variantHook(host.features, v)]?.sceneDepth !== undefined) : undefined,
    variants: glVariantTable(host.programs, environment.ggx, forwardMode),
    dynamicResources: { pipelines: glVariantTable(host.programs, environment.ggx, forwardMode) },
    meshCount: content.meshes.length, staticInstanceCount: content.statics.length, lightmaps,
    lightmapLayers: content.lightmaps ? content.lightmaps.layersPerAtlas : 0,
    buildMs: performance.now() - t0,
  };
}
