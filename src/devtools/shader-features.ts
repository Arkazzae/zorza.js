// Readable names for the variant keys of both backends, and what a material declaration asks of them. A key is taken
// back to the feature word it was made from (materials.ts FEATURE_*): the WebGPU pipeline name spells the word
// (forward-pipelines.ts compileVariant), the WebGL 2 program label carries the program's number (gl/programs.ts
// forwardKey and depthKey). test/devtools/shaders.test.ts pins both against the functions that write them.
import {
  FEATURE_ADDITIVE, FEATURE_BASE_UV, FEATURE_CLEARCOAT, FEATURE_CLEARCOAT_MAP, FEATURE_CLEARCOAT_NORMAL_MAP,
  FEATURE_CLEARCOAT_ROUGHNESS_MAP, FEATURE_DISPERSION, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_GLASS, FEATURE_GLASS_FALLBACK,
  FEATURE_IMPOSTOR, FEATURE_MIRROR, FEATURE_SPECULAR, FEATURE_SPECULAR_SHIFT, FEATURE_STRETCH, FEATURE_THICKNESS_MAP,
  FEATURE_TRANSMISSION_MAP, FEATURE_VOLUME_FADE, SPECULAR_BOTH_MAPS, SPECULAR_COLOR_MAP, SPECULAR_FACTORS, SPECULAR_WEIGHT_MAP,
  TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UNLIT, UVX_EMISSIVE, UVX_NORMAL, UVX_ORM, alphaClass, materialFeatures,
  materialFeatures2,
} from '../render/materials.ts';
import type { FogSpace } from '../render/fog.ts';
import { FEATURE_COLORS, FEATURE_MORPH, FEATURE_SECONDARY_UV } from '../scene-contract/geometry-features.ts';
import type { MaterialDesc } from '../scene-contract/content-types.ts';

/** What a variant key says about itself. `word` is the material and geometry feature word of a forward variant. */
export interface VariantTraits {
  /** `forward`, `shadow`, or the first part of any other key (`output`, `post`, `taa`, …). */
  readonly category: string;
  /** Readable names; empty for a key that has none. */
  readonly features: readonly string[];
  /** Forward variants only. */
  readonly word: number | null;
  /** The second feature word the key names, 0 for none. */
  readonly word2: number;
  /** 0 opaque, 1 mask, 2 blend. */
  readonly alpha: number | null;
  /** Null where the backend keeps culling out of the program (WebGL 2). */
  readonly doubleSided: boolean | null;
  readonly hook: string | null;
  readonly backend: 'webgpu' | 'webgl2';
}

const ALPHA = ['opaque', 'mask', 'blend'] as const;
const FLAGS: readonly (readonly [number, string])[] = [
  [UNLIT, 'unlit'], [TEX_BASE, 'base-texture'], [TEX_NORMAL, 'normal-texture'], [TEX_ORM, 'orm-texture'],
  [TEX_EMISSIVE, 'emissive-texture'], [UVX_NORMAL, 'placed-normal-texture'], [UVX_ORM, 'placed-orm-texture'],
  [UVX_EMISSIVE, 'placed-emissive-texture'], [FEATURE_COLORS, 'vertex-colors'], [FEATURE_MORPH, 'morph'],
  [FEATURE_SECONDARY_UV, 'second-uv'], [FEATURE_GLASS, 'glass'], [FEATURE_TRANSMISSION_MAP, 'transmission-texture'],
  [FEATURE_THICKNESS_MAP, 'thickness-texture'], [FEATURE_GLASS_FALLBACK, 'glass-fallback'], [FEATURE_DISPERSION, 'dispersion'],
  [FEATURE_CLEARCOAT, 'clearcoat'], [FEATURE_CLEARCOAT_MAP, 'clearcoat-texture'],
  [FEATURE_CLEARCOAT_ROUGHNESS_MAP, 'clearcoat-roughness-texture'], [FEATURE_CLEARCOAT_NORMAL_MAP, 'clearcoat-normal-texture'],
  [FEATURE_IMPOSTOR, 'impostor'], [FEATURE_VOLUME_FADE, 'volume-fade'], [FEATURE_BASE_UV, 'animated-base-placement'],
  [FEATURE_FOG, 'fog'], [FEATURE_ADDITIVE, 'additive'], [FEATURE_DISPLAY_COLOR, 'srgb-output'], [FEATURE_STRETCH, 'per-axis-scale'],
  [FEATURE_MIRROR, 'mirrored'],
];
const SPECULAR_NAMES: Readonly<Record<number, string>> = {
  [SPECULAR_FACTORS]: 'specular', [SPECULAR_WEIGHT_MAP]: 'specular-weight-texture', [SPECULAR_COLOR_MAP]: 'specular-color-texture',
  [SPECULAR_BOTH_MAPS]: 'specular-textures',
};

/** The names of a feature word, without the alpha mode and culling. */
export function wordFeatures(word: number): string[] {
  const names = FLAGS.filter(([bit]) => (word & bit) !== 0).map(([, name]) => name);
  const specular = (word & FEATURE_SPECULAR) >> FEATURE_SPECULAR_SHIFT;
  if (specular !== 0) names.push(SPECULAR_NAMES[specular] ?? `specular-${specular}`);
  return names;
}

function forwardTraits(backend: VariantTraits['backend'], word: number, alpha: number, doubleSided: boolean | null,
  hook: string | null, lead: readonly string[], word2 = 0): VariantTraits {
  const features = [...lead, ALPHA[alpha], ...(doubleSided ? ['double-sided'] : []), ...wordFeatures(word),
    ...(word2 === 0 ? [] : [`second-word:${word2}`]), ...(hook === null ? [] : [`hook:${hook}`])];
  return { backend, category: 'forward', features, word, word2, alpha, doubleSided, hook };
}

function other(backend: VariantTraits['backend'], category: string, features: readonly string[] = []): VariantTraits {
  return { backend, category, features, word: null, word2: 0, alpha: null, doubleSided: null, hook: null };
}

/** Traits of a WebGPU pipeline key. */
export function webgpuTraits(key: string): VariantTraits {
  const parts = key.split('.');
  if (parts[0] !== 'forward' || (parts[1] !== 'static' && parts[1] !== 'skinned') || !(ALPHA as readonly string[]).includes(parts[2])) {
    return other('webgpu', parts[0].split(' ')[0]);
  }
  let word = TEX_ALL, word2 = 0, hook: string | null = null;
  const lead = parts[1] === 'skinned' ? ['skinned'] : [];
  // After the four fixed parts and the format come `x<samples>` and the feature parts, in compileVariant's order.
  for (const part of parts.slice(5)) {
    let match;
    if ((match = /^t(\d+)$/.exec(part))) word = (word & ~TEX_ALL & ~0xf0) | Number(match[1]);
    else if (part === 'vc') word |= FEATURE_COLORS;
    else if ((match = /^s(\d)$/.exec(part))) word |= Number(match[1]) << FEATURE_SPECULAR_SHIFT;
    else if ((match = /^glass(\d)$/.exec(part))) word |= FEATURE_GLASS | (Number(match[1]) << 13);
    else if ((match = /^cc(\d+)$/.exec(part))) word |= Number(match[1]) << 17;
    else if ((match = /^w(\d+)$/.exec(part))) word2 = Number(match[1]);
    else if (part.startsWith('hook-')) hook = part.slice(5);
    else word |= NAMED_PARTS[part] ?? 0;
  }
  return forwardTraits('webgpu', word, (ALPHA as readonly string[]).indexOf(parts[2]), parts[3] === 'double', hook, lead, word2);
}

const NAMED_PARTS: Readonly<Record<string, number>> = {
  morph: FEATURE_MORPH, stretch: FEATURE_STRETCH, mirror: FEATURE_MIRROR, fog: FEATURE_FOG, additive: FEATURE_ADDITIVE,
  baseuv: FEATURE_BASE_UV, srgb: FEATURE_DISPLAY_COLOR, fallback: FEATURE_GLASS_FALLBACK, uv1: FEATURE_SECONDARY_UV,
  dispersion: FEATURE_DISPERSION, 'volume-fade': FEATURE_VOLUME_FADE,
};

// forwardKey's bits, as powers of two: the key passes 2^31, so it is read by division, not with bit operators.
const GL_WORD: readonly (readonly [number, number])[] = [
  [4, UNLIT], [5, TEX_BASE], [6, TEX_NORMAL], [7, TEX_ORM], [8, TEX_EMISSIVE], [9, UVX_NORMAL], [10, UVX_ORM], [11, UVX_EMISSIVE],
  [12, FEATURE_COLORS], [13, FEATURE_MORPH], [14, FEATURE_ADDITIVE], [18, FEATURE_FOG], [19, FEATURE_BASE_UV],
  [20, FEATURE_SECONDARY_UV], [22, FEATURE_DISPLAY_COLOR], [23, FEATURE_GLASS], [24, FEATURE_TRANSMISSION_MAP],
  [25, FEATURE_THICKNESS_MAP], [26, FEATURE_DISPERSION], [27, FEATURE_GLASS_FALLBACK], [28, FEATURE_CLEARCOAT],
  [29, FEATURE_CLEARCOAT_MAP], [30, FEATURE_CLEARCOAT_ROUGHNESS_MAP], [31, FEATURE_CLEARCOAT_NORMAL_MAP],
];

const bit = (n: number, at: number): boolean => Math.floor(n / 2 ** at) % 2 === 1;

/** Traits of a WebGL 2 program label. */
export function webgl2Traits(label: string): VariantTraits {
  const forward = /^forward (\d+)(?: hook (.+)| (impostor))?$/.exec(label);
  if (forward) {
    const key = Number(forward[1]);
    let word = 0;
    for (const [at, flag] of GL_WORD) if (bit(key, at)) word |= flag;
    const weight = bit(key, 16), color = bit(key, 17);
    if (bit(key, 15)) {
      const state = weight ? (color ? SPECULAR_BOTH_MAPS : SPECULAR_WEIGHT_MAP) : color ? SPECULAR_COLOR_MAP : SPECULAR_FACTORS;
      word |= state << FEATURE_SPECULAR_SHIFT;
    }
    if (forward[3]) word |= FEATURE_IMPOSTOR;
    const lead = [...(bit(key, 0) ? ['skinned'] : []), ...(bit(key, 21) ? ['custom-environment'] : [])];
    if (bit(key, 1)) word |= FEATURE_STRETCH;
    return forwardTraits('webgl2', word, Math.floor(key / 4) % 4, null, forward[2] ?? null, lead);
  }
  const depth = /^shadow depth (\d+)(?: hook (.+))?$/.exec(label);
  if (depth) {
    const key = Number(depth[1]);
    const features = [...(key & 1 ? ['skinned'] : []), ...(key & 2 ? ['per-axis-scale'] : []), ...(key & 4 ? ['mask'] : []),
      ...(key & 8 ? ['morph'] : []), ...(depth[2] ? [`hook:${depth[2]}`] : [])];
    return { ...other('webgl2', 'shadow', features), hook: depth[2] ?? null };
  }
  return other('webgl2', label.split(' ')[0]);
}

/** A material as a declaration asks for it. */
export interface DeclaredMaterial {
  readonly name: string;
  readonly declaration: string;
  readonly desc: MaterialDesc;
  /** The scene's fog, or `undefined` when the declaration does not say. */
  readonly fog: FogSpace | null | undefined;
}

// Bits the geometry, the frame set or the draw state decide, so that a material says nothing about them.
const NOT_DECLARED = FEATURE_COLORS | FEATURE_MORPH | FEATURE_SECONDARY_UV | FEATURE_STRETCH | FEATURE_MIRROR | FEATURE_VOLUME_FADE;

/** A word as far as a WebGL 2 program tells it apart: unlit shading reads the base colour only, glass always takes specular. */
function reduced(word: number): number {
  if ((word & UNLIT) !== 0) word &= UNLIT | TEX_BASE | ~(TEX_ALL | 0x70 | FEATURE_SPECULAR | FEATURE_GLASS | FEATURE_TRANSMISSION_MAP
    | FEATURE_THICKNESS_MAP | FEATURE_CLEARCOAT | FEATURE_CLEARCOAT_MAP | FEATURE_CLEARCOAT_ROUGHNESS_MAP | FEATURE_CLEARCOAT_NORMAL_MAP);
  if ((word & FEATURE_GLASS) !== 0) word &= ~FEATURE_SPECULAR;
  if ((word & TEX_NORMAL) === 0) word &= ~UVX_NORMAL;
  if ((word & TEX_ORM) === 0) word &= ~UVX_ORM;
  if ((word & TEX_EMISSIVE) === 0) word &= ~UVX_EMISSIVE;
  if ((word & TEX_BASE) === 0) word &= ~FEATURE_BASE_UV;
  return word;
}

/**
 * How `traits` differs from what `material` asks for: names with `+` that the variant has beyond the material and `-`
 * that it lacks. Empty when the material accounts for the variant.
 */
export function differences(traits: VariantTraits, material: DeclaredMaterial): string[] {
  const m = material.desc;
  const gl = traits.backend === 'webgl2';
  let best: string[] | null = null;
  // The engine decides the glass fallback from the device, so either form answers for a glass material.
  for (const fallback of m.glass ? [false, true] : [false]) {
    let asked = materialFeatures(m, material.fog ?? null, fallback), have = traits.word!;
    let mask = ~NOT_DECLARED;
    if (material.fog === undefined) mask &= ~(FEATURE_FOG | FEATURE_DISPLAY_COLOR);
    // The WebGPU pipeline name does not say that a variant draws an impostor.
    if (!gl) mask &= ~FEATURE_IMPOSTOR;
    if (gl) { asked = reduced(asked); have = reduced(have); }
    asked &= mask;
    have &= mask;
    const found = [
      ...wordFeatures(have & ~asked).map(n => `+${n}`), ...wordFeatures(asked & ~have).map(n => `-${n}`),
    ];
    // A different specular state shows as both fields' names; equal words have none.
    if (have !== asked && found.length === 0) found.push('+specular');
    const alpha = alphaClass(m, fallback);
    if (alpha !== traits.alpha) found.push(`+${ALPHA[traits.alpha!]}`, `-${ALPHA[alpha]}`);
    if (traits.doubleSided !== null && traits.doubleSided !== (m.doubleSided === true)) {
      found.push(traits.doubleSided ? '+double-sided' : '-double-sided');
    }
    const hook = m.hook ?? m.shader ?? null;
    if (hook !== traits.hook) {
      if (traits.hook !== null) found.push(`+hook:${traits.hook}`);
      if (hook !== null) found.push(`-hook:${hook}`);
    }
    // The WebGL 2 program number leaves the second word out.
    const word2 = materialFeatures2(m) >>> 0;
    if (!gl && word2 !== traits.word2) found.push(`second-word:${traits.word2}!=${word2}`);
    if (best === null || found.length < best.length) best = found;
  }
  return best!;
}
