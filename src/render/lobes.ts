// The KHR material lobes, the optional material family of the second feature word: the checks of a material's lobes, its
// word, parameter blocks, textures and group entries, and the fit to a stage's texture limit. A scene build that first
// meets a material of the family loads it, and it sets materials.ts `optional` (openGpuLobes, gl/lobes.ts openGlLobes);
// a scene edit's checks import it (edit-checks.ts). The shader texts are shaders/lobes.wgsl.ts and
// shaders/gl/lobes.glsl.ts.
import { fail } from '../core/assert.ts';
import { hexToLinear } from '../core/math/color.ts';
import type { MaterialAnisotropy, MaterialDesc, MaterialDiffuseRoughness, MaterialIridescence, MaterialSheen, MeshDesc } from '../scene-contract/content-types.ts';
import { MATERIAL_FLOATS } from './material-layout.ts';
import type { ResolvedContent, ResolvedMaterial } from './content-defaults.ts';
import type { MaterialDefaults } from './materials-webgpu.ts';
import type { TextureDesc } from '../scene-contract/content-types.ts';
import type { FogSpace } from './fog.ts';
import { type BindingDef, CLEARCOAT_TEXTURES, FRAME_GROUP, MATERIAL_GROUP, SPECULAR_TEXTURES } from './bindings.ts';
import type { SceneOptions } from './renderer.ts';
import { animatedSlots, coatCode, declaresCoat, declaresOptional, declaresStates, FEATURE_CLEARCOAT, FEATURE_VOLUME_FADE, hasGlass, materialFeatures, materialFeatures2, optional } from './materials.ts';
import { fragmentTextures, validateMaterial } from './material-options.ts';
import { useLobes, useStates } from './material-family.ts';
import {
  FEATURE_LOBES, GROUP_LOBES, LOBE_MAP_SHIFT, LOBE_SHARED_IRIDESCENCE, LOBE_SHARED_SHEEN, LOBE_SLOTS, lobeBindings, lobeMaps, ML_ANISOTROPY, ML_DIFFUSE, ML_IRIDESCENCE,
  ML_SHEEN, MLP_LINEAR, MLP_OFFSET, REGION_LOBES, REGION_LOBES_PLACEMENT,
} from './lobe-layout.ts';

export { LOBE_SHARED_IRIDESCENCE, LOBE_SHARED_SHEEN, LOBE_SLOTS, lobeBindings, lobeMaps };

const IDENTITY_UV: readonly number[] = [1, 0, 0, 1, 0, 0];

/** How many textures a material with this second word samples for its lobes. */
export function lobeSamplers(word2: number): number {
  let n = 0;
  for (let mask = lobeMaps(word2); mask !== 0; mask >>>= 1) n += mask & 1;
  return n;
}

/** A colour as linear numbers: a '#rrggbb' of a description not yet resolved is read, a bad one is black (refused by checkLobes). */
function linear(c: MaterialSheen['color']): ArrayLike<number> {
  if (typeof c !== 'string') return c ?? [0, 0, 0];
  const out = [0, 0, 0];
  hexToLinear(out, c);
  return out;
}

/** The sheen of a material when it shows: a colour that is not black; a black one is the material without it. */
function sheenOf(m: MaterialDesc): MaterialSheen | null {
  const s = m.sheen;
  if (s == null || m.unlit === true) return null;
  const c = linear(s.color);
  return c[0] > 0 || c[1] > 0 || c[2] > 0 ? s : null;
}

/** The diffuse roughness of a material when it shows: a factor above 0; 0 is the Lambert diffuse, the material without it. */
function diffuseOf(m: MaterialDesc): MaterialDiffuseRoughness | null {
  const d = m.diffuseRoughness;
  return d != null && m.unlit !== true && (d.roughness ?? 0) > 0 ? d : null;
}

/** The thin film of a material when it shows: a strength above 0; 0 is no film. */
function filmOf(m: MaterialDesc): MaterialIridescence | null {
  const f = m.iridescence;
  return f != null && m.unlit !== true && (f.strength ?? 0) > 0 ? f : null;
}

/** The anisotropy of a material when it shows: a strength above 0; 0 is the isotropic highlight. */
function anisotropyOf(m: MaterialDesc): MaterialAnisotropy | null {
  const a = m.anisotropy;
  return a != null && m.unlit !== true && (a.strength ?? 0) > 0 ? a : null;
}

/** The lobes of a material that show, each with its name, in the order their one placement is chosen. */
function lobesOf(m: MaterialDesc): [name: string, lobe: { readonly uv?: ArrayLike<number> }, textures: (number | undefined)[]][] {
  const sheen = sheenOf(m), diffuse = diffuseOf(m), out: ReturnType<typeof lobesOf> = [];
  if (sheen !== null) out.push(['sheen', sheen, [sheen.colorTexture, sheen.roughnessTexture]]);
  if (diffuse !== null) out.push(['diffuseRoughness', diffuse, [diffuse.texture]]);
  const film = filmOf(m);
  if (film !== null) out.push(['iridescence', film, [film.strengthTexture, film.thicknessTexture]]);
  const aniso = anisotropyOf(m);
  if (aniso !== null) out.push(['anisotropy', aniso, [aniso.texture]]);
  return out;
}

/** The texture of each LOBE_SLOTS slot the material samples (undefined for none), of the lobes that show. */
export function lobeTextures(m: MaterialDesc): (number | undefined)[] {
  const sheen = sheenOf(m);
  const color = sheen?.colorTexture ?? undefined, roughness = sheen?.roughnessTexture ?? undefined;
  const film = filmOf(m), strength = film?.strengthTexture ?? undefined, thickness = film?.thicknessTexture ?? undefined;
  return [color, roughness !== color ? roughness : undefined, diffuseOf(m)?.texture ?? undefined, strength, thickness !== strength ? thickness : undefined, anisotropyOf(m)?.texture ?? undefined];
}

/** The second feature word of a material: 0 where every lobe is off. */
export function lobeFeatures(m: MaterialDesc): number {
  if (lobesOf(m).length === 0) return 0;
  const sheen = sheenOf(m);
  let word = FEATURE_LOBES;
  lobeTextures(m).forEach((t, k) => { if (t !== undefined) word |= 1 << (LOBE_MAP_SHIFT + k); });
  if (sheen !== null && sheen.roughnessTexture != null && sheen.roughnessTexture === sheen.colorTexture) word |= LOBE_SHARED_SHEEN;
  const film = filmOf(m);
  if (film !== null && film.thicknessTexture != null && film.thicknessTexture === film.strengthTexture) word |= LOBE_SHARED_IRIDESCENCE;
  return word;
}

const DIFFUSE_FIELDS = { roughness: 1, texture: 1, uv: 1 } satisfies Record<keyof MaterialDiffuseRoughness, 1>;
const FILM_FIELDS = {
  strength: 1, ior: 1, thicknessMinimum: 1, thicknessMaximum: 1, strengthTexture: 1, thicknessTexture: 1, uv: 1,
} satisfies Record<keyof MaterialIridescence, 1>;
const ANISOTROPY_FIELDS = { strength: 1, rotation: 1, texture: 1, uv: 1 } satisfies Record<keyof MaterialAnisotropy, 1>;
const SHEEN_FIELDS = { color: 1, roughness: 1, colorTexture: 1, roughnessTexture: 1, uv: 1 } satisfies Record<keyof MaterialSheen, 1>;

function checkLobe(lobe: object, name: string, fields: object, textures: readonly string[], where: string, textureCount: number): void {
  if (typeof lobe !== 'object') fail(`${where}: ${name} must be an object`);
  for (const key of Object.keys(lobe)) if (!(key in fields)) fail(`${where}: ${name}.${key} is not a field of it`);
  const l = lobe as Record<string, unknown>;
  for (const key of textures) {
    const t = l[key];
    if (t !== undefined && t !== null && !(Number.isInteger(t) && (t as number) >= 0 && (t as number) < textureCount)) fail(`${where}: ${name}.${key} ${String(t)} out of range`);
  }
  const uv = l.uv as ArrayLike<number> | undefined;
  if (uv !== undefined) {
    if (uv.length < 6) fail(`${where}: ${name}.uv needs 6 numbers`);
    for (let k = 0; k < 6; k++) if (!Number.isFinite(uv[k])) fail(`${where}: ${name}.uv has a non-finite number`);
  }
}

function unit(v: unknown, what: string): void {
  if (v !== undefined && !(typeof v === 'number' && v >= 0 && v <= 1)) fail(`${what} must be a number in [0, 1], not ${String(v)}`);
}

/**
 * The materials as they are drawn. A hooked, shader-definition, glass or impostor material takes no separate occlusion
 * map, bump map or lobe (sheen, diffuseRoughness, iridescence, anisotropy), and is drawn without them, not refused: a
 * glTF file or a pack gives them to a material, and the game that adds a hook or glass to it did not ask for them. One
 * warning names the materials of the call that lose something.
 */
export function drawnMaterials<M extends MaterialDesc>(materials: readonly M[]): M[] {
  const lost: string[] = [];
  const drawn = materials.map((m) => {
    // An unlit material draws none of them anyway.
    if (m.unlit === true || !(m.impostor || m.hook !== undefined || (m as { shader?: unknown }).shader !== undefined || hasGlass(m))) return m;
    const maps = (['occlusion', 'bump'] as const).filter((slot) => m[slot] != null);
    const lobes = lobeFeatures(m) === 0 ? [] : lobesOf(m).map(([name]) => name);
    if (maps.length === 0 && lobes.length === 0) return m;
    const secondaryUv = m.secondaryUv?.filter((slot) => !(maps as readonly string[]).includes(slot));
    const kept = { ...m, secondaryUv: secondaryUv?.length ? secondaryUv : undefined } as unknown as Record<string, unknown>;
    for (const field of [...maps, ...lobes]) kept[field] = undefined;
    // development only {
    lost.push(`'${m.name}' (${[...maps.map((slot) => (slot === 'bump' ? 'bump map' : 'separate occlusion map')), ...lobes].join(', ')})`);
    // } development only
    return kept as unknown as M;
  });
  // development only {
  if (lost.length > 0) console.warn(`[zorza] a hooked, shader-definition, glass or impostor material is drawn without these: ${lost.join(', ')}`);
  // } development only
  return drawn;
}

/** The statics that may put another material on a mesh's submeshes. */
type Placements = readonly { readonly mesh: number; readonly materials?: ArrayLike<number> }[];

/** The materials drawn on `mesh`, the mesh `index`: its submeshes' and what its statics put on them. */
const materialsOn = (mesh: MeshDesc, index: number, statics: Placements): number[] =>
  [...mesh.submeshes.map((s) => s.material), ...statics.flatMap((s) => (s.mesh === index ? Array.from(s.materials ?? []) : []))];

const withoutSet = <M extends MeshDesc>({ secondaryUv: _, ...mesh }: M): M => mesh as unknown as M;

/**
 * A scene build's content as it is drawn: drawnMaterials, and a mesh loses its second UV set where a material on it
 * lost the maps that read the set and no material on it reads it any more, as a hooked or impostor material refuses a
 * mesh that carries one.
 */
export function drawnContent(content: ResolvedContent): ResolvedContent {
  const materials = drawnMaterials(content.materials);
  const lost = (i: number): boolean => !!content.materials[i]?.secondaryUv?.length && !materials[i].secondaryUv?.length;
  const meshes = content.meshes.map((mesh, k) => {
    if (mesh.secondaryUv === undefined) return mesh;
    const on = materialsOn(mesh, k, content.statics);
    return on.some(lost) && !on.some((i) => materials[i]?.secondaryUv?.length) ? withoutSet(mesh) : mesh;
  });
  return { ...content, materials, meshes };
}

/**
 * The same for what a scene edit adds, at its commit, in place. An edit adds no mesh with a second UV set, so an added
 * material that reads it for its occlusion or bump map alone is drawn without them on an added mesh, as a streamed level
 * is (stream-edits.ts). `lost`: the added materials drawnMaterials already took such a map from. A mesh whose set is
 * read by any other map keeps it, and the edit's prepare refuses it by name.
 */
export function settleSecondUv(
  meshes: Map<number, MeshDesc>, added: Map<number, MaterialDesc>, statics: Placements,
  materialAt: (i: number) => MaterialDesc | undefined, lost: ReadonlySet<number>,
): void {
  const droppable = (i: number): boolean => {
    const slots = added.get(i)?.secondaryUv;
    return !!slots?.length && slots.every((s) => s === 'occlusion' || s === 'bump');
  };
  const dropped = new Set<number>();
  for (const [k, mesh] of meshes) {
    if (mesh.secondaryUv === undefined) continue;
    const on = materialsOn(mesh, k, statics);
    if (!on.some((i) => lost.has(i) || droppable(i)) || on.some((i) => materialAt(i)?.secondaryUv?.length && !droppable(i))) continue;
    meshes.set(k, withoutSet(mesh));
    for (const i of on) if (droppable(i)) dropped.add(i);
  }
  for (const i of dropped) {
    const m = added.get(i)!;
    // development only {
    console.warn(`[zorza] scene edit: material '${m.name}' is drawn without its ${m.secondaryUv!.join(' and ')} map, which reads TEXCOORD_1, as an edit adds no mesh with a second UV set; put the map on TEXCOORD_0, or give the model to createScene`);
    // } development only
    added.set(i, { ...m, ...Object.fromEntries(m.secondaryUv!.map((s) => [s, undefined])), secondaryUv: undefined });
  }
}

/**
 * The numbers and textures of a material's lobes (MaterialDesc.sheen, diffuseRoughness). An unlit material ignores its
 * lobes, as it does its other lit terms; what cannot draw them loses them before this (drawnMaterials).
 */
export function checkLobes(m: MaterialDesc, where: string, textureCount: number): void {
  const s = m.sheen;
  if (s != null) {
    checkLobe(s, 'sheen', SHEEN_FIELDS, ['colorTexture', 'roughnessTexture'], where, textureCount);
    unit(s.roughness, `${where}: sheen.roughness`);
    if (typeof s.color === 'string' && !hexToLinear([0, 0, 0], s.color)) fail(`${where}: sheen.color is '${s.color}', not a colour: '#rrggbb' or '#rgb', or three linear numbers`);
    const c = linear(s.color);
    if (!(c.length >= 3 && c[0] >= 0 && c[1] >= 0 && c[2] >= 0 && c[0] <= 1 && c[1] <= 1 && c[2] <= 1)) fail(`${where}: sheen.color must be three numbers in [0, 1]`);
  }
  const d = m.diffuseRoughness;
  if (d != null) {
    checkLobe(d, 'diffuseRoughness', DIFFUSE_FIELDS, ['texture'], where, textureCount);
    unit(d.roughness, `${where}: diffuseRoughness.roughness`);
  }
  const film = m.iridescence;
  if (film != null) {
    checkLobe(film, 'iridescence', FILM_FIELDS, ['strengthTexture', 'thicknessTexture'], where, textureCount);
    unit(film.strength, `${where}: iridescence.strength`);
    const atLeast = (v: number | undefined, min: number, name: string): void => {
      if (v !== undefined && !(Number.isFinite(v) && v >= min)) fail(`${where}: iridescence.${name} must be a number of at least ${min}`);
    };
    atLeast(film.ior, 1, 'ior');
    atLeast(film.thicknessMinimum, 0, 'thicknessMinimum');
    atLeast(film.thicknessMaximum, 0, 'thicknessMaximum');
  }
  const aniso = m.anisotropy;
  if (aniso != null) {
    checkLobe(aniso, 'anisotropy', ANISOTROPY_FIELDS, ['texture'], where, textureCount);
    unit(aniso.strength, `${where}: anisotropy.strength`);
    if (aniso.rotation !== undefined && !Number.isFinite(aniso.rotation)) fail(`${where}: anisotropy.rotation must be a finite number`);
  }
  if (lobeFeatures(m) === 0) return;
  // One block holds one placement, so the textured lobes of a material must agree on it.
  const placed = lobesOf(m).filter(([, , textures]) => textures.some(t => t !== undefined && t !== null));
  for (const [name, lobe] of placed.slice(1)) {
    if (String(Array.from(lobe.uv ?? [])) !== String(Array.from(placed[0][1].uv ?? []))) {
      fail(`${where}: ${name}.uv differs from ${placed[0][0]}.uv, and one placement serves the textures of a material's lobes`);
    }
  }
}

/** The one placement of a material's lobe textures (the first textured lobe's uv), undefined for the identity. */
export function lobeUv(m: MaterialDesc): ArrayLike<number> | undefined {
  return lobesOf(m).find(([, , textures]) => textures.some(t => t !== undefined && t !== null))?.[1].uv;
}

/**
 * Material i's lobe blocks of `data` (material-layout.ts ML_*, MLP_*), for `n` materials. `uv` is lobeUv composed as
 * the material's other placements are; `place` writes a placement at a linear and an offset float.
 */
export function packLobes(
  data: Float32Array, n: number, i: number, m: MaterialDesc, uv: ArrayLike<number> = IDENTITY_UV,
  place: (linear: number, offset: number, t: ArrayLike<number>) => void,
): void {
  if (lobesOf(m).length === 0) return;
  const at = (REGION_LOBES * n + i) * MATERIAL_FLOATS;
  const sheen = sheenOf(m);
  if (sheen !== null) {
    const c = linear(sheen.color);
    for (let k = 0; k < 3; k++) data[at + ML_SHEEN + k] = c[k];
    data[at + ML_SHEEN + 3] = sheen.roughness ?? 0;
  }
  data[at + ML_DIFFUSE] = diffuseOf(m)?.roughness ?? 0;
  const aniso = anisotropyOf(m);
  if (aniso !== null) {
    data[at + ML_ANISOTROPY] = aniso.strength!;
    data[at + ML_ANISOTROPY + 1] = Math.cos(aniso.rotation ?? 0);
    data[at + ML_ANISOTROPY + 2] = Math.sin(aniso.rotation ?? 0);
  }
  const film = filmOf(m);
  if (film !== null) {
    data[at + ML_IRIDESCENCE] = film.strength!;
    data[at + ML_IRIDESCENCE + 1] = film.ior ?? 1.3;
    data[at + ML_IRIDESCENCE + 2] = film.thicknessMinimum ?? 100;
    data[at + ML_IRIDESCENCE + 3] = film.thicknessMaximum ?? 400;
  }
  const p = (REGION_LOBES_PLACEMENT * n + i) * MATERIAL_FLOATS;
  place(p + MLP_LINEAR, p + MLP_OFFSET, uv);
}

/** The lobes' part of a material's group key (materials.ts materialGroupKeys): its textures. */
export function lobeKey(m: MaterialDesc): string {
  return `|l${lobeTextures(m).map(t => t ?? -1).join('|')}`;
}

/** What a material over a stage's textures gives up, in order: the LOBE_SLOTS slot that holds the map, then how. */
const DROPS: readonly (readonly [number, string, <M extends ResolvedMaterial>(m: M) => M])[] = [
  [2, 'its diffuse roughness map', m => ({ ...m, diffuseRoughness: { ...m.diffuseRoughness!, texture: undefined } })],
  [1, 'its sheen roughness map', m => ({ ...m, sheen: { ...m.sheen!, roughnessTexture: undefined } })],
  [4, 'its iridescence thickness map', m => ({ ...m, iridescence: { ...m.iridescence!, thicknessTexture: undefined } })],
  [3, 'its iridescence', m => ({ ...m, iridescence: undefined })],
  [5, 'its anisotropy', m => ({ ...m, anisotropy: undefined })],
  [0, 'its sheen', m => ({ ...m, sheen: undefined })],
];

/**
 * The materials to build with: `materials`, the first of them the scene's material `first`, where one that samples more textures than a stage takes (`count` of the
 * material as it would be drawn, over `limit`) loses lobe maps in a fixed order (the diffuse roughness map, the sheen
 * roughness map, the iridescence thickness map), then a whole lobe (iridescence, anisotropy, sheen), until it fits. A lobe is
 * not kept without the map that masks its strength. One console warning names each such material, what it is drawn
 * without and the limit.
 */
export function fitLobes<M extends ResolvedMaterial>(
  materials: readonly M[], textureCount: number, count: (m: M) => number, limit: number, first = 0,
): M[] {
  return materials.map((m, k) => {
    const i = first + k;
    if (!declaresOptional(m)) return m;
    validateMaterial(m, i, textureCount);
    if (lobeSamplers(lobeFeatures(m)) === 0 || count(m) <= limit) return m;
    const dropped: string[] = [];
    let at = m;
    for (const [slot, what, drop] of DROPS) {
      if (count(at) <= limit || lobeTextures(at)[slot] === undefined) continue;
      at = drop(at);
      dropped.push(what);
    }
    if (dropped.length > 0) console.warn(`[zorza] material ${i} (${m.name}): drawn without ${dropped.join(' and ')}, as one shader stage samples at most ${limit} textures here`);
    return at;
  });
}

/** The lobe maps a material samples (LOBE_SLOTS), as WebGPU group entries in the layout's order. */
function lobeEntries(
  m: MaterialDesc, pick: (index: number | undefined, usage: TextureDesc['usage'], fallback: GPUTexture) => GPUTexture, defaults: MaterialDefaults,
): GPUBindGroupEntry[] {
  const word2 = lobeFeatures(m), textures = lobeTextures(m), out: GPUBindGroupEntry[] = [];
  LOBE_SLOTS.forEach((slot, k) => {
    if ((word2 >>> (LOBE_MAP_SHIFT + k)) & 1) {
      out.push({ binding: slot.binding, resource: pick(textures[k], slot.usage, slot.usage === 'color' ? defaults.white : defaults.whiteLinear).createView() });
    }
  });
  return out;
}

/** Whether a material declares a lobe, on or off (a material of the states family alone does not). */
export const declaresLobes = (content: { readonly materials: readonly MaterialDesc[] }): boolean => content.materials.some(m => !!(m.sheen || m.diffuseRoughness || m.iridescence || m.anisotropy));

/**
 * For a WebGPU scene build with a material of an optional family (materials.ts declaresOptional): loads the code and
 * texts of the states (material-states.ts) and of the lobes where declared, sets materials.ts `optional`, fits the
 * lobes (fitLobes) to the textures a stage of `device` takes, and refuses a material that still samples more.
 */
export async function openGpuLobes(
  content: ResolvedContent, opts: SceneOptions, fog: FogSpace | null, glassFallback: boolean, device: GPUDevice,
): Promise<ResolvedContent> {
  content = drawnContent(content);
  if (content.materials.some(declaresStates)) await openGpuStates();
  const lobes = declaresLobes(content), volumes = !!opts.volumes;
  if (lobes) useLobes(LOBES);
  // The fit validates the materials, which for a coated one needs the coat's code.
  if (content.materials.some(declaresCoat)) coatCode.m = (await import('./coat.ts')).COAT;
  if (lobes) {
    await loadGpuLobes();
    content = { ...content, materials: fitGpuLobes(content.materials, content.textures.length, fog, glassFallback, volumes, device) };
  }
  const limit = device.limits.maxSampledTexturesPerShaderStage;
  for (const [i, m] of content.materials.entries()) {
    if (!declaresStates(m)) continue;
    const n = gpuTextures(m, fog, glassFallback, volumes);
    if (n > limit) fail(`material ${i} (${m.name}): samples ${n} textures, more than the ${limit} one shader stage takes here; give up its occlusion map, its bump map or another of its maps`);
  }
  return content;
}

/** Loads the lobes' WGSL, for a scene build and for an edit that brings the page's first lobe material. */
export async function loadGpuLobes(): Promise<void> {
  LOBES.wgsl ??= (await import('../../shaders/lobes.wgsl.ts')).forwardLobesWgsl;
}

/**
 * Loads the material states' code and WGSL and puts them in materials.ts `optional`: for a scene build, and for a scene
 * edit whose added materials are the first of the process to need them.
 */
export async function openGpuStates(): Promise<void> {
  const [{ STATES }, { forwardStatesWgsl }] = await Promise.all([import('./material-states.ts'), import('../../shaders/material-states.wgsl.ts')]);
  STATES.wgsl = (text, word2) => forwardStatesWgsl(text, word2, STATES.render!.of(word2)?.mode);
  useStates(STATES);
}

/**
 * `materials`, the first of them the scene's material `first`, where one with a separate occlusion or a bump map samples
 * more textures than a stage takes loses them, the occlusion map first: it darkens ambient light only. A map that
 * animatedUv lists stays. A scene edit and a streamed level that bring one go on. `dropped` is told of each such
 * material; without it one console warning names each.
 */
export function fitStateMaps<M extends ResolvedMaterial>(
  materials: readonly M[], count: (m: M) => number, limit: number, first: number, dropped?: (index: number, m: M, fields: ('occlusion' | 'bump')[]) => void,
): M[] {
  return materials.map((m, k) => {
    const gone: ('occlusion' | 'bump')[] = [];
    let at = m;
    for (const slot of ['occlusion', 'bump'] as const) {
      if (at[slot] == null || count(at) <= limit) continue;
      const secondaryUv = at.secondaryUv?.filter(s => s !== slot);
      const next = { ...at, [slot]: undefined, secondaryUv: secondaryUv?.length ? secondaryUv : undefined };
      if (animatedSlots(next) !== animatedSlots(at)) continue;
      at = next;
      gone.push(slot);
    }
    if (gone.length === 0) return at;
    if (dropped !== undefined) dropped(first + k, m, gone);
    else {
      const maps = gone.map(slot => (slot === 'bump' ? 'its height map' : 'its separate occlusion map'));
      console.warn(`[zorza] material ${first + k} (${m.name}): drawn without ${maps.join(' and ')}, as one shader stage samples at most ${limit} textures here`);
    }
    return at;
  });
}

/** How many textures a fragment stage samples for `m` as it would be drawn on WebGPU. */
export function gpuTextures(m: MaterialDesc, fog: FogSpace | null, glassFallback: boolean, volumes: boolean): number {
  const word = materialFeatures(m, fog, glassFallback);
  return fragmentTextures(FRAME_GROUP) + fragmentTextures(MATERIAL_GROUP) + fragmentTextures(SPECULAR_TEXTURES)
    + ((word & FEATURE_CLEARCOAT) !== 0 ? fragmentTextures(CLEARCOAT_TEXTURES) : 0) + optional.m!.samplers(materialFeatures2(m))
    // With the two textures of a volumetric fade where the material can take one (volume-pass.ts).
    + (volumes && (word & FEATURE_VOLUME_FADE) !== 0 ? 2 : 0);
}

/**
 * fitLobes to the textures a stage of `device` takes, for a build's materials and those an edit adds, the first of them
 * the scene's material `first`; `volumes`: the scene has volumetric media.
 */
export function fitGpuLobes<M extends ResolvedMaterial>(
  materials: readonly M[], textureCount: number, fog: FogSpace | null, glassFallback: boolean, volumes: boolean, device: GPUDevice, first = 0,
): M[] {
  return fitLobes(materials, textureCount, m => gpuTextures(m, fog, glassFallback, volumes), device.limits.maxSampledTexturesPerShaderStage, first);
}

/** The WebGL 2 calls, which gl/lobes.ts and the GLSL set; absent until a WebGL 2 scene build opened the family. */
interface GlCalls {
  wgsl?: (text: string, word2: number) => string;
  glsl?: (fragment: string, word2: number, multisampled?: boolean) => string;
  bind?: (gl: WebGL2RenderingContext, program: WebGLProgram) => void;
  /** The states' (material-states.ts): whether a material's statics keep the mesh's own space, and its vertex text's edits. */
  ownSpace?: (m: MaterialDesc) => boolean;
  vertex?: (text: string, word2: number) => string;
  /** The states' pipeline state (render-states.ts). */
  render?: typeof import('./render-states.ts').RENDER_STATES;
  glMaps?: (
    m: MaterialDesc, pick: Parameters<typeof import('./gl/lobes.ts').glLobeMaps>[1], host: import('./gl/scene.ts').GlSceneHost,
    samplerFor: typeof import('./gl/scene.ts').samplerFor,
  ) => ReturnType<typeof import('./gl/lobes.ts').glLobeMaps>;
}

type LobeFamily = GlCalls & {
  readonly features: typeof lobeFeatures; readonly check: typeof checkLobes; readonly uv: typeof lobeUv; readonly pack: typeof packLobes;
  readonly key: typeof lobeKey; readonly samplers: typeof lobeSamplers; readonly group: (word2: number) => number;
  readonly bindings: (group: number) => BindingDef[];
  readonly entries: (m: MaterialDesc, pick: Parameters<typeof lobeEntries>[1], defaults: MaterialDefaults, device: GPUDevice,
    sampler: typeof import('./materials-webgpu.ts').materialSampler) => GPUBindGroupEntry[];
  readonly textured: (word2: number) => boolean; readonly regions: (features2Of: Uint32Array) => number; readonly fitGpu?: typeof fitGpuLobes;
};

/**
 * The family as materials.ts and the backends call it, through `optional`.
 */
export const LOBES: LobeFamily = {
  features: lobeFeatures, check: checkLobes, uv: lobeUv, pack: packLobes, key: lobeKey, samplers: lobeSamplers,
  /** The group-1 bits of a lobe material's second word. */
  group: (word2: number): number => GROUP_LOBES | (lobeMaps(word2) << 17),
  bindings: (group: number): BindingDef[] => (group & GROUP_LOBES ? lobeBindings(group >>> 17) : []),
  entries: lobeEntries,
  /** Whether the second word samples a texture, which a material override must find at the same UVs. */
  textured: (word2: number): boolean => lobeMaps(word2) !== 0,
  /** The regions of the parameter array, 0 where no material has a lobe. */
  regions: (features2Of: Uint32Array): number => (features2Of.some(w => (w & FEATURE_LOBES) !== 0) ? REGION_LOBES_PLACEMENT + 1 : 0),
  /** For a WebGPU scene edit, which reaches this module through materials.ts `optional`. */
  fitGpu: fitGpuLobes,
};
