// The WebGL 2 renderer (docs/development/plan-0.6.0.md, milestones 3 and 4) behind the engine's RenderBackend
// interface. A frame does on GL what renderer.ts renderFrame does on WebGPU for the content gl/scene.ts accepts:
// the same camera update and frame uniform, the same dynamic set prepare (cull, sort, draw list, uploads through
// the set's GL stores), then one pass over the draw list into a scene-linear target, with the scene's points and
// lines (gl/lines.ts) between its opaque and blended items, and the output pass to the canvas. With glass in view, and
// on request (SceneCore.split), that pass splits around a blit of its colour into opaqueColor, which the glass refracts
// (through its mip chain when it is rough: drawGlassMips), as forward-pass.ts splits on WebGPU.
// Depth is reverse-Z as on WebGPU: cleared to 0, tested greater-or-equal, with the vertex stages turning
// WebGPU's clip depth into GL's (shaders/gl/common.glsl.ts glClip).
//
// Lit surfaces take the scene's lights (the flat walk), baked lightmaps where an instance has them (UNIT_LIGHTMAPS),
// and the default studio environment, whose cube and the scenes' ambient cubes gl/environment.ts makes. Shadowed lights draw their views first (drawShadows: the tiles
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
import { checkGlError, destroyGl, linkProgram, type Gl } from '../../gpu/gl.ts';
import {
  checkOpen, createGlBuffer, createGlRenderbuffer, createGlTexture, createMemory, release, releaseScope, type GlBuffer, type GlRenderbuffer,
  type GlTexture, type GpuMemory,
} from '../../gpu/resources.ts';
import { ALL_VISIBILITY } from '../../scene/views.ts';
import type { GlViewDestination, GlViewHost } from './views-gl.ts';
import { updateCameraSize, type Camera } from '../../scene/camera.ts';
import { OUTPUT_VERTEX_GLSL, outputFragmentGlsl } from '../../../shaders/gl/output.glsl.ts';
import {
  FORWARD_UNITS, FRAGMENT_SAMPLERS, UNIT_AMBIENT, UNIT_BASE, UNIT_EMISSIVE, UNIT_ENVIRONMENT, UNIT_INSTANCES, UNIT_JOINTS, UNIT_LIGHTS, UNIT_MATERIALS,
  UNIT_ENV_BRDF, UNIT_LIGHTMAPS, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS, UNIT_NORMAL, UNIT_ORDER, UNIT_ORM, UNIT_SHADOW, UNIT_SPECULAR, UNIT_SPECULAR_COLOR,
  UNIT_CLEARCOAT, UNIT_CLEARCOAT_NORMAL, UNIT_CLEARCOAT_ROUGHNESS, UNIT_HOOK_TEXTURES, UNIT_OPAQUE_COLOR, UNIT_VOLUME_COLOR, UNIT_VOLUME_INTERVAL, UNIT_THICKNESS, UNIT_TRANSMISSION,
  UNIT_TRANSFORMS,
} from '../../../shaders/gl/forward.glsl.ts';
import { PARTICLE_UNITS } from '../../../shaders/gl/particle-units.glsl.ts';
import type { ParticleStats } from '../stats.ts';
import { lazyViews, type FrameTime, type RenderBackend } from '../backend.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../draw-list.ts';
import { prepareDynamic, roughGlassVisible, STORE_ORDER, STORE_RECORDS, STORE_TRANSFORMS } from '../dynamic-draws.ts';
import { mipCount } from '../../gpu/texture-levels.ts';
import type { Environment } from '../environments.ts';
import { createFeatureTable } from '../forward-variants.ts';
import {
  F_CAMERA, F_COUNTS, F_DIRECTIONAL, F_SHADOW_ATLAS, F_EXPOSURE, F_INV_VIEW_PROJ, F_LAYERS, F_OUTPUT, F_POST, F_PROJ, F_TIME, F_VIEW, F_VIEW_PROJ,
  F_VIEWPORT, FRAME_FLOATS, FrameFogStruct, FrameStruct, LIGHT_LAYERS,
} from '../frame-uniforms.ts';
import { writeFogUniforms } from '../fog.ts';
import { allocateJointRange, JOINT_FLOATS } from '../joints.ts';
import { LIGHT_FLOATS } from '../lights.ts';
import { allocatedSize, clampDynRes, createDynRes, dynResFrame, fixedRenderScale, renderedSize, type DynResConfig } from '../post-dynres.ts';
import { checkColorLut, LUT_DEFAULT_SIZE, neutralLut, type ColorLut } from '../post-lut.ts';
import {
  createPostFrame, createPostSettings, FLAG_AUTO_EXPOSURE, FLAG_BLOOM, FLAG_DEBUG_RAMP, FLAG_DISPLAY_COLOR, FLAG_DITHER, FLAG_GRAIN, FLAG_LUT,
  FLAG_SHARPEN, FLAG_DOF, FLAG_VIGNETTE, POST_FLOATS, PostStruct,
  settingsFlags,
  toneMapperId, writePostUniforms, type PostSettings,
} from '../post-settings.ts';
import { sceneToDisplay } from '../post-tonemap.ts';
import type { QualityKnobs } from '../quality.ts';
import type { SceneOptions } from '../renderer.ts';
import type { ScreenHookDef } from '../screen-hooks.ts';
import { SCREEN_PARAMS_BINDING, SCREEN_PARAMS_BLOCK } from '../hook-core.ts';
import { glHookTools, loadGlHookTools } from '../hook-tools.ts';
import type { GlScreen } from './screen-hooks.ts';
import { SHADOW_CONSTANT_BIAS } from '../shadow-views.ts';
import { createStats, createStatsHistory, recordFrame } from '../stats.ts';
import { createGlStudio, prepareGlAmbient, type GlStudio } from './environment.ts';
import { createGlEnvironmentStore, type GlEnvironmentStore } from './environments.ts';
// Bloom with auto exposure and depth of field load with the first scene or frame that turns them on (loadPost).
import type { GlBloom } from './bloom.ts';
import type { GlDof } from './dof.ts';
import { createGlLineSet, destroyGlLineRenderer, encodeGlLines } from './lines.ts';
import { createGlPrograms, deleteGlPrograms, FRAME_BINDING, POST_BINDING, type GlDepthProgram, type GlForwardProgram, type GlPrograms } from './programs.ts';
import { bindVao, buildGlScene, pointVao, type GlRenderScene, type GlSceneHost } from './scene.ts';
import type { GlPreparedEdit } from './edit-gl.ts';
import { resolveContent } from '../content-defaults.ts';
import { createDepthArray, createShadowSampler, prepareGlShadows } from './shadows.ts';
import { growGlTable, writeGlTable } from './tables.ts';

export interface GlBackend extends RenderBackend<GlRenderScene> {
  readonly backend: 'webgl2';
  readonly gl: Gl;
  /** What a scene's particles are made with (src/fx/particles-gl.ts); the engine sets them as the scene's effects. */
  readonly particleHost: GlParticleHost;
}

/** What the renderer gives a scene's particles (src/fx/particles-gl.ts). */
export interface GlParticleHost {
  readonly record: Gl;
  readonly programs: GlPrograms;
  /** MAX_TEXTURE_SIZE: the most rows a table can have. */
  readonly maxTableRows: number;
  /** The renderer's stats.particles, which the CPU side writes every frame. */
  readonly stats: ParticleStats;
  /** The sprites' sampler (particle-gpu.ts's: linear, clamped, trilinear). */
  readonly sampler: WebGLSampler;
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
interface Targets {
  width: number;
  height: number;
  /** Single-sample scene colour, read by the output pass (the resolve target with MSAA). */
  color: GlTexture | null;
  /** Multisampled colour (null without MSAA). */
  colorMs: GlRenderbuffer | null;
  depth: GlRenderbuffer | null;
  /**
   * opaqueColor (ARCHITECTURE §20, Frame slots): part A's colour on a frame that splits the main pass, resolved under
   * MSAA. Made by the first frame that splits, at the targets' size; a resize drops it and the next split remakes it.
   */
  opaque: GlTexture | null;
  /** A framebuffer on each of opaqueColor's levels past 0, which the glass mip chain draws (index level − 1). */
  opaqueLevels: WebGLFramebuffer[];
  /** opaqueColor's bytes, every level (0 while it is not allocated). */
  opaqueBytes: number;
  /** Part A's depth, single-sampled, for a part-B reader (a soft particle): made by the first frame one is in view. */
  opaqueDepth: GlTexture | null;
}

/**
 * What a camera view draws with of its own (gl/views-gl.ts): the frame's targets, framebuffers, post textures and
 * exposure state, and the scope they are allocated in; renderView swaps them with the engine's for the view's frame.
 */
interface GlViewState {
  mem: GpuMemory;
  targets: Targets;
  drawFbo: WebGLFramebuffer;
  resolveFbo: WebGLFramebuffer;
  opaqueFbo: WebGLFramebuffer;
  opaqueDepthFbo: WebGLFramebuffer;
  /** The framebuffer on the view target a view into a texture copies its colour to (made by gl/views-gl.ts). */
  targetFbo: WebGLFramebuffer | null;
  bloom: GlBloom | null;
  dof: GlDof | null;
  exposureWasOn: boolean;
}

/**
 * Fails, naming the limit, when the context cannot run the forward programs: their samplers per stage and units in all
 * (FORWARD_UNITS), and the frame uniform block. WebGL 2 promises all of these (16 per stage, 32 in all, 16 KiB), so
 * only a context below the specification fails here, at engine creation instead of at its first draw.
 */
function checkLimits(gl: WebGL2RenderingContext): void {
  const limit = (name: 'MAX_TEXTURE_IMAGE_UNITS' | 'MAX_VERTEX_TEXTURE_IMAGE_UNITS' | 'MAX_COMBINED_TEXTURE_IMAGE_UNITS' | 'MAX_UNIFORM_BLOCK_SIZE', need: number): void => {
    const have = gl.getParameter(gl[name]) as number;
    if (!(have >= need)) fail(`WebGL 2 ${name} is ${have}; the 3D renderer needs ${need}`);
  };
  // The vertex stage's tables (instances, transforms, draw order, joints) and the morph tables.
  limit('MAX_VERTEX_TEXTURE_IMAGE_UNITS', UNIT_MATERIALS + 2);
  limit('MAX_TEXTURE_IMAGE_UNITS', FRAGMENT_SAMPLERS);
  // The forward and output passes' units, then the particle programs' (shaders/gl/particles.glsl.ts).
  limit('MAX_COMBINED_TEXTURE_IMAGE_UNITS', Math.max(UNIT_DOF + 1, PARTICLE_UNITS));
  limit('MAX_UNIFORM_BLOCK_SIZE', FrameFogStruct.size);
}

export interface GlBackendOptions {
  /**
   * A transparent canvas (EngineOptions.transparent; the context was made with alpha): the scene clears to alpha 0
   * and the output pass writes premultiplied colour and its coverage.
   */
  transparent?: boolean;
}

/**
 * The WebGL 2 renderer on `record`. A failure releases what it made; the caller lets go of the context
 * (destroyGl), as with the 2D renderer.
 */
export async function createGlBackend(record: Gl, knobs: QualityKnobs, options: GlBackendOptions = {}): Promise<GlBackend> {
  const transparent = options.transparent ?? false;
  const gl = record.gl, caps = record.caps, mem = createMemory();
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
    samplers.clear();
    screenPrograms.clear();
    opaqueLevels.length = 0;
    drawFbo = null; resolveFbo = null; opaqueFbo = null; opaqueDepthFbo = null; emptyVao = null; output = null; studioSampler = null; shadowSampler = null; lutSampler = null; sceneSampler = null; opaqueSampler = null; mipSampler = null; particleSampler = null; bloom = null;
    dof = null;
  }

  try {
    checkLimits(gl);
    const colorFormat = floatColor ? gl.RGBA16F : gl.SRGB8_ALPHA8;
    const colorBytes = floatColor ? 8 : 4;
    // The samples the colour format allows, at most the tier's.
    const formatSamples = gl.getInternalformatParameter(gl.RENDERBUFFER, colorFormat, gl.SAMPLES) as Int32Array | null | undefined;
    const maxSamples = formatSamples?.[0] ?? 0;
    const samples = knobs.msaa > 1 && maxSamples >= knobs.msaa ? knobs.msaa : 1;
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

    // The frame uniform: std140 places FrameStruct's fields where WGSL does (struct-layout.ts glslBlock).
    // Sized for the fog programs' block (FrameFogStruct); the fog field is uploaded only for a scene with fog.
    const frameBuffer: GlBuffer = createGlBuffer(record, mem, 'frame uniforms', FrameFogStruct.size, gl.UNIFORM_BUFFER);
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
    // The colour LUT (post-chain.ts): neutral at the default size until Engine.setColorLut, and not sampled while neutral.
    lutSampler = gl.createSampler() ?? fail('WebGL could not create the LUT sampler (context lost?)');
    gl.samplerParameteri(lutSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(lutSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(lutSampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(lutSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(lutSampler, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    let lut = createLut(neutralLut(LUT_DEFAULT_SIZE)), lutNeutral = true;
    // The output pass's upscaling tap filters the scene colour (output-pass.ts's sampler).
    sceneSampler = gl.createSampler() ?? fail('WebGL could not create the scene sampler (context lost?)');
    gl.samplerParameteri(sceneSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(sceneSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(sceneSampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(sceneSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Glass reads opaqueColor through it (forward-pass.ts's 'opaque colour' sampler): clamped, trilinear.
    opaqueSampler = gl.createSampler() ?? fail('WebGL could not create the opaque colour sampler (context lost?)');
    gl.samplerParameteri(opaqueSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.samplerParameteri(opaqueSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(opaqueSampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(opaqueSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // The glass mip chain reads its source level (the texture's base level while it draws) through it, bilinear.
    mipSampler = gl.createSampler() ?? fail('WebGL could not create the glass mip sampler (context lost?)');
    gl.samplerParameteri(mipSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(mipSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(mipSampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(mipSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Particle sprites (particle-gpu.ts's sampler): clamped, trilinear.
    particleSampler = gl.createSampler() ?? fail('WebGL could not create the particle sampler (context lost?)');
    gl.samplerParameteri(particleSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.samplerParameteri(particleSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(particleSampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(particleSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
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
      const needTaa = wantTaa && floatColor && (postQueued & LOAD_TAA) === 0;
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
          const made = await taaModule.createGlTaa(record, frameMem, post, programs, notify, () => released || record.lost);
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
    }
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // forward-pipelines.ts PREMULTIPLIED, the only blend state
    gl.cullFace(gl.BACK);
    checkGlError(gl, 'WebGL 2 renderer setup');

    const stats = createStats(), history = createStatsHistory();
    // Programs linked inside frames, which stall the frame that links them (stats.lateCompiles, WebGPU's late pipeline
    // creations): what programs.linked grew by over each renderFrame. Load work links between frames.
    let lateLinks = 0;
    stats.msaa = samples;
    stats.colorFormat = floatColor ? 'rgba16float' : 'rgba8unorm-srgb';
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
      // BC7 and BC5, the block formats packs carry (gpu/resources.ts BlockFormat), need both extensions.
      bc: caps.bptc && caps.rgtc, astc: false, etc2: false, timestampQuery: false, hdrCompact: false, floatFilter: caps.floatLinear,
      vendor: caps.vendor, architecture: caps.renderer, isFallbackAdapter: caps.isSoftware,
      // Temporal antialiasing with float colour targets (gl/taa.ts).
      taa: floatColor,
    };
    let targets: Targets = { width: 0, height: 0, color: null, colorMs: null, depth: null, opaque: null, opaqueLevels, opaqueBytes: 0, opaqueDepth: null };
    // Where the frame's targets and post textures are allocated: the engine's scope, or a camera view's while it draws.
    let frameMem: GpuMemory = mem;
    let mipsProbed = false;
    const clear = new Float32Array(4), clearDepth = new Float32Array(1), displayClear = new Float64Array(3);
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
      gl.activeTexture(gl.TEXTURE0 + UNIT_OPAQUE_COLOR);
      gl.bindTexture(gl.TEXTURE_2D, opaque.handle);
      gl.bindSampler(UNIT_OPAQUE_COLOR, mipSampler);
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
        // Once: WebGL refuses a draw it takes for a feedback loop (INVALID_OPERATION) instead of drawing it.
        mipsProbed = true;
        const error = gl.getError();
        if (error !== gl.NO_ERROR) reportFrame(`glass mip chain: WebGL error 0x${error.toString(16)}; rough glass may look sharp`);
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

    /** Binds a table texture to a unit, without a sampler object (one that filters would make it read zeros). */
    function bindUnit(unit: number, texture: WebGLTexture): void {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.bindSampler(unit, null);
    }

    function bindMaterialTexture(unit: number, texture: WebGLTexture, sampler: WebGLSampler): void {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.bindSampler(unit, sampler);
    }

    /** The scene's morph target tables, for the vertex stages of its morph programs (a scene without them has none). */
    function bindMorph(scene: GlRenderScene): void {
      if (scene.morph === null) return;
      bindUnit(UNIT_MORPH_DELTAS, scene.morph.deltas.texture.handle);
      bindUnit(UNIT_MORPH_BLOCKS, scene.morph.blocks.texture.handle);
    }

    /** Draws [begin, end) of the scene's dynamic draw list; returns the triangle count. Allocation-free. */
    function drawList(scene: GlRenderScene, begin: number, end: number): number {
      const dyn = scene.dynamic, d = dyn.list.data, g = scene.arena.geometry, variants = scene.variants, layouts = programs.layouts;
      const groups = scene.materials.bindGroups, stretchBase = dyn.capacity * 2;
      let pipeline = -1, group = -1, vaoKey = -1, cull = -1, mirror = -1, blend = -1, first = -1, triangles = 0, programBase = -1, stream = 0;
      let program: GlForwardProgram | null = null;
      for (let i = begin; i < end; i++) {
        const o = i * DRAW_FIELDS;
        const p = d[o + D_PIPELINE], b = d[o + D_BIND_GROUP], geo = d[o + D_GEOMETRY];
        if (p !== pipeline) {
          pipeline = p;
          const v = variants[p];
          // A hook that reads vertex attributes draws with its stream beside the mesh's (gl/scene.ts bindVao).
          stream = v.hook !== null ? scene.hookSlot[v.hook.id] : 0;
          if (v.program !== program) {
            program = v.program;
            gl.useProgram(program.program);
            if ((scene.forwardMode & 2) !== 0 && v.exactGlass) {
              gl.activeTexture(gl.TEXTURE0 + UNIT_OPAQUE_COLOR);
              gl.bindTexture(gl.TEXTURE_2D, targets.opaque!.handle);
              gl.bindSampler(UNIT_OPAQUE_COLOR, opaqueSampler);
            }
            if (v.volumeCoverage) {
              const coverage = scene.volumes!.coverage!;
              const colorUnit = v.volumeCoverage === 1 ? UNIT_VOLUME_COLOR : UNIT_OPAQUE_COLOR;
              gl.activeTexture(gl.TEXTURE0 + colorUnit);
              gl.bindTexture(gl.TEXTURE_2D, coverage[0]);
              gl.bindSampler(colorUnit, null);
              gl.activeTexture(gl.TEXTURE0 + UNIT_VOLUME_INTERVAL);
              gl.bindTexture(gl.TEXTURE_2D, coverage[1]);
              gl.bindSampler(UNIT_VOLUME_INTERVAL, null);
            }
            first = -1;
            programBase = -1;
            if (program.stretchBase !== null) gl.uniform1ui(program.stretchBase, stretchBase);
          }
          const c = v.cull ? 1 : 0, m = v.mirror ? 1 : 0, bl = v.blend ? 1 : 0;
          if (c !== cull) { cull = c; if (c === 1) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE); }
          if (m !== mirror) { mirror = m; gl.frontFace(m === 1 ? gl.CW : gl.CCW); }
          if (bl !== blend) {
            blend = bl;
            if (bl === 1) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
            gl.depthMask(bl === 0);
          }
        }
        if (b !== group) {
          group = b;
          const mg = groups[b];
          gl.activeTexture(gl.TEXTURE0 + UNIT_BASE);
          gl.bindTexture(gl.TEXTURE_2D, mg.base !== null ? mg.base.handle : white.handle);
          gl.bindSampler(UNIT_BASE, mg.sampler);
          // A slot the material leaves empty is not declared by its program: what that unit holds is never read.
          if (mg.normal !== null) bindMaterialTexture(UNIT_NORMAL, mg.normal.handle, mg.sampler);
          if (mg.orm !== null) bindMaterialTexture(UNIT_ORM, mg.orm.handle, mg.sampler);
          if (mg.emissive !== null) bindMaterialTexture(UNIT_EMISSIVE, mg.emissive.handle, mg.sampler);
          if (mg.specular !== null) bindMaterialTexture(UNIT_SPECULAR, mg.specular.handle, mg.sampler);
          if (mg.specularColor !== null) bindMaterialTexture(UNIT_SPECULAR_COLOR, mg.specularColor.handle, mg.sampler);
          if (mg.transmission !== null) bindMaterialTexture(UNIT_TRANSMISSION, mg.transmission.handle, mg.sampler);
          if (mg.thickness !== null) bindMaterialTexture(UNIT_THICKNESS, mg.thickness.handle, mg.sampler);
          // A coat's maps (a coat is never glass: the first two share the glass maps' units, bound again here).
          if (mg.clearcoat !== null) bindMaterialTexture(UNIT_CLEARCOAT, mg.clearcoat.handle, mg.sampler);
          if (mg.clearcoatRoughness !== null) bindMaterialTexture(UNIT_CLEARCOAT_ROUGHNESS, mg.clearcoatRoughness.handle, mg.sampler);
          if (mg.clearcoatNormal !== null) bindMaterialTexture(UNIT_CLEARCOAT_NORMAL, mg.clearcoatNormal.handle, mg.sampler);
          // A hook's textures, with the material's sampler, white where it gives none (UNIT_HOOK_TEXTURES onward).
          for (let t = 0; t < mg.hookTextures.length; t++) bindMaterialTexture(UNIT_HOOK_TEXTURES + t, (mg.hookTextures[t] ?? white).handle, mg.sampler);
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
        const n = d[o + D_INSTANCE_COUNT], count = g.indexCount[geo];
        gl.drawElementsInstanced(gl.TRIANGLES, count, f === 0 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, g.firstIndex[geo] * (f === 0 ? 2 : 4), n);
        triangles += (count / 3) * n;
      }
      return triangles;
    }

    /**
     * The shadow pass: each view prepareGlShadows chose (updateList), its tile cleared under the scissor and its
     * casters drawn with the depth programs. Returns the triangle count. Allocation-free.
     */
    function drawShadows(scene: GlRenderScene): number {
      const sh = scene.shadows;
      sh.passes = 0;
      if (sh.updateCount === 0) return 0;
      const dyn = scene.dynamic, g = scene.arena.geometry, variants = scene.variants, layouts = programs.layouts;
      const groups = scene.materials.bindGroups, stretchBase = dyn.capacity * 2, tables = dyn.stores.tables;
      // The atlas is not left on the unit the forward programs sample it from while the pass draws into it.
      gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, emptyAtlas.handle);
      bindUnit(UNIT_INSTANCES, tables[STORE_RECORDS].texture.handle);
      bindUnit(UNIT_TRANSFORMS, tables[STORE_TRANSFORMS].texture.handle);
      bindUnit(UNIT_ORDER, sh.orderTable!.texture.handle);
      bindUnit(UNIT_JOINTS, scene.jointTable.texture.handle);
      bindUnit(UNIT_MATERIALS, scene.materials.params.texture.handle);
      bindMorph(scene);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.GEQUAL);
      gl.depthMask(true);
      gl.enable(gl.SCISSOR_TEST);
      // shadow-pipelines.ts DEPTH_STATE: no slope-scaled bias (GL's factor), as the receivers' offset towards the light
      // scales with their slope (shadow-sample.glsl.ts offsetLookup), and the constant one (units, 0).
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(0, SHADOW_CONSTANT_BIAS);
      let page = -1, triangles = 0;
      for (let i = 0; i < sh.updateCount; i++) {
        const v = sh.updateList[i];
        if (sh.page[v] !== page) { page = sh.page[v]; gl.bindFramebuffer(gl.FRAMEBUFFER, sh.framebuffers[page]); }
        const x = sh.x[v], y = sh.y[v], size = sh.size[v];
        gl.viewport(x, y, size, size);
        gl.scissor(x, y, size, size);
        gl.clearBufferfv(gl.DEPTH, 0, clearDepth);
        sh.passes++;
        const list = sh.lists[v], d = list.data, viewProj = sh.viewProjOf[v];
        // Uniforms belong to a program: each view sets its matrix again on the programs it uses.
        let pipeline = -1, group = -1, vaoKey = -1, first = -1, programBase = -1, stream = 0;
        let program: GlDepthProgram | null = null;
        for (let k = 0; k < list.count; k++) {
          const o = k * DRAW_FIELDS;
          const p = d[o + D_PIPELINE], b = d[o + D_BIND_GROUP], geo = d[o + D_GEOMETRY];
          if (p !== pipeline) {
            pipeline = p;
            const depth = variants[p].depth!, hook = variants[p].hook;
            stream = hook !== null ? scene.hookSlot[hook.id] : 0;
            if (depth !== program) {
              program = depth;
              gl.useProgram(depth.program);
              gl.uniformMatrix4fv(depth.viewProj, false, viewProj);
              if (depth.stretchBase !== null) gl.uniform1ui(depth.stretchBase, stretchBase);
              // A casting vertex hook's time and material stride (gl/hooks.ts hookDepthGlsl; WebGPU's view uniform).
              if (depth.hook !== null) gl.uniform4f(depth.hook, frame[F_TIME], scene.materials.count, scene.fieldLayout?.vec4s ?? 0, 0);
              first = -1;
              programBase = -1;
            }
          }
          if (b !== group) {
            group = b;
            const mg = groups[b];
            gl.activeTexture(gl.TEXTURE0 + UNIT_BASE);
            gl.bindTexture(gl.TEXTURE_2D, mg.base !== null ? mg.base.handle : white.handle);
            gl.bindSampler(UNIT_BASE, mg.sampler);
            // A casting vertex hook samples its textures in the depth pass too (textureSampleLevel).
            for (let t = 0; t < mg.hookTextures.length; t++) bindMaterialTexture(UNIT_HOOK_TEXTURES + t, (mg.hookTextures[t] ?? white).handle, mg.sampler);
          }
          const l = g.layout[geo], f = g.indexFormat[geo], key = (stream * 2 + l) * 2 + f;
          if (key !== vaoKey) { vaoKey = key; bindVao(scene, gl, layouts, l, f, stream); }
          const base = g.baseVertex[geo];
          if (scene.vaoBase[key] !== base) {
            pointVao(scene, gl, layouts, l, base, stream);
            scene.vaoBase[key] = base;
          }
          if (program!.baseVertex !== null && base !== programBase) { programBase = base; gl.uniform1i(program!.baseVertex, base); }
          const fi = d[o + D_FIRST_INSTANCE];
          if (fi !== first) { first = fi; gl.uniform1ui(program!.firstInstance, fi); }
          const n = d[o + D_INSTANCE_COUNT], count = g.indexCount[geo];
          gl.drawElementsInstanced(gl.TRIANGLES, count, f === 0 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, g.firstIndex[geo] * (f === 0 ? 2 : 4), n);
          triangles += (count / 3) * n;
        }
        sh.draws += list.count;
      }
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.disable(gl.SCISSOR_TEST);
      return triangles;
    }

    // Camera views (gl/views-gl.ts): the view a frame draws as, null for a single-camera frame. Each view draws with
    // targets, framebuffers and post state of its own (GlViewState), swapped in for its frame, and into its destination:
    // a rectangle of the canvas (the frame's first canvas view clears the canvas) or of a view target.
    let view: GlViewDestination | null = null;
    const outputOrigins = new Map<WebGLProgram, { origin: WebGLUniformLocation | null; top: WebGLUniformLocation | null }>();

    /** A view's bloom and depth of field: the engine's programs with a chain of the view's own, made at its first frame. */
    const viewBloom = (b: GlBloom): GlBloom => ({ ...b, levels: [], framebuffers: [], width: 0, height: 0, canvasWidth: 0, canvasHeight: 0, state: [], stateFramebuffers: [], current: 0 });
    const viewDof = (d: GlDof): GlDof => ({ ...d, textures: [], framebuffers: [], canvasWidth: 0, canvasHeight: 0, depth: null, depthFramebuffer: null });

    /** A view's own targets, framebuffers and post state; the programs are the engine's. */
    function createViewState(viewMem: GpuMemory): GlViewState {
      const fbo = (): WebGLFramebuffer => gl.createFramebuffer() ?? fail('WebGL could not create a view framebuffer (context lost?)');
      return {
        mem: viewMem, drawFbo: fbo(), resolveFbo: fbo(), opaqueFbo: fbo(), opaqueDepthFbo: fbo(), targetFbo: null, exposureWasOn: false,
        targets: { width: 0, height: 0, color: null, colorMs: null, depth: null, opaque: null, opaqueLevels: [], opaqueBytes: 0, opaqueDepth: null },
        bloom: bloom === null ? null : viewBloom(bloom),
        dof: dof === null ? null : viewDof(dof),
      };
    }

    /** Exchanges the frame's targets and post state with `v`'s (a view's going in, the engine's coming back). */
    function swapViewState(v: GlViewState): void {
      [targets, v.targets] = [v.targets, targets];
      [frameMem, v.mem] = [v.mem, frameMem];
      [drawFbo, v.drawFbo] = [v.drawFbo, drawFbo!];
      [resolveFbo, v.resolveFbo] = [v.resolveFbo, resolveFbo!];
      [opaqueFbo, v.opaqueFbo] = [v.opaqueFbo, opaqueFbo!];
      [opaqueDepthFbo, v.opaqueDepthFbo] = [v.opaqueDepthFbo, opaqueDepthFbo!];
      [bloom, v.bloom] = [v.bloom, bloom];
      [dof, v.dof] = [v.dof, dof];
      [exposureWasOn, v.exposureWasOn] = [v.exposureWasOn, exposureWasOn];
    }

    /** One view's frame: renderFrame with the view's state and destination. */
    function renderView(scene: GlRenderScene, camera: Camera, t: FrameTime, dest: GlViewDestination, state: GlViewState): void {
      // A view into a texture copies through a framebuffer on its target, made the first time it draws.
      if (dest.texture !== null && state.targetFbo === null) {
        state.targetFbo = gl.createFramebuffer() ?? fail('WebGL could not create a view target framebuffer (context lost?)');
        gl.bindFramebuffer(gl.FRAMEBUFFER, state.targetFbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dest.texture.handle, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      dest.targetFbo = state.targetFbo;
      // Bloom or depth of field loaded after the view was made (loadPost): the view takes them now.
      if (state.bloom === null && bloom !== null) state.bloom = viewBloom(bloom);
      if (state.dof === null && dof !== null) state.dof = viewDof(dof);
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

    /** Deletes a view's framebuffers; its textures and renderbuffers go with its memory scope (gl/views-gl.ts). */
    function deleteViewState(v: GlViewState): void {
      if (record.lost) return;
      for (const f of [v.drawFbo, v.resolveFbo, v.opaqueFbo, v.opaqueDepthFbo, v.targetFbo, ...v.targets.opaqueLevels]) gl.deleteFramebuffer(f);
      if (v.bloom !== null) for (const f of [...v.bloom.framebuffers, ...v.bloom.stateFramebuffers]) gl.deleteFramebuffer(f);
      if (v.dof !== null) for (const f of [...v.dof.framebuffers, v.dof.depthFramebuffer]) gl.deleteFramebuffer(f);
      v.targets.opaqueLevels.length = 0;
    }

    /** A view into a texture: the resolved scene colour into its rectangle, the rows turned over. */
    function copyViewColor(dest: GlViewDestination, w: number, h: number): void {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, samples > 1 ? resolveFbo : drawFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dest.targetFbo);
      gl.blitFramebuffer(0, 0, w, h, dest.x, dest.y + h, dest.x + w, dest.y, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    /** A canvas view's output rectangle (GL counts rows from the bottom); the frame's first canvas view clears the canvas. */
    function viewOutputRect(dest: GlViewDestination): void {
      const y = gl.drawingBufferHeight - dest.y - dest.height;
      if (dest.clear) {
        gl.disable(gl.SCISSOR_TEST);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.viewport(dest.x, y, dest.width, dest.height);
      gl.scissor(dest.x, y, dest.width, dest.height);
      gl.enable(gl.SCISSOR_TEST);
    }

    /**
     * The output program's view uniforms (output.glsl.ts): where the rectangle starts in the window, so a full-size view
     * reads its own texel, and the canvas height its pixel positions count from (as WebGPU's position is the canvas's).
     */
    function viewOutputOrigin(program: WebGLProgram, dest: GlViewDestination, h: number): void {
      let u = outputOrigins.get(program);
      if (u === undefined) {
        u = { origin: gl.getUniformLocation(program, 'outputOrigin'), top: gl.getUniformLocation(program, 'outputTop') };
        outputOrigins.set(program, u);
      }
      gl.uniform2i(u.origin, dest.x, gl.drawingBufferHeight - dest.y - h);
      gl.uniform1f(u.top, gl.drawingBufferHeight);
    }

    /** After a canvas view's output: the uniforms and the scissor as a single-camera frame expects them. */
    function endViewOutput(program: WebGLProgram): void {
      const u = outputOrigins.get(program)!;
      gl.uniform2i(u.origin, 0, 0);
      gl.uniform1f(u.top, 0);
      gl.disable(gl.SCISSOR_TEST);
    }

    function renderFrame(scene: GlRenderScene, camera: Camera, t: FrameTime): void {
      const before = drawingScene;
      drawingScene = scene;
      try {
        drawFrame(scene, camera, t);
      } catch (error) {
        if (error !== frameStopped) throw error;
      } finally {
        drawingScene = before;
      }
    }

    function drawFrame(scene: GlRenderScene, camera: Camera, t: FrameTime): void {
      const c0 = performance.now();
      stats.gpuErrors = record.errorCount;
      // After a loss nothing reaches the context: the game destroys the engine and starts a new one once it is restored.
      if (record.lost) return;
      const linkedBefore = programs.linked;
      // The drawing buffer, not the canvas attributes: a browser may give a smaller buffer than asked for. A camera view
      // (gl/views-gl.ts) draws at its rectangle's size; one into a texture at full scale, its colour copied out as it is.
      const w = view === null ? gl.drawingBufferWidth : view.width, h = view === null ? gl.drawingBufferHeight : view.height;
      const intoTexture = view !== null && view.texture !== null;
      fitTargets(intoTexture ? w : allocatedSize(w, maxScale), intoTexture ? h : allocatedSize(h, maxScale));
      const ps = post;
      dynresConfig.targetMs = ps.targetGpuMs > 0 ? ps.targetGpuMs : 14;
      // Views draw at the fixed render scale: the frame-time controller is the single-camera frame's.
      if (view !== null) scale = intoTexture ? 1 : fixedRenderScale(ps.renderScale, maxScale);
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
      reportPost(ps);
      // Temporal antialiasing turned on: its code loads (loadPost), and the canvas frames after draw it.
      const taaOn = ps.taa && view === null && taa !== null;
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
      // Temporal antialiasing jitters what the shaders read only, over the camera's: the Camera stays unjittered.
      if (view === null) taa?.begin(scene, camera, rw, rh, f, stats.taa, taaOn);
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
      const v = camera.view, ortho = camera.proj[15] !== 0;
      prepareDynamic(
        dyn, scene.arena, camera.planes, camera.position[0], camera.position[1], camera.position[2], scene.hasBlendedGlass,
        ortho ? -v[2] : 0, ortho ? -v[6] : 0, ortho ? -v[10] : 0, view === null ? ALL_VISIBILITY : view.mask,
      );
      // Particles (gl/particles.ts) with the final camera, after the instances their emitters may follow.
      const fx = scene.effects;
      const volumes = scene.volumes;
      const drawVolumes = volumes?.prepare(camera) === true;
      if (fx !== null) fx.prepare(camera, t);
      const jointsDirty = scene.jointDirtyEnd > scene.jointDirtyFirst;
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
      // Material placements moved since the last frame (Scene.setTextureTransform): one range.
      const ms = scene.materials;
      if (ms.dirtyEnd > ms.dirtyFirst) {
        const first = ms.dirtyFirst * 4, bytes = (ms.dirtyEnd - ms.dirtyFirst) * 4;
        writeGlTable(gl, ms.params, first, ms.data.buffer, ms.data.byteOffset + first, bytes);
        uploadBytes += bytes;
        ms.dirtyFirst = 0; ms.dirtyEnd = 0;
      }
      // After prepareDynamic (it records which instances moved): the shadow views, their caster order and frame fields.
      const sh = scene.shadows;
      prepareGlShadows(record, scene.mem, sh, sl, camera, scene.layers, jointsDirty, f, caps.maxTextureSize);
      uploadBytes += sh.uploadBytes;
      gl.bindBuffer(gl.UNIFORM_BUFFER, frameBuffer.handle);
      if (scene.fog !== null) writeFogUniforms(f, scene.fog);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, f, 0, scene.fog !== null ? FrameFogStruct.size >> 2 : frameFloats);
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

      const shadowTriangles = drawShadows(scene);

      // Whether the main pass splits around an opaque colour capture (forward-pass.ts prepareSplit): on a frame with glass
      // in view that draws it, and on request. Never under knobs.opaqueColor 'previous'. A depth request splits too;
      // part A's depth stays in the scene target's samples, there being no part-B reader on WebGL 2.
      const req = scene.split;
      const glassInView = dyn.glassStart < dyn.opaqueEnd || dyn.blendedGlassVisible;
      // Part A's depth for a part-B reader (a soft particle in view, or the request), where the tier keeps scene depth.
      const wantsDepth = (req.depth || (fx !== null && fx.wantsDepth)) && softCapable();
      const capture = req.force || req.depth || req.show || wantsDepth || (glassInView && !req.skipBlended);
      // Volumes split the pass only for what would draw over them (forward-pass.ts prepareSplit overVolume); else they
      // composite onto the resolved colour after it.
      const overVolume = (scene.forwardMode & 3) !== 0 || dyn.glassStart < dyn.list.count || fx !== null || scene.lines !== null;
      const split = knobs.opaqueColor === 'exact' && (capture || (drawVolumes && overVolume) || (scene.forwardMode & 2) !== 0);
      const opaque = split && capture ? fitOpaque() : null, shown = req.show ? opaque : null;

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
        sceneToDisplay(displayClear, toneMapper, scene.exposure, cc[0], cc[1], cc[2]);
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
      gl.activeTexture(gl.TEXTURE0 + UNIT_ENVIRONMENT);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, scene.environment.cube.handle);
      gl.bindSampler(UNIT_ENVIRONMENT, studio.sampler);
      // A custom environment's BRDF table; a white texel otherwise, never sampled (frame.post.w 0).
      gl.activeTexture(gl.TEXTURE0 + UNIT_ENV_BRDF);
      gl.bindTexture(gl.TEXTURE_2D, (scene.environment.brdf ?? white).handle);
      gl.bindSampler(UNIT_ENV_BRDF, studio.sampler);
      gl.activeTexture(gl.TEXTURE0 + UNIT_AMBIENT);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, scene.ambientCube.texture.handle);
      gl.bindSampler(UNIT_AMBIENT, studio.sampler);
      gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, (sh.atlas ?? emptyAtlas).handle);
      gl.bindSampler(UNIT_SHADOW, shadowSampler);
      // Lightmaps are read as the WebGPU forward text reads them, through the environment's sampler at level 0.
      gl.activeTexture(gl.TEXTURE0 + UNIT_LIGHTMAPS);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, (scene.lightmaps ?? emptyLightmaps).handle);
      gl.bindSampler(UNIT_LIGHTMAPS, studio.sampler);
      scene.irradianceGrid?.bind?.();
      // Opaque and masked surfaces, the scene's points and lines (opaque sets, then translucent ones), blended surfaces.
      // A frame that skips the blended items (SplitRequest.skipBlended) skips the glass and the translucent sets too.
      const skip = req.skipBlended, lines = scene.lines;
      let opaqueDepth: GlTexture | null = null;
      let triangles = drawList(scene, 0, split || skip ? dyn.glassStart : dyn.opaqueEnd);
      let lineDraws = 0;
      gl.disable(gl.CULL_FACE); // the line quads face the screen: neither side is culled
      if (lines !== null) lineDraws = encodeGlLines(lines, split || skip ? 'opaque' : 'all');
      if (split) {
        // Part A ends where the glass begins, with the opaque sets (the glass shows them): its colour over the rendered
        // rectangle into opaqueColor, resolved under MSAA. Part B goes on in the same framebuffer, its samples kept.
        if (opaque !== null) {
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, opaqueFbo);
          gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        }
        if (wantsDepth || drawVolumes) {
          // The depth samples as the context resolves them (gl/dof.ts: WebGPU keeps the nearest), so a soft particle's
          // fade may differ at an antialiased edge.
          fitOpaqueDepth();
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, opaqueDepthFbo);
          gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
          opaqueDepth = targets.opaqueDepth;
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, drawFbo);
        // Rough glass in view reads opaqueColor's smaller levels (forward-pass.ts prepareSplit's glassMips).
        if (!skip && scene.roughGlass !== null && programs.glassMip !== null && roughGlassVisible(dyn, scene.roughGlass)) {
          drawGlassMips(opaque!, rw, rh);
        }
        if (drawVolumes || ((scene.forwardMode & 2) !== 0 || (glassInView && (scene.forwardMode & 1) !== 0))) {
          volumes!.draw(targets, rw, rh, drawFbo!, emptyVao!, opaqueDepth?.handle ?? null, scene.ambientCube.lit, volumeHistoryFrames,
            view !== null ? frameMem : null);
        }
        // What the glass refracts (forward.glsl.ts refractedColor), bound before part B.
        if (opaque !== null) {
          gl.activeTexture(gl.TEXTURE0 + UNIT_OPAQUE_COLOR);
          gl.bindTexture(gl.TEXTURE_2D, opaque.handle);
          gl.bindSampler(UNIT_OPAQUE_COLOR, opaqueSampler);
        }
        if (!skip) {
          triangles += drawList(scene, dyn.glassStart, dyn.opaqueEnd);
          gl.disable(gl.CULL_FACE);
          if (lines !== null) lineDraws += encodeGlLines(lines, 'translucent');
        }
      }
      if (!skip) triangles += drawList(scene, dyn.opaqueEnd, dyn.list.count);
      // The particles after the blended items, as WebGPU's late draws (forward-pass.ts LateDraws).
      if (!skip && fx !== null) fx.draw(emptyVao!, opaqueDepth);
      // Under MSAA the samples resolve first and the volumes composite onto the resolved colour.
      const resolvedFirst = !split && drawVolumes && samples > 1;
      if (resolvedFirst) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolveFbo);
        gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      }
      if (!split && drawVolumes) {
        const depth = fitOpaqueDepth();
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, opaqueDepthFbo);
        gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
        volumes!.draw(targets, rw, rh, resolvedFirst ? resolveFbo! : drawFbo!, emptyVao!, depth.handle, scene.ambientCube.lit, volumeHistoryFrames,
          view !== null ? frameMem : null);
      }
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.frontFace(gl.CCW);
      if (samples > 1 && !resolvedFirst) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolveFbo);
        gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      }
      gl.bindVertexArray(emptyVao);
      // The temporal resolve, into the scene colour that depth of field, bloom and the output pass read (gl/taa.ts).
      if (taaOn) taa!.encode(drawFbo!, samples > 1 ? resolveFbo! : drawFbo!, targets, rw, rh);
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
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (view === null) gl.viewport(0, 0, w, h);
        else viewOutputRect(view);
        // A scene's screen hook draws the pass with its own program (gl/screen-hooks.ts), its parameters bound.
        const screen = (scene as { readonly screen?: GlScreen | null }).screen ?? null;
        gl.useProgram(screen === null ? output : screen.program);
        if (view !== null) viewOutputOrigin(screen === null ? output! : screen.program, view, h);
        if (screen !== null) uploadBytes += glHookTools().glScreen.bindGlScreen(gl, screen);
        gl.activeTexture(gl.TEXTURE0);
        // SplitRequest.show: opaqueColor in place of the scene colour (bloom and depth of field still read the scene).
        gl.bindTexture(gl.TEXTURE_2D, (shown ?? targets.color!).handle);
        gl.bindSampler(0, sceneSampler);
        gl.activeTexture(gl.TEXTURE0 + UNIT_LUT);
        gl.bindTexture(gl.TEXTURE_3D, lut.handle);
        gl.bindSampler(UNIT_LUT, lutSampler);
        if (bloom !== null && bloom.levels.length > 0) {
          gl.activeTexture(gl.TEXTURE0 + UNIT_BLOOM);
          gl.bindTexture(gl.TEXTURE_2D, bloom.levels[0].handle);
          gl.bindSampler(UNIT_BLOOM, sceneSampler);
          gl.activeTexture(gl.TEXTURE0 + UNIT_EXPOSURE);
          gl.bindTexture(gl.TEXTURE_2D, bloom.state[bloom.current].handle);
          gl.bindSampler(UNIT_EXPOSURE, null);
        }
        if (dof !== null && dof.textures.length > 0) {
          gl.activeTexture(gl.TEXTURE0 + UNIT_DOF);
          gl.bindTexture(gl.TEXTURE_2D, dof.textures[2].handle);
          gl.bindSampler(UNIT_DOF, sceneSampler);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if (view !== null) endViewOutput(screen === null ? output! : screen.program);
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
      stats.lights = scene.lights.count;
      stats.textureBytes = mem.textureBytes;
      stats.targetBytes = mem.targetBytes;
      stats.bufferBytes = mem.bufferBytes;
      stats.opaqueColor = split ? 1 : 0;
      stats.opaqueDepth = opaqueDepth !== null ? 1 : 0;
      stats.opaqueColorBytes = targets.opaqueBytes;
      stats.pipelines = programs.linked;
      lateLinks += programs.linked - linkedBefore;
      stats.lateCompiles = lateLinks;
      stats.renderScale = scale;
      stats.renderWidth = rw; stats.renderHeight = rh;
      stats.renderScaleMin = dynres.minSeen;
      stats.renderScaleChanges = dynres.changes;
    }

    // Camera views (views-gl.ts), made when a scene first prepares a list (backend.ts lazyViews).
    const viewHost: GlViewHost = {
      record, stats, mem, floatColor,
      createViewState: (viewMem) => createViewState(viewMem),
      renderView: (scene, camera, t, dest, state) => renderView(scene, camera, t, dest, state as GlViewState),
      deleteViewState: (state) => deleteViewState(state as GlViewState),
    };

    function releaseScene(scene: GlRenderScene): void {
      if (scene.mem.released) return;
      if (!record.lost) for (const vao of scene.vaos) if (vao !== null) gl.deleteVertexArray(vao);
      scene.vaos.fill(null);
      if (scene.lines !== null) destroyGlLineRenderer(scene.lines);
      scene.environment.users--;
      releaseScope(scene.mem);
    }

    return {
      backend: 'webgl2', gl: record, stats, mem, caps: gpuCaps, post, defaultEnvironment: studioHandle,
      particleHost: { record, programs, maxTableRows: caps.maxTextureSize, stats: stats.particles, sampler: particleSampler!, soft: softCapable },
      async createEnvironment(source, options) {
        return environments!.create(source, options);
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
      async createScene(content, options: SceneOptions = {}) {
        // Effects engine.post has on when the scene loads are ready for its first frame.
        await loadPost(post.bloom > 0 || post.autoExposure, post.depthOfField, post.taa);
        // Scene edits' applier, for an editable scene (see glEdits).
        if (options.editable === true) glEdits ??= await import('./edit-gl.ts');
        // A screen hook (screen-hooks.ts, gl/screen-hooks.ts): checked as WebGPU checks it, its program linked the first
        // time its name is seen and kept for the engine's life; before the scene, so a refusal leaves nothing to free.
        // The hook modules load only for a scene with a screen hook or its parameters (hook-tools.ts).
        const tools = options.screen !== undefined || options.screenParams !== undefined ? await loadGlHookTools() : null;
        checkOpen(mem, 'createScene');
        if (tools !== null) tools.screen.checkScreenParamsHook(options);
        let screenProgram: WebGLProgram | null = null, screenDef: ScreenHookDef | null = null;
        if (tools !== null && options.screen !== undefined) {
          screenDef = await tools.screen.sceneScreenHook(screenHooks, options.screen, options.fog?.space ?? null, tools.glScreen.GL_SCREEN_ENGINE_NAMES, async (def) => {
            screenPrograms.set(def.name, linkOutput(`output.screen.${def.name}`, tools.glScreen.composeGlScreenHook(outputFragment, def)));
            programs.linked++;
          });
          screenProgram = screenPrograms.get(screenDef.name)!;
        }
        const screenValues = screenDef === null ? null : tools!.screen.screenParamValues(screenDef, options.screenParams);
        checkOpen(mem, 'createScene');
        const environment = environments!.acquire(options.environment);
        const sceneMem = createMemory(mem);
        let scene: GlRenderScene | undefined;
        try {
          scene = await buildGlScene(host, sceneMem, content, options, environment);
          if (options.volumes?.length) {
            const { createGlVolumePass } = await import('./volume-pass.ts');
            checkOpen(mem, 'createScene');
            scene.volumes = createGlVolumePass(record, sceneMem, knobs, floatColor, frame, scene, options.volumes, scene.forwardMode & 3);
            programs.linked += scene.volumes.programCount;
          }
          // The temporal antialiasing movers' programs the scene's instances need (gl/taa.ts), linked with it.
          checkOpen(mem, 'createScene');
          await taa?.forScene(scene);
          checkOpen(mem, 'createScene');
          // An editable scene keeps what its edits need (edit-gl.ts), from the content it was built from.
          if (options.editable === true) glEdits!.initGlEdits(scene, host, resolveContent(content), host.glassFallback());
          // SceneCore.screen, which Scene.setScreenParam writes and the output pass reads (the scene's own fields are gl/scene.ts's).
          (scene as { screen?: GlScreen | null }).screen = screenProgram === null ? null : glHookTools().glScreen.createGlScreen(record, sceneMem, screenProgram, screenValues!);
          return scene;
        } catch (error) {
          if (scene !== undefined) releaseScene(scene);
          else { environment.users--; releaseScope(sceneMem); }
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
      cut: () => taa?.cut(),
      views: lazyViews(() => import('./views-gl.ts'), (m) => m.createGlViews(viewHost)),
      finishFrameStats(clock) {
        stats.frame = clock.frame;
        stats.frameMs = clock.frameMs;
        recordFrame(stats, history);
      },
      // Scene edits (RFC 22): edit-gl.ts, for the fields GL_EDIT_FIELDS lists; the others are refused by name.
      // Only an editable scene is edited, and its createScene loaded the applier.
      prepareEdit: (scene, plan) => glEdits!.prepareGlEdit(scene, plan),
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
