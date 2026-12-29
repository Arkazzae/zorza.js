// The pack TOC side of the optional material family (the KHR lobes): their checks, the material fields a lit material
// takes from them, and their texture slots. pack-toc-authored.ts brings it: the reader loads that for a TOC whose
// material has one of the fields, and the writers and synchronous inspection (pack-format.ts) have it with them.
import type { MaterialAnisotropy, MaterialDesc, MaterialDiffuseRoughness, MaterialIridescence, MaterialSheen, TextureDesc } from '../scene-contract/content-types.ts';
import type { PackToc, TocAnisotropy, TocDiffuseRoughness, TocIridescence, TocMaterial, TocSheen, TocTextureRef } from './pack-toc.ts';
import type { TocFields } from './pack-toc-check.ts';
import type { LobeUvSlot, slotRegistry, UvPlacement, UvSlot } from './texture-transform.ts';

type TextureUsage = NonNullable<TextureDesc['usage']>;
type TextureIndex = (ref: TocTextureRef, usage: TextureUsage) => number;

/** Whether a TOC material has one of the lobes' objects (pack-reader.ts asks the same before it loads this). */
export const declaresLobe = (m: TocMaterial): boolean => 'sheen' in m || 'diffuseRoughness' in m || 'iridescence' in m || 'anisotropy' in m;

const LOBE_UV_SLOTS: readonly LobeUvSlot[] = ['sheenColor', 'sheenRoughness', 'diffuseRoughness', 'iridescence', 'iridescenceThickness', 'anisotropy'];

/** Adds the lobes' slots to texture-transform.ts's registry; a second call adds nothing. */
export function addLobeSlots(registry: typeof slotRegistry): void {
  if (registry.refs !== undefined) return;
  registry.slots.push(...LOBE_UV_SLOTS);
  for (const slot of LOBE_UV_SLOTS) registry.labels[slot] = `${slot}Texture`;
  registry.refs = (m, refs) => {
    refs.sheenColor = m.sheen?.colorTexture ?? null;
    refs.sheenRoughness = m.sheen?.roughnessTexture ?? null;
    refs.diffuseRoughness = m.diffuseRoughness?.texture ?? null;
    refs.iridescence = m.iridescence?.texture ?? null;
    refs.iridescenceThickness = m.iridescence?.thicknessTexture ?? null;
    refs.anisotropy = m.anisotropy?.texture ?? null;
  };
}

/** The lobe objects of each TOC material, against the TOC's textures. */
export function checkLobeToc(fields: TocFields, toc: PackToc): void {
  const { fail, fin, obj, vec } = fields, textures = toc.textures;
  for (const [i, m] of (toc.materials as unknown as Record<string, unknown>[]).entries()) {
    const p = `materials[${i}]`;
    if (m.diffuseRoughness !== undefined) {
      const pRough = `${p}.diffuseRoughness`, d = obj(m.diffuseRoughness, pRough);
      const factor = fin(d.factor, `${pRough}.factor`);
      if (!(factor > 0 && factor <= 1)) fail(`${pRough}.factor`, 'expected (0, 1]');
      fields.ref(d.texture, `${pRough}.texture`, textures.length, false);
    }
    if (m.iridescence !== undefined) {
      const pFilm = `${p}.iridescence`, film = obj(m.iridescence, pFilm);
      const factor = fin(film.factor, `${pFilm}.factor`);
      if (!(factor > 0 && factor <= 1)) fail(`${pFilm}.factor`, 'expected (0, 1]');
      if (!(fin(film.ior, `${pFilm}.ior`) >= 1)) fail(`${pFilm}.ior`, 'expected at least 1');
      for (const key of ['thicknessMinimum', 'thicknessMaximum'] as const) {
        if (!(fin(film[key], `${pFilm}.${key}`) >= 0)) fail(`${pFilm}.${key}`, 'expected at least 0');
      }
      fields.ref(film.texture, `${pFilm}.texture`, textures.length, false);
      fields.ref(film.thicknessTexture, `${pFilm}.thicknessTexture`, textures.length, false);
    }
    if (m.anisotropy !== undefined) {
      const pAniso = `${p}.anisotropy`, a = obj(m.anisotropy, pAniso);
      const strength = fin(a.strength, `${pAniso}.strength`);
      if (!(strength > 0 && strength <= 1)) fail(`${pAniso}.strength`, 'expected (0, 1]');
      fin(a.rotation, `${pAniso}.rotation`);
      fields.ref(a.texture, `${pAniso}.texture`, textures.length, false);
    }
    if (m.sheen !== undefined) {
      const pSheen = `${p}.sheen`, s = obj(m.sheen, pSheen);
      vec(s.colorFactor, `${pSheen}.colorFactor`, 3);
      if ((s.colorFactor as number[]).some(c => c < 0 || c > 1)) fail(`${pSheen}.colorFactor`, 'expected RGB in [0, 1]');
      const roughness = fin(s.roughnessFactor, `${pSheen}.roughnessFactor`);
      if (roughness < 0 || roughness > 1) fail(`${pSheen}.roughnessFactor`, 'expected [0, 1]');
      fields.ref(s.colorTexture, `${pSheen}.colorTexture`, textures.length, false);
      fields.ref(s.roughnessTexture, `${pSheen}.roughnessTexture`, textures.length, false);
    }
  }
}

/** The lobe textures of a material that the renderer takes, and the one placement they are all sampled at. */
interface LobeTextureSet {
  readonly has: (slot: UvSlot) => boolean;
  /** `{ uv }` for a lobe with one of these slots' textures, where the placement is not the identity. */
  readonly place: (...slots: UvSlot[]) => { uv?: NonNullable<UvPlacement['residual'][UvSlot]> };
}

/** One placement serves the textures of all lobes (MaterialDesc): the first one's. */
function lobeTextureSet(m: TocMaterial, uv: UvPlacement, warn: (message: string) => void): LobeTextureSet {
  const slots: readonly (readonly [keyof UvPlacement['residual'], TocTextureRef | null | undefined])[] = [
    ['sheenColor', m.sheen?.colorTexture], ['sheenRoughness', m.sheen?.roughnessTexture], ['diffuseRoughness', m.diffuseRoughness?.texture],
    ['iridescence', m.iridescence?.texture], ['iridescenceThickness', m.iridescence?.thicknessTexture], ['anisotropy', m.anisotropy?.texture],
  ];
  const kept = slots.filter(([slot, ref]) => {
    if (ref === null || ref === undefined) return false;
    if (slot === 'baseColor' || !uv.secondary.includes(slot)) return true;
    warn(`${slot}Texture samples the second UV set, which a lobe does not read yet; left out`);
    return false;
  });
  const first = kept.length > 0 ? uv.residual[kept[0][0]] : null;
  for (const [slot] of kept.slice(1)) {
    if (JSON.stringify(uv.residual[slot]) !== JSON.stringify(first)) warn(`${slot}Texture is placed differently from ${kept[0][0]}Texture, and one placement serves them; sampled at ${kept[0][0]}Texture's`);
  }
  const has = (slot: UvSlot): boolean => kept.some(([s]) => s === slot);
  return { has, place: (...of) => (first && of.some(has) ? { uv: first } : {}) };
}

/**
 * KHR_materials_sheen of a pack material. The colour comes from the sRGB texture of its image and the roughness from
 * the A of a linear one, or of the colour's texture when both name one image (sRGB leaves A linear).
 */
function toMaterialSheen(
  s: TocSheen, lobes: LobeTextureSet, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
): MaterialSheen {
  const { has } = lobes;
  const color = has('sheenColor') ? textureIndex(s.colorTexture!, 'color') : undefined;
  const shared = color !== undefined && s.roughnessTexture?.texture === s.colorTexture?.texture;
  return {
    color: s.colorFactor,
    roughness: s.roughnessFactor,
    ...(color !== undefined ? { colorTexture: color } : {}),
    ...(has('sheenRoughness') ? { roughnessTexture: shared ? color : textureIndex(s.roughnessTexture!, 'orm') } : {}),
    ...lobes.place('sheenColor', 'sheenRoughness'),
  };
}

/** KHR_materials_iridescence of a pack material: its factors, and its two textures (linear) with their placement. */
function toMaterialIridescence(
  f: TocIridescence, lobes: LobeTextureSet, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
): MaterialIridescence {
  const { has } = lobes;
  return {
    strength: f.factor, ior: f.ior, thicknessMinimum: f.thicknessMinimum, thicknessMaximum: f.thicknessMaximum,
    ...(has('iridescence') ? { strengthTexture: textureIndex(f.texture!, 'orm') } : {}),
    ...(has('iridescenceThickness') ? { thicknessTexture: textureIndex(f.thicknessTexture!, 'orm') } : {}),
    ...lobes.place('iridescence', 'iridescenceThickness'),
  };
}

/** KHR_materials_anisotropy of a pack material: its factors, and its texture (linear) with its placement. */
function toMaterialAnisotropy(
  a: TocAnisotropy, lobes: LobeTextureSet, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
): MaterialAnisotropy {
  return {
    strength: a.strength, rotation: a.rotation,
    ...(lobes.has('anisotropy') ? { texture: textureIndex(a.texture!, 'orm') } : {}),
    ...lobes.place('anisotropy'),
  };
}

/** KHR_materials_diffuse_roughness of a pack material: its factor, and its texture (linear, R) with its placement. */
function toMaterialDiffuseRoughness(
  d: TocDiffuseRoughness, lobes: LobeTextureSet, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
): MaterialDiffuseRoughness {
  const { has } = lobes;
  return { roughness: d.factor, ...(has('diffuseRoughness') ? { texture: textureIndex(d.texture!, 'orm') } : {}), ...lobes.place('diffuseRoughness') };
}

/**
 * The lobe fields of a TOC material: takes the lobe slots out of `uv`'s second-set slots at once, and returns what gives
 * the material its fields, its textures numbered by `textureIndex`. Only a lit material calls that.
 */
export function optionalFields(
  m: TocMaterial, uv: UvPlacement, warn: (message: string) => void,
): (textureIndex: TextureIndex) => Partial<Pick<MaterialDesc, 'sheen' | 'iridescence' | 'anisotropy' | 'diffuseRoughness'>> {
  const lobes = lobeTextureSet(m, uv, warn);
  uv.secondary = uv.secondary.filter(slot => !(LOBE_UV_SLOTS as readonly UvSlot[]).includes(slot));
  return textureIndex => ({
    ...(m.sheen !== undefined ? { sheen: toMaterialSheen(m.sheen, lobes, textureIndex) } : {}),
    ...(m.iridescence !== undefined ? { iridescence: toMaterialIridescence(m.iridescence, lobes, textureIndex) } : {}),
    ...(m.anisotropy !== undefined ? { anisotropy: toMaterialAnisotropy(m.anisotropy, lobes, textureIndex) } : {}),
    ...(m.diffuseRoughness !== undefined ? { diffuseRoughness: toMaterialDiffuseRoughness(m.diffuseRoughness, lobes, textureIndex) } : {}),
  });
}
