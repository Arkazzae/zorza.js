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

import type { TextureDecoder } from '../texture-decode.ts';
import { checkSceneOpen } from '../backend.ts';
import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import {
  createGlBuffer, createGlCompressedTexture, createGlTexture, mipCount, type GlBuffer, type GlTexture, type GpuMemory,
} from '../../gpu/resources.ts';
import { createAmbient, type Ambient } from '../ambient.ts';
import type { GlIrradianceGrid } from './irradiance-grid.ts';
import { createGlAmbientCube, type GlAmbientCube } from './environment.ts';
import type { LightCulling } from '../cluster-lights.ts';
import { checkStatics, DEFAULT_CLEAR_COLOR, resolveContent, type ResolvedContent, type ResolvedMaterial, type ResolvedTexture } from '../content-defaults.ts';
import { checkLightmapSet } from '../environment.ts';
import { createFog, type Fog, type FogSpace } from '../fog.ts';
import type { LightmapSetDesc, SceneContent } from '../content-types.ts';
import { createDynamicSetOn, enableDynamicMorphOn, spawnMergedStatics, spawnStatics, type DynamicSet } from '../dynamic-draws.ts';
import { planGlStatics } from './static-plan.ts';
import { loadMorph, morph as morphCode } from '../morph-load.ts';
import { LIGHT_LAYERS } from '../frame-uniforms.ts';
import { createLightRecords, LIGHT_FLOATS, writeLight, type LightList } from '../lights.ts';
import {
  ALPHA_BLEND, buildResolvedMaterialTables, checkMaterialOverride, FEATURE_CLEARCOAT_MAP, FEATURE_CLEARCOAT_NORMAL_MAP,
  FEATURE_CLEARCOAT_ROUGHNESS_MAP, FEATURE_GLASS, FEATURE_THICKNESS_MAP,
  FEATURE_TRANSMISSION_MAP, geometryFeatures, impostorFeatures, materialFeatures, materialGroupKeys, materialHookGroup, materialHookIds, materialHookTextures, materialSamplerState, sampledFormat, samplerKey, type MaterialHook, type MaterialSet,
  type MaterialTables, type SamplerState,
} from '../materials.ts';
import { buildMeshArena, INDEX_U32, LAYOUT_SKINNED, type MeshArena } from '../meshes.ts';
import { IDENTITY_JOINTS, JOINT_FLOATS } from '../joints.ts';
import { forwardVariantsFor, type FeatureTable } from '../forward-variants.ts';
import type { QualityKnobs } from '../quality.ts';
import type { FrameTime, SceneOptions } from '../renderer.ts';
import type { Camera } from '../../scene/camera.ts';
import { createSplitRequest, type SplitRequest } from '../split-request.ts';
import { staticAxes } from '../static-merge.ts';
import { checkStaticScale, stretchMeshes } from '../stretch-plan.ts';
import { isCompressed, isPixels, texelBytes } from '../texture-sources.ts';
import { DEFAULT_MAX_INSTANCES } from '../../core/handle.ts';
import { createGlDynamicStores, type GlDynamicStores } from './dynamic-tables.ts';
import {
  dropVariants, ensureVariant, finishVariants, GL_IRRADIANCE_GRID, glVariantTable, optionsOf, startVariants, unsupportedFeatures, type GlProgramBatch, type GlPrograms, type GlVariant,
} from './programs.ts';
import type { GlEnvironmentBinding } from './environments.ts';
import type { GlVolumes } from './volume-pass.ts';
import type { HookDef } from '../hook-core.ts';
import { hookTools, loadGlHookTools, usesHooks } from '../hook-tools.ts';
import { checkHookFields, packInstanceFields, type InstanceFieldLayout } from '../instance-fields.ts';
import type { GlLineRenderer } from './lines.ts';
import { bindGlShadows, createGlShadows, type GlShadows } from './shadows.ts';
import { createGlTable, growGlTable, writeGlTable, type GlTable } from './tables.ts';
import { checkViewContent, noteViewTargets, viewTargetIndices } from '../view-targets.ts';
import { createGlViewTarget } from './view-target.ts';
import { enableAttributes, pointAttributes } from './vertex.ts';
import { forwardFragmentSamplers, SECONDARY_UV_LOCATION } from '../../../shaders/gl/forward.glsl.ts';
import { SECONDARY_UV_STRIDE } from '../vertex-layout.ts';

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
   * KHR_materials_clearcoat's strength (R) and roughness (G) maps, linear, and its normal map, or null (the coat's
   * FEATURE_CLEARCOAT_* bits; materials-webgpu.ts makeMaterialGroup binds them at 19–21 on WebGPU).
   */
  readonly clearcoat: GlTexture | null;
  readonly clearcoatRoughness: GlTexture | null;
  readonly clearcoatNormal: GlTexture | null;
  /** Its hook's textures in binding order (MaterialDesc.hookTextures; materials.ts materialHookTextures), null for white. */
  readonly hookTextures: readonly (GlTexture | null)[];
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
  volumes?: GlVolumes;
  /** The scene's memory scope: everything the scene created, released with it. */
  readonly mem: GpuMemory;
  readonly arena: MeshArena<GlBuffer>;
  /**
   * Vertex arrays by (stream × 2 + layout) × 2 + index format (null until a draw needs one), and the base vertex each
   * points at. Stream 0 is the arena's alone; stream k > 0 adds hookStreams[k − 1]'s attributes (bindVao).
   */
  readonly vaos: (WebGLVertexArrayObject | null)[];
  readonly vaoBase: Int32Array;
  /**
   * The streams of the scene's hooks that read mesh vertex attributes (hook-streams.ts): each hook's per-layout buffer
   * (null for a layout without a mesh that has them), at the slot hookSlot gives its id (slot k is stream k + 1).
   */
  readonly hookStreams: readonly { readonly def: HookDef; readonly buffers: readonly (GlBuffer | null)[] }[];
  /** By hook id: its stream (1, 2, …), or 0 for a hook without attributes. */
  readonly hookSlot: Uint8Array;
  readonly materials: MaterialSet<GlTable, GlMaterialGroup>;
  readonly textures: GlTexture[];
  /** The format each texture was uploaded as (texture-decode.ts decodeTextures), by index: a scene edit's texture sets check it. */
  readonly textureFormats: GPUTextureFormat[];
  /** SceneCore.meshArena, meshNames and materialSlot: an editable scene's, set by gl/edit-gl.ts initGlEdits. */
  readonly meshArena?: readonly number[];
  readonly meshNames?: ReadonlyMap<string, number>;
  readonly materialSlot?: readonly number[];
  /** The baked lightmaps (SceneContent.lightmaps: an RGBA16F 2D array, layer atlas × lightmapLayers + light layer), else null. */
  readonly lightmaps: GlTexture | null;
  readonly dynamic: DynamicSet<GlDynamicStores>;
  /** The records and their table (4 texels a light, RGBA32UI: the records mix f32 and u32 words). */
  readonly lights: LightList<GlTable>;
  /** Shadow views, atlas and their per-frame state. */
  readonly shadows: GlShadows;
  /** The light culling mode Scene.lightCulling reads and writes: the GL programs always walk the flat list. */
  readonly clusters: { mode: LightCulling };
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
  readonly viewTargets: readonly { readonly index: number; readonly texture: GlTexture; readonly width: number; readonly height: number }[];
  /** Per view target: the union of the visibility bits of the statics drawn with a material sampling it (view-targets.ts). */
  readonly viewStaticBits: Uint32Array;
  /** The scene's instance fields (SceneOptions.instanceFields; instance-fields.ts), or null: hooks read them. */
  readonly fieldLayout: InstanceFieldLayout | null;
  /** What the build padded every mesh's culling bounds by for its vertex hooks; a mesh an edit adds takes it too. */
  readonly boundsPad: number;
  /** A blended material is glass: its items in view split the frame too (dynamic-draws.ts blendedGlassVisible). */
  readonly hasBlendedGlass: boolean;
  /** By material, 1 for rough glass: a frame with one in view builds opaqueColor's mip chain. Null without any. */
  readonly roughGlass: Uint8Array | null;
  readonly forwardMode: number;
  /** What asks its frames to split the main pass (gl/renderer.ts renderFrame; test switches for now). */
  readonly split: SplitRequest;
  /** Its variant table (GlPrograms.variants, or customVariants with a custom environment), what its draws name. */
  readonly variants: readonly GlVariant[];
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
    const problem = unsupportedFeatures(materialFeatures(m, null, glassFallback));
    if (problem !== null) fail(`createScene: material ${i} (${m.name}) needs ${problem}, ${GL_REFUSES}`);
  }
}


/**
 * Refuses a hooked material on geometry a hook cannot take yet (morph targets, a secondary UV set, per-axis scale), or
 * on a mesh without the vertex attributes its hook reads: renderer.ts checkHookedGeometry, as WebGPU refuses them.
 */
function checkHookedGeometry(content: ResolvedContent, hookOf: Uint8Array, twins: ArrayLike<number>, hooks: readonly (HookDef | null)[]): void {
  const check = (mesh: number, material: number, where: string): void => {
    if (material < 0 || material >= hookOf.length || hookOf[material] === 0) return;
    const m = content.meshes[mesh];
    const why = m.morph !== undefined ? 'morph targets' : m.secondaryUv !== undefined ? 'a secondary UV set' : twins[mesh] ? 'per-axis instance scale (SceneOptions.stretch)' : null;
    if (why !== null) fail(`${where}: material ${material} (${content.materials[material].name}) has a hook, which cannot draw a mesh with ${why} yet`);
    const missing = hookTools().streams.hookMeshProblem(m, hooks[hookOf[material]]!);
    if (missing !== null) fail(`${where}: material ${material} (${content.materials[material].name}): ${missing}`);
  };
  for (const [i, m] of content.meshes.entries()) for (const sm of m.submeshes) check(i, sm.material, `mesh ${i} (${m.name})`);
  for (const [i, s] of content.statics.entries()) for (const k of s.materials?.keys() ?? []) check(s.mesh, s.materials![k], `static ${i}`);
}

/**
 * Refuses a hooked material whose hook's textures and the engine's would sample more textures in the fragment stage
 * than the context allows (MAX_TEXTURE_IMAGE_UNITS): renderer.ts checkHookTextureBudget's test and words, with the
 * engine's count that of the material's GL program (forward.glsl.ts forwardFragmentSamplers).
 */
function checkHookTextureBudget(
  gl: WebGL2RenderingContext, content: ResolvedContent, hookOf: Uint8Array, hooks: readonly (HookDef | null)[], fog: FogSpace | null,
  glassFallback: boolean, customEnvironment: boolean,
): void {
  const limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
  for (const [i, m] of content.materials.entries()) {
    const def = hookOf[i] === 0 ? null : hooks[hookOf[i]]!;
    if (def === null || def.textures.length === 0) continue;
    const engine = forwardFragmentSamplers(optionsOf(materialFeatures(m, fog, glassFallback), 0, 0, customEnvironment));
    if (engine + def.textures.length > limit) {
      fail(`material ${i} (${m.name}): hook '${def.name}' samples ${def.textures.length} textures where the engine's shaders already sample ${engine} in the fragment stage, of the ${limit} this device allows`);
    }
  }
}

/** Grows every mesh's culling bounds by `pad`: sphere, radius about the origin and box (renderer.ts padMeshBounds). */
function padMeshBounds(arena: Pick<MeshArena, 'bounds' | 'cullRadius' | 'aabbs'>, pad: number): void {
  if (!(pad > 0)) return;
  for (let i = 0; i < arena.cullRadius.length; i++) {
    arena.bounds[i * 4 + 3] += pad;
    arena.cullRadius[i] += pad;
    for (let k = 0; k < 3; k++) { arena.aabbs[i * 6 + k] -= pad; arena.aabbs[i * 6 + 3 + k] += pad; }
  }
}

/**
 * Which materials are rough glass, whose tap reads opaqueColor's mip chain (renderer.ts roughMaterials on WebGPU), or
 * null when none is.
 */
function roughGlassOf(content: ResolvedContent): Uint8Array | null {
  const rough = Uint8Array.from(content.materials, m =>
    (materialFeatures(m) & FEATURE_GLASS) !== 0 && m.roughnessFactor > 0 && (m.ior ?? 1.5) > 1 ? 1 : 0);
  return rough.includes(1) ? rough : null;
}

/**
 * The morph target tables of a scene with morphed meshes, and the dynamic set's blocks on a table of its own
 * (morph.ts MorphBlockStore), or null. The static instances' weights are checked as on WebGPU. Load time.
 */
function createGlMorph(
  host: GlSceneHost, mem: GpuMemory, content: ResolvedContent, arena: MeshArena<GlBuffer>, dynamic: DynamicSet<GlDynamicStores>,
): { deltas: GlTable; blocks: GlTable } | null {
  // morph.ts is loaded when a mesh has targets (buildGlScene), so without it there are none.
  const m = morphCode === null ? null : morphCode.morphTables(content.meshes, arena);
  if (m === null) return null;
  for (const [i, s] of content.statics.entries()) morphCode!.checkMorphWeights(m.tables, s.mesh, s.morphWeights, `static ${i}`);
  const gl = host.record.gl, owner = host.record, rows = host.maxTableRows;
  // Whole texels: the last one padded with zero words.
  const words = new Uint32Array(Math.max(4, Math.ceil(m.deltas.byteLength / 16) * 4));
  words.set(new Uint32Array(m.deltas.buffer, m.deltas.byteOffset, m.deltas.byteLength >> 2));
  const deltas = createGlTable(owner, mem, 'morph deltas', 'uint', words.length / 4, rows);
  writeGlTable(gl, deltas, 0, words.buffer, 0, words.byteLength);
  let blocks: GlTable | null = null;
  enableDynamicMorphOn(dynamic, m.tables, bytes => {
    const table = blocks = createGlTable(owner, mem, 'morph blocks', 'uint', bytes / 16, rows);
    // Block 0, which no instance owns, reads as no active target: the table starts as zeros, as a new buffer does.
    writeGlTable(gl, table, 0, new Uint32Array(bytes / 4).buffer, 0, bytes);
    return {
      grow(size, data, keep) { growGlTable(owner, mem, table, size / 16, rows); writeGlTable(gl, table, 0, data.buffer, 0, keep); },
      write(offset, data, size) { writeGlTable(gl, table, offset, data.buffer, offset, size); },
    };
  });
  gl.bindTexture(gl.TEXTURE_2D, null);
  return { deltas, blocks: blocks! };
}

/** Uploads a checked lightmap set (checkLightmapSet) as one RGBA16F 2D array of half floats, rows as given. */
function uploadGlLightmaps(record: Gl, mem: GpuMemory, set: LightmapSetDesc): GlTexture {
  const gl = record.gl, layers = set.layersPerAtlas * set.atlasCount;
  const texture = createGlTexture(record, mem, {
    label: 'lightmaps', width: set.width, height: set.height, layers, target: gl.TEXTURE_2D_ARRAY, internalFormat: gl.RGBA16F, bytesPerTexel: 8,
  });
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, set.width, set.height, layers, gl.RGBA, gl.HALF_FLOAT, set.data);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  return texture;
}

const GL_FORMATS: Readonly<Record<string, readonly [internal: 'SRGB8_ALPHA8' | 'RG8' | 'RGBA8', format: 'RGBA' | 'RG', bytes: number]>> = {
  'rgba8unorm-srgb': ['SRGB8_ALPHA8', 'RGBA', 4],
  'rg8unorm': ['RG8', 'RG', 2],
  'rgba8unorm': ['RGBA8', 'RGBA', 4],
};

/** Decodes and uploads `descs` (texture-decode.ts decodeTextures), as a build does its content's and a scene edit its own. */
export async function uploadGlTextureList(
  host: GlSceneHost, mem: GpuMemory, descs: readonly ResolvedTexture[], decoder?: Promise<TextureDecoder>,
): Promise<{ textures: GlTexture[]; formats: readonly GPUTextureFormat[] }> {
  const caps = host.record.caps;
  // View targets (TextureDesc.target) have no pixels: a float texture camera views copy their colour into (gl/views-gl.ts).
  const isTarget = (t: ResolvedTexture): boolean => t.target !== undefined;
  const plain = descs.some(isTarget) ? descs.filter((t) => !isTarget(t)) : descs;
  const decoded = plain.length === 0 ? { sources: [], formats: [] }
    : await (await (decoder ?? import('../texture-decode.ts'))).decodeTextures(plain, host.textureMaxSize, caps.maxTextureSize, format => format === 'bc5-rg-unorm'
      ? (caps.rgtc ? null : 'EXT_texture_compression_rgtc') : (caps.bptc ? null : 'EXT_texture_compression_bptc'));
  try {
    checkSceneOpen(mem, 'scene textures');
    let next = 0;
    const sources = descs.map((t) => (isTarget(t) ? null : decoded.sources[next++]));
    next = 0;
    const formats = descs.map((t): GPUTextureFormat => (isTarget(t) ? 'rgba16float' : decoded.formats[next++]));
    const gl = host.record.gl;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    const textures = descs.map((t, i) => {
      if (isTarget(t)) return createGlViewTarget(host.record, mem, t, !host.programs.rangeCompressed);
      const source = sources[i]!, format = formats[i];
      // Block-compressed levels arrive with their mips: written as they are (createGlCompressedTexture binds it).
      if (isCompressed(source)) return createGlCompressedTexture(host.record, mem, t.name, source);
      const [internal, upload, bytes] = GL_FORMATS[format] ?? fail(`texture ${t.name}: format ${format} has no WebGL 2 upload`);
      const { width, height } = source;
      const levels = t.mipmaps === false ? 1 : mipCount(width, height);
      const texture = createGlTexture(host.record, mem, { label: t.name, width, height, internalFormat: gl[internal], bytesPerTexel: bytes, levels });
      if (isPixels(source)) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl[upload], gl.UNSIGNED_BYTE, texelBytes(source, format));
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl[upload], gl.UNSIGNED_BYTE, source);
      }
      if (levels > 1) gl.generateMipmap(gl.TEXTURE_2D);
      return texture;
    });
    return { textures, formats };
  } finally {
    for (let i = 0; i < plain.length; i++) {
      const source = decoded.sources[i];
      if (source !== plain[i].image && !isPixels(source) && !isCompressed(source)) source.close();
    }
  }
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
    if (index === undefined || index === null) return null;
    const texture = textures[index], format = formats[index];
    if (texture === undefined || format === undefined) fail(`material ${m.name}: texture ${index} is not in the scene`);
    // A view target (TextureDesc.target) holds the scene colour's float format: a colour slot samples it as linear.
    const target = descs[index]?.target !== undefined && (usage === 'baseColor' || usage === 'emissive');
    if (!target && sampledFormat(format) !== want) fail(`texture ${descs[index]?.name} (${descs[index]?.usage}, ${format}) cannot be used as ${usage} (${want})`);
    return texture;
  };
  return {
    base: pick(m.baseColorTexture, 'baseColor', 'rgba8unorm-srgb'), normal: pick(m.normalTexture, 'normal', 'rg8unorm'),
    orm: pick(m.ormTexture, 'orm', 'rgba8unorm'), emissive: pick(m.emissiveTexture, 'emissive', 'rgba8unorm-srgb'),
    // An unlit material samples no specular texture (its program declares none).
    specular: m.unlit ? null : pick(m.specular?.texture, 'specular', 'rgba8unorm-srgb'),
    specularColor: m.unlit ? null : pick(m.specular?.colorTexture, 'specular', 'rgba8unorm-srgb'),
    // Glass maps are linear, as on WebGPU (materials-webgpu.ts makeMaterialGroup: whiteLinear's format).
    transmission: word & FEATURE_TRANSMISSION_MAP ? pick(m.glass?.transmissionTexture, 'transmission', 'rgba8unorm') : null,
    thickness: word & FEATURE_THICKNESS_MAP ? pick(m.glass?.thicknessTexture, 'thickness', 'rgba8unorm') : null,
    // A coat's maps, in the formats WebGPU's group takes them (materials-webgpu.ts makeMaterialGroup: whiteLinear, flatNormal).
    clearcoat: word & FEATURE_CLEARCOAT_MAP ? pick(m.clearcoat?.texture, 'clearcoat', 'rgba8unorm') : null,
    clearcoatRoughness: word & FEATURE_CLEARCOAT_ROUGHNESS_MAP ? pick(m.clearcoat?.roughnessTexture, 'clearcoat roughness', 'rgba8unorm') : null,
    clearcoatNormal: word & FEATURE_CLEARCOAT_NORMAL_MAP ? pick(m.clearcoat?.normalTexture, 'clearcoat normal', 'rg8unorm') : null,
    // Its hook's textures (MaterialDesc.hookTextures): any texture of the scene, as on WebGPU (materials.ts
    // makeMaterialGroup), sampled with the material's sampler; null for white.
    hookTextures: materialHookTextures(m, hooks).map(t => (t === null ? null : textures[t] ?? fail(`material ${m.name}: texture ${t} is not in the scene`))),
    sampler: samplerFor(host, materialSamplerState(m)),
  };
}

/**
 * Material i's group keys as WebGPU keys them (materials.ts materialGroupKeys), with its hook's group and textures: the
 * sort keys take the group's number, so both backends must number the groups alike.
 */
export function glGroupKeys(
  m: ResolvedMaterial, i: number, tables: Pick<MaterialTables, 'featuresOf' | 'alphaOf' | 'doubleSidedOf'>, hooks: ReadonlyMap<string, MaterialHook> | null,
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

/** The vertex array of layout × index format, made on first use; leaves it bound. */
/**
 * Points the bound vertex array's attributes at `baseVertex` of the layout's vertex buffer, and its secondary UV
 * attribute at the same vertex of the layout's secondary stream when there is one (WebGL 2 has no base vertex).
 */
export function pointVao(scene: GlRenderScene, gl: WebGL2RenderingContext, layouts: GlPrograms['layouts'], layout: number, baseVertex: number, stream = 0): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, scene.arena.vertexBuffers[layout]!.handle);
  pointAttributes(gl, layouts[layout], baseVertex);
  const secondary = scene.arena.vertexBuffers[2 + layout];
  if (secondary) {
    gl.bindBuffer(gl.ARRAY_BUFFER, secondary.handle);
    gl.vertexAttribPointer(SECONDARY_UV_LOCATION, 2, gl.FLOAT, false, SECONDARY_UV_STRIDE, baseVertex * SECONDARY_UV_STRIDE);
  }
  // A hook's attributes, from its stream (hook-streams.ts), at the same base vertex as the mesh's.
  const hook = stream > 0 ? scene.hookStreams[stream - 1] : null;
  const buffer = hook?.buffers[layout] ?? null;
  if (hook !== null && buffer !== null) {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer.handle);
    const stride = hook.def.attributeStride;
    for (const a of hook.def.attributes) gl.vertexAttribPointer(a.location, a.width, gl.FLOAT, false, stride, baseVertex * stride + a.offset * 4);
  }
}

/** Binds the vertex array of `layout` × index `format`, with hook stream `stream` (0: none); returns its index. */
export function bindVao(scene: GlRenderScene, gl: WebGL2RenderingContext, layouts: GlPrograms['layouts'], layout: number, format: number, stream = 0): number {
  const k = (stream * 2 + layout) * 2 + format;
  let vao = scene.vaos[k];
  if (vao === null) {
    vao = gl.createVertexArray() ?? fail('WebGL could not create a vertex array (context lost?)');
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, scene.arena.vertexBuffers[layout]!.handle);
    enableAttributes(gl, layouts[layout]);
    if (scene.arena.vertexBuffers[2 + layout]) gl.enableVertexAttribArray(SECONDARY_UV_LOCATION);
    const hook = stream > 0 ? scene.hookStreams[stream - 1] : null;
    if (hook !== null && hook.buffers[layout] !== null) for (const a of hook.def.attributes) gl.enableVertexAttribArray(a.location);
    pointVao(scene, gl, layouts, layout, 0, stream);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, scene.arena.indexBuffers[format]!.handle);
    scene.vaos[k] = vao;
    scene.vaoBase[k] = 0;
  } else gl.bindVertexArray(vao);
  return k;
}

export async function buildGlScene(
  host: GlSceneHost, mem: GpuMemory, source: SceneContent, opts: SceneOptions, environment: GlEnvironmentBinding, decoder: Promise<TextureDecoder>,
): Promise<GlRenderScene> {
  const t0 = performance.now();
  let content = resolveContent(source);
  const glassFallback = host.glassFallback();
  checkContent(content, opts, host.programs.rangeCompressed, glassFallback);
  checkStatics(content);
  // Visibility bits and view targets (camera views, view-targets.ts): checked; an edit keeps them (view-edits.ts).
  checkViewContent(content);
  // Baked impostors: on impostor quads only (impostor-checks.ts), as on WebGPU; the check loads only for a scene with one.
  if (content.materials.some(m => impostorFeatures(m) !== 0)) {
    (await import('../impostor-checks.ts')).checkImpostorContent(content.meshes, content.statics, content.materials);
  }
  // Lightmaps are checked before anything is made (their counts, data and the context's limits).
  if (content.lightmaps) checkLightmapSet(content.lightmaps, host.record.caps.maxTextureSize, host.record.caps.maxArrayLayers);
  for (const [i, s] of content.statics.entries()) {
    checkStaticScale(s.scale, i);
  }
  // Every static is spawned (above): one placed with a per-axis or negative scale lists its mesh for stretching.
  const { listed, twins } = stretchMeshes(content, opts.stretch, false);
  for (const s of content.statics) if (staticAxes(s.scale) !== null) { listed[s.mesh] = 1; twins[s.mesh] = 1; }
  const stretched = twins.some(t => t !== 0);
  // Every program the content can draw with (the engine's feature table numbers the words), and the line programs,
  // go to the driver at once and compile while the textures decode and the tables fill (programs.ts startVariants).
  const fog = opts.fog === undefined ? null : createFog(opts.fog);
  // Portable hooks (hooks.ts), registered as the WebGPU scene registers them and against the same engine names, so a
  // hook WebGPU takes is one WebGL 2 takes; what WebGL 2 does not draw of a hook yet fails before any is registered.
  const hookDescs = opts.hooks ?? [];
  if (!Array.isArray(hookDescs)) fail('hooks: expected an array of hook descriptions');
  // The hook modules load only for a scene that uses hooks (hook-tools.ts); one without them has none to register.
  const tools = usesHooks(opts, content.materials) ? await loadGlHookTools() : null;
  let hookMap = new Map<string, HookDef>(), lineHooks: HookDef[] = [];
  if (tools !== null) {
    // The engine's names arrive with the hook modules (gl/hooks.ts), so a start without hooks does not carry the list.
    const engineNames = new Set(tools.gl.HOOK_ENGINE_NAMES);
    for (const d of hookDescs) {
      const def = tools.hooks.checkHookDesc(d, engineNames), problem = tools.gl.glHookProblem(def);
      if (problem !== null) fail(`createScene: hook '${def.name}' has ${problem}, ${GL_REFUSES}`);
    }
    hookMap = new Map(tools.hooks.registerHooks(host.programs.hooks, hookDescs, engineNames).map(h => [h.name, h]));
    // Rung-2 definitions draw with their compat stand-in here (material-shaders.ts compatContent): a hook, or nothing.
    content = tools.shaders.compatContent(content, opts, host.programs.hooks, fog, host.record);
    // The hooks the scene's line sets may name (SceneOptions.lineHooks), checked as on WebGPU (line-hooks.ts).
    lineHooks = tools.lines.lineHooksOf(opts, hookMap);
  }
  // The line code loads only for a scene with SceneOptions.lines (line-draw.ts; the WebGPU side is line-pass.ts).
  const lineDraw = opts.lines === true ? await import('./line-draw.ts') : null;
  // The impostor text loads only for a scene with an impostor material (shaders/gl/impostor-draw.glsl.ts), before its
  // programs start, and goes to the program set (GlPrograms.impostorText).
  if (content.materials.some(m => impostorFeatures(m) !== 0)) {
    host.programs.impostorText ??= (await import('../../../shaders/gl/impostor-draw.glsl.ts')).impostorForwardGlsl;
  }
  // Morph targets' code, likewise only for a scene whose meshes have them (createGlMorph reads it).
  if (content.meshes.some((m) => m.morph !== undefined)) await loadMorph();
  // Instance fields: the scene's layout, of which every hook its materials name that reads fields reads the first ones,
  // as on WebGPU (renderer.ts), with the words GLSL reserves loaded only for a scene that declares fields.
  const fieldLayout = opts.instanceFields === undefined ? null
    : packInstanceFields(opts.instanceFields, (await import('../../gpu/hooks/glsl-reserved.ts')).glslReserves);
  const hookUsedIds = new Set(materialHookIds(content.materials, hookMap, fog?.space ?? null, glassFallback));
  for (const h of hookMap.values()) if (hookUsedIds.has(h.id)) checkHookFields(h, fieldLayout);
  if (fieldLayout !== null && stretched) {
    const byStatic = content.statics.some(s => staticAxes(s.scale) !== null);
    fail(`instanceFields: not yet in a scene with per-axis instance scale (${byStatic ? 'a static placed with one' : 'SceneOptions.stretch'})`);
  }
  const hookOf = materialHookIds(content.materials, hookMap, fog?.space ?? null, glassFallback);
  checkHookedGeometry(content, hookOf, twins, host.programs.hooks.list);
  checkHookTextureBudget(host.record.gl, content, hookOf, host.programs.hooks.list, fog?.space ?? null, glassFallback, environment.ggx);
  const variants = [...forwardVariantsFor(content, host, fog?.space ?? null, twins, glassFallback, hookOf)];
  const roughGlass = glassFallback ? null : roughGlassOf(content);
  const volumeMode = opts.volumes?.length && !glassFallback && fog?.space !== 'srgb'
    ? (await import('./volume-pass.ts')).glVolumeMode(host, content.materials, opts, hookOf, environment.ggx) : 0;
  if (volumeMode !== 0) host.programs.volumeGlass ??= await import('../../../shaders/gl/volume-glass.glsl.ts');
  const irradianceGrid = opts.irradianceGrid === undefined ? undefined
    : (await import('./irradiance-grid.ts')).prepareGlIrradianceGrid(host.record, mem, opts.irradianceGrid,
      host.programs, host.features, variants, environment.ggx, volumeMode);
  checkSceneOpen(mem, 'createScene');
  const forwardMode = volumeMode | (irradianceGrid?.caps.supported ? GL_IRRADIANCE_GRID : 0);
  const batch = startVariants(host.programs, host.features, variants, 'createScene: the content', environment.ggx, roughGlass !== null, forwardMode);
  try {
    if (lineDraw !== null) batch.others.push(...lineDraw.startGlLinePrograms(host.record.gl, host.programs.rangeCompressed, fog !== null, fog?.space === 'srgb', lineHooks));
    return await fillGlScene(host, mem, content, opts, decoder, { batch, variants, listed, twins, stretched, t0, fog, environment, roughGlass, forwardMode, irradianceGrid, glassFallback, hookMap, fieldLayout, lineHooks, lineDraw });
  } catch (error) {
    dropVariants(host.programs, batch);
    throw error;
  }
}

/** What buildGlScene worked out before the scene's programs went to the driver. */
interface GlScenePlan {
  readonly batch: GlProgramBatch;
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
}

/** The rest of buildGlScene, while its programs compile; a failure leaves the batch to buildGlScene to drop. */
async function fillGlScene(
  host: GlSceneHost, mem: GpuMemory, content: ResolvedContent, opts: SceneOptions, decoder: Promise<TextureDecoder>, plan: GlScenePlan,
): Promise<GlRenderScene> {
  const { batch, variants, listed, twins, stretched, t0, fog, environment, roughGlass, forwardMode, irradianceGrid, glassFallback, hookMap, fieldLayout, lineHooks, lineDraw } = plan;
  const gl = host.record.gl;
  const { textures, formats } = await uploadGlTextureList(host, mem, content.textures, decoder);
  checkSceneOpen(mem, 'createScene');
  const lightmaps = content.lightmaps ? uploadGlLightmaps(host.record, mem, content.lightmaps) : null;
  // The secondary UV region when a mesh has a secondary stream, as on WebGPU (materials-webgpu.ts createMaterialSet).
  const needsSecondary = content.meshes.some(m => m.secondaryUv !== undefined);
  const tables = buildResolvedMaterialTables(content.materials, textures.length, fog?.space ?? null, glassFallback, needsSecondary, hookMap);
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
    params, count: n, bindGroups: groups, shadowBindGroups: groups, keys, featuresOf: tables.featuresOf, bindGroupOf, alphaOf: tables.alphaOf,
    doubleSidedOf: tables.doubleSidedOf, uvFold: tables.uvFold, uv: tables.uv, uvBakeOf: tables.uvBakeOf, names: tables.names,
    data: tables.data, dirtyFirst: 0, dirtyEnd: 0, animatedOf: tables.animatedOf, unseen: tables.unseen, unseenIdentity: tables.unseenIdentity,
    // The hooks' fields, as materials-webgpu.ts createMaterialSet carries them: the dynamic set picks a hooked material's
    // custom variant through hookOf.
    hookOf: tables.hookOf, noCastOf: tables.noCastOf,
    ...(tables.hookParamsOf ? { hookParamsOf: tables.hookParamsOf } : {}),
    ...(tables.secondaryOf ? { secondaryOf: tables.secondaryOf } : {}),
  };

  // The statics in chunks (gl/static-plan.ts): merged per chunk and material, each merged mesh after the content's.
  const placing = planGlStatics(content, tables, host.programs.hooks.list, opts.chunkSize ?? 16, opts.mergeStatics !== false && opts.editable !== true,
    opts.keepMergedSources === true, twins);
  const data = buildMeshArena(placing.meshes, n, placing.skip, stretched ? placing.twins : undefined);
  const vertexBuffers = data.vertices.map((d, k) => {
    if (d.byteLength === 0) return null;
    const b = createGlBuffer(host.record, mem, k === LAYOUT_SKINNED ? 'vertices.skinned' : 'vertices.static', d.byteLength, gl.ARRAY_BUFFER);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, d);
    return b;
  });
  // The secondary UV streams (meshes.ts: one per layout that has a mesh with one, every vertex of the layout).
  if (data.secondary !== null) {
    for (const [layout, bytes] of data.secondary.entries()) {
      if (bytes === null) continue;
      const b = createGlBuffer(host.record, mem, `vertices.secondaryUv.${layout}`, bytes.byteLength, gl.ARRAY_BUFFER);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, bytes);
      vertexBuffers[2 + layout] = b;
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
  // A vertex hook moves vertices up to its maxDisplacement: every mesh's culling bounds grow by the largest of the
  // scene's that its materials use, as on WebGPU (renderer.ts padMeshBounds).
  const used = host.programs.hooks.list.filter((h): h is HookDef => h !== null && hookMap.get(h.name) === h && materials.hookOf!.includes(h.id));
  const boundsPad = Math.max(0, ...used.filter(h => h.vertex).map(h => h.maxDisplacement));
  padMeshBounds(arena, boundsPad);
  // Hooks that read mesh vertex attributes: their streams beside the arena's vertex buffers, and the rows a material
  // with such a hook may draw (hook-streams.ts, which spawn and setMaterial check); a scene without them makes neither.
  const streamed = used.filter(h => h.attributes.length > 0);
  const hookStreams: { def: HookDef; buffers: (GlBuffer | null)[] }[] = [];
  const hookSlot = new Uint8Array(host.programs.hooks.list.length);
  if (streamed.length > 0) {
    const built = hookTools().streams.buildHookStreams(placing.meshes, arena, streamed);
    const rows: (Uint8Array | undefined)[] = [];
    for (const h of streamed) {
      const buffers = built.data.get(h.id)!.map((bytes, layout) => {
        if (bytes === null) return null;
        const b = createGlBuffer(host.record, mem, `hook ${h.name} stream ${layout === LAYOUT_SKINNED ? 'skinned' : 'static'}`, bytes.byteLength, gl.ARRAY_BUFFER);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, bytes);
        return b;
      });
      hookStreams.push({ def: h, buffers });
      hookSlot[h.id] = hookStreams.length;
      rows[h.id] = built.rows.get(h.id);
    }
    arena.hookRows = rows;
  }

  const lightCapacity = Math.max(1, opts.maxLights ?? 64, content.lights.length);
  const lightTable = createGlTable(host.record, mem, 'lights', 'uint', lightCapacity * (LIGHT_FLOATS / 4), host.maxTableRows);
  const lights = createLightRecords(lightCapacity, lightTable);
  content.lights.forEach((l, i) => writeLight(lights, i, l));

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
    listed.some(l => l !== 0) ? { arena, listed } : null, spawned, fieldLayout,
  );
  // Morph targets: the deltas in a table, the blocks in another that grows with them (before the statics spawn, so
  // theirs are written with their weights).
  const morph = createGlMorph(host, mem, content, arena, dynamic);
  if (instancedStatics.length > 0) spawnStatics(dynamic, arena, materials, content.statics, instancedStatics);
  if (merged.length > 0) spawnMergedStatics(dynamic, arena, materials, merged, content.meshes.length, placing.plan!.chunkCasts, placing.plan!.chunkVisibility, placing.mergedAt);
  const targetIndices = viewTargetIndices(content);
  const viewStaticBits = noteViewTargets(content, targetIndices, dynamic);
  // After the lights (it writes their shadow words) and the statics (their box fits the cascades).
  const shadows = createGlShadows(host.record, mem, host.knobs, lights);
  bindGlShadows(host.record, mem, shadows, dynamic, arena, spawned, host.maxTableRows);
  // Casters a vertex hook moves with time: every active view is drawn each frame (shadow-views.ts `animated`), and the
  // depth programs read the time and the material stride (gl/hooks.ts hookDepthGlsl).
  if (used.some(h => h.vertex && h.castShadows)) {
    shadows.animated = true; shadows.cacheEnabled = false; shadows.materialStride = materials.count;
  }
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
    vaoBase: new Int32Array(4 * (1 + hookStreams.length)).fill(-1), hookStreams, hookSlot, materials, textures, textureFormats: [...formats], dynamic, lights, shadows,
    clusters: { mode: opts.lightCulling ?? 'auto' }, layers: new Float32Array(LIGHT_LAYERS).fill(1),
    joints, jointTable, jointHigh: IDENTITY_JOINTS, jointFreeFirst: new Int32Array(16), jointFreeCount: new Int32Array(16), jointFreeRanges: 0,
    jointPeak: IDENTITY_JOINTS, jointDirtyFirst: 0, jointDirtyEnd: 0,
    exposure: 1, envIntensity: 1, clearColor: Float64Array.from(DEFAULT_CLEAR_COLOR), fog, ambient: createAmbient(opts.ambient),
    ambientCube, irradianceGrid, effects: null, lines, split: createSplitRequest(), morph, environment, boundsPad, fieldLayout, viewStaticBits,
    viewTargets: targetIndices.map((index) => ({ index, texture: textures[index], width: content.textures[index].target!.width, height: content.textures[index].target!.height })),
    hasBlendedGlass: !glassFallback && materials.alphaOf.some((a, i) => a === ALPHA_BLEND && (materials.featuresOf[i] & FEATURE_GLASS) !== 0),
    roughGlass, forwardMode,
    variants: glVariantTable(host.programs, environment.ggx, forwardMode),
    dynamicResources: { pipelines: glVariantTable(host.programs, environment.ggx, forwardMode) },
    meshCount: content.meshes.length, staticInstanceCount: content.statics.length, lightmaps,
    lightmapLayers: content.lightmaps ? content.lightmaps.layersPerAtlas : 0,
    buildMs: performance.now() - t0,
  };
}
