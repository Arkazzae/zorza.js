// The texture slots of a material (MaterialDesc), in one place for the two that walk them: the edit ledger's checks
// and references (edit-ledger.ts) and world streaming's target, which maps a level's own texture indices to the
// scene's (stream-edits.ts). The target imports this module and not the ledger, so the package's main entry, which
// exports the target, loads no part of scene edits until a scene is created editable (tools/check-architecture.ts LAZY).

import type { MaterialDesc } from '../scene-contract/content-types.ts';

/** Texture format families: a material's base slots take a texture of their family only (texture-decode.ts formatFor). */
export const FAMILY_COLOR = 0;
export const FAMILY_NORMAL = 1;
export const FAMILY_DATA = 2;

/** The four slots every material's bind group samples, with the family each needs (materials-webgpu.ts createMaterialSet). */
export const BASE_SLOTS = [
  ['colorTexture', FAMILY_COLOR], ['normalTexture', FAMILY_NORMAL], ['ormTexture', FAMILY_DATA], ['emissiveTexture', FAMILY_COLOR],
] as const;

/** The texture slots of a material's nested records, as [record, field]: with BASE_SLOTS, every texture it names. */
export const EXTRA_SLOTS = [
  ['specular', 'strengthTexture'], ['specular', 'colorTexture'], ['glass', 'transmissionTexture'], ['glass', 'thicknessTexture'],
  ['clearcoat', 'strengthTexture'], ['clearcoat', 'roughnessTexture'], ['clearcoat', 'normalTexture'],
  ['sheen', 'colorTexture'], ['sheen', 'roughnessTexture'], ['diffuseRoughness', 'texture'], ['anisotropy', 'texture'],
  ['iridescence', 'strengthTexture'], ['iridescence', 'thicknessTexture'], ['occlusion', 'texture'], ['bump', 'texture'],
] as const;

// Both tables against MaterialDesc, in types only: a texture field added there and not here does not compile.
type TextureKey<T> = { [K in keyof T]-?: K extends `${string}Texture` | 'texture' ? K & string : never }[keyof T];
type Nested = { [R in keyof MaterialDesc]-?: NonNullable<MaterialDesc[R]> extends infer V
  ? V extends ArrayLike<unknown> ? never : V extends object ? `${R}.${TextureKey<V>}` : never : never }[keyof MaterialDesc];
type Listed = (typeof EXTRA_SLOTS)[number] extends infer S ? S extends readonly [infer R extends string, infer F extends string] ? `${R}.${F}` : never : never;
type Complete<Missing extends never> = Missing;
export type SlotsCovered = [
  Complete<Exclude<Nested, Listed>>, Complete<Exclude<Listed, Nested>>, Complete<Exclude<TextureKey<MaterialDesc>, (typeof BASE_SLOTS)[number][0]>>,
];

/**
 * The material with every texture index it names mapped through `f`, for content whose textures take other indices in
 * the scene (a streamed region's own list of textures). The slots are the ledger's own, so nothing is missed.
 */
export function mapMaterialTextures(d: MaterialDesc, f: (index: number) => number): MaterialDesc {
  const out: Record<string, unknown> = { ...d };
  for (const [slot] of BASE_SLOTS) {
    const t = d[slot];
    if (t !== undefined && t !== null) out[slot] = f(t);
  }
  for (const [record, field] of EXTRA_SLOTS) {
    const r = d[record] as Record<string, unknown> | undefined;
    const t = r?.[field] as number | undefined | null;
    if (t === undefined || t === null) continue;
    out[record] = { ...(out[record] as Record<string, unknown>), [field]: f(t) };
  }
  if (d.hookTextures !== undefined) out.hookTextures = Object.fromEntries(Object.entries(d.hookTextures).map(([name, t]) => [name, f(t)]));
  return out as unknown as MaterialDesc;
}
