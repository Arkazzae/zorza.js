// The material states family of the second feature word (state-layout.ts): the checks of a material's states, its word,
// parameter block, texture and group entries. A scene build that first meets a material of the family loads it
// (lobes.ts openGpuLobes, gl/lobes.ts openGlLobes) and puts it beside the lobes in materials.ts `optional` (material-family.ts).
// The shader texts are shaders/material-states.wgsl.ts and shaders/gl/material-states.glsl.ts.
import { fail } from '../core/assert.ts';
import { compose as composeUv } from '../core/math/uv-affine.ts';
import type { MaterialDesc, MaterialOcclusion, TextureDesc } from '../scene-contract/content-types.ts';
import { MATERIAL_FLOATS } from './material-layout.ts';
// Types only: a module of this family that imported materials-webgpu.ts would split it from the WebGPU start's chunk.
import type { MaterialDefaults, materialSampler } from './materials-webgpu.ts';
import { hasGlass, materialPlacement, materialSamplerState, samplerKey } from './materials.ts';
import type { MaterialFamily } from './material-family.ts';
import type { BindingDef } from './bindings.ts';
import { AO_BINDING, AO_BINDINGS, AO_UNIT, FEATURE_AO, FEATURE_AO_UV1, GROUP_AO, ME_AO_LINEAR, ME_AO_OFFSET, REGION_STATES } from './state-layout.ts';

const IDENTITY_UV: readonly number[] = [1, 0, 0, 1, 0, 0];
const OCCLUSION_FIELDS = { texture: 1, uv: 1, sampler: 1 } satisfies Record<keyof MaterialOcclusion, 1>;

/** The fields a material may declare that this family draws. */
export const declaresStates = (m: MaterialDesc): boolean => !!m?.occlusion;

/** The separate occlusion map of a material when it shows: an unlit material has no ambient light to darken. */
function occlusionOf(m: MaterialDesc): MaterialOcclusion | null {
  return m.unlit === true ? null : m.occlusion ?? null;
}

/** The second feature word of a material's states. */
export function stateFeatures(m: MaterialDesc): number {
  return occlusionOf(m) !== null ? FEATURE_AO | (m.secondaryUv?.includes('occlusion') === true ? FEATURE_AO_UV1 : 0) : 0;
}

/** A material's states, and what they cannot be combined with: refused when the scene is built, naming the material. */
export function checkStates(m: MaterialDesc, where: string, textureCount: number): void {
  const ao = m.occlusion;
  // An unlit material draws no occlusion map, so nothing of it reads the second UV set.
  if ((ao == null || m.unlit === true) && m.secondaryUv?.includes('occlusion')) fail(`${where}: secondaryUv names unavailable slot occlusion`);
  if (ao == null) return;
  if (typeof ao !== 'object') fail(`${where}: occlusion must be { texture, uv?, sampler? }`);
  for (const key of Object.keys(ao)) if (!(key in OCCLUSION_FIELDS)) fail(`${where}: occlusion.${key} is not a field of it`);
  if (!(Number.isInteger(ao.texture) && ao.texture >= 0 && ao.texture < textureCount)) fail(`${where}: occlusion.texture ${String(ao.texture)} out of range`);
  const uv = ao.uv;
  if (uv !== undefined && !(uv.length >= 6 && Array.from(uv).slice(0, 6).every(Number.isFinite))) fail(`${where}: occlusion.uv needs 6 finite numbers`);
  if ((m.animatedUv as readonly string[] | undefined)?.includes('occlusion')) fail(`${where}: the occlusion map's placement cannot be animated`);
  if (m.unlit === true) return;
  const other = m.impostor ? 'an impostor' : m.hook !== undefined ? 'a hook' : (m as { shader?: unknown }).shader !== undefined ? 'a shader definition'
    : hasGlass(m) ? 'glass (transmission)' : null;
  if (other !== null) fail(`${where}: a separate occlusion map cannot be combined with ${other}`);
}

/** The state of the sampler of a material's occlusion map: its own, else the material's. */
function occlusionSampler(m: MaterialDesc): ReturnType<typeof materialSamplerState> {
  const own = m.occlusion!.sampler;
  return materialSamplerState(own === undefined ? m : { ...m, sampler: own });
}

/** Material i's states block (ME_*), for `n` materials; `place` writes a placement into the parameter array. */
export function packStates(
  n: number, i: number, m: MaterialDesc, place: (linear: number, offset: number, t: ArrayLike<number>) => void,
): void {
  const ao = occlusionOf(m);
  if (ao === null) return;
  const at = (REGION_STATES * n + i) * MATERIAL_FLOATS;
  let uv: ArrayLike<number> = ao.uv ?? IDENTITY_UV;
  // A material whose first textured slot is animated has nothing folded into uv0 (materials.ts materialPlacement).
  const so = m.uvScaleOffset;
  if (so !== undefined && m.secondaryUv?.includes('occlusion') !== true && materialPlacement(m).unfolded) {
    uv = composeUv([0, 0, 0, 0, 0, 0], uv, [so[0], 0, 0, so[1], so[2], so[3]]);
  }
  place(at + ME_AO_LINEAR, at + ME_AO_OFFSET, uv);
}

/** The states' part of a material's group key (materials.ts materialGroupKeys): its texture and sampler. */
function stateKey(m: MaterialDesc): string {
  const ao = occlusionOf(m);
  return ao === null ? '' : `|o${ao.texture}:${samplerKey(occlusionSampler(m))}`;
}

/** How many textures a material with this second word samples for its states. */
export function stateSamplers(word2: number): number {
  return (word2 & FEATURE_AO) !== 0 ? 1 : 0;
}

/** The states' textures and samplers as WebGPU group entries, in the layout's order. */
function stateEntries(
  m: MaterialDesc, pick: (index: number | undefined, usage: TextureDesc['usage'], fallback: GPUTexture) => GPUTexture, defaults: MaterialDefaults, device: GPUDevice,
  sampler: typeof materialSampler,
): GPUBindGroupEntry[] {
  const ao = occlusionOf(m);
  if (ao === null) return [];
  return [
    { binding: AO_BINDING, resource: pick(ao.texture, 'orm', defaults.whiteLinear).createView() },
    { binding: AO_BINDING + 1, resource: sampler(device, defaults, occlusionSampler(m)) },
  ];
}

/** The family as materials.ts and the backends call it (material-family.ts). */
export const STATES: MaterialFamily = {
  features: stateFeatures, check: checkStates, uv: () => undefined,
  pack: (_data, n, i, m, _uv, place) => packStates(n, i, m, place),
  key: stateKey, samplers: stateSamplers,
  group: (word2: number): number => ((word2 & FEATURE_AO) !== 0 ? GROUP_AO : 0),
  bindings: (group: number): BindingDef[] => ((group & GROUP_AO) !== 0 ? [...AO_BINDINGS] : []),
  entries: stateEntries,
  textured: (word2: number): boolean => (word2 & FEATURE_AO) !== 0,
  regions: (features2Of: Uint32Array): number => (features2Of.some(w => w >>> 12 !== 0) ? REGION_STATES + 1 : 0),
};

export { AO_UNIT, occlusionOf, occlusionSampler };
