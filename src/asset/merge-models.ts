// The merging of loaded models into a scene's content, loaded by createScene only for content that has models.
//
// Each model's textures, materials and meshes go after the scene's own, their indices moved past them, and their
// names start with the model's key ('hero/skin'), so two models with a material 'skin' do not collide. Two keys of one
// loaded model share its content: the second key names the same meshes and materials. A static that names a model
// (`{ model: 'room', position }`) places every mesh of it, as placeModel did.
//
// Load-time code: it allocates and throws with the names to use.

import { fail } from '../core/assert.ts';
import type {
  MaterialAnisotropy, MaterialClearcoat, MaterialDesc, MaterialDiffuseRoughness, MaterialIridescence, MaterialGlass, MaterialOcclusion, MaterialBump, MaterialSheen, MaterialSpecular, MeshDesc, SceneContent, StaticInstanceDesc, TextureDesc,
} from '../scene-contract/content-types.ts';
import { placeMesh } from './place-copies.ts';
import type { ModelSceneContent } from './load-model.ts';
import type { LoadedModel } from './loaded-model.ts';
import type { PackContent, PackContentOptions, TextureCompression } from './pack-reader.ts';

/** One key of SceneContent.models after merging: where its content lies in the scene. */
export interface SceneModel {
  readonly key: string;
  readonly model: LoadedModel;
  /** The first key of the same loaded model, whose content this one shares (itself for the first). */
  readonly owner: string;
  /** Its meshes, materials (the pack model's order, −1 for one no mesh draws with) and textures as scene indices. */
  readonly meshes: readonly number[];
  /** The descriptions of `meshes`, only for a model the pack kept a mesh of once (MeshDesc.placements). */
  readonly copies?: readonly MeshDesc[];
  readonly materials: readonly number[];
  readonly textures: readonly number[];
  /** The pack's skeleton of the model (−1 none) and its clips (pack clip indices). */
  readonly skeleton: number;
  readonly clips: readonly number[];
  /** Whether a mesh of it is skinned. */
  readonly skinned: boolean;
  /** Material features the renderer cannot express, and what was done instead (Pack.content's warnings). */
  readonly warnings: readonly string[];
}

// ---- texture indices of a material -----------------------------------------------------------------------------

type TextureKeys<T> = { [K in keyof T]-?: K extends `${string}Texture` | 'texture' ? K : never }[keyof T];
/** True when `L` names every texture index of `T`: a field renamed or added in content-types.ts breaks the build here. */
type Covers<T, L extends readonly PropertyKey[]> = [Exclude<TextureKeys<T>, L[number]>] extends [never] ? true : false;

const MATERIAL_TEXTURES = ['colorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture'] as const satisfies readonly TextureKeys<MaterialDesc>[];
const SPECULAR_TEXTURES = ['strengthTexture', 'colorTexture'] as const satisfies readonly TextureKeys<MaterialSpecular>[];
const CLEARCOAT_TEXTURES = ['strengthTexture', 'roughnessTexture', 'normalTexture'] as const satisfies readonly TextureKeys<MaterialClearcoat>[];
const SHEEN_TEXTURES = ['colorTexture', 'roughnessTexture'] as const satisfies readonly TextureKeys<MaterialSheen>[];
const DIFFUSE_ROUGHNESS_TEXTURES = ['texture'] as const satisfies readonly TextureKeys<MaterialDiffuseRoughness>[];
const IRIDESCENCE_TEXTURES = ['strengthTexture', 'thicknessTexture'] as const satisfies readonly TextureKeys<MaterialIridescence>[];
const ANISOTROPY_TEXTURES = ['texture'] as const satisfies readonly TextureKeys<MaterialAnisotropy>[];
const OCCLUSION_TEXTURES = ['texture'] as const satisfies readonly TextureKeys<MaterialOcclusion>[];
const BUMP_TEXTURES = ['texture'] as const satisfies readonly TextureKeys<MaterialBump>[];
const GLASS_TEXTURES = ['transmissionTexture', 'thicknessTexture'] as const satisfies readonly TextureKeys<MaterialGlass>[];
const COVERED: [
  Covers<MaterialDesc, typeof MATERIAL_TEXTURES>, Covers<MaterialSpecular, typeof SPECULAR_TEXTURES>,
  Covers<MaterialClearcoat, typeof CLEARCOAT_TEXTURES>, Covers<MaterialGlass, typeof GLASS_TEXTURES>,
  Covers<MaterialSheen, typeof SHEEN_TEXTURES>, Covers<MaterialDiffuseRoughness, typeof DIFFUSE_ROUGHNESS_TEXTURES>,
  Covers<MaterialIridescence, typeof IRIDESCENCE_TEXTURES>,
  Covers<MaterialAnisotropy, typeof ANISOTROPY_TEXTURES>, Covers<MaterialOcclusion, typeof OCCLUSION_TEXTURES>,
  Covers<MaterialBump, typeof BUMP_TEXTURES>,
] = [true, true, true, true, true, true, true, true, true, true];
void COVERED;
/** The optional material family's fields and the texture indices of each. */
const OPTIONAL_TEXTURES: readonly (readonly ['occlusion' | 'bump' | 'sheen' | 'diffuseRoughness' | 'iridescence' | 'anisotropy', readonly string[]])[] = [
  ['occlusion', OCCLUSION_TEXTURES], ['bump', BUMP_TEXTURES], ['sheen', SHEEN_TEXTURES], ['diffuseRoughness', DIFFUSE_ROUGHNESS_TEXTURES], ['iridescence', IRIDESCENCE_TEXTURES], ['anisotropy', ANISOTROPY_TEXTURES],
];

/** A copy of `part` with each texture index of `keys` moved by `base`; `part` itself when it has none. */
function moveTextures<T extends object>(part: T, keys: readonly string[], base: number): T {
  let out: T | null = null;
  for (const k of keys) {
    const v = (part as Record<string, unknown>)[k];
    if (typeof v !== 'number') continue;
    out ??= { ...part };
    (out as Record<string, unknown>)[k] = v + base;
  }
  return out ?? part;
}

/** `m` with every texture index it holds moved by `base` (textures placed after `base` others), and named `name`. */
export function moveMaterialTextures(m: MaterialDesc, base: number, name: string | undefined): MaterialDesc {
  let out: MaterialDesc = moveTextures({ ...m, name }, MATERIAL_TEXTURES, base);
  if (m.specular !== undefined) out = { ...out, specular: moveTextures(m.specular, SPECULAR_TEXTURES, base) };
  if (m.clearcoat !== undefined) out = { ...out, clearcoat: moveTextures(m.clearcoat, CLEARCOAT_TEXTURES, base) };
  for (const [field, keys] of OPTIONAL_TEXTURES) {
    const part = m[field];
    if (part !== undefined) out = { ...out, [field]: moveTextures(part as object, keys, base) };
  }
  if (m.glass !== undefined) out = { ...out, glass: moveTextures(m.glass, GLASS_TEXTURES, base) };
  if (m.hookTextures !== undefined) {
    const hook: Record<string, number> = {};
    for (const [k, v] of Object.entries(m.hookTextures)) hook[k] = v + base;
    out = { ...out, hookTextures: hook };
  }
  return out;
}

// ---- merging ---------------------------------------------------------------------------------------------------

function isLoadedModel(v: unknown): v is LoadedModel {
  if (v === null || typeof v !== 'object') return false;
  const m = v as LoadedModel;
  return typeof m.name === 'string' && m.pack !== null && typeof m.pack === 'object' && typeof m.pack.content === 'function' && Array.isArray(m.events);
}

/**
 * `content` with its models merged in (see the top of this file), and where each model's content lies. Reads each
 * loaded model's content once, with the texture formats `compression` offers. Throws for a value of `models` that is
 * not a loaded model, a key with a slash, a static naming a model that is not there or one that is skinned or
 * animated (scene.add places those).
 */
export async function mergeModels(
  content: ModelSceneContent, compression: TextureCompression,
): Promise<{ content: SceneContent; models: SceneModel[] }> {
  const { models: record = {} } = content;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) fail('createScene: models must be a record of loaded models by key, { hero: await loadModel(url) }');
  const entries = Object.entries(record);
  const owners = new Set<LoadedModel>();
  for (const [key, model] of entries) {
    if (!isLoadedModel(model)) fail(`createScene: models.${key} is not a loaded model (loadModel or loadGlb gives one)`);
    if (key === '' || key.includes('/')) fail(`createScene: model key '${key}' must be a name without a slash`);
    owners.add(model);
  }
  // One read per loaded model, in parallel; a second key of it shares the content.
  const options: PackContentOptions = { compression };
  const read = new Map<LoadedModel, PackContent>();
  await Promise.all([...owners].map(async (m) => { read.set(m, await m.pack.content([m.name], options)); }));

  const meshes: MeshDesc[] = [...(content.meshes ?? [])];
  const textures: TextureDesc[] = [...(content.textures ?? [])];
  // Without materials the scene's own meshes draw with the default material at 0: keep it there.
  const materials: MaterialDesc[] = content.materials !== undefined ? [...content.materials] : meshes.length > 0 ? [{}] : [];
  const placed = new Map<LoadedModel, SceneModel>();
  const models: SceneModel[] = [];
  for (const [key, m] of entries) {
    const shared = placed.get(m);
    if (shared !== undefined) { models.push({ ...shared, key }); continue; }
    const pc = read.get(m)!;
    const entry = pc.models.get(m.name);
    if (entry === undefined) fail(`createScene: models.${key}: its pack has no model '${m.name}'`);
    const textureBase = textures.length, materialBase = materials.length, meshBase = meshes.length;
    for (const t of pc.textures) textures.push({ ...t, name: `${key}/${t.name ?? ''}` });
    pc.materials.forEach((mat, i) => materials.push(moveMaterialTextures(mat, textureBase, `${key}/${mat.name ?? `material${i}`}`)));
    for (const mesh of pc.meshes) {
      meshes.push({
        ...mesh, name: `${key}/${mesh.name}`, submeshes: mesh.submeshes.map((s) => ({ ...s, material: s.material + materialBase })),
        ...(m.pick === undefined ? null : { pick: m.pick }),
      });
    }
    const sm: SceneModel = {
      key, model: m, owner: key,
      meshes: entry.meshes.map((i) => i + meshBase),
      ...(entry.meshes.some((i) => pc.meshes[i].placements) ? { copies: entry.meshes.map((i) => pc.meshes[i]) } : null),
      materials: entry.materials.map((i) => (i < 0 ? -1 : i + materialBase)),
      textures: pc.textures.map((_, i) => i + textureBase),
      skeleton: entry.skeleton, clips: entry.clips,
      skinned: entry.meshes.some((i) => pc.meshes[i].layout === 'skinned'),
      warnings: pc.warnings,
    };
    placed.set(m, sm);
    models.push(sm);
  }

  const statics: StaticInstanceDesc[] = [];
  let byKey: Map<string, SceneModel> | undefined;
  for (const s of content.statics ?? []) {
    if (!('model' in s)) { statics.push(s); continue; }
    const { model: key, ...place } = s;
    byKey ??= new Map(models.map(m => [m.key, m]));
    const sm = byKey.get(key);
    if (sm === undefined) {
      const keys = [...byKey.keys()];
      fail(keys.length === 0
        ? `createScene: a static names model '${key}', but the content has no models`
        : `createScene: a static names model '${key}'; the models are ${keys.map((k) => `'${k}'`).join(', ')}`);
    }
    if ('materials' in place) fail(`createScene: a static of model '${key}' takes no materials (they are per mesh); write the model's materials instead`);
    if (sm.skinned || sm.clips.length > 0) {
      fail(`createScene: model '${key}' is ${sm.skinned ? 'skinned' : 'animated'}, and a static never moves; place it with scene.add('${key}')`);
    }
    const { position = [0, 0, 0], rotation = [0, 0, 0, 1], scale = 1, ...own } = place;
    sm.meshes.forEach((mesh, i) => {
      if (sm.copies?.[i].placements === undefined) { statics.push({ ...place, mesh }); return; }
      const desc = { name: meshes[mesh].name ?? key, placements: sm.copies[i].placements };
      for (const copy of placeMesh(mesh, desc, position, rotation, scale, (message) => fail(`createScene: a static of model '${key}': ${message}`))) {
        // What the static says itself (its tint, its light mask) goes over what the pack says of the copy.
        statics.push({ ...place, ...copy, ...own });
      }
    });
  }
  const { models: _models, ...rest } = content;
  void _models;
  return { content: { ...rest, meshes, textures, materials, statics }, models };
}
