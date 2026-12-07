// Forward programs of the WebGL 2 renderer and the fixed-function state of each forward variant.
//
// Variants are numbered as on WebGPU (forward-pipelines.ts variantOf: feature index × 12 + layout × 6 + alpha × 2 +
// double-sided), so the dynamic set's items, sort keys and draw lists are the same on both backends. What a
// WebGPU pipeline holds splits in two here: the program (layout, per-axis scale, alpha mode, texture set, vertex
// colours: forwardKey), shared by every variant with the same key, and the state the draw sets around it (cull
// face, front face for the mirror rows, blending and depth writes).
//
// The renderer draws unlit materials so far. A scene whose content needs anything else is refused at load, naming
// the material and the feature (unsupportedFeatures), instead of drawing it wrongly.

import { fail } from '../../core/assert.ts';
import { linkProgram } from '../../gpu/gl.ts';
import {
  forwardFragmentGlsl, forwardVertexGlsl, UNIT_BASE, UNIT_INSTANCES, UNIT_JOINTS, UNIT_MATERIALS, UNIT_ORDER, UNIT_TRANSFORMS,
  type ForwardGlslOptions,
} from '../../../shaders/gl/forward.glsl.ts';
import { FrameStruct } from '../frame-uniforms.ts';
import {
  ALPHA_BLEND, FEATURE_ADDITIVE, FEATURE_BASE_UV, FEATURE_COLORS, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_GLASS, FEATURE_MIRROR, FEATURE_MORPH,
  FEATURE_SECONDARY_UV, FEATURE_SPECULAR, FEATURE_STRETCH, TEX_ALL, TEX_BASE, UNLIT, UVX_ALL,
} from '../materials.ts';
import { BASE_VARIANTS, variantWord, type FeatureTable } from '../forward-pipelines.ts';
import { glVertexLayout, type GlVertexLayout } from './vertex.ts';

/** Uniform block binding of the frame uniform. */
export const FRAME_BINDING = 0;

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
  if ((word & UNLIT) === 0) problems.push('lighting (only unlit materials are drawn so far)');
  for (const [bit, name] of FEATURE_NAMES) if (word & bit) problems.push(name);
  if (problems.length === 0 && (word & ~SUPPORTED) !== 0) problems.push(`feature bits 0x${((word & ~SUPPORTED) >>> 0).toString(16)}`);
  return problems.length > 0 ? problems.join(', ') : null;
}

export interface GlForwardProgram {
  readonly program: WebGLProgram;
  readonly firstInstance: WebGLUniformLocation;
  readonly stretchBase: WebGLUniformLocation | null;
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
}

export interface GlPrograms {
  readonly gl: WebGL2RenderingContext;
  readonly layouts: readonly GlVertexLayout[];
  /** Programs by forwardKey. */
  readonly forward: Map<number, GlForwardProgram>;
  /** Indexed by variant number (sparse): what the dynamic set's draw lists name. */
  readonly variants: GlVariant[];
  /** Programs linked so far (stats.pipelines). */
  linked: number;
}

export function createGlPrograms(gl: WebGL2RenderingContext): GlPrograms {
  return { gl, layouts: [glVertexLayout('static'), glVertexLayout('skinned')], forward: new Map(), variants: [], linked: 0 };
}

function optionsOf(word: number, layout: number, alpha: number): ForwardGlslOptions {
  return {
    skinned: layout === 1, stretch: (word & FEATURE_STRETCH) !== 0, alpha, mapBase: (word & TEX_BASE) !== 0, vertexColor: (word & FEATURE_COLORS) !== 0,
  };
}

function forwardKey(o: ForwardGlslOptions): number {
  return (o.skinned ? 1 : 0) | (o.stretch ? 2 : 0) | (o.alpha << 2) | (o.mapBase ? 16 : 0) | (o.vertexColor ? 32 : 0);
}

function linkForward(p: GlPrograms, o: ForwardGlslOptions, label: string): GlForwardProgram {
  const gl = p.gl;
  const program = linkProgram(gl, label, forwardVertexGlsl(o, p.layouts[o.skinned ? 1 : 0].glsl), forwardFragmentGlsl(o));
  p.linked++;
  gl.useProgram(program);
  const block = gl.getUniformBlockIndex(program, FrameStruct.name);
  if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, block, FRAME_BINDING);
  const units: readonly (readonly [string, number])[] = [
    ['instances', UNIT_INSTANCES], ['transforms', UNIT_TRANSFORMS], ['drawOrder', UNIT_ORDER], ['joints', UNIT_JOINTS],
    ['materials', UNIT_MATERIALS], ['baseColorTex', UNIT_BASE],
  ];
  for (const [name, unit] of units) {
    const at = gl.getUniformLocation(program, name);
    if (at !== null) gl.uniform1i(at, unit);
  }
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
  const v: GlVariant = { program, layout, cull: doubleSided === 0, mirror: (word & FEATURE_MIRROR) !== 0, blend: alpha === ALPHA_BLEND };
  p.variants[variant] = v;
  return v;
}

/** Deletes the programs (not after a context loss: they went with the context). */
export function deleteGlPrograms(p: GlPrograms, lost: boolean): void {
  if (!lost) for (const f of p.forward.values()) p.gl.deleteProgram(f.program);
  p.forward.clear();
  p.variants.length = 0;
}
