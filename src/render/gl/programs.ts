// Forward programs of the WebGL 2 renderer and the fixed-function state of each forward variant.
//
// Variants are numbered as on WebGPU (forward-variants.ts variantOf: feature index × 12 + layout × 6 + alpha × 2 +
// double-sided), so the dynamic set's items, sort keys and draw lists are the same on both backends. What a
// WebGPU pipeline holds splits in two here: the program (layout, per-axis scale, alpha mode, texture set, vertex
// colours: forwardKey), shared by every variant with the same key, and the state the draw sets around it (cull
// face, front face for the mirror rows, blending and depth writes). On a tier with shadow maps a variant that casts
// (opaque or masked) also takes a shadow depth program (depthKey: skinned, per-axis scale, mask), shared the same way.
//
// The renderer draws metallic-roughness and unlit materials with their four textures and placements, vertex colours,
// per-axis scale and mirrors so far. A scene whose content needs anything else is refused at load, naming the material
// and the feature (unsupportedFeatures), instead of drawing it wrongly.

import { fail } from '../../core/assert.ts';
import { linkProgram } from '../../gpu/gl.ts';
import { FORWARD_SAMPLERS, forwardFragmentGlsl, forwardVertexGlsl, type ForwardGlslOptions } from '../../../shaders/gl/forward.glsl.ts';
import { shadowDepthFragmentGlsl, shadowDepthVertexGlsl, type ShadowDepthGlslOptions } from '../../../shaders/gl/shadow.glsl.ts';
import { FrameStruct } from '../frame-uniforms.ts';
import {
  ALPHA_BLEND, ALPHA_MASK, FEATURE_ADDITIVE, FEATURE_BASE_UV, FEATURE_COLORS, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_GLASS, FEATURE_MIRROR, FEATURE_MORPH,
  FEATURE_SECONDARY_UV, FEATURE_SPECULAR, FEATURE_STRETCH, TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UNLIT, UVX_ALL,
  UVX_EMISSIVE, UVX_NORMAL, UVX_ORM,
} from '../materials.ts';
import { BASE_VARIANTS, variantWord, type FeatureTable } from '../forward-variants.ts';
import { glVertexLayout, type GlVertexLayout } from './vertex.ts';

/** Uniform block binding of the frame uniform. */
export const FRAME_BINDING = 0;
/** The post uniform block's binding point (post-settings.ts PostStruct: the output and bloom passes). */
export const POST_BINDING = 1;

/** Feature bits the WebGL 2 forward programs draw. */
const SUPPORTED = TEX_ALL | UVX_ALL | UNLIT | FEATURE_COLORS | FEATURE_STRETCH | FEATURE_MIRROR;

const FEATURE_NAMES: readonly (readonly [number, string])[] = [
  [FEATURE_SPECULAR, 'KHR_materials_specular'],
  [FEATURE_GLASS, 'transmission (glass)'],
  [FEATURE_BASE_UV, 'an animated base colour placement'],
  [FEATURE_MORPH, 'morph targets'],
  [FEATURE_FOG, 'fog'],
  [FEATURE_ADDITIVE, 'additive blending'],
  [FEATURE_DISPLAY_COLOR, 'display-space fog'],
  [FEATURE_SECONDARY_UV, 'a secondary UV stream'],
];

/**
 * What the WebGL 2 renderer cannot draw yet in a forward feature word, as words for an error message, or null
 * when it can draw it.
 */
export function unsupportedFeatures(word: number): string | null {
  const problems: string[] = [];
  for (const [bit, name] of FEATURE_NAMES) if (word & bit) problems.push(name);
  if (problems.length === 0 && (word & ~SUPPORTED) !== 0) problems.push(`feature bits 0x${((word & ~SUPPORTED) >>> 0).toString(16)}`);
  return problems.length > 0 ? problems.join(', ') : null;
}

export interface GlForwardProgram {
  readonly program: WebGLProgram;
  readonly firstInstance: WebGLUniformLocation;
  readonly stretchBase: WebGLUniformLocation | null;
}

/** A shadow depth program (shaders/gl/shadow.glsl.ts). */
export interface GlDepthProgram {
  readonly program: WebGLProgram;
  readonly firstInstance: WebGLUniformLocation;
  readonly stretchBase: WebGLUniformLocation | null;
  readonly viewProj: WebGLUniformLocation;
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
  /** Its casters' shadow depth program: null for blended variants (they cast none) and on a tier without shadow maps. */
  readonly depth: GlDepthProgram | null;
}

export interface GlPrograms {
  readonly gl: WebGL2RenderingContext;
  /** The scene target is 8-bit: the forward programs write the compressed range (forward.glsl.ts RANGE_COMPRESSED). */
  readonly rangeCompressed: boolean;
  readonly layouts: readonly GlVertexLayout[];
  /** The tier has shadow maps: variants that can cast link their depth programs. */
  readonly shadows: boolean;
  /** Programs by forwardKey. */
  readonly forward: Map<number, GlForwardProgram>;
  /** Shadow depth programs by depthKey. */
  readonly depth: Map<number, GlDepthProgram>;
  /** Indexed by variant number (sparse): what the dynamic set's draw lists name. */
  readonly variants: GlVariant[];
  /** Programs linked so far (stats.pipelines). */
  linked: number;
}

export function createGlPrograms(gl: WebGL2RenderingContext, rangeCompressed: boolean, shadows: boolean): GlPrograms {
  return {
    gl, rangeCompressed, shadows, layouts: [glVertexLayout('static'), glVertexLayout('skinned')], forward: new Map(), depth: new Map(), variants: [],
    linked: 0,
  };
}

/** The program a word draws with. An unlit one samples its base colour only: its other textures change nothing. */
export function optionsOf(word: number, layout: number, alpha: number): ForwardGlslOptions {
  const unlit = (word & UNLIT) !== 0, lit = !unlit;
  return {
    skinned: layout === 1, stretch: (word & FEATURE_STRETCH) !== 0, alpha, unlit,
    mapBase: (word & TEX_BASE) !== 0, mapNormal: lit && (word & TEX_NORMAL) !== 0, mapOrm: lit && (word & TEX_ORM) !== 0,
    mapEmissive: lit && (word & TEX_EMISSIVE) !== 0,
    uvxNormal: lit && (word & TEX_NORMAL) !== 0 && (word & UVX_NORMAL) !== 0, uvxOrm: lit && (word & TEX_ORM) !== 0 && (word & UVX_ORM) !== 0,
    uvxEmissive: lit && (word & TEX_EMISSIVE) !== 0 && (word & UVX_EMISSIVE) !== 0,
    vertexColor: (word & FEATURE_COLORS) !== 0,
  };
}

/** The program's number: one bit per choice (alpha takes two). */
export function forwardKey(o: ForwardGlslOptions): number {
  return (o.skinned ? 1 : 0) | (o.stretch ? 2 : 0) | (o.alpha << 2) | (o.unlit ? 16 : 0) | (o.mapBase ? 32 : 0) | (o.mapNormal ? 64 : 0)
    | (o.mapOrm ? 128 : 0) | (o.mapEmissive ? 256 : 0) | (o.uvxNormal ? 512 : 0) | (o.uvxOrm ? 1024 : 0) | (o.uvxEmissive ? 2048 : 0)
    | (o.vertexColor ? 4096 : 0);
}

/** The depth program's number: skinned, per-axis scale, mask. */
export function depthKey(o: ShadowDepthGlslOptions): number {
  return (o.skinned ? 1 : 0) | (o.stretch ? 2 : 0) | (o.mask ? 4 : 0);
}

/** Points every sampler the program declares at its unit (one left at unit 0 would read the instance table). */
function bindSamplers(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  for (const [name, unit] of FORWARD_SAMPLERS) {
    const at = gl.getUniformLocation(program, name);
    if (at !== null) gl.uniform1i(at, unit);
  }
}

function depthProgram(p: GlPrograms, o: ShadowDepthGlslOptions): GlDepthProgram {
  const key = depthKey(o);
  const known = p.depth.get(key);
  if (known !== undefined) return known;
  const gl = p.gl, label = `shadow depth ${key}`;
  const program = linkProgram(gl, label, shadowDepthVertexGlsl(o, p.layouts[o.skinned ? 1 : 0].glsl), shadowDepthFragmentGlsl(o));
  p.linked++;
  gl.useProgram(program);
  bindSamplers(gl, program);
  const d: GlDepthProgram = {
    program,
    firstInstance: gl.getUniformLocation(program, 'firstInstance') ?? fail(`${label}: the program has no firstInstance uniform`),
    stretchBase: gl.getUniformLocation(program, 'stretchBase'),
    viewProj: gl.getUniformLocation(program, 'shadowViewProj') ?? fail(`${label}: the program has no shadowViewProj uniform`),
  };
  p.depth.set(key, d);
  return d;
}

function linkForward(p: GlPrograms, o: ForwardGlslOptions, label: string): GlForwardProgram {
  const gl = p.gl;
  const program = linkProgram(gl, label, forwardVertexGlsl(o, p.layouts[o.skinned ? 1 : 0].glsl), forwardFragmentGlsl(o, p.rangeCompressed));
  p.linked++;
  gl.useProgram(program);
  const block = gl.getUniformBlockIndex(program, FrameStruct.name);
  if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, block, FRAME_BINDING);
  bindSamplers(gl, program);
  const firstInstance = gl.getUniformLocation(program, 'firstInstance') ?? fail(`${label}: the program has no firstInstance uniform`);
  return { program, firstInstance, stretchBase: gl.getUniformLocation(program, 'stretchBase') };
}

/**
 * The variant `variant` (number from the engine's feature table), linking its program when no variant with the
 * same key needed it before. Load time: fails, naming `where`, for a word the renderer cannot draw.
 */
export function ensureVariant(p: GlPrograms, features: FeatureTable, variant: number, where: string): GlVariant {
  const known = p.variants[variant];
  if (known !== undefined) return known;
  const word = variantWord(features, variant), base = variant % BASE_VARIANTS;
  const problem = unsupportedFeatures(word);
  if (problem !== null) fail(`${where} needs ${problem}, which the WebGL 2 renderer does not draw yet; use the WebGPU backend for it`);
  const layout = (base / 6) | 0, alpha = ((base % 6) / 2) | 0, doubleSided = base & 1;
  const o = optionsOf(word, layout, alpha);
  const key = forwardKey(o);
  let program = p.forward.get(key);
  if (program === undefined) {
    program = linkForward(p, o, `forward ${key}`);
    p.forward.set(key, program);
  }
  // Mirrored casters share the depth program: no depth program culls a face.
  const depth = p.shadows && alpha !== ALPHA_BLEND
    ? depthProgram(p, { skinned: layout === 1, stretch: (word & FEATURE_STRETCH) !== 0, mask: alpha === ALPHA_MASK })
    : null;
  const v: GlVariant = { program, layout, cull: doubleSided === 0, mirror: (word & FEATURE_MIRROR) !== 0, blend: alpha === ALPHA_BLEND, depth };
  p.variants[variant] = v;
  return v;
}

/** Deletes the programs (not after a context loss: they went with the context). */
export function deleteGlPrograms(p: GlPrograms, lost: boolean): void {
  if (!lost) for (const f of p.forward.values()) p.gl.deleteProgram(f.program);
  if (!lost) for (const d of p.depth.values()) p.gl.deleteProgram(d.program);
  p.forward.clear();
  p.depth.clear();
  p.variants.length = 0;
}
