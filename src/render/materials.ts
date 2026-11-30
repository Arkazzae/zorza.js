// Material system: uploads TextureDescs, writes one parameter block per
// material into a storage array, and creates one group-1 bind group per
// distinct texture set. A material resolves to (bind group, parameter slot,
// pipeline variant); instances carry the slot, draws carry the bind group.

import { fail } from '../core/assert.ts';
import { createBufferWithData, createTexture, mipCount, type GpuMemory } from '../gpu/resources.ts';
import { generateMips, type MipGenerator } from '../gpu/mipmaps.ts';
import type { MaterialDesc, TextureDesc } from './content-types.ts';
import { MATERIAL_FLOATS, M_BASE_COLOR, M_EMISSIVE, M_PBR } from './material-layout.ts';


export const ALPHA_OPAQUE = 0;
export const ALPHA_MASK = 1;
export const ALPHA_BLEND = 2;

/** Texture set bits: which material slots hold a texture (forward pipelines specialise on them). */
export const TEX_BASE = 1;
export const TEX_NORMAL = 2;
export const TEX_ORM = 4;
export const TEX_EMISSIVE = 8;
export const TEX_ALL = 15;

/** The texture set of a material: TEX_* bits of the slots that hold a texture. */
export function materialTextures(m: MaterialDesc): number {
  const has = (t: number | undefined | null): boolean => t !== undefined && t !== null;
  return (has(m.baseColorTexture) ? TEX_BASE : 0) | (has(m.normalTexture) ? TEX_NORMAL : 0)
    | (has(m.ormTexture) ? TEX_ORM : 0) | (has(m.emissiveTexture) ? TEX_EMISSIVE : 0);
}

/** ALPHA_* class of a material. */
export function alphaClass(m: MaterialDesc): number {
  return m.alphaMode === 'blend' ? ALPHA_BLEND : m.alphaMode === 'mask' ? ALPHA_MASK : ALPHA_OPAQUE;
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
}

export function createMaterialDefaults(device: GPUDevice, mem: GpuMemory, anisotropy: number): MaterialDefaults {
  const solid = (label: string, format: GPUTextureFormat, bytes: number[]): GPUTexture => {
    const texture = createTexture(device, mem, { label, size: [1, 1], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture }, new Uint8Array(bytes), { bytesPerRow: 256 }, [1, 1]);
    return texture;
  };
  const sampler = (mode: GPUAddressMode): GPUSampler => device.createSampler({
    label: `material.${mode}`,
    addressModeU: mode, addressModeV: mode,
    magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
    maxAnisotropy: Math.max(1, Math.min(16, anisotropy | 0)),
  });
  return {
    white: solid('default.white', 'rgba8unorm-srgb', [255, 255, 255, 255]),
    flatNormal: solid('default.normal', 'rg8unorm', [128, 128]),
    whiteLinear: solid('default.orm', 'rgba8unorm', [255, 255, 255, 255]),
    repeatSampler: sampler('repeat'),
    clampSampler: sampler('clamp-to-edge'),
  };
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
  /** Per material: its texture set (forward-pipelines.ts TEX_* bits, the slots that hold a texture). */
  readonly texturesOf: Uint8Array;
}

function validateMaterial(m: MaterialDesc, i: number, textureCount: number): void {
  const where = `material ${i} (${m.name})`;
  if (!m.baseColorFactor || m.baseColorFactor.length < 4) fail(`${where}: baseColorFactor needs 4 numbers`);
  if (!m.emissiveFactor || m.emissiveFactor.length < 3) fail(`${where}: emissiveFactor needs 3 numbers`);
  if (m.alphaMode !== 'opaque' && m.alphaMode !== 'mask' && m.alphaMode !== 'blend') fail(`${where}: bad alphaMode ${m.alphaMode}`);
  for (const key of ['baseColorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture'] as const) {
    const t = m[key];
    if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: ${key} ${t} out of range`);
  }
}

export function createMaterialSet(
  device: GPUDevice, mem: GpuMemory, layout: GPUBindGroupLayout, defaults: MaterialDefaults,
  descs: readonly MaterialDesc[], textureDescs: readonly TextureDesc[], textures: readonly GPUTexture[],
): MaterialSet {
  const n = descs.length;
  if (n === 0) fail('scene has no materials');
  if (n > 65535) fail('too many materials');
  const data = new Float32Array(MATERIAL_FLOATS * n);
  const bindGroupOf = new Uint16Array(n);
  const alphaOf = new Uint8Array(n);
  const doubleSidedOf = new Uint8Array(n);
  const texturesOf = new Uint8Array(n);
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
    validateMaterial(m, i, textures.length);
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
    texturesOf[i] = materialTextures(m);
    const wrap = m.wrap ?? 'repeat';
    const key = `${m.baseColorTexture ?? -1}|${m.normalTexture ?? -1}|${m.ormTexture ?? -1}|${m.emissiveTexture ?? -1}|${wrap}`;
    let g = keys.get(key);
    if (g === undefined) {
      g = bindGroups.length;
      keys.set(key, g);
      bindGroups.push(device.createBindGroup({
        label: `material set ${g}`,
        layout,
        entries: [
          { binding: 0, resource: { buffer: params } },
          { binding: 1, resource: wrap === 'clamp' ? defaults.clampSampler : defaults.repeatSampler },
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
  return { params, bindGroups, bindGroupOf, alphaOf, doubleSidedOf, texturesOf };
}
