// The WebGL 2 renderer behind the engine's RenderBackend
// interface. A frame does on GL what renderer.ts renderFrame does on WebGPU for the content gl/scene.ts accepts:
// the same camera update and frame uniform, the same dynamic set prepare (cull, sort, draw list, uploads through
// the set's GL stores), then one pass over the draw list into a scene-linear target, with the scene's points and
// lines (gl/lines.ts) between its opaque and blended items, and the output pass to the canvas. With glass in view, and
// on request (SceneCore.split), that pass splits around a blit of its colour into opaqueColor, which the glass refracts
// (through its mip chain when it is rough: drawGlassMips), as forward-pass.ts splits on WebGPU.
// Depth is reverse-Z as on WebGPU: cleared to 0, tested greater-or-equal, with the vertex stages turning
// WebGPU's clip depth into GL's (shaders/gl/common.glsl.ts glClip).
//
// Lit surfaces take the scene's lights (all, or a froxel's: clusters.ts), baked lightmaps where an instance has them
// (UNIT_LIGHTMAPS), and the default studio environment, whose cube and the scenes' ambient cubes gl/environment.ts
// makes. Shadowed lights draw their views first (drawShadows: the tiles
// gl/shadows.ts and shadow-views.ts chose, with the WebGPU depth state), sampled by the forward programs at
// UNIT_SHADOW. The scene is drawn at the render scale (the tier's largest, PostSettings.renderScale, or dynamic
// resolution on the frame-time controller) into the bottom-left of targets allocated at the largest one. The output
// pass reads the post uniform WebGPU's reads and draws its upscaling tap with sharpening, depth of field, the bloom
// mix, auto exposure, vignette, colour LUT, grain, dither and debug ramp (shaders/gl/output.glsl.ts), after the depth
// of field passes (gl/dof.ts) and the bloom chain and metering (gl/bloom.ts), which need float colour targets. A
// transparent canvas (GlBackendOptions) clears the scene to alpha 0 and takes the output pass's premultiplied variant.
// Without EXT_color_buffer_float, and under knobs.opaqueColor 'previous', glass is the blended fallback, which no
// frame splits for (GlSceneHost.glassFallback). Particles (src/fx/particles-gl.ts, through GlRenderScene.effects)
// draw after the blended items; a soft one in view splits the frame for part A's depth (fitOpaqueDepth). Not drawn
// without EXT_color_buffer_float, and refused or reported instead of drawn wrongly: custom environments and
// display-space fog, and depth of field, bloom and auto exposure, each post setting reported once when a game turns it
// on.

import { fail } from '../../core/assert.ts';
import type { Caps } from '../../gpu/caps.ts';
import { checkGlError, createGl, destroyGl, linkProgram, type Gl, type CountedGl } from '../../gpu/gl.ts';
import {
  checkOpen, createMemory, mipCount, release, releaseScope, type GlBuffer,
  type GlTexture, type GpuMemory,
} from '../../gpu/resources.ts';
import { createGlBuffer, createGlRenderbuffer, createGlTexture } from '../../gpu/resources-gl.ts';
import type { GlViewDestination, GlViewHost, GlViewState, Targets } from './views-gl.ts';
import type { GlTimer } from '../../gpu/gl-timer.ts';
import { checkCameraMask, updateCameraSize, type Camera } from '../../scene-contract/camera.ts';
import { OUTPUT_VERTEX_GLSL, outputFragmentGlsl } from '../../../shaders/gl/output.glsl.ts';
import {
  FORWARD_UNITS, UNIT_AMBIENT, UNIT_BASE, UNIT_EMISSIVE, UNIT_ENVIRONMENT, UNIT_INSTANCES, UNIT_JOINTS, UNIT_LIGHTS, UNIT_MATERIALS,
  UNIT_ENV_BRDF, UNIT_LIGHTMAPS, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS, UNIT_NORMAL, UNIT_ORDER, UNIT_ORM, UNIT_SHADOW, UNIT_SPECULAR, UNIT_SPECULAR_COLOR,
  UNIT_HOOK_TEXTURES, UNIT_OPAQUE_COLOR, UNIT_VOLUME_COLOR, UNIT_VOLUME_INTERVAL, UNIT_THICKNESS, UNIT_TRANSMISSION,
  UNIT_TRANSFORMS,
} from '../../../shaders/gl/forward-units.glsl.ts';
import { coatCode, dirtyRun, nextDirtyRun } from '../materials.ts';
import type { ParticleStats } from '../stats.ts';
import { lazyViews, type FrameTime, type RenderBackend } from '../backend.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../draw-list.ts';
import { prepareDynamicAt, roughGlassVisible, STORE_ORDER, STORE_RECORDS, STORE_TRANSFORMS, allocateJointRange, JOINT_FLOATS } from '../dynamic-draws.ts';
import type { Environment } from '../environments.ts';
import { createFeatureTable, usesGeometryHooks, usesScreenHook, type FeatureTable } from '../forward-variants.ts';
import {
  F_CAMERA, F_CLUSTER_DIMS, F_COUNTS, F_DIRECTIONAL, F_SHADOW_ATLAS, F_EXPOSURE, F_INV_VIEW_PROJ, F_JITTER, F_LAYERS, F_OUTPUT, F_POST, F_PROJ, F_TIME, F_VIEW, F_VIEW_PROJ,
  F_VIEWPORT, FRAME_FLOATS, FrameFogStruct, FrameStruct, LIGHT_LAYERS,
} from '../material-layout.ts';
import { writeFogUniforms } from '../fog.ts';
import { lightCount, LIGHT_FLOATS } from '../lights.ts';
import { allocatedSize, clampDynRes, createDynRes, dynResFrame, fixedRenderScale, renderedSize, type DynResConfig } from '../post-dynres.ts';
import { checkColorLut, LUT_DEFAULT_SIZE, neutralLut, type ColorLut } from '../post-lut.ts';
import {
  createPostFrame, createPostSettings, FLAG_AUTO_EXPOSURE, FLAG_BLOOM, FLAG_DEBUG_RAMP, FLAG_DISPLAY_COLOR, FLAG_DITHER, FLAG_GRAIN, FLAG_LUT,
  FLAG_SHARPEN, FLAG_DOF, FLAG_VIGNETTE, POST_FLOATS, PostStruct,
  settingsFlags,
  toneMapperId, writePostUniforms, type PostSettings,
} from '../post-settings.ts';
import { displayClearAt } from '../material-layout.ts';
import type { QualityKnobs } from '../quality.ts';
import type { SceneOptions } from '../renderer.ts';
import type { ScreenHookDef } from '../screen-hooks.ts';
import { SCREEN_PARAMS_BINDING, SCREEN_PARAMS_BLOCK, type ScreenPassDesc } from '../hook-core.ts';
import { loadGlHookTools } from './hook-tools-gl.ts';
import type { GlScreen } from './screen-hooks.ts';
import type { GlChainRun, GlScreenChain } from './screen-chain.ts';
import { createStats, createStatsHistory, recordFrame } from '../stats.ts';
import { createGlStudio, prepareGlAmbient, type GlStudio } from './environment.ts';
import { createGlEnvironmentStore, type GlEnvironmentStore } from './environments.ts';
// Bloom with auto exposure and depth of field load with the first scene or frame that turns them on (loadPost).
import type { GlBloom } from './bloom.ts';
import type { GlDof } from './dof.ts';
import { createGlLineSet, destroyGlLineRenderer, encodeGlLines, encodeGlTopLines } from './lines.ts';
import { createGlPrograms, deleteGlPrograms, FRAME_BINDING, GL_VOLUME_FADE, GL_VOLUME_GLASS, GL_VOLUME_MASK, POST_BINDING } from './program-store.ts';
import type { GlForwardProgram, GlPrograms } from './programs.ts';
import type { GlRenderScene, GlSceneHost } from './scene.ts';
import { bindVao, pointVao } from './vertex.ts';
import type { GlPreparedEdit } from './edit-gl.ts';
import { createDepthArray, createShadowSampler } from './shadows.ts';
import { growGlTable, writeGlTable } from './tables.ts';

/** A WebGL 2 scene's screen pass chain, set once it is built. */
type GlChained = { chain?: GlScreenChain | null };

export interface GlBackend extends RenderBackend<GlRenderScene> {
  readonly backend: 'webgl2';
  readonly gl: Gl;
  /** What a scene's particles are made with (src/fx/particles-gl.ts); the engine sets them as the scene's effects. */
  readonly particleHost: GlParticleHost;
  /** The output stage's text and how a program of it is linked (zorzajs/tone composes into it); the canvas's variant. */
  readonly output: { readonly transparent: boolean; readonly fragment: string; link(label: string, fragment: string): WebGLProgram };
}

/** What the renderer gives a scene's particles (src/fx/particles-gl.ts). */
export interface GlParticleHost {
  readonly record: Gl;
  readonly programs: GlPrograms;
  readonly features: FeatureTable;
  /** MAX_TEXTURE_SIZE: the most rows a table can have. */
  readonly maxTableRows: number;
  /** The renderer's stats.particles, which the CPU side writes every frame. */
  readonly stats: ParticleStats;
  /** The sprites' sampler (particle-gpu.ts's: linear, clamped, trilinear). */
  readonly sampler: WebGLSampler;
  /** A notice that is no GPU error (stats.gpuErrors does not count it). */
  notify(message: string): void;
  /**
   * Whether a scene built now draws soft particles (particle-gpu.ts softCapable): the tier has scene depth (depth of
   * field, so float colour targets), MSAA and the exact split. Read live, as the knobs are.
   */
  soft(): boolean;
}


/** A post setting the renderer cannot apply, how to tell it is on, and the report naming it (once). */
type UnusedPost = readonly [test: (p: PostSettings) => boolean, report: string];

/** Depth of field, bloom and auto exposure draw into float targets: without them they are reported instead. */
const NEEDS_FLOAT = 'needs float colour targets (EXT_color_buffer_float), which this WebGL 2 context does not offer; the setting has no effect';

/** The output pass's effects that WebGL 2 draws (post-settings.ts FLAG_*) with or without the bloom chain; the others stay clear. */
const GL_POST_FLAGS = FLAG_SHARPEN | FLAG_VIGNETTE | FLAG_LUT | FLAG_GRAIN | FLAG_DITHER | FLAG_DEBUG_RAMP;
/**
 * The output pass's units past the forward programs' (FORWARD_UNITS): the filtering sampler objects bound there
 * never stay on a unit where a forward program reads a table.
 */
const UNIT_LUT = FORWARD_UNITS;
const UNIT_BLOOM = FORWARD_UNITS + 1;
const UNIT_EXPOSURE = FORWARD_UNITS + 2;
const UNIT_DOF = FORWARD_UNITS + 3;

/**
 * The scene target: colour and depth at the drawing buffer's size × the tier's largest render scale (targets.ts
 * allocatedSize), multisampled through renderbuffers. A frame draws into its bottom-left render size, the
 * sub-rectangle of the scale chosen for it, so a scale change allocates nothing.
 */
/**
 * What WebGL 2 promises of the limits this renderer's programs meet: samplers per stage, units in all, bytes of a
 * uniform block. Everything here fits them, so only a context that answers less for one loads the code that finds what
 * still fits (low-limits.ts), which refuses one below what every start needs.
 */
const PROMISED = [
  ['MAX_VERTEX_TEXTURE_IMAGE_UNITS', 16], ['MAX_TEXTURE_IMAGE_UNITS', 16], ['MAX_COMBINED_TEXTURE_IMAGE_UNITS', 32], ['MAX_UNIFORM_BLOCK_SIZE', 16384],
] as const;

export interface GlBackendOptions {
  /**
   * A transparent canvas (EngineOptions.transparent; the context was made with alpha): the scene clears to alpha 0
   * and the output pass writes premultiplied colour and its coverage.
   */
  transparent?: boolean;
  /** EngineOptions.timestamps: false makes no GPU timer. */
  timestamps?: boolean;
}

/**
 * What engine.ts loads of this module: the context's record arrives with the renderer (gpu/backend.ts openBackend), so a
 * WebGPU start downloads none of gl.ts. One object read off the import, so the bundle keeps no namespace of the module.
 */
export const glStart = { createGl, destroyGl, createGlBackend };

/**
 * The WebGL 2 renderer on `record`. A failure releases what it made; the caller lets go of the context
 * (destroyGl), as with the 2D renderer.
 */
export async function createGlBackend(record: Gl, knobs: QualityKnobs, options: GlBackendOptions = {}): Promise<GlBackend> {
  const transparent = options.transparent ?? false;
  const gl = record.gl, caps = record.caps, mem = createMemory(), counted = gl as CountedGl;
  // Half-float colour attachments need EXT_color_buffer_float enabled, not only offered (gl.ts capsFromGl). Without it
  // the scene colour is sRGB 8-bit, linear values encoded on write and decoded on read, and the forward programs keep
  // the range above 1 by writing c / (1 + max(c)), which the output pass inverts (forward.glsl.ts RANGE_COMPRESSED).
  const floatColor = caps.floatColor && gl.getExtension('EXT_color_buffer_float') !== null;
  const programs: GlPrograms = createGlPrograms(gl, !floatColor, knobs.shadowMapSize > 0, caps.parallelCompile, knobs.msaa === 1 ? 4 : 2);
  const samplers = new Map<string, WebGLSampler>();
  let drawFbo: WebGLFramebuffer | null = null, resolveFbo: WebGLFramebuffer | null = null, emptyVao: WebGLVertexArrayObject | null = null;
  let opaqueFbo: WebGLFramebuffer | null = null;
  let opaqueDepthFbo: WebGLFramebuffer | null = null;
  /** The glass mip chain's framebuffers (Targets.opaqueLevels), deleted with the rest. */
  const opaqueLevels: WebGLFramebuffer[] = [];
  let output: WebGLProgram | null = null, studioSampler: WebGLSampler | null = null, shadowSampler: WebGLSampler | null = null;
  let lutSampler: WebGLSampler | null = null, sceneSampler: WebGLSampler | null = null, bloom: GlBloom | null = null;
  let opaqueSampler: WebGLSampler | null = null, mipSampler: WebGLSampler | null = null, particleSampler: WebGLSampler | null = null;
  let dof: GlDof | null = null, environments: GlEnvironmentStore | null = null;
  // Their modules (gl/bloom.ts, gl/dof.ts), once loaded: a start that never turns them on fetches neither.
  let bloomModule: typeof import('./bloom.ts') | null = null, dofModule: typeof import('./dof.ts') | null = null;
  // Temporal antialiasing (gl/taa.ts), once loaded (loadPost).
  let taa: import('./taa.ts').GlTaa | null = null;
  let released = false;
  // GPU timing (gpu/gl-timer.ts), loaded only where the context offers timer queries and the engine leaves them on.
  // The engine's span; a camera view draws with its own (GlViewState.timer), swapped in for its frame.
  let timer: GlTimer | null = null;
  let timerModule: typeof import('../../gpu/gl-timer.ts') | null = null;
  // Screen hooks (gl/screen-hooks.ts): the engine's by name, and the output program each was composed into.
  const screenHooks = new Map<string, ScreenHookDef>(), screenPrograms = new Map<string, WebGLProgram>();
  // Scene edits' applier (edit-gl.ts): loaded by the first editable scene, before its build, so a scene that edits
  // nothing never loads it and no edit waits for it.
  let glEdits: typeof import('./edit-gl.ts') | null = null;

  function deleteObjects(): void {
    // After a loss these objects died with the context; a restored context may serve another engine by now.
    if (!record.lost) {
      gl.deleteFramebuffer(drawFbo);
      gl.deleteFramebuffer(resolveFbo);
      gl.deleteFramebuffer(opaqueFbo);
      gl.deleteFramebuffer(opaqueDepthFbo);
      for (const f of opaqueLevels) gl.deleteFramebuffer(f);
      gl.deleteVertexArray(emptyVao);
      gl.deleteProgram(output);
      for (const p of screenPrograms.values()) gl.deleteProgram(p);
      gl.deleteSampler(studioSampler);
      gl.deleteSampler(shadowSampler);
      gl.deleteSampler(lutSampler);
      gl.deleteSampler(sceneSampler);
      gl.deleteSampler(opaqueSampler);
      gl.deleteSampler(mipSampler);
      gl.deleteSampler(particleSampler);
      for (const s of samplers.values()) gl.deleteSampler(s);
    }
    environments?.close(record.lost);
    environments = null;
    deleteGlPrograms(programs, record.lost);
    if (bloom !== null) bloomModule!.deleteGlBloom(bloom, record.lost);
    if (dof !== null) dofModule!.deleteGlDof(dof, record.lost);
    taa?.destroy(record.lost);
    taa = null;
    timer?.destroy();
    timer = null;
    samplers.clear();
    screenPrograms.clear();
    opaqueLevels.length = 0;
    drawFbo = null; resolveFbo = null; opaqueFbo = null; opaqueDepthFbo = null; emptyVao = null; output = null; studioSampler = null; shadowSampler = null; lutSampler = null; sceneSampler = null; opaqueSampler = null; mipSampler = null; particleSampler = null; bloom = null;
    dof = null;
  }

  try {
    // Negated, as a lost context answers null.
    if (PROMISED.some(([name, promise]) => !(gl.getParameter(gl[name]) >= promise))) {
      programs.low = (await import('./low-limits.ts')).lowLimits(gl, FrameFogStruct.size);
    }
    const noTaa = programs.low?.noTaa, canTaa = floatColor && !noTaa;
    const colorFormat = floatColor ? gl.RGBA16F : gl.SRGB8_ALPHA8;
    const colorBytes = floatColor ? 8 : 4;
    // The samples the colour format allows, at most the tier's.
    const formatSamples = gl.getInternalformatParameter(gl.RENDERBUFFER, colorFormat, gl.SAMPLES) as Int32Array | null | undefined;
    const maxSamples = formatSamples?.[0] ?? 0;
    const samples = knobs.msaa > 1 && maxSamples >= knobs.msaa ? knobs.msaa : 1;
    programs.multisampled = samples > 1;
    // Soft particles read part A's depth (particle-gpu.ts softCapable): depth of field's tiers, with float targets, MSAA
    // and the exact split. Read live, as the knobs are.
    const softCapable = (): boolean => floatColor && knobs.depthOfField && samples > 1 && knobs.opaqueColor === 'exact';

    // The output program, and a screen hook's (the same text with the hook composed in): its units and blocks.
    const outputFragment = outputFragmentGlsl(!floatColor, transparent);
    const linkOutput = (label: string, fragment: string): WebGLProgram => {
      const program = linkProgram(gl, label, OUTPUT_VERTEX_GLSL, fragment);
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'sceneColor'), 0);
      gl.uniform1i(gl.getUniformLocation(program, 'lutTex'), UNIT_LUT);
      gl.uniform1i(gl.getUniformLocation(program, 'bloomTex'), UNIT_BLOOM);
      gl.uniform1i(gl.getUniformLocation(program, 'exposureState'), UNIT_EXPOSURE);
      gl.uniform1i(gl.getUniformLocation(program, 'dofTex'), UNIT_DOF);
      gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'Frame'), FRAME_BINDING);
      gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, PostStruct.name), POST_BINDING);
      const params = gl.getUniformBlockIndex(program, SCREEN_PARAMS_BLOCK);
      if (params !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, params, SCREEN_PARAMS_BINDING);
      gl.useProgram(null);
      return program;
    };
    output = linkOutput('output', outputFragment);

    drawFbo = gl.createFramebuffer();
    resolveFbo = gl.createFramebuffer();
    opaqueFbo = gl.createFramebuffer();
    opaqueDepthFbo = gl.createFramebuffer();
    emptyVao = gl.createVertexArray();
    if (drawFbo === null || resolveFbo === null || opaqueFbo === null || opaqueDepthFbo === null || emptyVao === null) fail('WebGL could not create the 3D renderer objects (context lost?)');

    // The frame uniform: std140 places FrameStruct's fields where WGSL does (gl/struct-glsl.ts glslBlock).
    // Sized for FRAME_FLOATS; the fields after FrameStruct are uploaded only for a scene with fog or a cutoff fade.
    const frameBuffer: GlBuffer = createGlBuffer(record, mem, 'frame uniforms', FRAME_FLOATS * 4, gl.UNIFORM_BUFFER);
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);
    const frame = new Float32Array(FRAME_FLOATS), frameU32 = new Uint32Array(frame.buffer);
    const frameFloats = FrameStruct.size >> 2;
    // The post uniform (post-settings.ts PostStruct), written by writePostUniforms as on WebGPU.
    const postBuffer: GlBuffer = createGlBuffer(record, mem, 'post uniforms', PostStruct.size, gl.UNIFORM_BUFFER);
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);
    const postF32 = new Float32Array(POST_FLOATS), postU32 = new Uint32Array(postF32.buffer), postFrame = createPostFrame();

    // Materials without a base colour texture still bind one (their programs do not sample it).
    const white = createGlTexture(record, mem, { label: 'white', width: 1, height: 1, internalFormat: gl.RGBA8, bytesPerTexel: 4 });
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.bindTexture(gl.TEXTURE_2D, null);
    const studio: GlStudio = createGlStudio(record, mem);
    studioSampler = studio.sampler;
    // Every lit program declares the shadow atlas: a scene without shadow views binds this one (never sampled).
    const emptyAtlas = createDepthArray(record, mem, 'shadow atlas (empty)', 1, 1, 'texture');
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    // Every lit program declares the lightmaps too: a scene without them binds this one (never sampled).
    const emptyLightmaps = createGlTexture(record, mem, {
      label: 'lightmaps (empty)', width: 1, height: 1, layers: 1, target: gl.TEXTURE_2D_ARRAY, internalFormat: gl.RGBA16F, bytesPerTexel: 8,
    });
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    shadowSampler = createShadowSampler(gl) ?? fail('WebGL could not create the shadow sampler (context lost?)');

    function linearClamp(sampler: WebGLSampler, minFilter: GLenum): void {
      gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, minFilter);
      gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    // The colour LUT (post-chain.ts): neutral at the default size until Engine.setColorLut, and not sampled while neutral.
    lutSampler = gl.createSampler() ?? fail('WebGL could not create the LUT sampler (context lost?)');
    linearClamp(lutSampler, gl.LINEAR);
    gl.samplerParameteri(lutSampler, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    let lut = createLut(neutralLut(LUT_DEFAULT_SIZE)), lutNeutral = true;
    // The output pass's upscaling tap filters the scene colour (output-pass.ts's sampler).
    sceneSampler = gl.createSampler() ?? fail('WebGL could not create the scene sampler (context lost?)');
    linearClamp(sceneSampler, gl.LINEAR);
    // Glass reads opaqueColor through it (forward-pass.ts's 'opaque colour' sampler): clamped, trilinear.
    opaqueSampler = gl.createSampler() ?? fail('WebGL could not create the opaque colour sampler (context lost?)');
    linearClamp(opaqueSampler, gl.LINEAR_MIPMAP_LINEAR);
    // The glass mip chain reads its source level (the texture's base level while it draws) through it, bilinear.
    mipSampler = gl.createSampler() ?? fail('WebGL could not create the glass mip sampler (context lost?)');
    linearClamp(mipSampler, gl.LINEAR);
    // Particle sprites (particle-gpu.ts's sampler): clamped, trilinear.
    particleSampler = gl.createSampler() ?? fail('WebGL could not create the particle sampler (context lost?)');
    linearClamp(particleSampler, gl.LINEAR_MIPMAP_LINEAR);
    // Render scale (post-chain.ts): the targets hold the tier's largest scale; dynamic resolution moves between its
    // bounds on the frame-time controller (no timestamp queries on WebGL 2), else PostSettings.renderScale applies.
    const maxScale = Math.min(1, Math.max(0.1, knobs.maxRenderScale));
    const dynresConfig: DynResConfig = { minScale: Math.min(knobs.minRenderScale, maxScale), maxScale, targetMs: 14 };
    const dynres = createDynRes(maxScale);
    let scale = maxScale, dynresOn = false;
    // Bloom and auto exposure (post-chain.ts) with float colour targets, and depth of field where the tier allows it, as
    // on WebGPU. Their modules load and their programs link the first time a scene loads or a frame draws with one on
    // (loadPost); the chain is allocated the first frame either is on.
    const canBloom = floatColor && knobs.bloomMips > 0, canDof = floatColor && knobs.depthOfField;
    const postFlags = GL_POST_FLAGS | (canBloom ? FLAG_BLOOM | FLAG_AUTO_EXPOSURE : 0) | (canDof ? FLAG_DOF : 0);
    const LOAD_BLOOM = 1, LOAD_DOF = 2, LOAD_TAA = 4;
    let postLoading: Promise<void> = Promise.resolve();
    let postFailed = false, postQueued = 0;
    /**
     * Loads bloom (with auto exposure) and depth of field where asked for and drawable, and links their programs; one
     * load at a time, each once. A failure is reported once and leaves the effect off.
     */
    function loadPost(wantBloom: boolean, wantDof: boolean, wantTaa = false): Promise<void> {
      const needBloom = wantBloom && canBloom && (postQueued & LOAD_BLOOM) === 0;
      const needDof = wantDof && canDof && (postQueued & LOAD_DOF) === 0;
      const needTaa = wantTaa && canTaa && (postQueued & LOAD_TAA) === 0;
      if ((!needBloom && !needDof && !needTaa) || postFailed) return postLoading;
      postQueued |= (needBloom ? LOAD_BLOOM : 0) | (needDof ? LOAD_DOF : 0) | (needTaa ? LOAD_TAA : 0);
      postLoading = postLoading.then(async () => {
        if (postFailed) return;
        if (needBloom && bloomModule === null) bloomModule = await import('./bloom.ts');
        if (needDof && dofModule === null) dofModule = await import('./dof.ts');
        const taaModule = needTaa ? await import('./taa.ts') : null;
        if (released || record.lost) return;
        if (needBloom && bloom === null) bloom = bloomModule!.createGlBloom(gl, knobs.bloomMips, knobs.bloomDivisor, transparent);
        if (needDof && dof === null) dof = dofModule!.createGlDof(gl);
        if (taaModule !== null && taa === null) {
          // Its programs settle between tasks (gpu/gl.ts programsSettled): the renderer may be gone by then, and then
          // nothing is made (null).
          const made = await taaModule.createGlTaa(record, frameMem, post, programs, notify, () => released || record.lost, white);
          if (released || record.lost) made?.destroy(record.lost);
          else taa = made;
        }
      }).catch((error: unknown) => {
        if (released || record.lost) return;
        postFailed = true;
        notify(`engine.post: bloom, depth of field or TAA could not load (${error instanceof Error ? error.message : String(error)})`);
      });
      return postLoading;
    }
    let exposureWasOn = false;
    // A notice that is no GPU error (a setting this context cannot draw, an effect whose code did not load): to onError
    // once, as WebGPU's reportError does, and not counted in stats.gpuErrors.
    const notify = (message: string): void => {
      if (record.onError !== null) record.onError(message);
      else console.error('[zorza gl]', message);
    };
    const frameStopped = {};
    let drawingScene: GlRenderScene | null = null, activeView: GlViewState | null = null;
    // A view lends the renderer its targets while it draws. Put both sets back before user code can release them.
    const reportFrame = (message: string, report = record.report): void => {
      const current = drawingScene, state = activeView, dest = view;
      if (state !== null) {
        swapViewState(state);
        activeView = view = null;
      }
      try {
        report(message);
      } finally {
        if (state !== null && !state.mem.released) {
          swapViewState(state);
          activeView = state;
          view = dest;
        }
      }
      if (current?.mem.released || state?.mem.released) throw frameStopped;
    };
    const unusedPost: UnusedPost[] = [];
    if (!floatColor) {
      unusedPost.push([p => p.bloom > 0, `bloom ${NEEDS_FLOAT}`], [p => p.autoExposure, `auto exposure ${NEEDS_FLOAT}`]);
      if (knobs.depthOfField) unusedPost.push([p => p.depthOfField, `depth of field ${NEEDS_FLOAT}`]);
      unusedPost.push([p => p.taa, `temporal antialiasing ${NEEDS_FLOAT}`]);
    } else if (noTaa) unusedPost.push([p => p.taa, noTaa]);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // forward-pipelines.ts PREMULTIPLIED, the only blend state
    gl.cullFace(gl.BACK);
    checkGlError(gl, 'WebGL 2 renderer setup');

    const stats = createStats(), history = createStatsHistory();
    // Programs linked inside frames, which stall the frame that links them (stats.lateCompiles, WebGPU's late pipeline
    // creations): what the context's count of linked programs (gpu/gl.ts) grew by over each renderFrame. Load work
    // links between frames.
    let lateLinks = 0;
    stats.msaa = samples;
    stats.colorFormat = floatColor ? 'rgba16float' : 'rgba8unorm-srgb';
    if (options.timestamps !== false && caps.timerQuery) {
      timerModule = await import('../../gpu/gl-timer.ts');
      timer = timerModule.createGlTimer(record);
    }
    stats.timestampQuery = timer !== null;
    const post = createPostSettings();
    const features = createFeatureTable();
    const host: GlSceneHost = {
      record, programs, features, mem, textureMaxSize: Math.min(knobs.textureMaxSize, caps.maxTextureSize), maxTableRows: caps.maxTextureSize,
      anisotropy: knobs.anisotropy, samplers, knobs: { ...knobs, shadowMapSize: Math.min(knobs.shadowMapSize, caps.maxTextureSize) },
      glassFallback: () => !floatColor || knobs.opaqueColor !== 'exact',
    };
    // The studio and the custom environments (gl/environments.ts); baking one needs float colour targets.
    environments = createGlEnvironmentStore(record, mem, studio, knobs.environmentSize, floatColor);
    const studioHandle: Environment = environments.studio;
    const gpuCaps: Caps = {
      // The block families packs carry (gpu/block-formats.ts): BC7 and BC5 need both their extensions; ASTC and ETC2/EAC
      // one each, enabled when a texture needs it (gpu/block-textures-gl.ts).
      bc: caps.bptc && caps.rgtc, astc: caps.astc, etc2: caps.etc2, timestampQuery: false, hdrCompact: false, floatFilter: caps.floatLinear,
      vendor: caps.vendor, architecture: caps.renderer, isFallbackAdapter: caps.isSoftware,
      // Temporal antialiasing with float colour targets (gl/taa.ts).
      taa: canTaa,
      viewTargetMaxSize: floatColor ? caps.maxTextureSize : 0,
    };
    let targets: Targets = { width: 0, height: 0, color: null, colorMs: null, depth: null, opaque: null, opaqueLevels, opaqueBytes: 0, opaqueDepth: null };
    // Where the frame's targets and post textures are allocated: the engine's scope, or a camera view's while it draws.
    let frameMem: GpuMemory = mem;
    let mipsProbed = false;
    const clear = new Float32Array(4), clearDepth = new Float32Array(1), displayClear = new Float64Array(3);
    const displayClearSeen = new Float64Array(5).fill(NaN), dynamicEyeAxis = new Float64Array(6);
    let postReported = 0;

    /** The scene target at the drawing buffer's size: on the first frame and after a resize, never in between. */
    function fitTargets(width: number, height: number): void {
      if (targets.width === width && targets.height === height && targets.color !== null) return;
      release(frameMem, targets.color); release(frameMem, targets.colorMs); release(frameMem, targets.depth); release(frameMem, targets.opaque);
      release(frameMem, targets.opaqueDepth);
      targets.color = null; targets.colorMs = null; targets.depth = null; targets.opaque = null; targets.opaqueBytes = 0;
      targets.opaqueDepth = null;
      for (const f of targets.opaqueLevels) gl.deleteFramebuffer(f);
      targets.opaqueLevels.length = 0;
      const color = createGlTexture(record, frameMem, { label: 'scene colour', width, height, internalFormat: colorFormat, bytesPerTexel: colorBytes }, 'target');
      targets.color = color;
      const colorMs = samples > 1 ? createGlRenderbuffer(record, frameMem, 'scene colour msaa', colorFormat, width, height, samples, colorBytes) : null;
      targets.colorMs = colorMs;
      const depth = createGlRenderbuffer(record, frameMem, 'scene depth', gl.DEPTH_COMPONENT32F, width, height, samples, 4);
      targets.depth = depth;
      gl.bindFramebuffer(gl.FRAMEBUFFER, drawFbo);
      if (colorMs !== null) gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colorMs.handle);
      else gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color.handle, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth.handle);
      checkTarget('scene target', width, height);
      if (colorMs !== null) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, resolveFbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color.handle, 0);
        checkTarget('resolve target', width, height);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      targets.width = width; targets.height = height;
    }

    /**
     * opaqueColor at the targets' size with every mip level (targets.ts ensureOpaqueColor), level 0 attached to its
     * framebuffer and each smaller one to one of its own: on the first frame that splits and after a resize.
     */
    function fitOpaque(): GlTexture {
      if (targets.opaque !== null) return targets.opaque;
      const { width, height } = targets, levels = mipCount(width, height);
      const opaque = createGlTexture(record, frameMem, { label: 'opaque colour', width, height, levels, internalFormat: colorFormat, bytesPerTexel: colorBytes }, 'target');
      targets.opaque = opaque;
      gl.bindFramebuffer(gl.FRAMEBUFFER, opaqueFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, opaque.handle, 0);
      checkTarget('opaque colour target', width, height);
      let bytes = width * height * colorBytes;
      for (let level = 1; level < levels; level++) {
        const w = Math.max(1, width >> level), h = Math.max(1, height >> level);
        const fbo = gl.createFramebuffer() ?? fail('WebGL could not create a glass mip framebuffer (context lost?)');
        targets.opaqueLevels.push(fbo);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, opaque.handle, level);
        checkTarget(`glass mip ${level}`, w, h);
        bytes += w * h * colorBytes;
      }
      targets.opaqueBytes = bytes;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return opaque;
    }

    /** Copy the rendered rectangle, resolving multisampled colour or depth along the way. */
    function blitScene(target: WebGLFramebuffer | null, mask: GLbitfield, rw: number, rh: number): void {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
      gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, mask, gl.NEAREST);
    }

    // Camera cuts so far, which a screen pass chain's histories end at.
    let cuts = 0;

    /** Plans a list of screen passes and links their programs (load time); its code loads only for it. */
    async function prepareChain(list: readonly ScreenPassDesc[], fogSpace: string | null): Promise<((mem: GpuMemory) => GlScreenChain) | null> {
      const { prepareGlSceneChain } = await import('./screen-chain.ts');
      checkOpen(mem, 'createScene');
      return prepareGlSceneChain(record, list, {
        rangeCompressed: programs.rangeCompressed, transparent, fogSpace, floatTargets: floatColor, maxSize: caps.maxTextureSize,
        velocity: canTaa && post.taa, knobs, frameMem,
      }, screenHooks);
    }

    function resolveOpaqueDepth(rw: number, rh: number): GlTexture {
      const depth = fitOpaqueDepth();
      blitScene(opaqueDepthFbo, gl.DEPTH_BUFFER_BIT, rw, rh);
      return depth;
    }

    /** Part A's single-sampled depth at the targets' size, attached to its framebuffer: on its first frame and after a resize. */
    function fitOpaqueDepth(): GlTexture {
      if (targets.opaqueDepth !== null) return targets.opaqueDepth;
      const { width, height } = targets;
      const depth = createGlTexture(record, frameMem, { label: 'opaque depth', width, height, internalFormat: gl.DEPTH_COMPONENT32F, bytesPerTexel: 4 }, 'target');
      // DEPTH_COMPONENT32F does not filter: with the default mipmapped minification the texture would be incomplete,
      // and texelFetch would read 0 (the far plane), so nothing would fade.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      targets.opaqueDepth = depth;
      gl.bindFramebuffer(gl.FRAMEBUFFER, opaqueDepthFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth.handle, 0);
      checkTarget('opaque depth target', width, height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return depth;
    }

    /**
     * glass-mip-pass.ts executeGlassMipChain: each level of opaqueColor from the one above (down13.glsl.ts
     * GLASS_MIP_FRAGMENT_GLSL). GL has no single-level views, so the source is chosen by the texture's base and largest
     * level, which leave out the level drawn (no feedback loop), and are restored for the glass. Leaves the scene
     * target bound at the render size with depth testing on, as part B starts.
     */
    function drawGlassMips(opaque: GlTexture, rw: number, rh: number): void {
      const levels = targets.opaqueLevels.length + 1;
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.useProgram(programs.glassMip);
      gl.bindVertexArray(emptyVao);
      bindUnit(UNIT_OPAQUE_COLOR, opaque.handle, mipSampler);
      for (let level = 1; level < levels; level++) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, level - 1);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, level - 1);
        gl.bindFramebuffer(gl.FRAMEBUFFER, targets.opaqueLevels[level - 1]);
        gl.viewport(0, 0, Math.max(1, opaque.width >> level), Math.max(1, opaque.height >> level));
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, levels - 1);
      if (!mipsProbed) {
        // Once: WebGL refuses a draw it takes for a feedback loop (INVALID_OPERATION) instead of drawing it. Another
        // flag is a leftover: Chrome 158 leaves one behind a program deleted while it compiled.
        mipsProbed = true;
        const error = gl.getError();
        if (error === gl.INVALID_OPERATION) reportFrame(`glass mip chain: WebGL error 0x${error.toString(16)}; rough glass may look sharp`);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, drawFbo);
      gl.viewport(0, 0, rw, rh);
      gl.enable(gl.DEPTH_TEST);
    }

    function checkTarget(what: string, width: number, height: number): void {
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
        reportFrame(`WebGL 2 ${what} ${width}×${height} is incomplete (0x${status.toString(16)})`);
      }
    }

    /** A LUT texture holding `data` (validated): RGBA8, red fastest, then green, then blue, the 3D upload order. */
    function createLut(data: ColorLut): GlTexture {
      const n = data.size;
      const texture = createGlTexture(record, mem, { label: 'colour lut', width: n, height: n, layers: n, target: gl.TEXTURE_3D, internalFormat: gl.RGBA8, bytesPerTexel: 4 });
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, n, n, n, gl.RGBA, gl.UNSIGNED_BYTE, data.data);
      gl.bindTexture(gl.TEXTURE_3D, null);
      return texture;
    }

    function reportPost(p: PostSettings): void {
      for (let i = 0; i < unusedPost.length; i++) {
        if ((postReported & (1 << i)) !== 0 || !unusedPost[i][0](p)) continue;
        postReported |= 1 << i;
        reportFrame(`engine.post: ${unusedPost[i][1]}`, notify);
      }
    }

    /** Table reads need the null sampler. A filtering sampler on an integer table would return zeros. */
    function bindUnit(unit: number, texture: WebGLTexture, sampler: WebGLSampler | null = null, target: GLenum = gl.TEXTURE_2D): void {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(target, texture);
      gl.bindSampler(unit, sampler);
    }

    /** The scene's morph target tables, for the vertex stages of its morph programs (a scene without them has none). */
    function bindMorph(scene: GlRenderScene): void {
      if (scene.morph === null) return;
      bindUnit(UNIT_MORPH_DELTAS, scene.morph.deltas.texture.handle);
      bindUnit(UNIT_MORPH_BLOCKS, scene.morph.blocks.texture.handle);
    }

    /** The frame's resolved opaque depth, for the blended draws of hooks that read it. */
    let readerDepth: WebGLTexture | null = null;

    /** Draws [begin, end) of the scene's dynamic draw list; returns the triangle count. Allocation-free. */
    function drawList(scene: GlRenderScene, begin: number, end: number): number {
      const dyn = scene.dynamic, d = dyn.list.data, g = scene.arena.geometry, variants = scene.variants, layouts = programs.layouts;
      const groups = scene.materials.bindGroups, stretchBase = dyn.capacity * 2;
      let state: import('../render-states.ts').GlDrawState | null = null;
      let pipeline = -1, group = -1, vaoKey = -1, cull = -1, mirror = -1, blend = -1, first = -1, triangles = 0, programBase = -1, stream = 0;
      let program: GlForwardProgram | null = null;
      for (let i = begin; i < end; i++) {
        const o = i * DRAW_FIELDS;
        const p = d[o + D_PIPELINE], b = d[o + D_BIND_GROUP], geo = d[o + D_GEOMETRY];
        if (p !== pipeline) {
          pipeline = p;
          const v = variants[p];
          // A hook that reads vertex attributes draws with its stream beside the mesh's (gl/vertex.ts bindVao).
          stream = v.hook !== null ? scene.hookSlot[v.hook.id] : 0;
          if (v.program !== program) {
            program = v.program;
            gl.useProgram(program.program);
            if ((scene.forwardMode & GL_VOLUME_FADE) !== 0 && v.exactGlass) {
              bindUnit(UNIT_OPAQUE_COLOR, targets.opaque!.handle, opaqueSampler);
            }
            if (v.volumeCoverage) {
              const coverage = scene.volumes!.coverage!;
              const colorUnit = v.volumeCoverage === 1 ? UNIT_VOLUME_COLOR : UNIT_OPAQUE_COLOR;
              bindUnit(colorUnit, coverage[0]);
              bindUnit(UNIT_VOLUME_INTERVAL, coverage[1]);
            }
            first = -1;
            programBase = -1;
            if (program.stretchBase !== null) gl.uniform1ui(program.stretchBase, stretchBase);
            // A hook's sceneDepthAt: bound with every such program, as a hook with more textures takes the unit between.
            if (v.hook?.sceneDepth) bindUnit(UNIT_HOOK_TEXTURES + v.hook.textures.length, readerDepth!);
          }
          const c = v.cull ? 1 : 0, m = v.mirror ? 1 : 0, bl = v.blend ? 1 : 0;
          if (c !== cull) { cull = c; if (c === 1) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE); }
          if (m !== mirror) { mirror = m; gl.frontFace(m === 1 ? gl.CW : gl.CCW); }
          if (bl !== blend || v.state !== state) {
            blend = bl;
            state?.set(gl, false);
            if (bl === 1) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
            gl.depthMask(bl !== 1);
            state = v.state;
            state?.set(gl, true);
          }
        }
        if (b !== group) {
          group = b;
          const mg = groups[b];
          bindUnit(UNIT_BASE, mg.base !== null ? mg.base.handle : white.handle, mg.sampler);
          // A slot the material leaves empty is not declared by its program: what that unit holds is never read.
          if (mg.normal !== null) bindUnit(UNIT_NORMAL, mg.normal.handle, mg.sampler);
          if (mg.orm !== null) bindUnit(UNIT_ORM, mg.orm.handle, mg.sampler);
          if (mg.emissive !== null) bindUnit(UNIT_EMISSIVE, mg.emissive.handle, mg.sampler);
          if (mg.specular !== null) bindUnit(UNIT_SPECULAR, mg.specular.handle, mg.sampler);
          if (mg.specularColor !== null) bindUnit(UNIT_SPECULAR_COLOR, mg.specularColor.handle, mg.sampler);
          if (mg.transmission !== null) bindUnit(UNIT_TRANSMISSION, mg.transmission.handle, mg.sampler);
          if (mg.thickness !== null) bindUnit(UNIT_THICKNESS, mg.thickness.handle, mg.sampler);
          // A coat's maps (coat.ts bindGlCoat; over glass they are the hook textures, shaders/gl/coat-glass.glsl.ts).
          if (mg.coat !== null) coatCode.m!.glBind(mg.coat, mg.sampler, bindUnit);
          // A hook's textures, with the material's sampler, white where it gives none (UNIT_HOOK_TEXTURES onward).
          // A texture of a material family may bring its own sampler (material-states.ts, the occlusion map).
          for (let t = 0; t < mg.hookTextures.length; t++) {
            const h = mg.hookTextures[t] ?? white;
            bindUnit(UNIT_HOOK_TEXTURES + t, h.handle, (h as { sampler?: WebGLSampler }).sampler ?? mg.sampler, h.target);
          }
        }
        const l = g.layout[geo], f = g.indexFormat[geo], k = (stream * 2 + l) * 2 + f;
        if (k !== vaoKey) { vaoKey = k; bindVao(scene, gl, layouts, l, f, stream); }
        // WebGL 2 has no base vertex: the vertex array's attributes point at the geometry's first vertex instead.
        const base = g.baseVertex[geo];
        if (scene.vaoBase[k] !== base) {
          pointVao(scene, gl, layouts, l, base, stream);
          scene.vaoBase[k] = base;
        }
        // A morph program reads the base too: gl_VertexID + baseVertex is WebGPU's vertex_index (morph.glsl.ts).
        if (program!.baseVertex !== null && base !== programBase) { programBase = base; gl.uniform1i(program!.baseVertex, base); }
        const fi = d[o + D_FIRST_INSTANCE];
        if (fi !== first) { first = fi; gl.uniform1ui(program!.firstInstance, fi); }
        const n = d[o + D_INSTANCE_COUNT], count = dyn.list.ranges?.[i * 2 + 1] ?? g.indexCount[geo];
        gl.drawElementsInstanced(gl.TRIANGLES, count, f === 0 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, (dyn.list.ranges?.[i * 2] ?? g.firstIndex[geo]) * (f === 0 ? 2 : 4), n);
        triangles += (count / 3) * n;
      }
      // What draws next (the sky, particles, lines) starts from the default state.
      state?.set(gl, false);
      return triangles;
    }

    const shadowHost = { programs, frame, emptyAtlas, white, clearDepth, bindUnit, bindMaterialTexture: bindUnit, bindMorph };
    const layerHost = { drawList, frameBuffer, resolveOpaqueDepth, bindUnit };

    // Camera views (gl/views-gl.ts): the view a frame draws as, null for a single-camera frame. Each view draws with
    // targets, framebuffers and post state of its own (GlViewState), swapped in for its frame, and into its destination:
    // a rectangle of the canvas (the frame's first canvas view clears the canvas) or of a view target.
    let view: GlViewDestination | null = null;

    /** Exchanges the frame's targets and post state with `v`'s (a view's going in, the engine's coming back). */
    function swapViewState(v: GlViewState): void {
      const oldTargets = targets; targets = v.targets; v.targets = oldTargets;
      const oldMemory = frameMem; frameMem = v.mem; v.mem = oldMemory;
      const oldDrawFbo = drawFbo; drawFbo = v.drawFbo; v.drawFbo = oldDrawFbo!;
      const oldResolveFbo = resolveFbo; resolveFbo = v.resolveFbo; v.resolveFbo = oldResolveFbo!;
      const oldOpaqueFbo = opaqueFbo; opaqueFbo = v.opaqueFbo; v.opaqueFbo = oldOpaqueFbo!;
      const oldOpaqueDepthFbo = opaqueDepthFbo; opaqueDepthFbo = v.opaqueDepthFbo; v.opaqueDepthFbo = oldOpaqueDepthFbo!;
      const oldBloom = bloom; bloom = v.bloom; v.bloom = oldBloom;
      const oldDof = dof; dof = v.dof; v.dof = oldDof;
      const oldTimer = timer; timer = v.timer; v.timer = oldTimer;
      const oldExposureWasOn = exposureWasOn; exposureWasOn = v.exposureWasOn; v.exposureWasOn = oldExposureWasOn;
    }

    /** One view's frame: renderFrame with the view's state and destination. */
    function renderView(scene: GlRenderScene, camera: Camera, t: FrameTime, dest: GlViewDestination, state: GlViewState): void {
      swapViewState(state);
      view = dest;
      activeView = state;
      try {
        renderFrame(scene, camera, t);
      } finally {
        if (activeView !== null) swapViewState(state);
        activeView = view = null;
      }
    }

    /** A view into a texture: the resolved scene colour into its rectangle, the rows turned over. */
    function copyViewColor(dest: GlViewDestination, w: number, h: number): void {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, samples > 1 ? resolveFbo : drawFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dest.targetFbo);
      gl.blitFramebuffer(0, 0, w, h, dest.x, dest.y + h, dest.x + w, dest.y, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    function renderFrame(scene: GlRenderScene, camera: Camera, t: FrameTime): void {
      scene.onFrame?.(record, view);
      const before = drawingScene;
      drawingScene = scene;
      const sampled = record.lost ? null : timer;
      sampled?.begin(t.frame);
      // A frame that stops or throws is not the frame's cost: its query is drained unpublished.
      let failed = true;
      try {
        drawFrame(scene, camera, t);
        failed = false;
      } catch (error) {
        if (error !== frameStopped) throw error;
      } finally {
        sampled?.end(failed);
        if (sampled !== null) {
          stats.gpuMs.total = sampled.spanMs;
          stats.gpuSamples = sampled.samples;
          stats.gpuSampleFrame = sampled.sampleFrame;
          stats.gpuSampleView = sampled.sampleFrame === 0 ? null : sampled.view;
          stats.gpuSamplesDropped = sampled.dropped;
          stats.gpuSamplesExpired = sampled.expired;
        }
        drawingScene = before;
      }
    }

    function drawFrame(scene: GlRenderScene, camera: Camera, t: FrameTime): void {
      const c0 = performance.now();
      stats.gpuErrors = record.errorCount;
      // After a loss nothing reaches the context: the game destroys the engine and starts a new one once it is restored.
      if (record.lost) return;
      const linkedBefore = counted.linked!;
      // The drawing buffer, not the canvas attributes: a browser may give a smaller buffer than asked for. A camera view
      // (gl/views-gl.ts) draws at its rectangle's size; one into a texture at full scale, its colour copied out as it is.
      const w = view === null ? gl.drawingBufferWidth : view.width, h = view === null ? gl.drawingBufferHeight : view.height;
      const intoTexture = view !== null && view.texture !== null;
      fitTargets(intoTexture ? w : allocatedSize(w, maxScale), intoTexture ? h : allocatedSize(h, maxScale));
      const ps = post;
      dynresConfig.targetMs = ps.targetGpuMs > 0 ? ps.targetGpuMs : 14;
      // Views draw at the fixed render scale: the frame-time controller is the single-camera frame's.
      if (view !== null) scale = intoTexture ? view.taa?.viewScale ?? 1 : fixedRenderScale(ps.renderScale, maxScale);
      else if (ps.dynamicResolution) {
        if (!dynresOn) { dynresOn = true; dynres.scale = scale; clampDynRes(dynres, dynresConfig); }
        dynResFrame(dynres, dynresConfig, stats.frameMs);
        scale = dynres.scale;
      } else {
        dynresOn = false;
        scale = fixedRenderScale(ps.renderScale, maxScale);
      }
      if (scale < dynres.minSeen) dynres.minSeen = scale;
      const rw = Math.min(targets.width, Math.max(1, renderedSize(w, scale))), rh = Math.min(targets.height, Math.max(1, renderedSize(h, scale)));
      const canvas = record.canvas;
      updateCameraSize(camera, view === null ? canvas.width : w, view === null ? canvas.height : h);
      // What this frame draws: a view's mask, or without one the camera's. Signed, so that no frame boxes it.
      // development only {
      if (view === null) checkCameraMask(camera.mask);
      // } development only
      const mask = (view ?? camera).mask | 0;
      reportPost(ps);
      // Temporal antialiasing turned on: its code loads (loadPost), and the canvas frames after draw it.
      const resolve = view === null ? taa : view.taa;
      const taaOn = resolve !== null && (view !== null || ps.taa);
      if (ps.taa && view === null && taa === null) void loadPost(false, false, true);
      // The ambient cube, on the frames its light changed (before the frame word that says whether it holds any).
      prepareGlAmbient(gl, scene.ambientCube, scene.ambient, scene.envIntensity, reportFrame, scene.environment.basis);

      const f = frame, u = frameU32;
      f.set(camera.viewProj, F_VIEW_PROJ);
      f.set(camera.view, F_VIEW);
      f.set(camera.proj, F_PROJ);
      f.set(camera.invViewProj, F_INV_VIEW_PROJ);
      f[F_CAMERA] = camera.position[0]; f[F_CAMERA + 1] = camera.position[1]; f[F_CAMERA + 2] = camera.position[2]; f[F_CAMERA + 3] = camera.near;
      f[F_TIME] = t.time; f[F_TIME + 1] = t.dt; f[F_TIME + 2] = t.frame % 4096; f[F_TIME + 3] = scene.ambientCube.lit ? 1 : 0;
      // Instance fields' stride V for the hooks that read them (instance-fields.ts; a word no other text reads).
      if (scene.fieldLayout !== null) f[F_SHADOW_ATLAS + 2] = scene.fieldLayout.vec4s;
      f[F_VIEWPORT] = rw; f[F_VIEWPORT + 1] = rh; f[F_VIEWPORT + 2] = 1 / rw; f[F_VIEWPORT + 3] = 1 / rh;
      // The previous view may have stopped before its resolve. Start with the camera's unjittered projection.
      f[F_JITTER] = f[F_JITTER + 1] = 0;
      // The view's record, written before culling: the resolve reads it, and culling takes its planes.
      const viewRecord = view !== null ? view.record : taa === null ? null : taa.record;
      viewRecord?.write(scene, camera, t.frame, rw, rh, view === null ? 0 : view.x, view === null ? 0 : view.y, w, h,
        taaOn, view !== null);
      const planes = viewRecord === null ? camera.planes : viewRecord.planes;
      resolve?.begin(viewRecord!, scene, camera, rw, rh, f, stats.taa, taaOn);
      const volumeHistoryFrames = taaOn ? stats.taa.historyFrames : -1;
      f[F_OUTPUT] = w; f[F_OUTPUT + 1] = h; f[F_OUTPUT + 2] = 1 / w; f[F_OUTPUT + 3] = 1 / h;
      for (let i = 0; i < LIGHT_LAYERS; i++) f[F_LAYERS + i] = scene.layers[i];
      f[F_EXPOSURE] = scene.exposure; f[F_EXPOSURE + 1] = scene.envIntensity; f[F_EXPOSURE + 2] = scene.environment.maxMip; f[F_EXPOSURE + 3] = scale;
      const toneMapper = toneMapperId(ps.toneMapper);
      f[F_POST] = 0; f[F_POST + 1] = ps.dither; f[F_POST + 2] = toneMapper; f[F_POST + 3] = scene.environment.ggx ? 1 : 0;
      const sl = scene.lights;
      u[F_COUNTS] = sl.count; u[F_COUNTS + 1] = scene.lightmapLayers; u[F_COUNTS + 2] = t.frame; u[F_COUNTS + 3] = scene.materials.count;
      // Directional lights by index (renderer.ts): only those within the list's count.
      let directional = 0;
      for (let k = 0; k < sl.directionalCount; k++) if (sl.directional[k] < sl.count) u[F_DIRECTIONAL + 1 + directional++] = sl.directional[k];
      u[F_DIRECTIONAL] = directional;

      const dyn = scene.dynamic;
      // Blended draws sort by distance from the eye, or along the view axis under the orthographic projection.
      const v = camera.view, eye = camera.position, ortho = camera.proj[15] !== 0, ea = dynamicEyeAxis;
      ea[0] = eye[0]; ea[1] = eye[1]; ea[2] = eye[2];
      ea[3] = ortho ? -v[2] : 0; ea[4] = ortho ? -v[6] : 0; ea[5] = ortho ? -v[10] : 0;
      dyn.cutoff?.view(camera, h, f);
      prepareDynamicAt(dyn, scene.arena, planes, ea, scene.hasBlendedGlass, mask);
      dyn.clusterDraws?.prepare(dyn, scene.arena.geometry, camera, w, h, mask, gl, scene.arena);
      // Particles (src/fx/particles-gl.ts) with the final camera, after the instances their emitters may follow.
      const fx = scene.effects;
      const volumes = scene.volumes;
      const drawVolumes = volumes?.prepare(camera) === true;
      if (fx !== null) {
        // A view has set the same mask (views-gl.ts).
        fx.mask &= mask;
        fx.prepare(camera, t);
      }
      // Before the split is decided: a water in view asks for it.
      const wet = scene.water?.prepare(camera, view, t.time);
      const jointFirst = scene.jointDirtyFirst, jointEnd = scene.jointDirtyEnd;
      let uploadBytes = dyn.uploadBytes + (fx !== null ? fx.uploadBytes : 0);
      if (volumes !== undefined) { uploadBytes += volumes.uploadBytes; volumes.uploadBytes = 0; }
      if (scene.jointDirtyEnd > scene.jointDirtyFirst) {
        const first = scene.jointDirtyFirst * JOINT_FLOATS * 4, bytes = (scene.jointDirtyEnd - scene.jointDirtyFirst) * JOINT_FLOATS * 4;
        writeGlTable(gl, scene.jointTable, first, scene.joints.buffer, first, bytes);
        uploadBytes += bytes;
        scene.jointDirtyFirst = 0; scene.jointDirtyEnd = 0;
      }
      // Lights written since the last frame (Scene.setLight, setLightPosition, setLightDirection): one range.
      if (sl.dirtyEnd > sl.dirtyFirst) {
        const first = sl.dirtyFirst * LIGHT_FLOATS * 4, bytes = (sl.dirtyEnd - sl.dirtyFirst) * LIGHT_FLOATS * 4;
        writeGlTable(gl, sl.buffer, first, sl.u32.buffer, first, bytes);
        uploadBytes += bytes;
        sl.dirtyFirst = 0; sl.dirtyEnd = 0;
      }
      // Material values changed since the last frame (Material's setters and setTextureTransform): the changed blocks.
      const ms = scene.materials;
      for (let at = ms.dirtyFirst; nextDirtyRun(ms, at); at = dirtyRun.end) {
        const first = dirtyRun.first * 4, bytes = (dirtyRun.end - dirtyRun.first) * 4;
        writeGlTable(gl, ms.params, first, ms.data.buffer, ms.data.byteOffset + first, bytes);
        uploadBytes += bytes;
      }
      if (ms.shadowsStale) { scene.shadows.staticValid.fill(0); ms.shadowsStale = false; }
      uploadBytes += (scene as GlChained).chain?.upload() ?? 0;
      scene.compute?.(t.frame);
      // After prepareDynamic (it records which instances moved): the shadow views, their caster order and frame fields.
      const sh = scene.shadows;
      sh.frame?.prepareGlShadows(record, scene.mem, sh, sl, camera.shadowCamera ?? camera, scene.layers, jointFirst, jointEnd, f, caps.maxTextureSize);
      uploadBytes += sh.uploadBytes;
      // The camera's light clusters, into the lights table and the frame block.
      // The block is the engine's: a scene without clusters must not keep the last scene's.
      u[F_CLUSTER_DIMS + 3] = 0;
      // Nor the statistics, which a scene with clusters writes over.
      stats.clustered = stats.clusterEntries = stats.clusterOverflow = stats.clusterUploadBytes = stats.cpuMs.cluster = 0;
      scene.clusters.build?.(camera, f, u, stats);
      gl.bindBuffer(gl.UNIFORM_BUFFER, frameBuffer.handle);
      if (scene.fog !== null) writeFogUniforms(f, scene.fog);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, f, 0, scene.fog !== null || dyn.cutoff ? FRAME_FLOATS : frameFloats);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, FRAME_BINDING, frameBuffer.handle);
      // The post uniform (post-chain.ts preparePost) with the effects the output pass draws on WebGL 2.
      let flags = settingsFlags(ps, rw < w || rh < h) & postFlags;
      if (lutNeutral) flags &= ~FLAG_LUT;
      // Depth of field models a lens: an orthographic camera has none (post-chain.ts preparePost).
      if (ortho) flags &= ~FLAG_DOF;
      // Display-space fog: the forward programs map to the display, so the output pass does not, and bloom and auto
      // exposure, which need scene-linear colour, are off (post-chain.ts preparePost).
      const display = scene.fog !== null && scene.fog.space === 'srgb';
      if (display) flags = (flags & ~(FLAG_BLOOM | FLAG_AUTO_EXPOSURE)) | FLAG_DISPLAY_COLOR;
      // An effect whose programs have not loaded yet is left out of this frame, and loaded for the next ones.
      if ((flags & (FLAG_BLOOM | FLAG_AUTO_EXPOSURE)) !== 0 && bloom === null) { void loadPost(true, false); flags &= ~(FLAG_BLOOM | FLAG_AUTO_EXPOSURE); }
      if ((flags & FLAG_DOF) !== 0 && dof === null) { void loadPost(false, true); flags &= ~FLAG_DOF; }
      const bloomOn = (flags & FLAG_BLOOM) !== 0, exposureOn = (flags & FLAG_AUTO_EXPOSURE) !== 0, dofOn = (flags & FLAG_DOF) !== 0;
      // A view into a texture copies its scene colour out with no post chain (as on WebGPU): nothing to fit.
      if ((bloomOn || exposureOn) && !intoTexture) bloomModule!.fitGlBloom(record, frameMem, bloom!, w, h, colorFormat, colorBytes);
      if (dofOn && !intoTexture) dofModule!.fitGlDof(record, frameMem, dof!, w, h, targets.width, targets.height);
      const pf = postFrame;
      pf.bloomWidth = bloom !== null ? bloom.width : 0; pf.bloomHeight = bloom !== null ? bloom.height : 0;
      pf.exposureReset = exposureOn && !exposureWasOn;
      exposureWasOn = exposureOn;
      pf.canvasWidth = w; pf.canvasHeight = h; pf.allocWidth = targets.width; pf.allocHeight = targets.height; pf.renderWidth = rw; pf.renderHeight = rh;
      pf.flags = flags; pf.lutSize = lut.width; pf.frame = t.frame; pf.dt = t.dt; pf.fovY = camera.fovY; pf.near = camera.near;
      pf.dofSamples = knobs.dofSamples;
      writePostUniforms(postF32, postU32, ps, pf);
      gl.bindBuffer(gl.UNIFORM_BUFFER, postBuffer.handle);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, postF32, 0, POST_FLOATS);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, POST_BINDING, postBuffer.handle);
      const c1 = performance.now();

      const shadowTriangles = sh.frame?.drawShadows(scene, shadowHost) ?? 0;

      // Whether the main pass splits around an opaque colour capture (forward-pass.ts prepareSplit): on a frame with glass
      // in view that draws it, and on request. Never under knobs.opaqueColor 'previous'. A depth request splits too;
      // part A's depth stays in the scene target's samples, there being no part-B reader on WebGL 2.
      const req = scene.split;
      const glassInView = dyn.glassStart < dyn.opaqueEnd || dyn.blendedGlassVisible;
      // Part A's depth for a part-B reader (a soft particle in view, or the request), where the tier keeps scene depth.
      const soft = (req.depth || (fx !== null && fx.wantsDepth)) && softCapable();
      // A hook's sceneDepthAt reads it too, on every tier.
      const readsDepth = !req.skipBlended && scene.readsDepth?.() === true, wantsDepth = soft || readsDepth;
      // The pass chain in a view it has passes for; one that reads 'beforeVolumes' keeps the opaque picture.
      const chained = (scene as GlChained).chain ?? null;
      const chain = chained !== null && (!intoTexture || chained.plan.textureViews) ? chained : null;
      const capture = req.force || req.depth || req.show || soft || chain?.keepsPicture(intoTexture) || (glassInView && !req.skipBlended);
      // Volumes split the pass only for what would draw over them (forward-pass.ts prepareSplit overVolume); else they
      // composite onto the resolved colour after it.
      // A first-person layer is drawn over the media, so they split the pass for it too.
      const overVolume = (scene.forwardMode & GL_VOLUME_MASK) !== 0 || dyn.glassStart < dyn.list.count || fx !== null || scene.lines !== null
        || scene.firstPerson !== undefined;
      const split = readsDepth || knobs.opaqueColor === 'exact' && (capture || (drawVolumes && overVolume) || (scene.forwardMode & GL_VOLUME_FADE) !== 0);
      const opaque = split && capture ? fitOpaque() : null, shown = req.show ? opaque : null;
      // A first-person layer takes its instances out of the world's draws; read first, for rough glass among them.
      const roughSeen = scene.roughGlass !== null && roughGlassVisible(dyn, scene.roughGlass);
      scene.firstPerson?.begin(scene, f, intoTexture ? 0 : mask);

      // The main pass: every dynamic draw, opaque then blended (the list's order), into the render size's sub-rectangle.
      gl.bindFramebuffer(gl.FRAMEBUFFER, drawFbo);
      gl.viewport(0, 0, rw, rh);
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.GEQUAL);
      const cc = scene.clearColor;
      // The 8-bit target holds the compressed range: so does its clear colour.
      const k = floatColor ? 1 : 1 / (1 + Math.max(cc[0], cc[1], cc[2]));
      // A transparent canvas starts uncovered: premultiplied nothing.
      if (transparent) clear.fill(0);
      else if (display) {
        // The target holds display RGB: so does its clear colour (renderer.ts renderFrame).
        displayClearAt(displayClear, displayClearSeen, toneMapper, scene);
        clear[0] = displayClear[0]; clear[1] = displayClear[1]; clear[2] = displayClear[2]; clear[3] = 1;
      } else { clear[0] = cc[0] * k; clear[1] = cc[1] * k; clear[2] = cc[2] * k; clear[3] = 1; }
      gl.clearBufferfv(gl.COLOR, 0, clear);
      gl.clearBufferfv(gl.DEPTH, 0, clearDepth);
      const tables = dyn.stores.tables;
      bindUnit(UNIT_INSTANCES, tables[STORE_RECORDS].texture.handle);
      bindUnit(UNIT_TRANSFORMS, tables[STORE_TRANSFORMS].texture.handle);
      bindUnit(UNIT_ORDER, tables[STORE_ORDER].texture.handle);
      bindUnit(UNIT_JOINTS, scene.jointTable.texture.handle);
      bindUnit(UNIT_MATERIALS, ms.params.texture.handle);
      bindUnit(UNIT_LIGHTS, sl.buffer.texture.handle);
      bindMorph(scene);
      bindUnit(UNIT_ENVIRONMENT, scene.environment.cube.handle, studio.sampler, gl.TEXTURE_CUBE_MAP);
      // A custom environment's BRDF table; a white texel otherwise, never sampled (frame.post.w 0).
      bindUnit(UNIT_ENV_BRDF, (scene.environment.brdf ?? white).handle, studio.sampler);
      bindUnit(UNIT_AMBIENT, scene.ambientCube.texture.handle, studio.sampler, gl.TEXTURE_CUBE_MAP);
      bindUnit(UNIT_SHADOW, (sh.atlas ?? emptyAtlas).handle, shadowSampler, gl.TEXTURE_2D_ARRAY);
      // Lightmaps are read as the WebGPU forward text reads them, through the environment's sampler at level 0.
      bindUnit(UNIT_LIGHTMAPS, (scene.lightmaps ?? emptyLightmaps).handle, studio.sampler, gl.TEXTURE_2D_ARRAY);
      scene.irradianceGrid?.bind?.();
      scene.decals?.(camera, view);
      scene.reflections?.();
      // Opaque and masked surfaces, the scene's points and lines (opaque sets, then translucent ones), blended surfaces.
      // A frame that skips the blended items (SplitRequest.skipBlended) skips the glass and the translucent sets too.
      const skip = req.skipBlended, lines = scene.lines;
      let opaqueDepth: GlTexture | null = null;
      let triangles = drawList(scene, 0, split || skip ? dyn.glassStart : dyn.opaqueEnd);
      dyn.sky?.draw!();
      let lineDraws = 0;
      gl.disable(gl.CULL_FACE); // the line quads face the screen: neither side is culled
      if (lines !== null) lineDraws = encodeGlLines(lines, split || skip ? 'opaque' : 'all', mask);
      if (split) {
        // Part A ends where the glass begins, with the opaque sets (the glass shows them): its colour over the rendered
        // rectangle into opaqueColor, resolved under MSAA. Part B goes on in the same framebuffer, its samples kept.
        if (opaque !== null) blitScene(opaqueFbo, gl.COLOR_BUFFER_BIT, rw, rh);
        if (wantsDepth || drawVolumes || wet) {
          // The depth samples as the context resolves them (gl/dof.ts: WebGPU keeps the nearest), so a soft particle's
          // fade may differ at an antialiased edge.
          opaqueDepth = resolveOpaqueDepth(rw, rh);
        }
        if (readsDepth) readerDepth = opaqueDepth!.handle;
        gl.bindFramebuffer(gl.FRAMEBUFFER, drawFbo);
        // The waters, over part A's picture and depth; what glass and volumes read after them holds them too.
        if (wet) scene.water!.draw(drawFbo!, opaque, opaqueDepth, resolveOpaqueDepth, scene.environment.cube.handle, rw, rh, (glassInView || chain?.keepsPicture(intoTexture) === true) && opaqueFbo);
        // Rough glass in view reads opaqueColor's smaller levels (forward-pass.ts prepareSplit's glassMips).
        if (!skip && opaque !== null && roughSeen && programs.glassMip !== null) {
          drawGlassMips(opaque!, rw, rh);
        }
        if (drawVolumes || ((scene.forwardMode & GL_VOLUME_FADE) !== 0 || (glassInView && (scene.forwardMode & GL_VOLUME_GLASS) !== 0))) {
          volumes!.draw(targets, rw, rh, drawFbo!, emptyVao!, opaqueDepth?.handle ?? null, scene.ambientCube.lit, volumeHistoryFrames,
            view !== null ? frameMem : null);
        }
        // What the glass refracts (forward.glsl.ts refractedColor), bound before part B.
        if (opaque !== null) {
          bindUnit(UNIT_OPAQUE_COLOR, opaque.handle, opaqueSampler);
        }
        if (!skip) {
          triangles += drawList(scene, dyn.glassStart, dyn.opaqueEnd);
          gl.disable(gl.CULL_FACE);
          if (lines !== null) lineDraws += encodeGlLines(lines, 'translucent', mask);
        }
      }
      if (!skip) triangles += drawList(scene, dyn.opaqueEnd, dyn.list.count);
      // The particles after the blended items, as WebGPU's late draws (forward-pass.ts LateDraws).
      if (!skip && fx !== null) fx.draw(emptyVao!, opaqueDepth);
      if (lines !== null) lineDraws += encodeGlTopLines(lines, mask, skip);
      if (scene.firstPerson?.draw(layerHost, scene, taaOn || dofOn)) opaqueDepth = null;
      triangles += scene.firstPerson?.core.triangles ?? 0;
      // Under MSAA the samples resolve first and the volumes composite onto the resolved colour.
      const resolvedFirst = !split && drawVolumes && samples > 1;
      if (resolvedFirst) blitScene(resolveFbo, gl.COLOR_BUFFER_BIT, rw, rh);
      if (!split && drawVolumes) {
        const depth = opaqueDepth = resolveOpaqueDepth(rw, rh);
        volumes!.draw(targets, rw, rh, resolvedFirst ? resolveFbo! : drawFbo!, emptyVao!, depth.handle, scene.ambientCube.lit, volumeHistoryFrames,
          view !== null ? frameMem : null);
      }
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.frontFace(gl.CCW);
      if (samples > 1 && !resolvedFirst) blitScene(resolveFbo, gl.COLOR_BUFFER_BIT, rw, rh);
      gl.bindVertexArray(emptyVao);
      // A screen hook that reads depth (gl/screen-depth-pass.ts) writes the scene colour the temporal resolve, depth of
      // field, bloom and the output pass read. Opaque glass in part B writes depth after the split's first resolve.
      const screen = (scene as { readonly screen?: GlScreen | null }).screen ?? null;
      // The pass chain, in a view it has passes for, and the depth they read.
      let chainRun: GlChainRun | null = null, chainDepth: WebGLTexture | null = null;
      if (chain !== null) {
        // The canvas's targets go with the scene, a view's with its list. Engine.cut ends the single camera's shot
        // only: a view is cut by its list (ViewList.cut).
        chainRun = chain.begin(targets, view === null ? scene.mem : frameMem, view, intoTexture, t.frame, camera,
          view === null ? cuts : 0, taaOn && !!viewRecord?.visibilityValid, rw, rh, w, h, taaOn ? resolve : null);
        if (chain.needsDepth(intoTexture)) {
          if (opaqueDepth === null || (!skip && dyn.glassStart < dyn.opaqueEnd)) opaqueDepth = resolveOpaqueDepth(rw, rh);
          chainDepth = opaqueDepth.handle;
        }
        chainRun.encode(false, samples > 1 ? resolveFbo! : drawFbo!, chainDepth);
      }
      if (!intoTexture && screen?.pass) {
        if (opaqueDepth === null || (!skip && dyn.glassStart < dyn.opaqueEnd)) opaqueDepth = resolveOpaqueDepth(rw, rh);
        uploadBytes += screen.pass.draw(frameMem, targets, samples > 1 ? resolveFbo! : drawFbo!, opaqueDepth.handle, sceneSampler!, rw, rh, view);
      }
      // The temporal resolve, into the scene colour that depth of field, bloom and the output pass read (gl/taa.ts).
      if (taaOn) resolve!.encode(drawFbo!, samples > 1 ? resolveFbo! : drawFbo!, targets, rw, rh);
      if (chainRun !== null) {
        gl.bindVertexArray(emptyVao);
        chainRun.encode(true, samples > 1 ? resolveFbo! : drawFbo!, chainDepth);
      }
      const reps = Math.max(1, Math.min(64, ps.passRepeat | 0));
      if (dofOn && !intoTexture) dofModule!.drawGlDof(dof!, drawFbo!, targets.color!.handle, sceneSampler!, rw, rh, reps);
      if ((bloomOn || exposureOn) && !intoTexture) {
        bloomModule!.drawGlBloom(bloom!, targets.color!.handle, sceneSampler!, bloomOn, exposureOn, Math.min(1, Math.max(0, ps.bloomRadius)), reps);
      }

      // The output pass: the scene (upscaled and sharpened below full scale), depth of field, the bloom mix, vignette, exposure (with
      // the automatic multiplier), tone mapping, sRGB encoding, the LUT, grain and dither into the canvas.
      if (intoTexture) {
        // A view into a texture: its resolved scene colour, scene-linear, into its rectangle of the target, turned over
        // (the target's first row is its top, as a material samples it; the scene's first row is its bottom).
        copyViewColor(view!, w, h);
      } else {
        // With passes after it, the output pass draws into the chain's target, and the chain puts the result on the canvas.
        const display = chainRun?.display ?? null;
        gl.bindFramebuffer(gl.FRAMEBUFFER, display);
        if (view === null || display !== null) gl.viewport(0, 0, w, h);
        // A scene's screen hook draws the pass with its own program (gl/screen-hooks.ts), its parameters bound.
        const outputProgram = screen?.program ?? output!;
        gl.useProgram(outputProgram);
        if (screen !== null) uploadBytes += screen.bind(gl, screen);
        // SplitRequest.show: opaqueColor in place of the scene colour (bloom and depth of field still read the scene).
        bindUnit(0, (shown ?? targets.color!).handle, sceneSampler);
        bindUnit(UNIT_LUT, lut.handle, lutSampler, gl.TEXTURE_3D);
        // Every sampler the program declares, off or on: a unit left as it was may hold an integer table, and the draw is refused.
        const glow = bloom?.levels[0];
        bindUnit(UNIT_BLOOM, (glow ?? white).handle, sceneSampler);
        bindUnit(UNIT_EXPOSURE, glow ? bloom!.state[bloom!.current].handle : white.handle);
        bindUnit(UNIT_DOF, (dof?.textures[2] ?? white).handle, sceneSampler);
        if (view === null || display !== null) gl.drawArrays(gl.TRIANGLES, 0, 3);
        else view.present(outputProgram, transparent);
        if (display !== null) {
          chainRun!.finish(chainDepth, view);
        }
        // The selection's outline, over the canvas: it enters no target a later frame reads.
        (scene as import('./outline-pass.ts').GlOutlined).outline?.draw(targets, camera, t, view, drawFbo!, rw, rh);
      }
      gl.bindVertexArray(null);
      const c2 = performance.now();

      const cpu = stats.cpuMs;
      cpu.frame = c1 - c0 - dyn.msTransforms - dyn.msCull - dyn.msSort - dyn.msWrite - sh.ms;
      cpu.shadow = sh.ms;
      cpu.transforms = dyn.msTransforms;
      cpu.cull = dyn.msCull;
      cpu.sort = dyn.msSort;
      cpu.drawList = dyn.msWrite;
      cpu.encode = c2 - c1;
      cpu.render = c2 - c0;
      let fxDraws = 0, fxTriangles = 0;
      if (fx !== null) {
        // Prepared between c0 and c1: its own split, not the frame setup's (renderer.ts).
        cpu.frame -= fx.ms;
        cpu.particles = fx.ms; fxDraws = fx.draws; fxTriangles = fx.triangles;
      } else if (cpu.particles !== 0 || stats.particles.emitters !== 0) {
        cpu.particles = 0;
        const sp = stats.particles;
        sp.emitters = 0; sp.live = 0; sp.drawn = 0; sp.spawned = 0; sp.dropped = 0; sp.sorted = 0; sp.draws = 0; sp.uploadBytes = 0;
      }
      stats.uploadBytes = uploadBytes;
      stats.width = w; stats.height = h;
      stats.dynamicDraws = dyn.list.count;
      stats.drawCalls = dyn.list.count + lineDraws + fxDraws;
      stats.dynamicTriangles = triangles;
      stats.triangles = triangles + shadowTriangles + fxTriangles;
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
      stats.instances = dyn.visibleItems;
      stats.lights = lightCount(scene.lights);
      stats.textureBytes = mem.textureBytes;
      stats.targetBytes = mem.targetBytes;
      stats.bufferBytes = mem.bufferBytes;
      stats.opaqueColor = split ? 1 : 0;
      stats.opaqueDepth = opaqueDepth !== null ? 1 : 0;
      stats.opaqueColorBytes = targets.opaqueBytes;
      stats.pipelines = counted.linked!;
      lateLinks += counted.linked! - linkedBefore;
      stats.lateCompiles = lateLinks;
      stats.renderScale = scale;
      stats.renderWidth = rw; stats.renderHeight = rh;
      stats.renderScaleMin = dynres.minSeen;
      stats.renderScaleChanges = dynres.changes;
    }

    // Camera views (views-gl.ts), made when a scene first prepares a list (backend.ts lazyViews).
    const viewHost: GlViewHost = {
      record, stats, mem, floatColor, post, programs, notify, white,
      bloom: () => bloom, dof: () => dof, taa: () => taa, renderView, loadBloom: () => loadPost(true, false),
      createTimer: (index) => timer === null ? null : timerModule!.createGlTimer(record, index),
    };

    function releaseScene(scene: GlRenderScene): void {
      if (scene.mem.released) return;
      taa?.releaseScene(scene);
      if (!record.lost) for (const vao of scene.vaos) if (vao !== null) gl.deleteVertexArray(vao);
      scene.vaos.fill(null);
      if (scene.lines !== null) destroyGlLineRenderer(scene.lines);
      scene.environment.users--;
      releaseScope(scene.mem);
    }

    return {
      backend: 'webgl2', gl: record, stats, mem, caps: gpuCaps, post, defaultEnvironment: studioHandle,
      particleHost: { record, programs, features, maxTableRows: caps.maxTextureSize, stats: stats.particles, sampler: particleSampler!, soft: softCapable, notify },
      output: { transparent, fragment: outputFragment, link: linkOutput },
      async createEnvironment(source, options) {
        return environments!.create(source, options);
      },
      holdEnvironment(environment) {
        const binding = environments!.acquire(environment);
        let held = true;
        return () => { if (held) { held = false; binding.users--; } };
      },
      setColorLut(next) {
        // As post-chain.ts setColorLut: null goes back to the neutral LUT at the current size; a new size reallocates.
        const data = next ?? neutralLut(lut.width);
        checkColorLut(data);
        if (record.lost) return;
        if (data.size !== lut.width) {
          release(mem, lut);
          lut = createLut(data);
        } else {
          gl.bindTexture(gl.TEXTURE_3D, lut.handle);
          gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, data.size, data.size, data.size, gl.RGBA, gl.UNSIGNED_BYTE, data.data);
          gl.bindTexture(gl.TEXTURE_3D, null);
        }
        lutNeutral = next === null;
      },
      async createScene(content, options: SceneOptions = {}, decoder) {
        // Effects engine.post has on when the scene loads are ready for its first frame.
        const [{ buildGlScene, resolveContent }] = await Promise.all([
          import('./scene.ts'), loadPost(post.bloom > 0 || post.autoExposure, post.depthOfField, post.taa),
        ]);
        // Scene edits' applier, for an editable scene (see glEdits).
        if (options.editable === true) glEdits ??= await import('./edit-gl.ts');
        // A screen hook (screen-hooks.ts, gl/screen-hooks.ts): checked as WebGPU checks it, its program linked the first
        // time its name is seen and kept for the engine's life; before the scene, so a refusal leaves nothing to free.
        // The hook modules load only for a scene with a screen hook or its parameters (forward-variants.ts).
        const [tools] = usesScreenHook(options) ? await Promise.all([
          import('./screen-hooks.ts'), usesGeometryHooks(options, content.materials) ? loadGlHookTools() : null,
        ]) : [null];
        checkOpen(mem, 'createScene');
        // A list of passes (screen-chain-plan.ts, gl/screen-chain.ts) in place of one hook; its code loads only for it.
        const list = Array.isArray(options.screen) ? options.screen as readonly ScreenPassDesc[] : null;
        const makeScreen = tools === null ? null : await tools.prepareGlScreen(
          options, screenHooks, screenPrograms, linkOutput, outputFragment, programs,
        );
        const makeChain = list === null ? null : await prepareChain(list, options.fog?.space ?? null);
        const sceneMem = createMemory(mem);
        let environment: ReturnType<NonNullable<typeof environments>['acquire']> | undefined;
        let scene: GlRenderScene | undefined;
        try {
          // The chain first: its linked programs are then the scene scope's, which every failure releases.
          const chain = makeChain?.(sceneMem) ?? null;
          checkOpen(mem, 'createScene');
          environment = environments!.acquire(options.environment);
          const built = await buildGlScene(host, sceneMem, resolveContent(content), options, environment, decoder);
          scene = built.scene;
          scene.volumeHost = [record, knobs, floatColor, frame];
          // development only {
          scene.volumeReaders = options.reserveVolumes ? [] : [...built.content.materials ?? [], ...options.particles ?? []];
          // } development only
          if (options.volumes) {
            const { createGlVolumes } = await import('./volume-pass.ts');
            checkOpen(mem, 'createScene');
            scene.volumes = createGlVolumes(scene.volumeHost, scene, options.volumes);
            // development only {
            (await import('../volume-warning.ts')).warnUnfadedBlends(built.content, scene.volumes.fields);
            // } development only
          }
          // The temporal antialiasing movers' programs the scene's instances need (gl/taa.ts), linked with it.
          checkOpen(mem, 'createScene');
          await taa?.forScene(scene);
          checkOpen(mem, 'createScene');
          // An editable scene keeps what its edits need (edit-gl.ts), from the content it was built from.
          if (options.editable === true) glEdits!.initGlEdits(scene, host, built, host.glassFallback());
          // SceneCore.screen, which scene.screen.params writes and the output pass reads (the scene's own fields are gl/scene.ts's).
          (scene as { screen?: GlScreen | null }).screen = makeScreen?.(record, sceneMem) ?? null;
          (scene as GlChained).chain = chain;
          return scene;
        } catch (error) {
          if (scene !== undefined) releaseScene(scene);
          else { if (environment !== undefined) environment.users--; releaseScope(sceneMem); }
          throw error;
        }
      },
      allocateJoints(scene, count) {
        return allocateJointRange(scene, count, (joints) => {
          growGlTable(record, scene.mem, scene.jointTable, joints.length / 4, caps.maxTextureSize);
          writeGlTable(gl, scene.jointTable, 0, joints.buffer, 0, joints.byteLength);
        });
      },
      createLines: (scene, desc, options) => createGlLineSet(scene.lines!, desc, options),
      renderFrame,
      cut: () => { cuts++; taa?.cut(); },
      views: lazyViews(() => import('./views-gl.ts'), (m) => m.createGlViews(viewHost)),
      finishFrameStats(clock) {
        stats.frame = clock.frame;
        stats.frameMs = clock.frameMs;
        recordFrame(stats, history);
      },
      // Scene edits (RFC 22): edit-gl.ts, for the fields GL_EDIT_FIELDS lists; the others are refused by name.
      // Only an editable scene is edited, and its createScene loaded the applier.
      prepareEdit: (scene, plan) => glEdits!.prepareGlEdit(scene, plan, taa),
      publishEdit: (scene, prepared, plan) => glEdits!.publishGlEdit(scene, prepared as GlPreparedEdit, plan),
      discardEdit: (prepared) => glEdits!.discardGlEdit(prepared as GlPreparedEdit),
      textureSize: (scene, index) => {
        const t = scene.textures[index];
        return t === undefined ? null : [t.width, t.height];
      },
      releaseScene,
      release() {
        released = true;
        releaseScope(mem);
        deleteObjects();
        destroyGl(record);
      },
    };
  } catch (error) {
    releaseScope(mem);
    deleteObjects();
    throw error;
  }
}
