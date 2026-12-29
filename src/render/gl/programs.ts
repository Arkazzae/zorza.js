// Forward programs of the WebGL 2 renderer and the fixed-function state of each forward variant.
//
// Variants are numbered as on WebGPU (forward-variants.ts variantOf: feature index × 12 + layout × 6 + alpha × 2 +
// double-sided), so the dynamic set's items, sort keys and draw lists are the same on both backends. What a
// WebGPU pipeline holds splits in two here: the program (layout, per-axis scale, alpha mode, texture set, vertex
// colours: forwardKey), shared by every variant with the same key, and the state the draw sets around it (cull
// face, front face for the mirror rows, blending and depth writes). In a scene with shadow maps a variant that casts
// (opaque or masked) also takes a shadow depth program (depthKey: skinned, per-axis scale, mask), shared the same way.
//
// The renderer draws metallic-roughness and unlit materials with their four textures and placements, vertex colours,
// animated base colour placements, a secondary UV stream, additive blending, KHR_materials_specular, morph targets, fog in scene-linear HDR,
// the engine's glass (with its maps and dispersion), per-axis scale and mirrors so far. A scene whose content needs anything else is refused at load, naming the material
// and the feature (unsupportedFeatures), instead of drawing it wrongly.

import { checkSceneOpen } from '../backend.ts';
import { type GpuMemory } from '../../gpu/resources.ts';
import { fail } from '../../core/assert.ts';
import { contextLost, dropProgram, finishProgram, programsSettled, startProgram, type StartedProgram } from '../../gpu/gl.ts';
import {
  forwardFragmentSamplers, FORWARD_SAMPLERS, forwardFragmentGlsl, forwardVertexGlsl, loadForwardText, UNIT_HOOK_TEXTURES, UNIT_OPAQUE_COLOR, type ForwardGlslOptions,
} from '../../../shaders/gl/forward.glsl.ts';
import { OUTPUT_VERTEX_GLSL } from '../../../shaders/gl/output.glsl.ts';
import { PostStruct } from '../post-settings.ts';
import type { ShadowDepthGlslOptions } from '../../../shaders/gl/shadow.glsl.ts';
import { FrameStruct } from '../material-layout.ts';
import {
  ALPHA_BLEND, ALPHA_MASK, FEATURE_ADDITIVE, FEATURE_BASE_UV, FEATURE_CLEARCOAT, FEATURE_CLEARCOAT_ALL, FEATURE_CLEARCOAT_MAP,
  FEATURE_CLEARCOAT_NORMAL_MAP, FEATURE_CLEARCOAT_ROUGHNESS_MAP, FEATURE_COLORS, FEATURE_DISPERSION, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_GLASS,
  FEATURE_GLASS_FALLBACK, FEATURE_VOLUME_FADE, FEATURE_IMPOSTOR, FEATURE_MIRROR, FEATURE_MORPH, FEATURE_SECONDARY_UV, FEATURE_THICKNESS_MAP, FEATURE_TRANSMISSION_MAP, FEATURE_SPECULAR, FEATURE_SPECULAR_SHIFT, FEATURE_STRETCH, SPECULAR_BOTH_MAPS, SPECULAR_COLOR_MAP,
  SPECULAR_WEIGHT_MAP, TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UNLIT, UVX_ALL,
  UVX_EMISSIVE, UVX_NORMAL, UVX_ORM, optional,
} from '../materials.ts';
import { BASE_VARIANTS, receivesIrradianceGrid, variantHook, variantWord, variantWord2, type FeatureTable } from '../forward-variants.ts';
import type { HookDef, HookRegistry } from '../hook-core.ts';
import { glHookTools } from './hook-tools-gl.ts';
import { MAX_HOOKS } from '../hook-core.ts';
import type { LowLimits } from './low-limits.ts';
import type { GlVertexLayout } from './vertex.ts';
import { FRAME_BINDING, POST_BINDING, GL_VOLUME_GLASS, GL_VOLUME_FADE, GL_IRRADIANCE_GRID, GL_IRRADIANCE_SET, GL_IRRADIANCE_BOXES } from './program-store.ts';
export * from './program-store.ts';


/** Feature bits the WebGL 2 forward programs draw. */
const SUPPORTED = TEX_ALL | UVX_ALL | UNLIT | FEATURE_COLORS | FEATURE_STRETCH | FEATURE_MIRROR | FEATURE_MORPH | FEATURE_ADDITIVE | FEATURE_SPECULAR
  | FEATURE_FOG | FEATURE_BASE_UV | FEATURE_SECONDARY_UV | FEATURE_DISPLAY_COLOR | FEATURE_GLASS | FEATURE_TRANSMISSION_MAP | FEATURE_THICKNESS_MAP
  | FEATURE_DISPERSION | FEATURE_GLASS_FALLBACK | FEATURE_CLEARCOAT_ALL | FEATURE_IMPOSTOR | FEATURE_VOLUME_FADE;

/** Second-word bits they draw (materials.ts materialFeatures2). */
const SUPPORTED2 = 0x2f8f1ff;

/**
 * What the WebGL 2 renderer cannot draw yet in a forward feature word, as words for an error message, or null
 * when it can draw it.
 */
export function unsupportedFeatures(word: number, word2 = 0): string | null {
  const extra = (word & ~SUPPORTED) >>> 0, extra2 = (word2 & ~SUPPORTED2) >>> 0;
  if (extra === 0 && extra2 === 0) return null;
  return [extra !== 0 && `feature bits 0x${extra.toString(16)}`, extra2 !== 0 && `second-word feature bits 0x${extra2.toString(16)}`]
    .filter(Boolean).join(', ');
}

export interface GlForwardProgram {
  readonly program: WebGLProgram;
  readonly firstInstance: WebGLUniformLocation;
  readonly stretchBase: WebGLUniformLocation | null;
  /** A morph program's base vertex (morph.glsl.ts), set per geometry; null without morph targets. */
  readonly baseVertex: WebGLUniformLocation | null;
}

/** A shadow depth program (shaders/gl/shadow.glsl.ts). */
export interface GlDepthProgram {
  readonly program: WebGLProgram;
  readonly firstInstance: WebGLUniformLocation;
  readonly stretchBase: WebGLUniformLocation | null;
  readonly baseVertex: WebGLUniformLocation | null;
  readonly viewProj: WebGLUniformLocation;
  /** A casting vertex hook's time and material stride (gl/hooks.ts hookDepthGlsl), else null. */
  readonly hook: WebGLUniformLocation | null;
}

/** A particle program (src/fx/particles-gl.ts) and its per-draw uniform. */
export interface GlParticleProgram {
  readonly program: WebGLProgram;
  readonly firstInstance: WebGLUniformLocation;
  /** A lit kind's program: the draw's emitter mask. */
  readonly lightMask: WebGLUniformLocation | null;
  /** The scene's forces (particles-forces.glsl.ts): null for a kind without. */
  readonly forces: WebGLUniformLocation | null;
}

/** One forward variant: its program and the state its draws set. */
export interface GlVariant {
  readonly program: GlForwardProgram;
  readonly layout: number;
  /** 1: back faces culled; 0: double-sided. */
  readonly cull: boolean;
  /** Mirror rows: clockwise front faces (forward-pipelines.ts frontFace 'cw'). */
  readonly mirror: boolean;
  /** Premultiplied blending, no depth writes. */
  readonly blend: boolean;
  /** The draws' state beyond these flags (render-states.ts: depth bias, alpha to coverage), else null. */
  readonly state: import('../render-states.ts').GlDrawState | null;
  readonly volumeCoverage?: number;
  readonly exactGlass?: boolean;
  /** Its casters' shadow depth program: null for blended variants (they cast none) and in a scene without shadow maps. */
  readonly depth: GlDepthProgram | null;
  /** The hook a custom variant names (its draws bind the hook's attribute stream, gl/vertex.ts bindVao), else null. */
  readonly hook: HookDef | null;
}

export interface GlPrograms {
  readonly gl: WebGL2RenderingContext;
  /** KHR_parallel_shader_compile (GlCaps parallelCompile): a batch is waited for without blocking (programsSettled). */
  readonly parallel: boolean;
  /** The scene target is 8-bit: the forward programs write the compressed range (forward.glsl.ts RANGE_COMPRESSED). */
  readonly rangeCompressed: boolean;
  readonly volumeDivisor: number;
  /** The scene target has samples: set by the renderer from the colour format's real counts, before a scene links. */
  multisampled?: boolean;
  readonly layouts: readonly GlVertexLayout[];
  /** The tier has shadow maps: variants that can cast link their depth programs. */
  readonly shadows: boolean;
  shadowCode?: typeof import('./shadow-pass.ts');
  /** Programs by forwardKey. */
  readonly forward: Map<number | string, GlForwardProgram>;
  /** Shadow depth programs by depthKey. */
  readonly depth: Map<number, GlDepthProgram>;
  /** Indexed by variant number (sparse): what the dynamic set's draw lists name, in a scene with the studio. */
  readonly variants: GlVariantTable;
  /** The same for scenes with a custom environment, whose lit programs differ (ForwardGlslOptions.customEnvironment). */
  readonly customVariants: GlVariantTable;
  /**
   * The glass mip pass (down13.glsl.ts GLASS_MIP_FRAGMENT_GLSL), linked by the first scene with rough glass (startVariants
   * `glassMip`), its source at UNIT_OPAQUE_COLOR; null before.
   */
  glassMip: WebGLProgram | null;
  /** Loaded alongside textures before the first rough glass variant starts. */
  glassMipText?: string;
  /** The engine's portable hooks (hooks.ts), registered by the scenes that declare them (gl/scene.ts). */
  readonly hooks: HookRegistry;
  /** Particle programs by particleKey (src/fx/particles-gl.ts), made by the scenes whose kinds need them. */
  readonly particles: Map<number, GlParticleProgram>;
  /**
   * The edit that makes an impostor's forward texts (shaders/gl/impostor-draw.glsl.ts), set by the first scene that
   * draws one (gl/scene.ts); null before, as no impostor variant starts without it.
   */
  impostorText: ((vertex: string, fragment: string) => { vertex: string; fragment: string }) | null;
  /** Adds the shaped lights of zorzajs/lights to a forward fragment text (src/lights/shapes.ts), set by their scenes. */
  lamp?: (fragment: string, features2: number) => string;
  /** Gives a forward fragment text the clustered walk (shaders/gl/clusters.glsl.ts), set by the scenes with clusters. */
  clusters?: (fragment: string) => string;
  /** Adds the fade at the cutoffs to a forward program's texts (shaders/gl/cutoff-fade.glsl.ts), set by its scenes. */
  cutFade?: (texts: { vertex: string; fragment: string }, features2: number) => { vertex: string; fragment: string };
  irradianceText?: {
    fragment(gl: WebGL2RenderingContext, text: string, options: ForwardGlslOptions, hookTextures: number): string;
    bind(gl: WebGL2RenderingContext, program: WebGLProgram): void;
  };
  volumeGlass?: typeof import('../../../shaders/gl/volume-glass.glsl.ts');
  /** Clearcoat over glass (coat-glass.ts), set by the scene that first declares it, before its groups and programs. */
  coatGlass?: typeof import('./coat-glass.ts').GL_COAT_GLASS;
  /** The texture limits of a context below what WebGL 2 promises (low-limits.ts), set at the start; absent on every other. */
  low?: LowLimits;
  byMode?: GlVariantTable[];
}

// Share forward programs across scenes, but keep variants with a depth program in a separate table.
export const GL_CASTERS = 1 << 4;
/** The forward mode bit of a scene with reflection probes (zorzajs/reflection-probes), carried on into features2. */
export const GL_REFLECTIONS = 1 << 9;
/** The forward mode bit of a scene with clustered lamps (clusters.ts), carried on into features2. */
export const GL_CLUSTERS = 1 << 28;

/**
 * A table of glVariantTable: indexed by variant number, up to 65 535 places of which few are filled. `made` holds the
 * filled ones side by side, for a walk a frame can afford (free-units.ts). It is a key of the array too, so walk it and
 * not the table's keys.
 */
export type GlVariantTable = GlVariant[] & { made?: GlVariant[] };

export function glVariantTable(p: GlPrograms, custom: boolean, mode = 0): GlVariantTable {
  if (mode === 0) return custom ? p.customVariants : p.variants;
  const sets = p.byMode ??= [];
  return sets[mode * 2 + Number(custom)] ??= [];
}

/** The program a word draws with. An unlit one samples its base colour only: its other textures change nothing. */
export function optionsOf(word: number, layout: number, alpha: number, customEnvironment = false, forwardMode = 0, word2 = 0): ForwardGlslOptions {
  const unlit = (word & UNLIT) !== 0, lit = !unlit, specular = (word & FEATURE_SPECULAR) >> FEATURE_SPECULAR_SHIFT;
  // An unlit material is never glass (materials.ts hasGlass). An impostor reads its normal-depth atlas in the ORM slot,
  // lit or not (shaders/gl/impostor-draw.glsl.ts).
  const glass = lit && (word & FEATURE_GLASS) !== 0, impostor = (word & FEATURE_IMPOSTOR) !== 0;
  return {
    skinned: layout === 1, stretch: (word & FEATURE_STRETCH) !== 0, alpha, unlit,
    mapBase: (word & TEX_BASE) !== 0, mapNormal: lit && (word & TEX_NORMAL) !== 0, mapOrm: (lit || impostor) && (word & TEX_ORM) !== 0,
    mapEmissive: lit && (word & TEX_EMISSIVE) !== 0,
    uvxNormal: lit && (word & TEX_NORMAL) !== 0 && (word & UVX_NORMAL) !== 0, uvxOrm: lit && (word & TEX_ORM) !== 0 && (word & UVX_ORM) !== 0,
    uvxEmissive: lit && (word & TEX_EMISSIVE) !== 0 && (word & UVX_EMISSIVE) !== 0,
    vertexColor: (word & FEATURE_COLORS) !== 0, morph: (word & FEATURE_MORPH) !== 0, additive: (word & FEATURE_ADDITIVE) !== 0,
    customEnvironment: lit && customEnvironment, fog: (word & FEATURE_FOG) !== 0, displayColor: (word & FEATURE_DISPLAY_COLOR) !== 0, baseUv: (word & FEATURE_BASE_UV) !== 0 && (word & TEX_BASE) !== 0,
    secondaryUv: (word & FEATURE_SECONDARY_UV) !== 0,
    // KHR_materials_specular changes lit shading only (materials.ts materialSpecular excludes unlit materials). Glass
    // takes the specular text, as forward.wgsl.ts forwardGlassWgsl does: its transmission reads the dielectric's f0.
    specular: lit && (specular !== 0 || glass),
    mapSpecular: lit && (specular === SPECULAR_WEIGHT_MAP || specular === SPECULAR_BOTH_MAPS),
    mapSpecularColor: lit && (specular === SPECULAR_COLOR_MAP || specular === SPECULAR_BOTH_MAPS),
    glass, volumeGlass: glass && (forwardMode & GL_VOLUME_GLASS) !== 0 && (word & FEATURE_GLASS_FALLBACK) === 0,
    volumeFade: (forwardMode & GL_VOLUME_FADE) !== 0 && (word & FEATURE_VOLUME_FADE) !== 0, mapTransmission: glass && (word & FEATURE_TRANSMISSION_MAP) !== 0, mapThickness: glass && (word & FEATURE_THICKNESS_MAP) !== 0,
    dispersion: glass && (word & FEATURE_DISPERSION) !== 0, glassFallback: glass && (word & FEATURE_GLASS_FALLBACK) !== 0,
    // KHR_materials_clearcoat (materials.ts clearcoatFeatures: lit materials only; over glass, shaders/gl/coat-glass.glsl.ts).
    clearcoat: lit && (word & FEATURE_CLEARCOAT) !== 0, mapClearcoat: lit && (word & FEATURE_CLEARCOAT_MAP) !== 0,
    mapClearcoatRoughness: lit && (word & FEATURE_CLEARCOAT_ROUGHNESS_MAP) !== 0, mapClearcoatNormal: lit && (word & FEATURE_CLEARCOAT_NORMAL_MAP) !== 0,
    impostor,
    features2: word2,
  };
}

/** The program's number: one bit per choice (alpha takes two). */
export function forwardKey(o: ForwardGlslOptions): number {
  return ((o.skinned ? 1 : 0) | (o.stretch ? 2 : 0) | (o.alpha << 2) | (o.unlit ? 16 : 0) | (o.mapBase ? 32 : 0) | (o.mapNormal ? 64 : 0)
    | (o.mapOrm ? 128 : 0) | (o.mapEmissive ? 256 : 0) | (o.uvxNormal ? 512 : 0) | (o.uvxOrm ? 1024 : 0) | (o.uvxEmissive ? 2048 : 0)
    | (o.vertexColor ? 4096 : 0) | (o.morph ? 8192 : 0) | (o.additive ? 16384 : 0)
    | (o.specular ? 32768 : 0) | (o.mapSpecular ? 65536 : 0) | (o.mapSpecularColor ? 131072 : 0) | (o.fog ? 262144 : 0)
    | (o.baseUv ? 524288 : 0) | (o.secondaryUv ? 1048576 : 0)
    | (o.customEnvironment ? 2097152 : 0) | (o.displayColor ? 4194304 : 0)
    | (o.glass ? 8388608 : 0) | (o.mapTransmission ? 16777216 : 0) | (o.mapThickness ? 33554432 : 0) | (o.dispersion ? 67108864 : 0)
    | (o.glassFallback ? 134217728 : 0))
    // The coat's four bits past 2^27, added so the number stays positive (programKey adds the hook × 2^32).
    + (o.clearcoat === true ? 2 ** 28 : 0) + (o.mapClearcoat === true ? 2 ** 29 : 0) + (o.mapClearcoatRoughness === true ? 2 ** 30 : 0)
    + (o.mapClearcoatNormal === true ? 2 ** 31 : 0);
}

/** The depth program's number: skinned, per-axis scale, mask, morph targets. */
export function depthKey(o: ShadowDepthGlslOptions): number {
  return (o.skinned ? 1 : 0) | (o.stretch ? 2 : 0) | (o.mask ? 4 : 0) | (o.morph ? 8 : 0);
}

/** Points every sampler the program declares at its unit (one left at unit 0 would read the instance table). */
function bindSamplers(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  for (const [name, unit] of FORWARD_SAMPLERS) {
    const at = gl.getUniformLocation(program, name);
    if (at !== null) gl.uniform1i(at, unit);
  }
}

/** A depth program's key: depthKey's bits, and above them the id of the vertex hook its casters run (else 0). */
function depthProgramKey(o: ShadowDepthGlslOptions, hook: HookDef | null): number {
  return depthKey(o) + (hook !== null ? hook.id * 2 ** 32 : 0);
}

export function startDepth(p: GlPrograms, o: ShadowDepthGlslOptions, hook: HookDef | null): StartedProgram {
  const { shadowDepthVertexGlsl, shadowDepthFragmentGlsl } = p.shadowCode!;
  const vertex = shadowDepthVertexGlsl(o, p.layouts[o.skinned ? 1 : 0].glsl), fragment = shadowDepthFragmentGlsl(o);
  const texts = hook !== null ? glHookTools().gl.hookDepthGlsl(vertex, fragment, hook) : { vertex, fragment };
  return startProgram(p.gl, `shadow depth ${depthKey(o)}${hook !== null ? ` hook ${hook.name}` : ''}`, texts.vertex, texts.fragment);
}

/**
 * What composes into a program's text above forwardKey's bits: a hook's id (hooks.ts HookDef.id, at most MAX_HOOKS),
 * or for an impostor, which takes no hook (materials.ts), IMPOSTOR_TEXT, an id no hook has.
 */
const IMPOSTOR_TEXT = MAX_HOOKS + 1;

/**
 * A program's key: forwardKey's bits, and above them the hook's id or IMPOSTOR_TEXT (0 for neither). Options with a
 * second feature word (ForwardGlslOptions.features2) append it to that number.
 */
export function programKey(o: ForwardGlslOptions, hook: HookDef | null): number | string {
  const key = forwardKey(o) + (hook !== null ? hook.id : o.impostor === true ? IMPOSTOR_TEXT : 0) * 2 ** 32 + (o.volumeGlass ? 2 ** 44 : o.volumeFade ? 2 ** 45 : 0) + (o.irradianceGrid ?? 0) * 2 ** 44;
  return o.features2 ? `${key}:${o.features2 >>> 0}` : key;
}

/**
 * The bits of the forward mode that a program's second feature word carries on: the shaped lights' (src/lights/lamp-bits.ts,
 * 16 to 18 and 24), the cutoff fade's (cutoff.ts, 26), the decals' (decals/gl.ts, 27), the clusters' (28) and the reflection probes' (9). They pick a
 * text of their own and are no material's.
 */
const MODE_WORD2 = 486998528;

/** The samplers `hook` adds to a fragment stage: its textures, and the scene depth where it calls sceneDepthAt. */
export const hookSamplers = (hook: HookDef | null | undefined): number => (hook ? hook.textures.length + (hook.sceneDepth ? 1 : 0) : 0);

/**
 * The samplers the fragment stage of a program with options `o` declares: its own, `hook`'s textures and the maps of the
 * second feature word. Every count against MAX_TEXTURE_IMAGE_UNITS reads this.
 */
export function fragmentSamplers(o: ForwardGlslOptions, hookTextures = 0): number {
  const maps = o.features2! & ~MODE_WORD2;
  // Reflection probes add two: their table and their array.
  return forwardFragmentSamplers(o) + hookTextures + (maps ? optional.m!.samplers(maps) : 0) + (o.features2! & GL_REFLECTIONS) / 256;
}

function startForward(p: GlPrograms, o: ForwardGlslOptions, hook: HookDef | null): StartedProgram {
  let vertex = forwardVertexGlsl(o, p.layouts[o.skinned ? 1 : 0].glsl);
  let stock = o.glass && o.clearcoat ? p.coatGlass!.glsl(forwardFragmentGlsl(o, p.rangeCompressed)) : forwardFragmentGlsl(o, p.rangeCompressed);
  // The rest of the second word is the material lobes' and states'.
  const lobes = o.features2! & ~MODE_WORD2;
  if (lobes) {
    stock = optional.m!.glsl!(stock, lobes, p.multisampled);
    vertex = optional.m!.vertex?.(vertex, lobes) ?? vertex;
  }
  const grid = o.irradianceGrid ? p.irradianceText!.fragment(p.gl, stock, o, hookSamplers(hook)) : stock;
  const lamped = p.lamp?.(grid, o.features2!) ?? grid;
  const base = o.features2! & GL_CLUSTERS ? p.clusters!(lamped) : lamped;
  const fragment = o.volumeGlass || o.volumeFade ? p.volumeGlass!.volumeForwardGlsl(base, o.volumeGlass === true, o.additive === true) : base;
  // A hooked text, or an impostor's (impostorText, set by the scene that draws one before its variants start); never both.
  let texts = hook !== null ? glHookTools().gl.hookForwardGlsl(vertex, fragment, hook)
    : o.impostor === true ? p.impostorText!(vertex, fragment) : { vertex, fragment };
  // Set by any scene that fades, so it asks the program's own bits.
  texts = p.cutFade?.(texts, o.features2!) ?? texts;
  return startProgram(p.gl, `forward ${forwardKey(o)}${hook !== null ? ` hook ${hook.name}` : o.impostor === true ? ' impostor' : ''}`, texts.vertex, texts.fragment);
}

/** Points a hooked program's texture samplers (HookDesc.textures, by their names) at UNIT_HOOK_TEXTURES onward. */
function bindHookTextures(gl: WebGL2RenderingContext, program: WebGLProgram, hook: HookDef | null): void {
  if (hook === null) return;
  // The scene depth of a hook that reads it is one more texture of the hook: the unit after its own.
  if (hook.sceneDepth) gl.uniform1i(gl.getUniformLocation(program, 'sceneDepthTex'), UNIT_HOOK_TEXTURES + hook.textures.length);
  for (let k = 0; k < hook.textures.length; k++) {
    const at = gl.getUniformLocation(program, hook.textures[k]);
    if (at !== null) gl.uniform1i(at, UNIT_HOOK_TEXTURES + k);
  }
}

/** Checks a started depth program and reads what its draws set. */
export function finishDepth(p: GlPrograms, s: StartedProgram, hook: HookDef | null = null): GlDepthProgram {
  const gl = p.gl, program = finishProgram(gl, s), label = s.label;
  gl.useProgram(program);
  bindSamplers(gl, program);
  bindHookTextures(gl, program, hook);
  return {
    program,
    firstInstance: gl.getUniformLocation(program, 'firstInstance') ?? (gl.isContextLost() ? contextLost(label) : fail(`${label}: the program has no firstInstance uniform`)),
    stretchBase: gl.getUniformLocation(program, 'stretchBase'),
    baseVertex: gl.getUniformLocation(program, 'baseVertex'),
    viewProj: gl.getUniformLocation(program, 'shadowViewProj') ?? fail(`${label}: the program has no shadowViewProj uniform`),
    hook: gl.getUniformLocation(program, 'shadowHook'),
  };
}

/** Checks a started forward program, binds its frame block and samplers, and reads what its draws set. */
function finishForward(p: GlPrograms, s: StartedProgram, hook: HookDef | null = null): GlForwardProgram {
  const gl = p.gl, program = finishProgram(gl, s), label = s.label;
  gl.useProgram(program);
  const block = gl.getUniformBlockIndex(program, FrameStruct.name);
  if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, block, FRAME_BINDING);
  bindSamplers(gl, program);
  p.irradianceText?.bind(gl, program);
  p.volumeGlass?.bindGlVolumeGlass(gl, program, p.volumeDivisor);
  p.coatGlass?.bind(gl, program);
  optional.m?.bind?.(gl, program);
  bindHookTextures(gl, program, hook);
  const firstInstance = gl.getUniformLocation(program, 'firstInstance') ?? (gl.isContextLost() ? contextLost(label) : fail(`${label}: the program has no firstInstance uniform`));
  return { program, firstInstance, stretchBase: gl.getUniformLocation(program, 'stretchBase'), baseVertex: gl.getUniformLocation(program, 'baseVertex') };
}

/** Checks the started glass mip program and points its source at UNIT_OPAQUE_COLOR and its block at the post uniform. */
function finishGlassMip(p: GlPrograms, s: StartedProgram): WebGLProgram {
  const gl = p.gl, program = finishProgram(gl, s);
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, 'src'), UNIT_OPAQUE_COLOR);
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, PostStruct.name), POST_BINDING);
  return program;
}

/** What a variant draws with, worked out from its number: load time, failing, naming `where`, for a word not drawn. */
interface VariantPlan {
  readonly layout: number;
  readonly alpha: number;
  readonly doubleSided: number;
  readonly word: number;
  readonly forward: ForwardGlslOptions;
  readonly depth: ShadowDepthGlslOptions | null;
  /** The hook a custom variant names (forward-variants.ts variantHook), else null. */
  readonly hook: HookDef | null;
  /** The vertex hook its casters run in the depth pass (a hook with castShadows), else null. */
  readonly depthHook: HookDef | null;
}

export function planVariant(p: GlPrograms, features: FeatureTable, variant: number, where: string, custom: boolean, forwardMode: number): VariantPlan {
  const word = variantWord(features, variant), word2 = variantWord2(features, variant), base = variant % BASE_VARIANTS;
  const problem = unsupportedFeatures(word, word2);
  if (problem !== null) fail(`${where} needs ${problem}, which the WebGL 2 renderer does not draw yet; use the WebGPU backend for it`);
  const layout = (base / 6) | 0, alpha = ((base % 6) / 2) | 0, doubleSided = base & 1;
  // Mirrored casters share the depth program: no depth program culls a face. Glass and impostors cast no shadow
  // (materials.ts: an impostor's noCastOf).
  const depth = (forwardMode & GL_CASTERS) !== 0 && alpha !== ALPHA_BLEND && (word & (FEATURE_GLASS | FEATURE_IMPOSTOR)) === 0
    ? { skinned: layout === 1, stretch: (word & FEATURE_STRETCH) !== 0, mask: alpha === ALPHA_MASK, morph: (word & FEATURE_MORPH) !== 0 } : null;
  // A custom variant's hook (forward-variants.ts customIndex), registered by the scene that named it (gl/scene.ts).
  const hookId = variantHook(features, variant);
  const hook = hookId !== 0 ? p.hooks.list[hookId] ?? fail(`${where}: hook ${hookId} is not registered`) : null;
  // A hooked material casts only with castShadows (materials.ts noCastOf keeps its items out of the depth pass): no
  // depth program otherwise. One that casts runs its vertex function there too; a surface function does not reach it.
  const casts = depth !== null && (hook === null || hook.castShadows);
  const depthHook = casts && hook !== null && hook.vertex ? hook : null;
  const stock = optionsOf(word, layout, alpha, custom, forwardMode, (optional.m?.render?.textWord(word2) ?? word2) | forwardMode & MODE_WORD2);
  const grid = (forwardMode & GL_IRRADIANCE_GRID) !== 0 && receivesIrradianceGrid(word, alpha, hook);
  return { layout, alpha, doubleSided, word, forward: grid ? { ...stock, irradianceGrid: forwardMode & (GL_IRRADIANCE_GRID | GL_IRRADIANCE_SET | GL_IRRADIANCE_BOXES) } : stock, depth: casts ? depth : null, hook, depthHook };
}

/**
 * The variant `variant` (number from the engine's feature table), linking its programs when no variant with the
 * same keys needed them before. Load time: fails, naming `where`, for a word the renderer cannot draw. A scene's
 * load links its variants as a batch first (startVariants), so this finds their programs made.
 */
export function ensureVariant(p: GlPrograms, features: FeatureTable, variant: number, where: string, custom = false, forwardMode = 0): GlVariant {
  const table = glVariantTable(p, custom, forwardMode);
  const known = table[variant];
  if (known !== undefined) return known;
  const plan = planVariant(p, features, variant, where, custom, forwardMode);
  const key = programKey(plan.forward, plan.hook);
  let program = p.forward.get(key);
  if (program === undefined) {
    program = finishForward(p, startForward(p, plan.forward, plan.hook), plan.hook);
    p.forward.set(key, program);
  }
  let depth: GlDepthProgram | null = null;
  if (plan.depth !== null) {
    const dk = depthProgramKey(plan.depth, plan.depthHook);
    depth = p.depth.get(dk) ?? null;
    if (depth === null) {
      depth = finishDepth(p, startDepth(p, plan.depth, plan.depthHook), plan.depthHook);
      p.depth.set(dk, depth);
    }
  }
  const v: GlVariant = {
    program, layout: plan.layout, cull: plan.doubleSided === 0, mirror: (plan.word & FEATURE_MIRROR) !== 0, blend: plan.alpha === ALPHA_BLEND, depth,
    // 32768: state-layout.ts FEATURE_COVERAGE, not imported: that module stays out of the start.
    state: optional.m?.render?.gl(variantWord2(features, variant), (plan.forward.features2! & 32768) !== 0) ?? null,
    hook: plan.hook, exactGlass: plan.forward.glass && !plan.forward.glassFallback, volumeCoverage: plan.forward.volumeGlass ? 1 : plan.forward.volumeFade ? 2 : 0,
  };
  table[variant] = v;
  (table.made ??= []).push(v);
  return v;
}

/** Loads the forward text `variants` need beyond the start's (forward.glsl.ts loadForwardText), before startVariants. */
export function loadVariantText(features: FeatureTable, variants: readonly number[], custom: boolean): Promise<unknown> {
  return Promise.all(variants.map((v) => loadForwardText(optionsOf(variantWord(features, v), 0, 0, custom))));
}

/** The programs a load handed to the driver (startVariants) and has not finished: forward and depth ones by key. */
export interface GlProgramBatch {
  readonly forward: { readonly key: number | string; readonly started: StartedProgram; readonly hook: HookDef | null }[];
  readonly depth: { readonly key: number; readonly started: StartedProgram; readonly hook: HookDef | null }[];
  /** Further programs of the same load (a scene's line programs): waited for with the rest, finished by their owner. */
  readonly others: StartedProgram[];
  /** The glass mip program, when this load has rough glass and the renderer has none yet. */
  glassMip: StartedProgram | null;
  /** The forward and depth programs are finished or dropped (finishVariants). */
  variantsDone: boolean;
  /** The owner took the others (set it before finishing them, which deletes the rest on a failure). */
  othersDone: boolean;
}

/**
 * Hands every program the variants need and the renderer has not made to the driver at once, without waiting for
 * any (gpu/gl.ts startProgram): with KHR_parallel_shader_compile the driver compiles them on its threads while the
 * load goes on. Fails, naming `where`, before starting anything when a variant's word cannot be drawn. `glassMip`: the
 * content has rough glass, whose frames build opaqueColor's mip chain. Follow with finishVariants, or dropVariants when
 * the load fails first.
 */
export function startVariants(
  p: GlPrograms, features: FeatureTable, variants: readonly number[], where: string, custom = false, glassMip = false, forwardMode = 0,
): GlProgramBatch {
  const table = glVariantTable(p, custom, forwardMode);
  const plans = variants.filter(v => table[v] === undefined).map(v => planVariant(p, features, v, where, custom, forwardMode));
  const batch: GlProgramBatch = { forward: [], depth: [], others: [], glassMip: null, variantsDone: false, othersDone: false };
  const forwardKeys = new Set<number | string>(), depthKeys = new Set<number>();
  try {
    for (const plan of plans) {
      const key = programKey(plan.forward, plan.hook);
      if (!p.forward.has(key) && !forwardKeys.has(key)) {
        forwardKeys.add(key);
        batch.forward.push({ key, started: startForward(p, plan.forward, plan.hook), hook: plan.hook });
      }
      if (plan.depth === null) continue;
      const dk = depthProgramKey(plan.depth, plan.depthHook);
      if (!p.depth.has(dk) && !depthKeys.has(dk)) {
        depthKeys.add(dk);
        batch.depth.push({ key: dk, started: startDepth(p, plan.depth, plan.depthHook), hook: plan.depthHook });
      }
    }
    if (glassMip && p.glassMip === null) batch.glassMip = startProgram(p.gl, 'glass mip', OUTPUT_VERTEX_GLSL, p.glassMipText!);
  } catch (error) {
    dropVariants(p, batch);
    throw error;
  }
  return batch;
}

/**
 * Waits for the batch's programs (all of them, the `others` too) without blocking where the driver allows it,
 * then checks the forward and depth ones and keeps them for ensureVariant. A failure deletes the forward and depth
 * programs not yet finished and throws naming the program; the others stay for dropVariants.
 */
export async function finishVariants(p: GlPrograms, batch: GlProgramBatch, mem: GpuMemory, signal?: AbortSignal): Promise<void> {
  const own = [...batch.forward.map(f => f.started), ...batch.depth.map(d => d.started), ...(batch.glassMip !== null ? [batch.glassMip] : [])];
  await programsSettled(p.gl, p.parallel, [...own, ...batch.others], () => mem.released || signal?.aborted === true);
  signal?.throwIfAborted();
  checkSceneOpen(mem, 'scene programs');
  let at = 0;
  try {
    // A load that overlapped this one may have finished the same key first: its program is kept, this copy deleted.
    for (; at < batch.forward.length; at++) {
      const f = batch.forward[at];
      if (p.forward.has(f.key)) dropProgram(p.gl, f.started);
      else p.forward.set(f.key, finishForward(p, f.started, f.hook));
    }
    for (; at < batch.forward.length + batch.depth.length; at++) {
      const d = batch.depth[at - batch.forward.length];
      if (p.depth.has(d.key)) dropProgram(p.gl, d.started);
      else p.depth.set(d.key, finishDepth(p, d.started, d.hook));
    }
    if (batch.glassMip !== null) {
      if (p.glassMip !== null) dropProgram(p.gl, batch.glassMip);
      else p.glassMip = finishGlassMip(p, batch.glassMip);
      at++;
    }
  } catch (error) {
    // The failed one is already deleted (finishProgram); the ones after it are not.
    for (const s of own.slice(at + 1)) dropProgram(p.gl, s);
    batch.variantsDone = true;
    throw error;
  }
  batch.variantsDone = true;
}

/** Deletes every program of a batch that was not finished or taken (a load that failed meanwhile). */
export function dropVariants(p: GlPrograms, batch: GlProgramBatch): void {
  if (!batch.variantsDone) {
    for (const s of [...batch.forward.map(f => f.started), ...batch.depth.map(d => d.started)]) dropProgram(p.gl, s);
    if (batch.glassMip !== null) dropProgram(p.gl, batch.glassMip);
  }
  if (!batch.othersDone) for (const s of batch.others) dropProgram(p.gl, s);
  batch.variantsDone = batch.othersDone = true;
}
