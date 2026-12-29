// The material states family of the second feature word (state-layout.ts): the checks of a material's states, its word,
// parameter block, texture and group entries. A scene build that first meets a material of the family loads it
// (lobes.ts openGpuLobes, gl/lobes.ts openGlLobes) and puts it beside the lobes in materials.ts `optional` (material-family.ts).
// The shader texts are shaders/material-states.wgsl.ts and shaders/gl/material-states.glsl.ts.
import { fail } from '../core/assert.ts';
import { compose as composeUv } from '../core/math/uv-affine.ts';
import type { MaterialBump, MaterialDesc, MaterialOcclusion, TextureDesc } from '../scene-contract/content-types.ts';
import { MATERIAL_FLOATS } from './material-layout.ts';
// Types only: a module of this family that imported materials-webgpu.ts would split it from the WebGPU start's chunk.
import type { MaterialDefaults, materialSampler } from './materials-webgpu.ts';
import { hasGlass, materialPlacement, materialSamplerState, samplerKey } from './materials.ts';
import type { MaterialFamily } from './material-family.ts';
import { materialState, RENDER_STATES, stateBits } from './render-states.ts';
import type { BindingDef } from './bindings.ts';
import {
  AO_BINDING, AO_BINDINGS, AO_UNIT, BUMP_BINDING, BUMP_BINDINGS, BUMP_UNIT, FEATURE_AO, FEATURE_AO_UV1, FEATURE_BUMP, FEATURE_COVERAGE, FEATURE_HASH, GROUP_AO, GROUP_BUMP,
  ME_AO_LINEAR, ME_AO_OFFSET, ME_BUMP_FACTOR, ME_BUMP_LINEAR, ME_BUMP_OFFSET, REGION_STATES,
} from './state-layout.ts';

const IDENTITY_UV: readonly number[] = [1, 0, 0, 1, 0, 0];
const OCCLUSION_FIELDS = { texture: 1, uv: 1, sampler: 1 } satisfies Record<keyof MaterialOcclusion, 1>;
const BUMP_FIELDS = { ...OCCLUSION_FIELDS, factor: 1, heightSpace: 1 } satisfies Record<keyof MaterialBump, 1>;
/** The maps of the family, each a field of the material: its binding, its unit past the hook textures' first. */
const MAPS = [
  { slot: 'occlusion', fields: OCCLUSION_FIELDS, shape: '{ texture, uv?, sampler? }', binding: AO_BINDING, unit: AO_UNIT },
  { slot: 'bump', fields: BUMP_FIELDS, shape: '{ texture, factor, heightSpace?, uv?, sampler? }', binding: BUMP_BINDING, unit: BUMP_UNIT },
] as const;
type StateMap = typeof MAPS[number]['slot'];

/** A map of the family when it shows: an unlit material has no ambient light to darken and no normal to bend. */
function mapOf<K extends StateMap>(m: MaterialDesc, slot: K): NonNullable<MaterialDesc[K]> | null {
  return m.unlit === true ? null : m[slot] ?? null;
}

/** The second feature word of a material's states. */
export function stateFeatures(m: MaterialDesc): number {
  return (mapOf(m, 'occlusion') !== null ? FEATURE_AO | (m.secondaryUv?.includes('occlusion') === true ? FEATURE_AO_UV1 : 0) : 0)
    | (mapOf(m, 'bump') !== null ? FEATURE_BUMP : 0) | (m.alphaToCoverage === true ? FEATURE_COVERAGE : 0) | (m.alphaHash === true ? FEATURE_HASH : 0) | stateBits(m);
}

/** Whether the statics of a material must keep the mesh's own space: a height measured in it (static-merge.ts). */
export const ownSpace = (m: MaterialDesc): boolean => {
  const bump = mapOf(m, 'bump');
  return bump !== null && bump.heightSpace !== 'world';
};

/** A material's states, and what they cannot be combined with: refused when the scene is built, naming the material. */
export function checkStates(m: MaterialDesc, where: string, textureCount: number): void {
  for (const { slot, fields, shape } of MAPS) {
    const map = m[slot];
    // An unlit material draws none of these maps, so nothing of it reads the second UV set.
    if ((map == null || m.unlit === true) && m.secondaryUv?.includes(slot)) fail(`${where}: secondaryUv names unavailable slot ${slot}`);
    if (map == null) continue;
    if (typeof map !== 'object') fail(`${where}: ${slot} must be ${shape}`);
    for (const key of Object.keys(map)) if (!(key in fields)) fail(`${where}: ${slot}.${key} is not a field of it`);
    if (!(Number.isInteger(map.texture) && map.texture >= 0 && map.texture < textureCount)) fail(`${where}: ${slot}.texture ${String(map.texture)} out of range`);
    const uv = map.uv;
    if (uv !== undefined && !(uv.length >= 6 && Array.from(uv).slice(0, 6).every(Number.isFinite))) fail(`${where}: ${slot}.uv needs 6 finite numbers`);
    if ((m.animatedUv as readonly string[] | undefined)?.includes(slot)) fail(`${where}: the ${slot} map's placement cannot be animated`);
  }
  const bump = m.bump;
  if (bump != null) {
    if (!Number.isFinite(bump.factor)) fail(`${where}: bump.factor must be a finite number`);
    if (bump.heightSpace !== undefined && bump.heightSpace !== 'object' && bump.heightSpace !== 'world') {
      fail(`${where}: bump.heightSpace ${String(bump.heightSpace)} is not 'object' or 'world'`);
    }
  }
  if (materialState(m, where)?.mode) {
    // These two change the blended entry point's line, which glass, a definition and an impostor have their own of.
    const own = m.impostor ? 'an impostor' : (m as { shader?: unknown }).shader !== undefined ? 'a shader definition' : hasGlass(m) ? 'glass (transmission)' : m.volumeFade ? 'volumeFade' : null;
    if (own !== null) fail(`${where}: alphaMode '${m.alphaMode}' cannot be combined with ${own}`);
  }
  const coverage: unknown = m.alphaToCoverage;
  if (coverage !== undefined && typeof coverage !== 'boolean') fail(`${where}: alphaToCoverage must be a boolean`);
  if (coverage === true && m.alphaMode !== 'mask') fail(`${where}: alphaToCoverage needs alphaMode 'mask'`);
  const hash: unknown = m.alphaHash;
  if (hash !== undefined && typeof hash !== 'boolean') fail(`${where}: alphaHash must be a boolean`);
  if (hash === true && m.alphaMode !== 'mask') fail(`${where}: alphaHash needs alphaMode 'mask'`);
  if (hash === true && coverage === true) fail(`${where}: alphaHash and alphaToCoverage cannot be combined: each decides the cut in its own way`);
  const map = m.unlit === true ? null : m.occlusion != null ? 'a separate occlusion map' : bump != null ? 'a bump map' : null;
  const field = map ?? (coverage === true ? 'alphaToCoverage' : hash === true ? 'alphaHash' : null);
  if (field === null) return;
  const other = m.impostor ? 'an impostor' : m.hook !== undefined ? 'a hook' : (m as { shader?: unknown }).shader !== undefined ? 'a shader definition'
    : hasGlass(m) ? 'glass (transmission)' : null;
  if (other !== null) fail(`${where}: ${field} cannot be combined with ${other}`);
}

/** The state of the sampler of a map of the family: its own, else the material's. */
function mapSampler(m: MaterialDesc, slot: StateMap): ReturnType<typeof materialSamplerState> {
  const own = m[slot]!.sampler;
  return materialSamplerState(own === undefined ? m : { ...m, sampler: own });
}

/** Material i's states blocks (ME_*), for `n` materials; `place` writes a placement into the parameter array. */
export function packStates(
  data: Float32Array, n: number, i: number, m: MaterialDesc, place: (linear: number, offset: number, t: ArrayLike<number>) => void,
): void {
  const at = (REGION_STATES * n + i) * MATERIAL_FLOATS;
  for (const { slot } of MAPS) {
    const map = mapOf(m, slot);
    if (map === null) continue;
    let uv: ArrayLike<number> = map.uv ?? IDENTITY_UV;
    // A material whose first textured slot is animated has nothing folded into uv0 (materials.ts materialPlacement).
    const so = m.uvScaleOffset;
    if (so !== undefined && m.secondaryUv?.includes(slot) !== true && materialPlacement(m).unfolded) {
      uv = composeUv([0, 0, 0, 0, 0, 0], uv, [so[0], 0, 0, so[1], so[2], so[3]]);
    }
    if (slot === 'occlusion') place(at + ME_AO_LINEAR, at + ME_AO_OFFSET, uv);
    else place(at + ME_BUMP_LINEAR, at + ME_BUMP_OFFSET, uv);
  }
  const bump = mapOf(m, 'bump');
  if (bump === null) return;
  const more = at + n * MATERIAL_FLOATS + ME_BUMP_FACTOR;
  data[more] = bump.factor;
  data[more + 1] = bump.heightSpace === 'world' ? 1 : 0;
  data[more + 2] = m.secondaryUv?.includes('bump') === true ? 1 : 0;
}

/** The states' part of a material's group key (materials.ts materialGroupKeys): its textures and samplers. */
function stateKey(m: MaterialDesc): string {
  let key = '';
  for (const { slot } of MAPS) {
    const map = mapOf(m, slot);
    if (map !== null) key += `|${slot[0]}${map.texture}:${samplerKey(mapSampler(m, slot))}`;
  }
  return key;
}

/** How many textures a material with this second word samples for its states. */
export function stateSamplers(word2: number): number {
  return ((word2 & FEATURE_AO) !== 0 ? 1 : 0) + ((word2 & FEATURE_BUMP) !== 0 ? 1 : 0);
}

/** The states' textures and samplers as WebGPU group entries, in the layout's order. */
function stateEntries(
  m: MaterialDesc, pick: (index: number | undefined, usage: TextureDesc['usage'], fallback: GPUTexture) => GPUTexture, defaults: MaterialDefaults, device: GPUDevice,
  sampler: typeof materialSampler,
): GPUBindGroupEntry[] {
  const entries: GPUBindGroupEntry[] = [];
  for (const { slot, binding } of MAPS) {
    const map = mapOf(m, slot);
    if (map === null) continue;
    entries.push(
      { binding, resource: pick(map.texture, 'orm', defaults.whiteLinear).createView() },
      { binding: binding + 1, resource: sampler(device, defaults, mapSampler(m, slot)) },
    );
  }
  return entries;
}

/** The family as materials.ts and the backends call it (material-family.ts). */
export const STATES: MaterialFamily = {
  features: stateFeatures, check: checkStates, uv: () => undefined,
  pack: (data, n, i, m, _uv, place) => packStates(data, n, i, m, place),
  key: stateKey, samplers: stateSamplers,
  group: (word2: number): number => ((word2 & FEATURE_AO) !== 0 ? GROUP_AO : 0) | ((word2 & FEATURE_BUMP) !== 0 ? GROUP_BUMP : 0),
  bindings: (group: number): BindingDef[] => [...((group & GROUP_AO) !== 0 ? AO_BINDINGS : []), ...((group & GROUP_BUMP) !== 0 ? BUMP_BINDINGS : [])],
  entries: stateEntries,
  textured: (word2: number): boolean => (word2 & (FEATURE_AO | FEATURE_BUMP)) !== 0,
  regions: (features2Of: Uint32Array): number => features2Of.some(w => (w & FEATURE_BUMP) !== 0) ? REGION_STATES + 2
    : features2Of.some(w => (w & (FEATURE_AO | FEATURE_BUMP)) !== 0) ? REGION_STATES + 1 : 0,
  ownSpace,
  render: RENDER_STATES,
};

export { MAPS, mapOf, mapSampler };
