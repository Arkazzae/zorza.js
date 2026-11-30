// Material system: uploads TextureDescs, writes one parameter block per
// material into a storage array, and creates one group-1 bind group per
// distinct texture set and sampler state (one sampler per state, kept by the
// engine). A material resolves to (bind group, parameter slot, pipeline
// variant); instances carry the slot, draws carry the bind group.

import { fail } from '../core/assert.ts';
import { isIdentity as isIdentityUv, tangentFrame } from '../core/math/uv-affine.ts';
import { createBufferWithData, createTexture, mipCount, type GpuMemory } from '../gpu/resources.ts';
import { generateMips, type MipGenerator } from '../gpu/mipmaps.ts';
import type { MaterialDesc, MaterialSampler, TextureDesc } from './content-types.ts';
import {
  MATERIAL_FLOATS, MATERIAL_PLACEMENT_BLOCKS, MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET,
  MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET, MB_NORMAL_FRAME, MB_NORMAL_HANDED, M_BASE_COLOR, M_EMISSIVE, M_PBR,
} from './material-layout.ts';


export const ALPHA_OPAQUE = 0;
export const ALPHA_MASK = 1;
export const ALPHA_BLEND = 2;

/** Texture set bits: which material slots hold a texture (forward pipelines specialise on them). */
export const TEX_BASE = 1;
export const TEX_NORMAL = 2;
export const TEX_ORM = 4;
export const TEX_EMISSIVE = 8;
export const TEX_ALL = 15;
/**
 * Placement bits, above the texture bits: the slot's texture is sampled at its own transform of uv0
 * (MaterialDesc.normalUv, ormUv, emissiveUv). A material with any of them draws with the forward
 * module that has the placement code; the base colour texture always samples uv0 itself.
 */
export const UVX_NORMAL = 16;
export const UVX_ORM = 32;
export const UVX_EMISSIVE = 64;
export const UVX_SHIFT = 4;
export const UVX_ALL = UVX_NORMAL | UVX_ORM | UVX_EMISSIVE;
/**
 * Above the placement bits: the material is unlit (MaterialDesc.unlit), so its set holds at most TEX_BASE
 * besides this bit. Its variants come from the extended forward module, which skips the light loops.
 */
export const UNLIT = 128;
/** Values a texture set can take: 4 texture bits, 3 placement bits and the unlit bit. */
export const TEXTURE_SETS = 256;

/**
 * The texture set of a material: TEX_* bits of the slots that hold a texture, and UVX_* bits of
 * those among them that are placed by a transform of their own (an identity one does not count).
 * An unlit material samples its base colour texture only: TEX_BASE at most, and UNLIT.
 */
export function materialTextures(m: MaterialDesc): number {
  const has = (t: number | undefined | null): boolean => t !== undefined && t !== null;
  if (m.unlit === true) return (has(m.baseColorTexture) ? TEX_BASE : 0) | UNLIT;
  const placed = (t: number | undefined | null, uv: ArrayLike<number> | undefined): boolean => has(t) && uv !== undefined && !isIdentityUv(uv);
  return (has(m.baseColorTexture) ? TEX_BASE : 0) | (has(m.normalTexture) ? TEX_NORMAL : 0)
    | (has(m.ormTexture) ? TEX_ORM : 0) | (has(m.emissiveTexture) ? TEX_EMISSIVE : 0)
    | (placed(m.normalTexture, m.normalUv) ? UVX_NORMAL : 0) | (placed(m.ormTexture, m.ormUv) ? UVX_ORM : 0)
    | (placed(m.emissiveTexture, m.emissiveUv) ? UVX_EMISSIVE : 0);
}

/** ALPHA_* class of a material. */
export function alphaClass(m: MaterialDesc): number {
  return m.alphaMode === 'blend' ? ALPHA_BLEND : m.alphaMode === 'mask' ? ALPHA_MASK : ALPHA_OPAQUE;
}

/** A material's sampler state with every field resolved (MaterialDesc.sampler over MaterialDesc.wrap over the defaults). */
export interface SamplerState {
  readonly addressModeU: 'repeat' | 'clamp-to-edge' | 'mirror-repeat';
  readonly addressModeV: 'repeat' | 'clamp-to-edge' | 'mirror-repeat';
  readonly magFilter: 'linear' | 'nearest';
  readonly minFilter: 'linear' | 'nearest';
  readonly mipmapFilter: 'linear' | 'nearest' | 'none';
}

const ADDRESS_MODES: readonly string[] = ['repeat', 'clamp-to-edge', 'mirror-repeat'];
const FILTERS: readonly string[] = ['linear', 'nearest'];
const MIPMAP_FILTERS: readonly string[] = ['linear', 'nearest', 'none'];

/** Key of the sampler state every material without `sampler` or `wrap` has: the engine's sampler of before. */
export const DEFAULT_SAMPLER_KEY = 'repeat|repeat|linear|linear|linear';
/** Key of `wrap: 'clamp'` without `sampler`. */
export const CLAMP_SAMPLER_KEY = 'clamp-to-edge|clamp-to-edge|linear|linear|linear';

/** The resolved sampler state of a material; fails, naming it, on a value that is not a sampler state. */
export function materialSamplerState(m: MaterialDesc, where = `material ${m.name}`): SamplerState {
  if (m.wrap !== undefined && m.wrap !== 'repeat' && m.wrap !== 'clamp') fail(`${where}: bad wrap ${String(m.wrap)}`);
  const wrap = m.wrap === 'clamp' ? 'clamp-to-edge' : 'repeat';
  const s = m.sampler ?? {};
  const pick = <T extends string>(key: keyof MaterialSampler, options: readonly string[], fallback: T): T => {
    const v = s[key];
    if (v === undefined) return fallback;
    if (!options.includes(v)) fail(`${where}: bad sampler.${key} ${String(v)}`);
    return v as T;
  };
  return {
    addressModeU: pick('addressModeU', ADDRESS_MODES, wrap),
    addressModeV: pick('addressModeV', ADDRESS_MODES, wrap),
    magFilter: pick('magFilter', FILTERS, 'linear'),
    minFilter: pick('minFilter', FILTERS, 'linear'),
    mipmapFilter: pick('mipmapFilter', MIPMAP_FILTERS, 'linear'),
  };
}

/** One string per distinct sampler state: materials with equal keys use one GPUSampler. */
export function samplerKey(s: SamplerState): string {
  return `${s.addressModeU}|${s.addressModeV}|${s.magFilter}|${s.minFilter}|${s.mipmapFilter}`;
}

/**
 * The GPUSamplerDescriptor of a sampler state. Anisotropic filtering (the tier's `anisotropy`) is kept
 * only where WebGPU allows it, with every filter linear. 'none' between mip levels clamps the level of
 * detail instead of asking for a texture without mips, because one image may feed a material that
 * mipmaps and one that does not: with equal linear filters the clamp is 0; with a nearest filter it
 * is 0.25 under a nearest mipmap filter, which still picks the full-size level, because at a clamp
 * of 0 a minified texture was filtered with the magnification filter (measured on Vulkan, ARCHITECTURE §8).
 */
export function samplerDescriptor(s: SamplerState, anisotropy: number, label: string): GPUSamplerDescriptor {
  const linear = s.magFilter === 'linear' && s.minFilter === 'linear';
  const mipmapFilter = s.mipmapFilter === 'none' ? (linear ? 'linear' : 'nearest') : s.mipmapFilter;
  const d: GPUSamplerDescriptor = {
    label,
    addressModeU: s.addressModeU, addressModeV: s.addressModeV,
    magFilter: s.magFilter, minFilter: s.minFilter, mipmapFilter,
    maxAnisotropy: linear && mipmapFilter === 'linear' ? Math.max(1, Math.min(16, anisotropy | 0)) : 1,
  };
  if (s.mipmapFilter === 'none') d.lodMaxClamp = linear ? 0 : 0.25;
  return d;
}

/** Shared resources for every scene: neutral default textures and samplers. */
export interface MaterialDefaults {
  /** 1×1 white sRGB (base colour, emissive). */
  white: GPUTexture;
  /** 1×1 flat normal (0.5, 0.5) in rg8unorm. */
  flatNormal: GPUTexture;
  /** 1×1 white linear ORM: occlusion 1, roughness × 1, metallic × 1. */
  whiteLinear: GPUTexture;
  repeatSampler: GPUSampler;
  clampSampler: GPUSampler;
  /** Material samplers by samplerKey: the two above from the start, others made at scene build as content asks for them. */
  readonly samplers: Map<string, GPUSampler>;
  /** The tier's anisotropy, for samplers made later. */
  readonly anisotropy: number;
}

export function createMaterialDefaults(device: GPUDevice, mem: GpuMemory, anisotropy: number): MaterialDefaults {
  const solid = (label: string, format: GPUTextureFormat, bytes: number[]): GPUTexture => {
    const texture = createTexture(device, mem, { label, size: [1, 1], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture }, new Uint8Array(bytes), { bytesPerRow: 256 }, [1, 1]);
    return texture;
  };
  const sampler = (mode: 'repeat' | 'clamp-to-edge'): GPUSampler => device.createSampler(samplerDescriptor(
    { addressModeU: mode, addressModeV: mode, magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' }, anisotropy, `material.${mode}`,
  ));
  const repeatSampler = sampler('repeat'), clampSampler = sampler('clamp-to-edge');
  return {
    white: solid('default.white', 'rgba8unorm-srgb', [255, 255, 255, 255]),
    flatNormal: solid('default.normal', 'rg8unorm', [128, 128]),
    whiteLinear: solid('default.orm', 'rgba8unorm', [255, 255, 255, 255]),
    repeatSampler,
    clampSampler,
    samplers: new Map([[DEFAULT_SAMPLER_KEY, repeatSampler], [CLAMP_SAMPLER_KEY, clampSampler]]),
    anisotropy,
  };
}

/** The engine's sampler for a state: one per distinct state, made the first time a scene build asks (never in a frame). */
export function materialSampler(device: GPUDevice, defaults: MaterialDefaults, s: SamplerState): GPUSampler {
  const key = samplerKey(s);
  let sampler = defaults.samplers.get(key);
  if (sampler === undefined) {
    sampler = device.createSampler(samplerDescriptor(s, defaults.anisotropy, `material.${key}`));
    defaults.samplers.set(key, sampler);
  }
  return sampler;
}

function formatFor(t: TextureDesc): GPUTextureFormat {
  switch (t.usage) {
    case 'baseColor':
    case 'emissive':
      if (t.colorSpace !== 'srgb') fail(`texture ${t.name}: ${t.usage} must be srgb`);
      return 'rgba8unorm-srgb';
    case 'normal':
      if (t.colorSpace !== 'linear') fail(`texture ${t.name}: normal must be linear`);
      return 'rg8unorm';
    case 'orm':
      if (t.colorSpace !== 'linear') fail(`texture ${t.name}: orm must be linear`);
      return 'rgba8unorm';
    default:
      return fail(`texture ${(t as TextureDesc).name}: unknown usage ${(t as TextureDesc).usage}`);
  }
}

/**
 * Decodes (when needed), downsizes to `maxSize`, uploads and mips every
 * texture. Data textures are decoded without premultiplication or colour
 * conversion so normal and ORM values arrive untouched.
 */
export async function uploadTextures(
  device: GPUDevice, mem: GpuMemory, mips: MipGenerator, descs: readonly TextureDesc[], maxSize: number,
): Promise<GPUTexture[]> {
  const decode: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
  const bitmaps = await Promise.all(descs.map(async t => {
    let bmp: ImageBitmap;
    if (t.image) bmp = t.image;
    else if (t.bytes && t.mime) bmp = await createImageBitmap(new Blob([t.bytes as Uint8Array<ArrayBuffer>], { type: t.mime }), decode);
    else return fail(`texture ${t.name}: needs image or bytes + mime`);
    const longest = Math.max(bmp.width, bmp.height);
    if (longest > maxSize) {
      const s = maxSize / longest, source = bmp;
      bmp = await createImageBitmap(bmp, { ...decode, resizeWidth: Math.max(1, Math.round(bmp.width * s)), resizeHeight: Math.max(1, Math.round(bmp.height * s)), resizeQuality: 'high' });
      if (source !== t.image) source.close();
    }
    return bmp;
  }));
  const encoder = device.createCommandEncoder({ label: 'texture mips' });
  const textures = descs.map((t, i) => {
    const bmp = bitmaps[i];
    const format = formatFor(t);
    const levels = t.mipmaps === false ? 1 : mipCount(bmp.width, bmp.height);
    const texture = createTexture(device, mem, {
      label: t.name, size: [bmp.width, bmp.height], format, mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.copyExternalImageToTexture({ source: bmp }, { texture, premultipliedAlpha: false }, [bmp.width, bmp.height]);
    if (levels > 1) generateMips(mips, texture, encoder);
    return texture;
  });
  device.queue.submit([encoder.finish()]);
  // Bitmaps decoded or resized here are this upload's: their pixels go now, not whenever the JS heap is collected.
  for (let i = 0; i < descs.length; i++) if (bitmaps[i] !== descs[i].image) bitmaps[i].close();
  return textures;
}

export interface MaterialSet {
  /** Parameter blocks, one per material (group 1, binding 0). */
  readonly params: GPUBuffer;
  readonly bindGroups: GPUBindGroup[];
  /** Per material: index into bindGroups. */
  readonly bindGroupOf: Uint16Array;
  /** Per material: ALPHA_* class. */
  readonly alphaOf: Uint8Array;
  /** Per material: 1 when double-sided (no culling). */
  readonly doubleSidedOf: Uint8Array;
  /**
   * Per material: its texture set (materialTextures: TEX_* bits of the slots that hold a texture, UVX_* bits of those
   * placed on their own, UNLIT). The bits above TEX_ALL are part of the bind group's key (texturesOf >> UVX_SHIFT).
   */
  readonly texturesOf: Uint8Array;
  /** Per material: 1 when it places its textures with a scale and offset (`uv`), which the record writers fold into uv0. */
  readonly uvFold: Uint8Array;
  /** Per material: uv0 scale xy and offset zw (MaterialDesc.uvScaleOffset; 1, 1, 0, 0 without one). */
  readonly uv: Float32Array;
  /** Per material: which UV transform its geometry was packed with (MaterialDesc.uvBaked): 0 none, equal numbers equal transforms. */
  readonly uvBakeOf: Uint16Array;
  /** Per material: its name, for messages. */
  readonly names: readonly string[];
}

/** Everything of a MaterialSet that needs no GPU: the parameter data and the per-material tables. */
export interface MaterialTables {
  /**
   * Parameter blocks, one per material; when `placed`, two placement blocks per material follow them
   * (material-layout.ts), so the array is MATERIAL_PLACEMENT_BLOCKS times as long.
   */
  readonly data: Float32Array;
  /** A material places a texture on its own, so the placement blocks exist. */
  readonly placed: boolean;
  readonly alphaOf: Uint8Array;
  readonly doubleSidedOf: Uint8Array;
  readonly texturesOf: Uint8Array;
  readonly uvFold: Uint8Array;
  readonly uv: Float32Array;
  readonly uvBakeOf: Uint16Array;
  readonly names: readonly string[];
}

function validateMaterial(m: MaterialDesc, i: number, textureCount: number): void {
  const where = `material ${i} (${m.name})`;
  if (!m.baseColorFactor || m.baseColorFactor.length < 4) fail(`${where}: baseColorFactor needs 4 numbers`);
  if (!m.emissiveFactor || m.emissiveFactor.length < 3) fail(`${where}: emissiveFactor needs 3 numbers`);
  if (m.alphaMode !== 'opaque' && m.alphaMode !== 'mask' && m.alphaMode !== 'blend') fail(`${where}: bad alphaMode ${m.alphaMode}`);
  if (m.unlit !== undefined && typeof m.unlit !== 'boolean') fail(`${where}: unlit must be a boolean`);
  for (const key of ['baseColorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture'] as const) {
    const t = m[key];
    if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: ${key} ${t} out of range`);
  }
  for (const [key, n] of [['uvScaleOffset', 4], ['normalUv', 6], ['ormUv', 6], ['emissiveUv', 6], ['uvBaked', 5]] as const) {
    const a = m[key];
    if (a === undefined) continue;
    if (a.length < n) fail(`${where}: ${key} needs ${n} numbers`);
    for (let k = 0; k < n; k++) if (!Number.isFinite(a[k])) fail(`${where}: ${key} has a non-finite number`);
  }
  materialSamplerState(m, where);
}

const IDENTITY_UV = [1, 0, 0, 1, 0, 0];

/** Validates the materials and builds their parameter data and tables (pure; createMaterialSet uploads them). */
export function buildMaterialTables(descs: readonly MaterialDesc[], textureCount: number): MaterialTables {
  const n = descs.length;
  if (n === 0) fail('scene has no materials');
  if (n > 65535) fail('too many materials');
  const texturesOf = new Uint8Array(n);
  let placed = false;
  for (let i = 0; i < n; i++) {
    validateMaterial(descs[i], i, textureCount);
    texturesOf[i] = materialTextures(descs[i]);
    if (texturesOf[i] & UVX_ALL) placed = true;
  }
  const data = new Float32Array(MATERIAL_FLOATS * n * (placed ? MATERIAL_PLACEMENT_BLOCKS : 1));
  const alphaOf = new Uint8Array(n);
  const doubleSidedOf = new Uint8Array(n);
  const uvFold = new Uint8Array(n);
  const uv = new Float32Array(n * 4);
  const uvBakeOf = new Uint16Array(n);
  const bakes = new Map<string, number>();
  const frame = [1, 0, 1];
  const place = (linear: number, offset: number, t: ArrayLike<number>): void => {
    for (let k = 0; k < 4; k++) data[linear + k] = t[k];
    data[offset] = t[4]; data[offset + 1] = t[5];
  };
  for (let i = 0; i < n; i++) {
    const m = descs[i];
    const o = i * MATERIAL_FLOATS;
    for (let k = 0; k < 4; k++) data[o + M_BASE_COLOR + k] = m.baseColorFactor[k];
    for (let k = 0; k < 3; k++) data[o + M_EMISSIVE + k] = m.emissiveFactor[k];
    data[o + M_EMISSIVE + 3] = m.alphaMode === 'mask' ? m.alphaCutoff : 0;
    data[o + M_PBR] = m.roughnessFactor;
    data[o + M_PBR + 1] = m.metallicFactor;
    data[o + M_PBR + 2] = m.normalScale;
    data[o + M_PBR + 3] = m.occlusionStrength;
    alphaOf[i] = alphaClass(m);
    doubleSidedOf[i] = m.doubleSided ? 1 : 0;
    const so = m.uvScaleOffset;
    uv[i * 4] = 1; uv[i * 4 + 1] = 1;
    // An identity placement is no placement: such a material's records are written exactly as without one.
    if (so !== undefined && !(so[0] === 1 && so[1] === 1 && so[2] === 0 && so[3] === 0)) {
      uvFold[i] = 1;
      for (let k = 0; k < 4; k++) uv[i * 4 + k] = so[k];
    }
    if (m.uvBaked !== undefined) {
      const key = Array.prototype.slice.call(m.uvBaked, 0, 5).join(',');
      let id = bakes.get(key);
      if (id === undefined) { id = bakes.size + 1; bakes.set(key, id); }
      uvBakeOf[i] = id;
    }
    if (placed) {
      // A slot without a placement of its own keeps the identity, whatever the pipeline reads.
      const a = (n + i) * MATERIAL_FLOATS, b = (2 * n + i) * MATERIAL_FLOATS, set = texturesOf[i];
      const normalUv = set & UVX_NORMAL ? m.normalUv as ArrayLike<number> : IDENTITY_UV;
      place(a + MA_NORMAL_LINEAR, a + MA_NORMAL_OFFSET, normalUv);
      place(a + MA_ORM_LINEAR, a + MA_ORM_OFFSET, set & UVX_ORM ? m.ormUv as ArrayLike<number> : IDENTITY_UV);
      place(b + MB_EMISSIVE_LINEAR, b + MB_EMISSIVE_OFFSET, set & UVX_EMISSIVE ? m.emissiveUv as ArrayLike<number> : IDENTITY_UV);
      // The vertex tangents belong to the stored uv0, before the scale this material folds into the record:
      // the frame is that of the whole map from the stored uv0 to the normal map's UV (placement · fold).
      const su = uv[i * 4], sv = uv[i * 4 + 1];
      tangentFrame(frame, [normalUv[0] * su, normalUv[1] * sv, normalUv[2] * su, normalUv[3] * sv]);
      data[b + MB_NORMAL_FRAME] = frame[0]; data[b + MB_NORMAL_FRAME + 1] = frame[1];
      data[b + MB_NORMAL_HANDED] = frame[2];
    }
  }
  return { data, placed, alphaOf, doubleSidedOf, texturesOf, uvFold, uv, uvBakeOf, names: descs.map(m => m.name) };
}

/**
 * A material may be drawn on geometry packed for another one (a spawn or static `materials` override)
 * only when its textures expect the UVs that geometry has: the packer wrote a transform that rotates or
 * mirrors, or TEXCOORD_1, into the UVs of the parts of the material that asked for it. Untextured
 * materials fit anywhere. Fails at load, naming both.
 */
export function checkMaterialOverride(t: Pick<MaterialTables, 'uvBakeOf' | 'texturesOf' | 'names'>, own: number, material: number, where: string): void {
  if (material === own || (t.texturesOf[material] & TEX_ALL) === 0 || t.uvBakeOf[material] === t.uvBakeOf[own]) return;
  fail(
    `${where}: material ${material} (${t.names[material]}) cannot replace material ${own} (${t.names[own]}): `
    + `${t.uvBakeOf[material] ? 'its texture transform was written into the UVs of its own geometry when packing' : 'the geometry was packed with the texture transform of its own material in its UVs'}, `
    + 'so its textures would be misplaced here',
  );
}

export function createMaterialSet(
  device: GPUDevice, mem: GpuMemory, layout: GPUBindGroupLayout, defaults: MaterialDefaults,
  descs: readonly MaterialDesc[], textureDescs: readonly TextureDesc[], textures: readonly GPUTexture[],
): MaterialSet {
  const tables = buildMaterialTables(descs, textures.length);
  const { data, alphaOf, doubleSidedOf, texturesOf, uvFold, uv, uvBakeOf, names } = tables;
  const n = descs.length;
  const bindGroupOf = new Uint16Array(n);
  const keys = new Map<string, number>();
  const bindGroups: GPUBindGroup[] = [];
  const params = createBufferWithData(device, mem, 'material params', data, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  // A texture fits a slot when its GPU format does: base colour and emissive share
  // rgba8unorm-srgb (one image may feed both), normal and ORM have their own formats.
  const pick = (index: number | undefined, usage: TextureDesc['usage'], fallback: GPUTexture): GPUTexture => {
    if (index === undefined || index === null) return fallback;
    if (textures[index].format !== fallback.format) {
      fail(`texture ${textureDescs[index].name} (${textureDescs[index].usage}, ${textures[index].format}) cannot be used as ${usage} (${fallback.format})`);
    }
    return textures[index];
  };
  for (let i = 0; i < n; i++) {
    const m = descs[i];
    const sampler = materialSamplerState(m);
    // The placement bits are part of the key: the dynamic sort key takes the pipeline's texture set from the bind group.
    // The sampler state is too: one sampler serves the material's textures, here and in the shadow pass's alpha test.
    const key = `${m.baseColorTexture ?? -1}|${m.normalTexture ?? -1}|${m.ormTexture ?? -1}|${m.emissiveTexture ?? -1}|${samplerKey(sampler)}|${texturesOf[i] >> UVX_SHIFT}`;
    let g = keys.get(key);
    if (g === undefined) {
      g = bindGroups.length;
      keys.set(key, g);
      bindGroups.push(device.createBindGroup({
        label: `material set ${g}`,
        layout,
        entries: [
          { binding: 0, resource: { buffer: params } },
          { binding: 1, resource: materialSampler(device, defaults, sampler) },
          { binding: 2, resource: pick(m.baseColorTexture, 'baseColor', defaults.white).createView() },
          { binding: 3, resource: pick(m.normalTexture, 'normal', defaults.flatNormal).createView() },
          { binding: 4, resource: pick(m.ormTexture, 'orm', defaults.whiteLinear).createView() },
          { binding: 5, resource: pick(m.emissiveTexture, 'emissive', defaults.white).createView() },
        ],
      }));
    }
    bindGroupOf[i] = g;
  }
  device.queue.writeBuffer(params, 0, data);
  return { params, bindGroups, bindGroupOf, alphaOf, doubleSidedOf, texturesOf, uvFold, uv, uvBakeOf, names };
}
