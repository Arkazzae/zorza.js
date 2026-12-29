// What the material tables (materials.ts) need for more than a plain material: the full checks and their messages, and
// the parameter regions past the first (texture placements, specular, glass, coat, animated base colour, second UV
// set, hook parameters), with the setters that write them. A plain material (materials.ts isPlainMaterial) has colours,
// factors, textures at the mesh's UVs or one scale and offset, and an alpha mode. The scene build that meets anything
// else (needsMaterialOptions: an editable scene and a mesh with a second UV set too) loads this module into
// materialOptions beside its first other modules, and awaits it before anything reads it; the fitting code that checks a
// material early (coat.ts, lobes.ts, gl/unit-fit.ts) and a scene edit's checks (edit-checks.ts) import it.

import { fail } from '../core/assert.ts';
import { compose as composeUv, invert as invertUv, isIdentity as isIdentityUv, tangentFrame } from '../core/math/uv-affine.ts';
import type { BindingDef } from './bindings.ts';
import type { MaterialClearcoat, MaterialDesc, MaterialGlass, MaterialSpecular } from '../scene-contract/content-types.ts';
import type { ResolvedMaterial } from './content-defaults.ts';
import type { HookParam } from './hooks.ts';
import {
  DIELECTRIC_F0, MATERIAL_FLOATS, MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET,
  MB_NORMAL_FRAME, MB_NORMAL_HANDED, MP_BASE_LINEAR, MP_BASE_OFFSET, MS_FACTOR, MS_UV_LINEAR, MS_UV_OFFSET, M_PBR,
  MG_ATTENUATION, MG_DISPERSION, MG_FACTORS, MG_SCALE, MG_THICKNESS_LINEAR, MG_THICKNESS_OFFSET, MG_TRANSMISSION_LINEAR, MG_TRANSMISSION_OFFSET,
  MS_COLOR_UV_LINEAR, MS_COLOR_UV_OFFSET, M_SECONDARY_SLOTS, REGION_CLEARCOAT, REGION_HOOK, REGION_PARAMETERS, REGION_SHARED, SHARED_FLOATS, SHARED_STRUCTS, REGION_SECONDARY_UV, UV1_SPECULAR_COLOR,
  REGION_BASE_PLACEMENT, REGION_GLASS, REGION_GLASS_PLACEMENT, REGION_PLACEMENT_A, REGION_PLACEMENT_B, REGION_SPECULAR,
} from './material-layout.ts';
import {
  alphaClass, animatedSlots, ANIM_BASE, ANIM_EMISSIVE, ANIM_NORMAL, ANIM_ORM, ANIM_THICKNESS, ANIM_TRANSMISSION, coatCode, dirtyMarks,
  FEATURE_BASE_UV, FEATURE_CLEARCOAT, FEATURE_DISPERSION, FEATURE_GLASS, FEATURE_IMPOSTOR, FEATURE_SPECULAR, has, hookIn, IDENTITY_UV,
  markParams, materialSamplerState, optional, sampledSlots, secondarySlots, textureSlotBit, UNLIT, UVX_ALL,
  type MaterialHook, type MaterialPlacement, type MeshStreams, type MaterialSet, type MaterialTables, glassMapsText,
} from './materials.ts';

/**
 * An impostor material (MaterialDesc.impostor): a grid of 1 to 64, both atlases, mask mode, and none of what its text
 * does not draw (a hook, a coat, glass, specular, texture placements, a second UV set, animated UVs).
 */
function validateImpostor(m: MaterialDesc, where: string): void {
  const im = m.impostor!;
  if (im === null || typeof im !== 'object') fail(`${where}: impostor must be { grid, kind? }`);
  if (!(Number.isInteger(im.grid) && im.grid >= 1 && im.grid <= 64)) fail(`${where}: impostor.grid ${String(im.grid)} is not a whole number from 1 to 64`);
  if (im.kind !== undefined && im.kind !== 'sphere' && im.kind !== 'hemisphere') fail(`${where}: impostor.kind ${String(im.kind)} is not 'sphere' or 'hemisphere'`);
  if (!has(m.colorTexture) || !has(m.ormTexture)) fail(`${where}: an impostor needs its colour atlas as colorTexture and its normal atlas (a linear RGBA texture, usage 'orm') as ormTexture`);
  if (m.alphaMode !== 'mask') fail(`${where}: an impostor draws in mask mode (its coverage against alphaCutoff), not ${String(m.alphaMode)}`);
  const not: [boolean, string][] = [
    [m.hook !== undefined, 'a hook'], [m.clearcoat !== undefined && m.clearcoat !== null, 'clearcoat'], [m.glass !== undefined && m.glass !== null, 'glass'],
    [m.specular !== undefined && m.specular !== null, 'specular'], [has(m.normalTexture) || has(m.emissiveTexture), 'normal or emissive texture'],
    [m.normalUv !== undefined || m.ormUv !== undefined || m.emissiveUv !== undefined || m.colorUv !== undefined || m.uvScaleOffset !== undefined || m.uvBaked !== undefined, 'texture placements'],
    [(m.secondaryUv?.length ?? 0) > 0, 'a second UV set'], [(m.animatedUv?.length ?? 0) > 0, 'animated UVs'],
  ];
  for (const [bad, what] of not) if (bad) fail(`${where}: an impostor takes no ${what}`);
}

// development only {
/**
 * The fields of a material and of its specular, clearcoat and glass objects: a name outside these is refused in the
 * development build, since JavaScript points at no misspelt or old field and the material would draw as if it were
 * absent. `satisfies` keeps each list equal to its type's keys. The production build has neither the lists nor the check.
 */
const MATERIAL_FIELDS = {
  name: 1, color: 1, alpha: 1, emissive: 1, roughness: 1, metallic: 1, normalScale: 1, occlusionStrength: 1, alphaMode: 1, volumeFade: 1,
  alphaCutoff: 1, doubleSided: 1, hook: 1, hookParams: 1, hookTextures: 1, shader: 1, unlit: 1, occlusion: 1, alphaToCoverage: 1, alphaHash: 1, depthBias: 1, depthTest: 1, depthWrite: 1, bump: 1, specular: 1, ior: 1, clearcoat: 1,
  impostor: 1, glass: 1, fog: 1, sheen: 1, diffuseRoughness: 1, iridescence: 1, anisotropy: 1, colorTexture: 1, normalTexture: 1, ormTexture: 1, emissiveTexture: 1, wrap: 1, sampler: 1,
  uvScaleOffset: 1, normalUv: 1, ormUv: 1, emissiveUv: 1, uvBaked: 1, secondaryUv: 1, animatedUv: 1, colorUv: 1, reactive: 1,
} satisfies Record<keyof MaterialDesc, 1>;
const SPECULAR_FIELDS = { strength: 1, color: 1, strengthTexture: 1, colorTexture: 1, uv: 1, colorUv: 1 } satisfies Record<keyof MaterialSpecular, 1>;
const CLEARCOAT_FIELDS = {
  strength: 1, roughness: 1, strengthTexture: 1, roughnessTexture: 1, normalTexture: 1, normalScale: 1, uv: 1,
} satisfies Record<keyof MaterialClearcoat, 1>;
const GLASS_FIELDS = {
  transmission: 1, thickness: 1, refractionEdgeFade: 1, dispersion: 1, attenuationDistance: 1, attenuationColor: 1, transmissionTexture: 1,
  thicknessTexture: 1, transmissionUv: 1, thicknessUv: 1, thicknessScale: 1,
} satisfies Record<keyof MaterialGlass, 1>;
/** The names of 0.7, by what they are now. */
const RENAMED: Readonly<Record<string, string>> = {
  baseColorFactor: 'color (and alpha for its fourth number)', emissiveFactor: 'emissive', roughnessFactor: 'roughness', metallicFactor: 'metallic',
  baseColorTexture: 'colorTexture', baseColorUv: 'colorUv', factor: 'strength', colorFactor: 'color', texture: 'strengthTexture',
  transmissionFactor: 'transmission', thicknessFactor: 'thickness',
};

/** Edit distance of two names, letters compared without case. */
function distance(a: string, b: string): number {
  a = a.toLowerCase(); b = b.toLowerCase();
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** Refuses a field `object` does not have, naming the material, the field and the closest name it has. */
function checkFields(object: object, known: Readonly<Record<string, 1>>, where: string, prefix: string): void {
  for (const key of Object.keys(object)) {
    if (Object.hasOwn(known, key)) continue;
    const renamed = RENAMED[key];
    let closest = '', best = Infinity;
    for (const name of Object.keys(known)) { const d = distance(key, name); if (d < best) { best = d; closest = name; } }
    const hint = renamed !== undefined && Object.hasOwn(known, renamed.split(' ')[0]) ? `${prefix}${renamed}` : `${prefix}${closest}`;
    fail(`${where}: unknown field ${prefix}${key}; did you mean ${hint}?`);
  }
}

/** Every field of the material and of its specular, clearcoat and glass objects is one their types have. */
function checkMaterialFields(m: MaterialDesc, where: string): void {
  checkFields(m, MATERIAL_FIELDS, where, '');
  if (m.specular != null && typeof m.specular === 'object') checkFields(m.specular, SPECULAR_FIELDS, where, 'specular.');
  if (m.clearcoat != null && typeof m.clearcoat === 'object') checkFields(m.clearcoat, CLEARCOAT_FIELDS, where, 'clearcoat.');
  if (m.glass != null && typeof m.glass === 'object') checkFields(m.glass, GLASS_FIELDS, where, 'glass.');
}
// } development only

export function validateMaterial(m: ResolvedMaterial, i: number, textureCount: number): void {
  const where = `material ${i} (${m.name})`;
  // development only {
  checkMaterialFields(m, where);
  // } development only
  // resolveMaterial has turned every colour string into numbers.
  const colour = (a: ArrayLike<number> | undefined, key: string): void => {
    if (key === 'color' && a !== undefined && a.length === 4) fail(`${where}: color has four numbers; alpha is a field of its own (color: [r, g, b], alpha: a)`);
    numbers(a, 3, key);
  };
  if (typeof m.alpha !== 'number' || !(m.alpha >= 0 && m.alpha <= 1)) fail(`${where}: alpha must be a number from 0 to 1, not ${String(m.alpha)}`);
  if (!['opaque', 'mask', 'blend', 'additive', 'multiply', 'premultiplied'].includes(m.alphaMode)) {
    fail(`${where}: bad alphaMode ${String(m.alphaMode)} (opaque, mask, blend, additive, multiply or premultiplied)`);
  }
  if (m.unlit !== undefined && typeof m.unlit !== 'boolean') fail(`${where}: unlit must be a boolean`);
  if (m.fog !== undefined && typeof m.fog !== 'boolean') fail(`${where}: fog must be a boolean`);
  if (m.hookParams !== undefined && m.hook === undefined) fail(`${where}: hookParams needs a hook (MaterialDesc.hook) whose parameters they set`);
  if (m.impostor !== undefined) validateImpostor(m, where);
  if (m.hookTextures !== undefined && m.hook === undefined) fail(`${where}: hookTextures needs a hook (MaterialDesc.hook) whose textures they give`);
  for (const key of ['colorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture'] as const) {
    const t = m[key];
    if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: ${key} ${t} out of range`);
  }
  const numbers = (a: ArrayLike<number> | undefined, n: number, key: string): void => {
    if (a === undefined) return;
    if (a.length < n) fail(`${where}: ${key} needs ${n} numbers`);
    for (let k = 0; k < n; k++) if (!Number.isFinite(a[k])) fail(`${where}: ${key} has a non-finite number`);
  };
  for (const [key, n] of [['uvScaleOffset', 4], ['normalUv', 6], ['ormUv', 6], ['emissiveUv', 6], ['uvBaked', 5], ['colorUv', 6]] as const) {
    numbers(m[key], n, key);
  }
  colour(m.color, 'color');
  colour(m.emissive, 'emissive');
  if (m.secondaryUv !== undefined) {
    if (!Array.isArray(m.secondaryUv)) fail(`${where}: secondaryUv must be an array of texture slots`);
    for (const slot of m.secondaryUv) {
      const bound = slot === 'specularColor' ? m.unlit !== true && has(m.specular?.colorTexture)
        : slot === 'specular' ? m.unlit !== true && has(m.specular?.strengthTexture)
        : (sampledSlots(m) & textureSlotBit(slot)) !== 0;
      // A map of the states family has a field of its own slot's name (MaterialDesc.occlusion); its check judges it.
      if ((!bound && (m[slot as 'occlusion'])?.texture == null) || String(slot) === 'color') fail(`${where}: secondaryUv names unavailable slot ${String(slot)}`);
    }
  }
  if (m.clearcoat !== undefined && m.clearcoat !== null) coatCode.m!.check(m, where, textureCount);
  optional.m?.check(m, where, textureCount);
  if (m.animatedUv !== undefined) {
    if (!Array.isArray(m.animatedUv)) fail(`${where}: animatedUv must be an array of texture slots`);
    const sampled = sampledSlots(m);
    for (const slot of m.animatedUv as readonly string[]) {
      const bit = textureSlotBit(slot);
      if (bit === 0) fail(`${where}: animatedUv: unknown slot ${String(slot)} (color, normal, orm, emissive, specular, transmission or thickness)`);
      if ((sampled & bit) === 0) {
        fail(`${where}: animatedUv lists ${slot}, which has no texture the material samples${m.unlit === true ? ' (an unlit material samples base colour only)' : ''}`);
      }
    }
  }
  if (m.colorUv !== undefined && (animatedSlots(m) & ANIM_BASE) === 0) {
    fail(`${where}: colorUv is read only on a material whose base colour is animated (animatedUv lists 'color')`);
  }
  const s = m.specular;
  if (s !== undefined) {
    if (typeof s !== 'object' || s === null) fail(`${where}: specular must be an object`);
    if (s.strength !== undefined && !Number.isFinite(s.strength)) fail(`${where}: specular.strength must be a finite number`);
    colour(s.color, 'specular.color');
    numbers(s.uv, 6, 'specular.uv');
    numbers(s.colorUv, 6, 'specular.colorUv');
    for (const key of ['strengthTexture', 'colorTexture'] as const) {
      const t = s[key];
      if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: specular.${key} ${t} out of range`);
    }
  }
  if (m.ior !== undefined && (!Number.isFinite(m.ior) || (m.ior !== 0 && m.ior < 1))) {
    fail(`${where}: ior must be zero or a finite number at least one`);
  }
  const g = m.glass;
  if (g !== undefined) {
    if (typeof g !== 'object' || g === null) fail(`${where}: glass must be an object`);
    if (!(g.transmission >= 0 && g.transmission <= 1)) fail(`${where}: glass.transmission must be in [0, 1]`);
    if (g.thickness !== undefined && (!Number.isFinite(g.thickness) || g.thickness < 0)) {
      fail(`${where}: glass.thickness must be finite and non-negative`);
    }
    if (g.refractionEdgeFade !== undefined && (!Number.isFinite(g.refractionEdgeFade) || g.refractionEdgeFade < 0 || g.refractionEdgeFade > 0.5)) {
      fail(`${where}: glass.refractionEdgeFade must be in [0, 0.5]`);
    }
    if (g.dispersion !== undefined && (!Number.isFinite(g.dispersion) || g.dispersion < 0)) {
      fail(`${where}: glass.dispersion must be finite and non-negative`);
    }
    if (g.attenuationDistance !== undefined && !(g.attenuationDistance > 0)) fail(`${where}: glass.attenuationDistance must be positive`);
    colour(g.attenuationColor, 'glass.attenuationColor');
    const attenuation = g.attenuationColor;
    if (attenuation !== undefined) {
      for (let k = 0; k < 3; k++) if (attenuation[k] < 0 || attenuation[k] > 1) fail(`${where}: glass.attenuationColor must be in [0, 1]`);
    }
    numbers(g.transmissionUv, 6, 'glass.transmissionUv');
    numbers(g.thicknessUv, 6, 'glass.thicknessUv');
    numbers(g.thicknessScale, 3, 'glass.thicknessScale');
    if (g.thicknessScale !== undefined) {
      for (let k = 0; k < 3; k++) if (g.thicknessScale[k] < 0) fail(`${where}: glass.thicknessScale must be non-negative`);
    }
    for (const key of ['transmissionTexture', 'thicknessTexture'] as const) {
      const t = g[key];
      if (t != null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: glass.${key} ${t} out of range`);
    }
  }
  materialSamplerState(m, where);
}

/** The regions a scene's parameter array has: up to the highest one its materials use (`base`: an animated base colour). */
export function materialRegions(
  placed: boolean, specular: boolean, base = false, glass = false, secondaryUv = false, hookParams = false, clearcoat = false,
): number {
  if (clearcoat) return REGION_CLEARCOAT + 1;
  if (hookParams) return REGION_HOOK + 1;
  if (secondaryUv) return REGION_SECONDARY_UV + 1;
  return base ? REGION_BASE_PLACEMENT + 1 : glass ? REGION_GLASS_PLACEMENT + 1 : specular ? REGION_SPECULAR + 1 : placed ? REGION_PLACEMENT_B + 1 : REGION_PARAMETERS + 1;
}

/** Refuses a material's hookTextures that name no texture of its hook, or no texture of the scene. */
export function checkHookTextures(m: MaterialDesc, i: number, def: MaterialHook, textureCount: number): void {
  const given = m.hookTextures;
  if (given === undefined) return;
  const where = `material ${i} (${m.name}): hookTextures`;
  if (given === null || typeof given !== 'object' || Array.isArray(given)) fail(`${where} must be an object of texture indices by name`);
  for (const [name, t] of Object.entries(given)) {
    if (!def.textures.includes(name)) fail(`${where}: '${name}' is not a texture of hook '${m.hook}' (${def.textures.join(', ') || 'it samples none'})`);
    if (!(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: ${name} is texture ${String(t)}, not one of the scene's ${textureCount}`);
  }
}

/**
 * Writes material i's hook parameters (MaterialDesc.hookParams) into its hook block at float `block`, refusing a name
 * its hook does not declare or a value that does not fit the parameter's type.
 */
export function writeHookParams(m: MaterialDesc, i: number, def: MaterialHook, data: Float32Array, block: number): void {
  const values = m.hookParams;
  if (values === undefined) return;
  const where = `material ${i} (${m.name}): hookParams`;
  if (values === null || typeof values !== 'object' || Array.isArray(values)) fail(`${where} must be an object of parameter values by name`);
  for (const [name, v] of Object.entries(values)) {
    const p = def.params.find((q) => q.name === name);
    if (p === undefined) {
      fail(`${where}: '${name}' is not a parameter of hook '${m.hook}' (${def.params.map((q) => q.name).join(', ') || 'it declares none'})`);
    }
    const list: ArrayLike<number> = typeof v === 'number' ? [v] : v;
    if (list === null || typeof list !== 'object' || list.length !== p.width) {
      fail(`${where}: ${name} is a ${p.type}, which takes ${p.width === 1 ? 'a number' : `${p.width} numbers`}`);
    }
    for (let k = 0; k < p.width; k++) {
      if (typeof list[k] !== 'number' || !Number.isFinite(list[k])) fail(`${where}: ${name} has ${String(list[k])}, not a finite number`);
      data[block + p.offset + k] = list[k];
    }
  }
}

/** The id of material i's hook (0 for none); refuses a hook the scene has not registered, or one on a material that cannot take one yet. */
export function hookId(m: MaterialDesc, i: number, features: number, hooks: ReadonlyMap<string, MaterialHook> | null): number {
  if (m.hook === undefined) return 0;
  const where = `material ${i} (${m.name})`;
  if (typeof m.hook !== 'string') fail(`${where}: hook must be the name of a hook the scene registers`);
  if (hooks === null) fail(`${where}: hook '${m.hook}': hooks are drawn on WebGPU only so far`);
  const def = hooks.get(m.hook);
  if (def === undefined) fail(`${where}: hook '${m.hook}' is not one of the scene's hooks (SceneOptions.hooks)`);
  if (features & FEATURE_GLASS) fail(`${where}: hook '${m.hook}': a glass material cannot take a hook yet`);
  if (def.adjustUv && ((features & (UVX_ALL | FEATURE_BASE_UV)) || secondarySlots(m) || m.alphaMode === 'mask')) {
    fail(`${where}: hook '${m.hook}' uses adjustUv, which requires shared primary UVs and no alpha mask`);
  }
  def.sceneDepth?.check(`${where}: hook '${m.hook}'`, m);
  if ((def.ambient || def.reflection) && (features & UNLIT) !== 0) fail(`${where}: hook '${m.hook}' writes ambient or reflection light, and an unlit material draws its base colour without any`);
  return def.id;
}

/**
 * The inverse of the map from the stored uv0 to uv0 as material i's records carry it, the fold after the packer's bake
 * (MaterialDesc.uvBaked), into unseen[6i …]; unseenIdentity[i] = 1 when there is neither. Fails, naming the material,
 * when that map collapses the UVs, as no transform could then be placed from them.
 */
function placeAnimated(m: MaterialDesc, i: number, fold: ArrayLike<number> | null, unseen: Float64Array, unseenIdentity: Uint8Array): void {
  const baked = m.uvBaked;
  const bakeIdentity = baked === undefined || (baked[0] === 1 && baked[1] === 0 && baked[2] === 0 && baked[3] === 1);
  if (fold === null && bakeIdentity) {
    unseenIdentity[i] = 1;
    unseen.set(IDENTITY_UV, i * 6);
    return;
  }
  // As placeMaterialUv (texture-transform.ts) computes it, so a slot's transform as given lands on the numbers the
  // pack reader gave the material's placement of it.
  const seen = fold === null ? [1, 0, 0, 1, 0, 0] : [fold[0], 0, 0, fold[1], fold[2], fold[3]];
  const map = bakeIdentity ? seen : composeUv([0, 0, 0, 0, 0, 0], seen, [baked[0], baked[1], baked[2], baked[3], 0, 0]);
  const inverse = invertUv([0, 0, 0, 0, 0, 0], map);
  if (inverse === null) fail(`material ${i} (${m.name}): animatedUv: its uvScaleOffset${bakeIdentity ? '' : ' and its baked UV transform'} collapse the UVs, so no transform can be placed from them`);
  unseen.set(inverse, i * 6);
}

/**
 * The allocation-free per-frame version of uv-affine.ts tangentFrame, with length computed using Math.sqrt.
 */
function animatedFrame(out: { [i: number]: number }, m: ArrayLike<number>): void {
  const sign = m[0] * m[3] - m[1] * m[2] < 0 ? -1 : 1;
  const x = sign * m[3], y = sign * m[2];
  const l = Math.sqrt(x * x + y * y);
  out[0] = l > 0 ? x / l : 1;
  out[1] = l > 0 ? y / l : 0;
  out[2] = l > 0 ? sign : 1;
}

// Scratch of placeTextureTransform: the slot's transform, its placement, and the normal map's frame.
const animT = new Float64Array(6), animR = new Float64Array(6), animLinear = new Float64Array(4), animFrame = new Float64Array(3);
/** Below this a placement's distance from the identity is rounding: placeMaterialUv's IDENTITY_EPS. */
const ANIM_IDENTITY_EPS = 1e-7;

/** setTextureTransform's work, on its numbers in `a`: `bit` is the slot's, which `material` lists in animatedUv. */
function placeTextureTransform(set: MaterialSet, material: number, bit: number, a: Float64Array): void {
  const offsetU = a[0], offsetV = a[1], rotation = a[2], scaleU = a[3], scaleV = a[4];
  const n = set.count;
  if (!(Number.isFinite(offsetU) && Number.isFinite(offsetV) && Number.isFinite(rotation) && Number.isFinite(scaleU) && Number.isFinite(scaleV))) {
    fail(`setTextureTransform: (${offsetU}, ${offsetV}, ${rotation}, ${scaleU}, ${scaleV}) is not finite`);
  }
  // T · R · S, as affineOfTransform: no rotation keeps the zeros exact.
  const t = animT;
  if (rotation === 0) {
    t[0] = scaleU; t[1] = 0; t[2] = 0; t[3] = scaleV;
  } else {
    const c = Math.cos(rotation), s = Math.sin(rotation);
    t[0] = scaleU * c; t[1] = scaleV * s; t[2] = -scaleU * s; t[3] = scaleV * c;
  }
  t[4] = offsetU; t[5] = offsetV;
  let r = t;
  if (set.unseenIdentity[material] === 0) {
    // placement = T ∘ unseen, as placeMaterialUv composes it; rounding next to the identity is the identity, as there.
    const u = set.unseen, k = material * 6;
    r = animR;
    r[0] = t[0] * u[k] + t[1] * u[k + 2]; r[1] = t[0] * u[k + 1] + t[1] * u[k + 3];
    r[2] = t[2] * u[k] + t[3] * u[k + 2]; r[3] = t[2] * u[k + 1] + t[3] * u[k + 3];
    r[4] = t[0] * u[k + 4] + t[1] * u[k + 5] + t[4]; r[5] = t[2] * u[k + 4] + t[3] * u[k + 5] + t[5];
    if (isIdentityUv(r, ANIM_IDENTITY_EPS)) { r[0] = 1; r[1] = 0; r[2] = 0; r[3] = 1; r[4] = 0; r[5] = 0; }
  }
  // Block k·N + material of region k starts at float k·stride + own (no closure: this is called every frame).
  const data = set.data, stride = n * MATERIAL_FLOATS, own = material * MATERIAL_FLOATS;
  const secondary = set.secondaryOf?.[material] ?? 0;
  const primary = r;
  if (secondary & bit) r = t;
  switch (bit) {
    case ANIM_BASE: {
      const b = REGION_BASE_PLACEMENT * stride + own;
      if (writePlacement(data, b + MP_BASE_LINEAR, b + MP_BASE_OFFSET, r)) markParams(set, b);
      break;
    }
    case ANIM_NORMAL: {
      const a = REGION_PLACEMENT_A * stride + own, b = REGION_PLACEMENT_B * stride + own;
      if (writePlacement(data, a + MA_NORMAL_LINEAR, a + MA_NORMAL_OFFSET, r)) markParams(set, a);
      // The frame of the whole map from the stored uv0 (placement · fold), as buildMaterialTables makes it.
      const su = set.uv[material * 4], sv = set.uv[material * 4 + 1], l = animLinear, f = animFrame;
      l[0] = r[0] * su; l[1] = r[1] * sv; l[2] = r[2] * su; l[3] = r[3] * sv;
      animatedFrame(f, l);
      if (writeFloats(data, b + MB_NORMAL_FRAME, f, 0, 2) | writeFloats(data, b + MB_NORMAL_HANDED, f, 2, 1)) markParams(set, b);
      break;
    }
    case ANIM_ORM: {
      const a = REGION_PLACEMENT_A * stride + own;
      if (writePlacement(data, a + MA_ORM_LINEAR, a + MA_ORM_OFFSET, r)) markParams(set, a);
      break;
    }
    case ANIM_EMISSIVE: {
      const b = REGION_PLACEMENT_B * stride + own;
      if (writePlacement(data, b + MB_EMISSIVE_LINEAR, b + MB_EMISSIVE_OFFSET, r)) markParams(set, b);
      break;
    }
    case ANIM_TRANSMISSION:
    case ANIM_THICKNESS: {
      const b = REGION_GLASS_PLACEMENT * stride + own, transmission = bit === ANIM_TRANSMISSION;
      const linear = transmission ? MG_TRANSMISSION_LINEAR : MG_THICKNESS_LINEAR;
      const offset = transmission ? MG_TRANSMISSION_OFFSET : MG_THICKNESS_OFFSET;
      if (writePlacement(data, b + linear, b + offset, r)) markParams(set, b);
      break;
    }
    default: {
      const b = REGION_SPECULAR * stride + own;
      if (writePlacement(data, b + MS_UV_LINEAR, b + MS_UV_OFFSET, r)) markParams(set, b);
      if (set.secondaryOf) {
        const side = REGION_SECONDARY_UV * stride + own;
        if (writePlacement(data, side + MS_COLOR_UV_LINEAR, side + MS_COLOR_UV_OFFSET, secondary & UV1_SPECULAR_COLOR ? t : primary)) markParams(set, side);
      }
    }
  }
}

/**
 * data[at …] = src[from …], `count` numbers as float32; 1 when that changed a float. Numbers go through arrays, never as
 * arguments: a double passed to a call that is not inlined is boxed.
 */
function writeFloats(data: Float32Array, at: number, src: Float64Array, from: number, count: number): number {
  let changed = 0;
  for (let k = 0; k < count; k++) {
    const v = Math.fround(src[from + k]);
    if (data[at + k] !== v) { data[at + k] = v; changed = 1; }
  }
  return changed;
}

/** A 2×3 placement into its linear part (4 floats) and offset (2); true when that changed a float. */
function writePlacement(data: Float32Array, linear: number, offset: number, r: Float64Array): boolean {
  return (writeFloats(data, linear, r, 0, 4) | writeFloats(data, offset, r, 4, 2)) !== 0;
}

/** setHookParam's work, on the numbers in hookIn. */
export function writeHookParam(set: MaterialSet, material: number, name: string): void {
  const n = set.count, a = hookIn;
  if (!(Number.isInteger(material) && material >= 0 && material < n)) fail(`setHookParam: material ${material} out of range (the scene has ${n})`);
  const params = set.hookParamsOf?.[material];
  let p: HookParam | undefined;
  if (params !== undefined) for (let k = 0; k < params.length; k++) if (params[k].name === name) { p = params[k]; break; }
  if (p === undefined) fail(`setHookParam: material ${material} (${set.names[material]}) has no hook parameter ${String(name)}`);
  for (let k = 0; k < p.width; k++) {
    if (!Number.isFinite(a[k])) fail(`setHookParam: ${name} of material ${material} (${set.names[material]}) is a ${p.type}: ${p.width} finite numbers`);
  }
  const block = (REGION_HOOK * n + material) * MATERIAL_FLOATS, data = set.data;
  let changed = false;
  for (let k = 0; k < p.width; k++) {
    const v = Math.fround(a[k]);
    if (data[block + p.offset + k] !== v) { data[block + p.offset + k] = v; changed = true; }
  }
  if (changed) markParams(set, block);
}

/** Marks every block of `set` for upload, as a set whose parameter buffer is new needs. */
export function markAllParams(set: MaterialSet): void {
  dirtyMarks(set).fill(1);
  set.dirtyFirst = 0;
  set.dirtyEnd = set.data.length;
  set.version++;
}

/**
 * `tables` (of `n` materials) with room for `capacity`: every per-material array that long, its slots past `n` zero
 * (no hook, casting, opaque) or empty names, and the parameter regions at stride `capacity` instead of `n` (block k of
 * material i at k · capacity + i). With `capacity` equal to `n`, `tables` itself.
 */
export function withCapacity(tables: MaterialTables, n: number, capacity: number): MaterialTables {
  if (capacity === n) return tables;
  if (!(Number.isInteger(capacity) && capacity > n)) fail(`material set: capacity ${capacity} is below the ${n} materials`);
  const grown = <T extends Uint8Array | Uint16Array | Uint32Array | Float32Array | Float64Array>(a: T, per: number): T => {
    const b = new (a.constructor as new (length: number) => T)(capacity * per);
    b.set(a);
    return b;
  };
  const regions = n === 0 ? 1 : tables.data.length / (MATERIAL_FLOATS * n);
  const data = new Float32Array(MATERIAL_FLOATS * regions * capacity);
  for (let k = 0; k < regions; k++) {
    data.set(tables.data.subarray(k * n * MATERIAL_FLOATS, (k + 1) * n * MATERIAL_FLOATS), k * capacity * MATERIAL_FLOATS);
  }
  // The shared blocks lie at a stride of their own, not slot by slot: written again from their source.
  tables.shared?.place(data, capacity);
  return {
    ...tables, data,
    featuresOf: grown(tables.featuresOf, 1), features2Of: grown(tables.features2Of, 1), alphaOf: grown(tables.alphaOf, 1), doubleSidedOf: grown(tables.doubleSidedOf, 1),
    uvFold: grown(tables.uvFold, 1), uv: grown(tables.uv, 4), uvBakeOf: grown(tables.uvBakeOf, 1),
    names: [...tables.names, ...new Array<string>(capacity - n).fill('')], animatedOf: grown(tables.animatedOf, 1),
    ...(tables.secondaryOf ? { secondaryOf: grown(tables.secondaryOf, 1) } : {}),
    hookOf: grown(tables.hookOf, 1), noCastOf: grown(tables.noCastOf, 1), unseen: grown(tables.unseen, 6),
    unseenIdentity: grown(tables.unseenIdentity, 1),
    ...(tables.hookParamsOf ? { hookParamsOf: [...tables.hookParamsOf, ...new Array<readonly HookParam[]>(capacity - n).fill(NO_PARAMS)] } : {}),
  };
}

/** `tables` of `count` slots with `regions` parameter regions at least, the added ones zero. Region k starts at k·count, so none moves. */
export function withRegions(tables: MaterialTables, count: number, regions: number): MaterialTables {
  const floats = regions * count * MATERIAL_FLOATS;
  if (floats <= tables.data.length) return tables;
  const data = new Float32Array(floats);
  data.set(tables.data);
  return { ...tables, data };
}

const NO_PARAMS: readonly HookParam[] = [];

/** Where one hook's block holds a name. */
interface SharedTarget {
  readonly hook: string;
  readonly id: number;
  readonly param: HookParam;
  readonly values: Float32Array;
}

/**
 * The values the hooks of a scene share by name (HookDesc.shared, setHookShared): each hook's own block, the source of
 * the blocks in the material table. The table is written from here whenever it is made again (an edit that grows it), so
 * a value set while an edit prepares is kept.
 */
export class SharedValues {
  private readonly names = new Map<string, SharedTarget[]>();
  private readonly blocks: { readonly id: number; readonly values: Float32Array }[] = [];
  private top = 0;

  constructor(hooks: ReadonlyMap<string, MaterialHook>) {
    for (const [hook, def] of hooks) {
      if (def.shared === undefined) continue;
      const values = new Float32Array(SHARED_FLOATS);
      this.blocks.push({ id: def.id, values });
      this.top = Math.max(this.top, def.id);
      for (const param of def.shared) {
        const targets = this.names.get(param.name) ?? [];
        if (targets.length > 0 && targets[0].param.type !== param.type) {
          fail(`shared value '${param.name}' is a ${targets[0].param.type} in hook '${targets[0].hook}' and a ${param.type} in hook '${hook}'`);
        }
        targets.push({ hook, id: def.id, param, values });
        this.names.set(param.name, targets);
      }
    }
    for (const def of hooks.values()) {
      for (const [name, value] of Object.entries(def.sharedStart ?? {})) {
        this.check('hookShared.values', name, value);
        for (const t of this.names.get(name)!) this.put(t, value);
      }
    }
  }

  /** The regions a table of `n` slots needs to hold every block. */
  regions(n: number): number {
    return REGION_SHARED + Math.ceil((this.top + 1) * SHARED_STRUCTS / Math.max(1, n));
  }

  /** Writes every block into `data`, a table of stride `stride`. */
  place(data: Float32Array, stride: number): void {
    for (const b of this.blocks) data.set(b.values, (REGION_SHARED * stride + b.id * SHARED_STRUCTS) * MATERIAL_FLOATS);
  }

  /** setHookShared: every name and value checked, then written and the changed blocks marked for upload. Allocation-free. */
  set(set: MaterialSet, values: Readonly<Record<string, number | ArrayLike<number>>>): void {
    for (const name in values) this.check('setHookShared', name, values[name]);
    for (const name in values) {
      const targets = this.names.get(name)!;
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (!this.put(t, values[name])) continue;
        const at = (REGION_SHARED * set.count + t.id * SHARED_STRUCTS) * MATERIAL_FLOATS, o = t.param.offset;
        for (let k = o; k < o + t.param.width; k++) set.data[at + k] = t.values[k];
        // A value lies within one vec4f, so within one struct of the table.
        markParams(set, at + o - o % MATERIAL_FLOATS);
      }
    }
  }

  private check(where: string, name: string, value: number | ArrayLike<number>): void {
    const targets = this.names.get(name);
    if (targets === undefined) fail(`${where}: no hook of the scene declares a shared value '${name}'`);
    const { type, width } = targets[0].param;
    if (typeof value === 'number' ? width !== 1 : value === null || typeof value !== 'object' || value.length !== width) {
      fail(`${where}: ${name} is a ${type}, which takes ${width === 1 ? 'a number' : `${width} numbers`}`);
    }
    for (let k = 0; k < width; k++) {
      const v = typeof value === 'number' ? value : value[k];
      if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${where}: ${name} has ${String(v)}, not a finite number`);
    }
  }

  /** Writes a checked value into a hook's block; whether it changed. */
  private put(t: SharedTarget, value: number | ArrayLike<number>): boolean {
    let changed = false;
    for (let k = 0; k < t.param.width; k++) {
      const v = Math.fround(typeof value === 'number' ? value : value[k]);
      if (t.values[t.param.offset + k] !== v) { t.values[t.param.offset + k] = v; changed = true; }
    }
    return changed;
  }
}

/**
 * Before the parameter data exists: each material's hook (refused if it cannot take it) and shadow casting, the second
 * UV slots and the coat flag into `t`. Returns how many parameter regions the scene has; `all` holds every feature bit
 * its materials have.
 */
function openTables(
  t: MaterialTables, descs: readonly ResolvedMaterial[], all: number, hooks: ReadonlyMap<string, MaterialHook> | null, secondary: MeshStreams,
  editable: boolean,
): number {
  const { hookOf, noCastOf, featuresOf } = t;
  let hookParams = editable && hooks !== null && [...hooks.values()].some(h => h.params.length > 0);
  for (const [i, m] of descs.entries()) {
    // An impostor casts no shadow: its items sort with the non-casting solids (sort.ts CLASS_NO_CAST).
    if (featuresOf[i] & FEATURE_IMPOSTOR) noCastOf[i] = 1;
    const hook = hookOf[i] = hookId(m, i, featuresOf[i], hooks);
    if (hook === 0) continue;
    const def = hooks!.get(m.hook!)!;
    noCastOf[i] = def.castShadows ? 0 : 1;
    if (def.params.length > 0) hookParams = true;
  }
  if (all & FEATURE_CLEARCOAT) t.clearcoat = true;
  const meshes = typeof secondary === 'boolean' ? [] : secondary;
  if (secondary === true || meshes.some(m => m.secondaryUv !== undefined) || descs.some(m => m.secondaryUv?.length)) {
    t.secondaryOf = Uint16Array.from(descs, secondarySlots);
  }
  // A material that reads the second UV set needs the stream on every mesh drawn with it: a scene build on either
  // backend is refused otherwise, rather than sample one vertex's worth of zeros.
  for (const [i, mesh] of meshes.entries()) {
    if (mesh.secondaryUv) continue;
    for (const { material } of mesh.submeshes) {
      if (t.secondaryOf?.[material]) fail(`mesh ${i} (${mesh.name}): material ${material} needs the mesh's secondary UV stream`);
    }
  }
  if (hookParams) t.hookParamsOf = descs.map((m, i) => hookOf[i] === 0 ? NO_PARAMS : hooks!.get(m.hook!)!.params);
  const regions = optional.m?.regions(t.features2Of)
    || materialRegions(t.placed, t.specular, t.base, (all & FEATURE_GLASS) !== 0, t.secondaryOf !== undefined, hookParams, t.clearcoat);
  // Every hook of the scene, so that an edit's materials find their hook's block.
  if (hooks === null || ![...hooks.values()].some(h => h.shared !== undefined)) return regions;
  t.shared = new SharedValues(hooks);
  return Math.max(regions, t.shared.regions(descs.length));
}

/** Into the parameter data and tables `t`, which hold what a plain material has: everything else of each material. */
function packOptions(
  t: MaterialTables, descs: readonly ResolvedMaterial[], placements: readonly MaterialPlacement[], hooks: ReadonlyMap<string, MaterialHook> | null,
  textureCount: number, glassFallback: boolean,
): void {
  const { data, placed, specular, base, featuresOf, uv, uvBakeOf, animatedOf, unseen, unseenIdentity, hookOf, secondaryOf } = t, n = descs.length;
  // Hook parameters: material i's block of region 8, zero where the material sets none. Checked for every hooked
  // material: a name only matches a parameter of a hook that declares some, so the region exists when one is written.
  for (let i = 0; i < n; i++) {
    if (hookOf[i] === 0) continue;
    writeHookParams(descs[i], i, hooks!.get(descs[i].hook!)!, data, (REGION_HOOK * n + i) * MATERIAL_FLOATS);
    checkHookTextures(descs[i], i, hooks!.get(descs[i].hook!)!, textureCount);
  }
  t.shared?.place(data, n);
  const bakes = new Map<string, number>();
  const frame = [1, 0, 1];
  const place = (linear: number, offset: number, t: ArrayLike<number>): void => {
    for (let k = 0; k < 4; k++) data[linear + k] = t[k];
    data[offset] = t[4]; data[offset + 1] = t[5];
  };
  for (let i = 0; i < n; i++) {
    const m = descs[i], p = placements[i];
    // An impostor's grid and kind take the place of the normal scale and occlusion strength it has no use for.
    if (m.impostor) {
      data[i * MATERIAL_FLOATS + M_PBR + 2] = m.impostor.grid;
      data[i * MATERIAL_FLOATS + M_PBR + 3] = m.impostor.kind === 'hemisphere' ? 1 : 0;
    }
    animatedOf[i] = p.animated;
    if (p.animated !== 0) placeAnimated(m, i, p.fold, unseen, unseenIdentity);
    if (m.uvBaked !== undefined) {
      const key = Array.prototype.slice.call(m.uvBaked, 0, 5).join(',');
      let id = bakes.get(key);
      if (id === undefined) { id = bakes.size + 1; bakes.set(key, id); }
      uvBakeOf[i] = id;
    }
    if (secondaryOf) {
      const side = (REGION_SECONDARY_UV * n + i) * MATERIAL_FLOATS;
      data[side + M_SECONDARY_SLOTS] = secondaryOf[i];
      const sp = m.specular;
      const color = sp?.colorUv;
      const colorUv = color && p.unfolded && !(secondaryOf[i] & UV1_SPECULAR_COLOR) && m.uvScaleOffset
        ? composeUv([0, 0, 0, 0, 0, 0], color, [m.uvScaleOffset[0], 0, 0, m.uvScaleOffset[1], m.uvScaleOffset[2], m.uvScaleOffset[3]])
        : color;
      place(side + MS_COLOR_UV_LINEAR, side + MS_COLOR_UV_OFFSET, colorUv ?? p.specular ?? IDENTITY_UV);
    }
    if (specular) {
      // Every material has the block, so a specular pipeline reads defined numbers whatever material it is given;
      // one without the extension holds the extension's defaults, which draw as the plain dielectric.
      const sb = (REGION_SPECULAR * n + i) * MATERIAL_FLOATS, sp: NonNullable<ResolvedMaterial['specular']> = m.specular ?? {};
      const color = sp.color ?? [1, 1, 1], ior = m.ior ?? 1.5;
      const f0 = ior === 1.5 ? DIELECTRIC_F0 : ((ior - 1) / (ior + 1)) ** 2;
      for (let k = 0; k < 3; k++) data[sb + MS_FACTOR + k] = f0 * color[k];
      data[sb + MS_FACTOR + 3] = sp.strength ?? 1;
      place(sb + MS_UV_LINEAR, sb + MS_UV_OFFSET, featuresOf[i] & FEATURE_SPECULAR ? p.specular ?? IDENTITY_UV : IDENTITY_UV);
    }
    if (featuresOf[i] & FEATURE_GLASS) {
      const g = m.glass!, block = (REGION_GLASS * n + i) * MATERIAL_FLOATS;
      data[block + MG_FACTORS] = g.transmission;
      data[block + MG_FACTORS + 1] = g.thickness ?? 0;
      data[block + MG_FACTORS + 2] = 1 / (g.attenuationDistance ?? Infinity);
      data[block + MG_FACTORS + 3] = m.ior ?? 1.5;
      // Exact glass uses emissive.w for the fade width. The blended fallback still needs its original alpha class.
      data[block + MG_ATTENUATION + 3] = glassFallback ? alphaClass(m) : g.refractionEdgeFade ?? 0;
      if (featuresOf[i] & FEATURE_DISPERSION) data[block + MG_DISPERSION] = g.dispersion!;
      for (let k = 0; k < 3; k++) {
        data[block + MG_ATTENUATION + k] = g.attenuationColor?.[k] ?? 1;
        data[block + MG_SCALE + k] = g.thicknessScale?.[k] ?? 1;
      }
      const uv = (REGION_GLASS_PLACEMENT * n + i) * MATERIAL_FLOATS;
      place(uv + MG_TRANSMISSION_LINEAR, uv + MG_TRANSMISSION_OFFSET, p.transmission ?? IDENTITY_UV);
      place(uv + MG_THICKNESS_LINEAR, uv + MG_THICKNESS_OFFSET, p.thickness ?? IDENTITY_UV);
    }
    if (placed) {
      // A slot without a placement of its own keeps the identity, whatever the pipeline reads.
      const a = (REGION_PLACEMENT_A * n + i) * MATERIAL_FLOATS, b = (REGION_PLACEMENT_B * n + i) * MATERIAL_FLOATS;
      const normalUv = p.normal ?? IDENTITY_UV;
      place(a + MA_NORMAL_LINEAR, a + MA_NORMAL_OFFSET, normalUv);
      place(a + MA_ORM_LINEAR, a + MA_ORM_OFFSET, p.orm ?? IDENTITY_UV);
      place(b + MB_EMISSIVE_LINEAR, b + MB_EMISSIVE_OFFSET, p.emissive ?? IDENTITY_UV);
      // The vertex tangents belong to the stored uv0, before the scale this material folds into the record:
      // the frame is that of the whole map from the stored uv0 to the normal map's UV (placement · fold).
      const su = uv[i * 4], sv = uv[i * 4 + 1];
      // An animated normal map's frame is made as setTextureTransform makes it (animatedFrame), so a constant track
      // writes the floats the build wrote; every other material's as it always was.
      const linear = [normalUv[0] * su, normalUv[1] * sv, normalUv[2] * su, normalUv[3] * sv];
      if (p.animated & ANIM_NORMAL) animatedFrame(frame, linear);
      else tangentFrame(frame, linear);
      data[b + MB_NORMAL_FRAME] = frame[0]; data[b + MB_NORMAL_FRAME + 1] = frame[1];
      data[b + MB_NORMAL_HANDED] = frame[2];
    }
    optional.m?.pack(data, n, i, m, p.optional, place);
    if (featuresOf[i] & FEATURE_CLEARCOAT) {
      coatCode.m!.pack(data, n, i, m.clearcoat!, p.clearcoat ?? IDENTITY_UV, place);
    }
    if (base) {
      // Every material has the block when one has it; only an animated base colour's is read (FEATURE_BASE_UV).
      const c = (REGION_BASE_PLACEMENT * n + i) * MATERIAL_FLOATS;
      place(c + MP_BASE_LINEAR, c + MP_BASE_OFFSET, p.base ?? IDENTITY_UV);
    }
  }
}

const FRAGMENT = 2; // GPUShaderStage.FRAGMENT, as bindings.ts writes it

/** The sampled textures of `defs` the fragment stage sees (a hook's count against maxSampledTexturesPerShaderStage). */
export function fragmentTextures(defs: readonly BindingDef[]): number {
  let n = 0;
  for (const b of defs) if (b.entry.texture !== undefined && (b.visibility & FRAGMENT) !== 0) n++;
  return n;
}

/** Loads which maps each glass word of WebGPU samples (coat-glass.ts), for materials with glass among them. */
function loadGlassMaps(materials: readonly (MaterialDesc | null | undefined)[]): Promise<void> | undefined {
  if (glassMapsText.wgsl || !materials.some((m) => m?.glass)) return undefined;
  return import('./coat-glass.ts').then((m) => { glassMapsText.wgsl = m.COAT_GLASS; });
}

/**
 * What materials.ts and the backends call through materialOptions: the code that loads this module sets it there.
 * Short keys, as a bundler keeps an object's keys in the start code that reads them.
 */
export const OPTIONS = {
  glass: loadGlassMaps,
  validate: validateMaterial, hookId, open: openTables, pack: packOptions, place: placeTextureTransform, param: writeHookParam, capacity: withCapacity,
};
