// Material system: uploads TextureDescs, writes one parameter block per
// material into a storage array, and creates one group-1 bind group per
// distinct texture set and sampler state (one sampler per state, kept by the
// engine). A material resolves to (bind group, parameter slot, pipeline
// variant); instances carry the slot, draws carry the bind group.

import { fail } from '../core/assert.ts';
import { isIdentity as isIdentityUv, tangentFrame } from '../core/math/uv-affine.ts';
import { createBufferWithData, createTexture, mipCount, type GpuMemory } from '../gpu/resources.ts';
import { generateMips, type MipGenerator } from '../gpu/mipmaps.ts';
import { DIELECTRIC_F0 } from './brdf.ts';
import type { MaterialDesc, MaterialSampler, MaterialSpecular, MeshDesc, TextureDesc, TexturePixels } from './content-types.ts';
import { fitSize, isPixels, texelBytes, texelSize, textureSourceKind } from './texture-sources.ts';
import {
  MATERIAL_FLOATS, MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET,
  MB_NORMAL_FRAME, MB_NORMAL_HANDED, MS_FACTOR, MS_UV_LINEAR, MS_UV_OFFSET, M_BASE_COLOR, M_EMISSIVE, M_PBR, REGION_PLACEMENT_A,
  REGION_PLACEMENT_B, REGION_SPECULAR, materialRegions,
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
 * KHR_materials_specular states (MaterialDesc.specular), a field of the feature word (FEATURE_SPECULAR, above the
 * vertex colours): 0 without the extension; FACTORS when it has no texture; otherwise which specular textures are
 * sampled. One image that holds both (its RGB the colour, its A the weight) is one texture bound to both slots and
 * sampled twice, at the same texel: one state fewer (30 720 variant numbers instead of 36 864) for a second sample
 * that hits the texel the first one fetched. Every state but 0 draws with the specular forward module and the
 * specular group-1 layout.
 */
export const SPECULAR_FACTORS = 1;
export const SPECULAR_WEIGHT_MAP = 2;
export const SPECULAR_COLOR_MAP = 3;
export const SPECULAR_BOTH_MAPS = 4;
/** Values the specular state can take. */
export const SPECULAR_STATES = 5;

/** The specular state of a material (SPECULAR_*); 0 without the extension, and on an unlit material, which it excludes. */
export function materialSpecular(m: MaterialDesc): number {
  const s = m.specular;
  if (s === undefined || s === null || m.unlit === true) return 0;
  const has = (t: number | undefined | null): boolean => t !== undefined && t !== null;
  const weight = has(s.texture), color = has(s.colorTexture);
  return weight ? (color ? SPECULAR_BOTH_MAPS : SPECULAR_WEIGHT_MAP) : color ? SPECULAR_COLOR_MAP : SPECULAR_FACTORS;
}

/*
 * The feature word (ARCHITECTURE §20, Material features): one 32-bit word per material on a geometry, the OR of the
 * material's half (materialFeatures) and the geometry's (geometryFeatures). It selects the forward pipeline's
 * module, layouts and override constants; forward-pipelines.ts gives every word an index for the engine's life,
 * and the variant number is index × 12 + base variant.
 *   bits 0–7    the texture set (TEX_*, UVX_*, UNLIT; materialTextures)          material
 *   bit 8       vertex colours in uv.zw (MeshDesc.vertexColors)                  geometry
 *   bits 9–11   the specular state (SPECULAR_*, 0–4; materialSpecular)          material
 *   bits 12–16  the engine's glass; 17–23 the second UV set; 24 an animated base-colour placement: reserved, not built
 *   bit 25      morph targets (MeshDesc.morph)                                    geometry
 *   bit 26      fog (SceneOptions.fog, unless MaterialDesc.fog is false)          scene and material
 *   bit 27      additive blending (MaterialDesc.alphaMode 'additive')            material
 *   bits 28–29  reserved for morph targets
 *   bit 30      per-axis instance scale: the stretch twin rows (FEATURE_STRETCH)  geometry
 *   bit 31      a mirrored stretch, front faces clockwise (FEATURE_MIRROR)        geometry
 * Bits 0–11 are the fields the variant number was the product of before the word, so a word with nothing above
 * them is its own index and its variant keeps the number it had. Bit 31 makes the word negative as a JavaScript
 * int32; the table (forward-pipelines.ts) stores words as int32 and only masks them, never compares them.
 */
/** The texture set's bits. */
export const FEATURE_TEXTURES = 0xff;
/** The geometry has vertex colours. */
export const FEATURE_COLORS = 1 << 8;
/** The specular state's field: (word & FEATURE_SPECULAR) >> FEATURE_SPECULAR_SHIFT. */
export const FEATURE_SPECULAR_SHIFT = 9;
export const FEATURE_SPECULAR = 7 << FEATURE_SPECULAR_SHIFT;
/** Bits 0–11: the fields of the variant number before the word. */
export const FEATURE_LOW = 0xfff;
/**
 * The engine's glass (ARCHITECTURE §20): its opaque and mask items take sort class 3 with code 15 (sort.ts itemKey) and
 * cast no shadow, and statics of it are spawned into the dynamic set (static-world.ts). No material sets it yet (G3).
 */
export const FEATURE_GLASS = 1 << 12;
/** The geometry has morph targets. */
export const FEATURE_MORPH = 1 << 25;
/**
 * The material is drawn with fog: the scene was built with fog (SceneOptions.fog) and the material does not opt out
 * (MaterialDesc.fog false). Decided at scene build and kept in the material's half of the word, so a scene without
 * fog has no word with this bit and draws exactly what it drew before fog existed (ARCHITECTURE §17).
 */
export const FEATURE_FOG = 1 << 26;
/**
 * The material adds its light (MaterialDesc.alphaMode 'additive'): a blended material (ALPHA_BLEND) whose fragment
 * returns colour × alpha with alpha 0, so the engine's one blend state (one, one-minus-src-alpha) adds it to what lies
 * behind and hides nothing (ARCHITECTURE §7). Its variants draw with the fs_additive entry point of the additive
 * module (shaders/forward.wgsl.ts); a material without it keeps its word and its pipeline.
 */
export const FEATURE_ADDITIVE = 1 << 27;
/**
 * A stretch twin row (ARCHITECTURE §5, Instance data): the geometry is drawn by instances with a per-axis scale, whose
 * ratios the vertex stage reads from the region behind the transform slots (the stretch entry points).
 */
export const FEATURE_STRETCH = 1 << 30;
/**
 * A mirror twin row: the per-axis scale has an odd number of negative components, so the pipeline's front faces are
 * clockwise. Always with FEATURE_STRETCH; the module and entry points are the stretch ones.
 */
export const FEATURE_MIRROR = 1 << 31;

/**
 * The material's half of its feature words: its texture set, its specular state, the additive bit for an additive
 * material and, in a scene built with fog (`fog`), the fog bit unless the material opts out.
 */
export function materialFeatures(m: MaterialDesc, fog = false): number {
  return materialTextures(m) | (materialSpecular(m) << FEATURE_SPECULAR_SHIFT) | (fog && m.fog !== false ? FEATURE_FOG : 0)
    | (m.alphaMode === 'additive' ? FEATURE_ADDITIVE : 0);
}

/** The geometry's half of the feature words of the materials drawn on a mesh: vertex colours and morph targets. */
export function geometryFeatures(mesh: Pick<MeshDesc, 'vertexColors' | 'morph'>): number {
  return (mesh.vertexColors === true ? FEATURE_COLORS : 0) | (mesh.morph ? FEATURE_MORPH : 0);
}

/** The specular state (SPECULAR_*) in a feature word. */
export function featureSpecular(word: number): number {
  return (word & FEATURE_SPECULAR) >> FEATURE_SPECULAR_SHIFT;
}

/**
 * Group-1 features: the texture-bearing features of a material, each with its textures at fixed binding numbers of
 * group 1 after the engine's six (bindings.ts), so one layout per combination present. Only specular is built: its
 * textures are bindings 6 and 7; the engine's glass will take 8 and 9.
 */
export const GROUP_SPECULAR = 1;

/** The group-1 features (GROUP_*) of a feature word: which textures beyond the engine's six its layout has. */
export function groupFeatures(word: number): number {
  return (word & FEATURE_SPECULAR) !== 0 ? GROUP_SPECULAR : 0;
}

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

/** ALPHA_* class of a material. An additive material is blended: its feature word (FEATURE_ADDITIVE) says how. */
export function alphaClass(m: MaterialDesc): number {
  return m.alphaMode === 'blend' || m.alphaMode === 'additive' ? ALPHA_BLEND : m.alphaMode === 'mask' ? ALPHA_MASK : ALPHA_OPAQUE;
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
    case 'specular':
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
 * conversion so normal and ORM values arrive untouched. Every description is
 * checked (texture-sources.ts, formatFor) before anything is decoded or
 * created, so a bad one fails at once, naming its texture.
 *
 * Pixels in memory (ImageData, TexturePixels) are written byte for byte with
 * writeTexture, R and G only for a normal map; larger than `maxSize`, they
 * become the bitmap createImageBitmap makes of them with the decode options
 * below and are shrunk as every bitmap is, so a picture uploads the same
 * texels whatever form it came in. A canvas is read through createImageBitmap with
 * the decode options below, exactly as a caller converting it would: a 2D
 * canvas stores premultiplied pixels, and that read un-premultiplies them.
 */
export async function uploadTextures(
  device: GPUDevice, mem: GpuMemory, mips: MipGenerator, descs: readonly TextureDesc[], maxSize: number,
): Promise<GPUTexture[]> {
  const kinds = descs.map(textureSourceKind);
  const formats = descs.map(formatFor);
  const decode: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
  const sources = await Promise.all(descs.map(async (t, i): Promise<ImageBitmap | TexturePixels> => {
    const kind = kinds[i];
    let bmp: ImageBitmap;
    if (kind === 'pixels') {
      const p = t.image as TexturePixels;
      if (fitSize(p.width, p.height, maxSize) === null) return p;
      // Too large for the tier: made the bitmap a caller would have made, and shrunk below as every bitmap is.
      const data = p.data instanceof Uint8ClampedArray ? p.data : new Uint8ClampedArray(p.data.buffer, p.data.byteOffset, p.data.byteLength);
      bmp = await createImageBitmap(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, p.width, p.height), decode);
    } else if (kind === 'bitmap') bmp = t.image as ImageBitmap;
    else {
      const source = kind === 'canvas' ? t.image as HTMLCanvasElement | OffscreenCanvas : new Blob([t.bytes as Uint8Array<ArrayBuffer>], { type: t.mime });
      try {
        bmp = await createImageBitmap(source, decode);
      } catch (e) {
        return fail(`texture ${t.name}: the browser could not read its ${kind === 'canvas' ? 'canvas' : `${t.mime} bytes`} (${(e as Error).message})`);
      }
    }
    const fit = fitSize(bmp.width, bmp.height, maxSize);
    if (fit !== null) {
      const source = bmp;
      bmp = await createImageBitmap(bmp, { ...decode, resizeWidth: fit[0], resizeHeight: fit[1], resizeQuality: 'high' });
      if (source !== t.image) source.close();
    }
    return bmp;
  }));
  const encoder = device.createCommandEncoder({ label: 'texture mips' });
  const textures = descs.map((t, i) => {
    const source = sources[i], format = formats[i];
    const { width, height } = source;
    const levels = t.mipmaps === false ? 1 : mipCount(width, height);
    const texture = createTexture(device, mem, {
      label: t.name, size: [width, height], format, mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    if (isPixels(source)) {
      device.queue.writeTexture({ texture }, texelBytes(source, format) as Uint8Array<ArrayBuffer>, { bytesPerRow: width * texelSize(format) }, [width, height]);
    } else {
      device.queue.copyExternalImageToTexture({ source }, { texture, premultipliedAlpha: false }, [width, height]);
    }
    if (levels > 1) generateMips(mips, texture, encoder);
    return texture;
  });
  device.queue.submit([encoder.finish()]);
  // Bitmaps decoded, read from a canvas or resized here are this upload's: their pixels go now, not whenever the JS heap is collected.
  for (let i = 0; i < descs.length; i++) {
    const source = sources[i];
    if (source !== descs[i].image && !isPixels(source)) source.close();
  }
  return textures;
}

export interface MaterialSet {
  /** Parameter blocks: N per region (material-layout.ts), region 0 the materials' parameters (group 1, binding 0). */
  readonly params: GPUBuffer;
  /** N, the number of materials: the stride of the parameter regions, which the frame uniform's counts.w carries. */
  readonly count: number;
  readonly bindGroups: GPUBindGroup[];
  /**
   * What the shadow pass binds as group 1 for each of bindGroups: the same group, except for the groups of
   * KHR_materials_specular materials, whose layout has the specular textures; for them a group of the plain
   * layout on the same parameters, sampler and textures. The same array as bindGroups when there are none.
   */
  readonly shadowBindGroups: GPUBindGroup[];
  /**
   * Per material: the material's half of its feature words (materialFeatures): its texture set (TEX_* bits of the
   * slots that hold a texture, UVX_* bits of those placed on their own, UNLIT), its specular state, FEATURE_ADDITIVE for
   * an additive material and, in a scene with fog, FEATURE_FOG. The bits above TEX_ALL, the specular state and the fog
   * and additive bits are part of the bind group's key.
   */
  readonly featuresOf: Uint32Array;
  /** Per material: index into bindGroups. */
  readonly bindGroupOf: Uint16Array;
  /** Per material: ALPHA_* class. */
  readonly alphaOf: Uint8Array;
  /** Per material: 1 when double-sided (no culling). */
  readonly doubleSidedOf: Uint8Array;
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
   * Parameter blocks in regions of N, one block per material each (material-layout.ts): region 0 the parameters,
   * 1 and 2 the placements when `placed`, 3 the specular blocks when `specular`; as many regions as the highest
   * one used, those no material uses left zero.
   */
  readonly data: Float32Array;
  /** A material places a texture on its own, so the placement regions are filled. */
  readonly placed: boolean;
  /** A material has KHR_materials_specular, so the specular region is filled. */
  readonly specular: boolean;
  readonly featuresOf: Uint32Array;
  readonly alphaOf: Uint8Array;
  readonly doubleSidedOf: Uint8Array;
  readonly uvFold: Uint8Array;
  readonly uv: Float32Array;
  readonly uvBakeOf: Uint16Array;
  readonly names: readonly string[];
}

function validateMaterial(m: MaterialDesc, i: number, textureCount: number): void {
  const where = `material ${i} (${m.name})`;
  if (!m.baseColorFactor || m.baseColorFactor.length < 4) fail(`${where}: baseColorFactor needs 4 numbers`);
  if (!m.emissiveFactor || m.emissiveFactor.length < 3) fail(`${where}: emissiveFactor needs 3 numbers`);
  if (m.alphaMode !== 'opaque' && m.alphaMode !== 'mask' && m.alphaMode !== 'blend' && m.alphaMode !== 'additive') {
    fail(`${where}: bad alphaMode ${String(m.alphaMode)} (opaque, mask, blend or additive)`);
  }
  if (m.unlit !== undefined && typeof m.unlit !== 'boolean') fail(`${where}: unlit must be a boolean`);
  if (m.fog !== undefined && typeof m.fog !== 'boolean') fail(`${where}: fog must be a boolean`);
  for (const key of ['baseColorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture'] as const) {
    const t = m[key];
    if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: ${key} ${t} out of range`);
  }
  const numbers = (a: ArrayLike<number> | undefined, n: number, key: string): void => {
    if (a === undefined) return;
    if (a.length < n) fail(`${where}: ${key} needs ${n} numbers`);
    for (let k = 0; k < n; k++) if (!Number.isFinite(a[k])) fail(`${where}: ${key} has a non-finite number`);
  };
  for (const [key, n] of [['uvScaleOffset', 4], ['normalUv', 6], ['ormUv', 6], ['emissiveUv', 6], ['uvBaked', 5]] as const) numbers(m[key], n, key);
  const s = m.specular;
  if (s !== undefined) {
    if (typeof s !== 'object' || s === null) fail(`${where}: specular must be an object`);
    if (s.factor !== undefined && !Number.isFinite(s.factor)) fail(`${where}: specular.factor must be a finite number`);
    numbers(s.colorFactor, 3, 'specular.colorFactor');
    numbers(s.uv, 6, 'specular.uv');
    for (const key of ['texture', 'colorTexture'] as const) {
      const t = s[key];
      if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: specular.${key} ${t} out of range`);
    }
  }
  materialSamplerState(m, where);
}

const IDENTITY_UV = [1, 0, 0, 1, 0, 0];

/**
 * Validates the materials and builds their parameter data and tables (pure; createMaterialSet uploads them). `fog`:
 * the scene was built with fog, so the materials that do not opt out carry FEATURE_FOG.
 */
export function buildMaterialTables(descs: readonly MaterialDesc[], textureCount: number, fog = false): MaterialTables {
  const n = descs.length;
  if (n === 0) fail('scene has no materials');
  if (n > 65535) fail('too many materials');
  const featuresOf = new Uint32Array(n);
  let placed = false, specular = false;
  for (let i = 0; i < n; i++) {
    validateMaterial(descs[i], i, textureCount);
    featuresOf[i] = materialFeatures(descs[i], fog);
    if (featuresOf[i] & UVX_ALL) placed = true;
    if (featuresOf[i] & FEATURE_SPECULAR) specular = true;
  }
  // Regions of N blocks up to the highest one a material uses; one, as it always was, when none needs more.
  const data = new Float32Array(MATERIAL_FLOATS * materialRegions(placed, specular) * n);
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
    if (specular) {
      // Every material has the block, so a specular pipeline reads defined numbers whatever material it is given;
      // one without the extension holds the extension's defaults, which draw as the plain dielectric.
      const sb = (REGION_SPECULAR * n + i) * MATERIAL_FLOATS, sp = featuresOf[i] & FEATURE_SPECULAR ? m.specular as MaterialSpecular : {};
      const color = sp.colorFactor ?? [1, 1, 1];
      for (let k = 0; k < 3; k++) data[sb + MS_FACTOR + k] = DIELECTRIC_F0 * color[k];
      data[sb + MS_FACTOR + 3] = sp.factor ?? 1;
      place(sb + MS_UV_LINEAR, sb + MS_UV_OFFSET, sp.uv ?? IDENTITY_UV);
    }
    if (placed) {
      // A slot without a placement of its own keeps the identity, whatever the pipeline reads.
      const a = (REGION_PLACEMENT_A * n + i) * MATERIAL_FLOATS, b = (REGION_PLACEMENT_B * n + i) * MATERIAL_FLOATS, set = featuresOf[i];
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
  return { data, placed, specular, featuresOf, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf, names: descs.map(m => m.name) };
}

/**
 * A material may be drawn on geometry packed for another one (a spawn or static `materials` override)
 * only when its textures expect the UVs that geometry has: the packer wrote a transform that rotates or
 * mirrors, or TEXCOORD_1, into the UVs of the parts of the material that asked for it. Untextured
 * materials fit anywhere. Fails at load, naming both.
 */
export function checkMaterialOverride(
  t: Pick<MaterialTables, 'uvBakeOf' | 'featuresOf' | 'names'>, own: number, material: number, where: string,
): void {
  if (overrideFits(t, own, material)) return;
  fail(
    `${where}: material ${material} (${t.names[material]}) cannot replace material ${own} (${t.names[own]}): `
    + `${t.uvBakeOf[material] ? 'its texture transform was written into the UVs of its own geometry when packing' : 'the geometry was packed with the texture transform of its own material in its UVs'}, `
    + 'so its textures would be misplaced here',
  );
}

/** checkMaterialOverride's rule without its message, for a caller that may not allocate one (Scene.setMaterial). */
export function overrideFits(t: Pick<MaterialTables, 'uvBakeOf' | 'featuresOf'>, own: number, material: number): boolean {
  const textured = (t.featuresOf[material] & TEX_ALL) !== 0 || featureSpecular(t.featuresOf[material]) > SPECULAR_FACTORS;
  return material === own || !textured || t.uvBakeOf[material] === t.uvBakeOf[own];
}

/**
 * Uploads the parameter blocks and creates the group-1 bind groups. `featureLayout` gives the group-1 layout of a
 * set of group features (GROUP_*; forward-pipelines.ts materialLayoutFor), the plain one being `layout`; it is asked
 * only for the sets the scene's materials have, so other scenes never create those layouts. `fog`: the scene was built
 * with fog (buildMaterialTables).
 */
export function createMaterialSet(
  device: GPUDevice, mem: GpuMemory, layout: GPUBindGroupLayout, defaults: MaterialDefaults,
  descs: readonly MaterialDesc[], textureDescs: readonly TextureDesc[], textures: readonly GPUTexture[],
  featureLayout?: (groupFeatures: number) => GPUBindGroupLayout, fog = false,
): MaterialSet {
  const tables = buildMaterialTables(descs, textures.length, fog);
  const { data, featuresOf, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf, names } = tables;
  const n = descs.length;
  const bindGroupOf = new Uint16Array(n);
  const keys = new Map<string, number>();
  const bindGroups: GPUBindGroup[] = [];
  // Plain-layout groups by their key, for the shadow pass of specular materials (MaterialSet.shadowBindGroups).
  const plain = new Map<string, GPUBindGroup>();
  const shadowBindGroups: GPUBindGroup[] = tables.specular ? [] : bindGroups;
  const params = createBufferWithData(device, mem, 'material params', data, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  // A texture fits a slot when its GPU format does: base colour, emissive and specular share
  // rgba8unorm-srgb (one image may feed all), normal and ORM have their own formats.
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
    const key = `${m.baseColorTexture ?? -1}|${m.normalTexture ?? -1}|${m.ormTexture ?? -1}|${m.emissiveTexture ?? -1}|${samplerKey(sampler)}|${(featuresOf[i] & FEATURE_TEXTURES) >> UVX_SHIFT}`;
    // So is the specular state, which also decides the pipeline, and with it the specular textures: the key holds
    // the material's half of the feature word, the texture bits through the textures themselves.
    const spec = featureSpecular(featuresOf[i]), sp = m.specular as MaterialSpecular;
    // And the fog bit, which picks the fog module: in a scene with fog, a material that opts out on the same textures
    // as one that does not draws with its own group and pipeline. Only a word with the bit adds to the key, so a scene
    // without fog keys its groups as before. The shadow pass ignores fog: the plain group is shared through `key`.
    const fogKey = featuresOf[i] & FEATURE_FOG ? '|fog' : '';
    // The additive bit likewise (it picks the additive module and entry point): an additive and a blended material on
    // the same textures draw with groups of their own, and content without additive materials keys its groups as before.
    const addKey = featuresOf[i] & FEATURE_ADDITIVE ? '|add' : '';
    const fullKey = (spec === 0 ? key : `${key}|s${spec}|${sp.texture ?? -1}|${sp.colorTexture ?? -1}`) + fogKey + addKey;
    let g = keys.get(fullKey);
    if (g === undefined) {
      g = bindGroups.length;
      keys.set(fullKey, g);
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: params } },
        { binding: 1, resource: materialSampler(device, defaults, sampler) },
        { binding: 2, resource: pick(m.baseColorTexture, 'baseColor', defaults.white).createView() },
        { binding: 3, resource: pick(m.normalTexture, 'normal', defaults.flatNormal).createView() },
        { binding: 4, resource: pick(m.ormTexture, 'orm', defaults.whiteLinear).createView() },
        { binding: 5, resource: pick(m.emissiveTexture, 'emissive', defaults.white).createView() },
      ];
      let plainGroup = plain.get(key);
      if (spec === 0 || plainGroup === undefined) {
        plainGroup = device.createBindGroup({ label: `material set ${g}${spec === 0 ? '' : '.shadow'}`, layout, entries });
        plain.set(key, plainGroup);
      }
      if (spec === 0) {
        bindGroups.push(plainGroup);
      } else {
        if (!featureLayout) fail(`material ${i} (${m.name}): KHR_materials_specular needs the specular material layout`);
        bindGroups.push(device.createBindGroup({
          label: `material set ${g}`,
          layout: featureLayout(groupFeatures(featuresOf[i])),
          entries: [
            ...entries,
            { binding: 6, resource: pick(sp.texture, 'specular', defaults.white).createView() },
            { binding: 7, resource: pick(sp.colorTexture, 'specular', defaults.white).createView() },
          ],
        }));
      }
      if (shadowBindGroups !== bindGroups) shadowBindGroups.push(plainGroup);
    }
    bindGroupOf[i] = g;
  }
  device.queue.writeBuffer(params, 0, data);
  return {
    params, count: n, bindGroups, shadowBindGroups, featuresOf, bindGroupOf, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf, names,
  };
}
