// Materials and textures. PNG, JPEG, WebP and AVIF images are never decoded: their
// encoded bytes are stored as they are, de-duplicated by content hash, and
// tagged with the usages (and so colour spaces) the materials give them. Width
// and height come from the image header only. A KTX2 image of Basis Universal
// data (KHR_texture_basisu) is decoded (basis.ts) and stored as a PNG of its
// pixels, which then goes the way of any PNG.

import { avifSize, isAvif } from './avif.ts';
import type {
  AddressMode,
  ColorChannel,
  TextureColorSpace,
  TextureMimeType,
  TextureUsage,
  TocChannelRef,
  TocMaterial,
  TocSampler,
  TocSpecular,
  TocClearcoat,
  TocSheen,
  TocDiffuseRoughness,
  TocIridescence,
  TocAnisotropy, TocBump,
  TocGlass,
  TocTexture,
  TocTextureVariant,
  TocTextureRef,
  TocTextureTransform,
  Vec3,
  Vec4,
} from '../asset/pack-format.ts';
import { bakeFor, hasNormalMap, placeMaterialUv, slotRefs, slotRegistry, type UvSlot } from '../asset/texture-transform.ts';
import { placeMaterialSampler } from '../asset/texture-sampler.ts';
import { addLobeSlots } from '../asset/pack-toc-lobes.ts';
import type { UvPlacement } from '../asset/texture-transform.ts';
import { decodeBasisImage } from './basis.ts';
import { isKtx2 } from './basis-ktx2.ts';
import type { ResolvedCodecs } from './codecs.ts';
import { mergeOrm } from './orm.ts';
import { GlbError, bufferViewBytes, chargeBytes, chargeSteps } from './glb.ts';
import type { Glb } from './glb.ts';
import { encodeRgbaPng } from './png-write.ts';
import { sha256Hex } from './sha256.ts';

addLobeSlots(slotRegistry);

export interface ImageRecord {
  name: string;
  hash: string;
  bytes: Uint8Array;
  mimeType: TextureMimeType;
  width: number;
  height: number;
  usages: TextureUsage[];
  /** The KTX2 file (KHR_texture_basisu) the image was decoded from; `bytes` are a PNG of its level 0. */
  ktx2?: Uint8Array;
}

/**
 * The decoded pixels (RGBA8 bytes) one GLB's KTX2 images may take together: 1 GiB, four images of 8192 × 8192 or
 * sixteen of 4096 × 4096. A few kilobytes of KTX2 can hold the largest image the packer decodes (basis-ktx2.ts
 * MAX_BASIS_TEXELS), so the cap on one image is not enough on its own.
 */
export const DECODED_IMAGE_BUDGET = 1024 * 1024 * 1024;

/** Pack-wide image table, shared by every input so identical images are stored once. */
export class ImageTable {
  images: ImageRecord[] = [];
  byHash = new Map<string, number>();
  /** The pack index of each pair of images merged into one ORM image (orm.ts), by file and image indices. */
  merged = new Map<string, number>();
  /** The codecs a KTX2 image's levels are decompressed and its PNG compressed with. */
  readonly codecs: ResolvedCodecs;
  /** A hard limit on the decoded pixels, in addition to the GLB work budget. */
  private readonly decodedBudget: number;
  private readonly decoded = new Map<string, number>();

  constructor(codecs: ResolvedCodecs, decodedBudget = DECODED_IMAGE_BUDGET) {
    this.codecs = codecs;
    this.decodedBudget = decodedBudget;
  }

  /** Refuse more than the hard limit on decoded pixels in one file. */
  chargeDecoded(file: string, bytes: number, what: string): void {
    const total = (this.decoded.get(file) ?? 0) + bytes;
    if (total > this.decodedBudget) {
      throw new GlbError(`${what}: its ${bytes} bytes of decoded pixels take ${file} to ${total}, more than the ${this.decodedBudget} one file may decode`);
    }
    this.decoded.set(file, total);
  }

  add(bytes: Uint8Array, name: string, declaredMime: unknown, where: string, warn: (m: string) => void, glb?: Glb): number {
    const hash = sha256Hex(bytes).slice(0, 16);
    const existing = this.byHash.get(hash);
    if (existing !== undefined) return existing;
    if (isKtx2(bytes)) {
      // Decoded once per file content, charged to the GLB first; the PNG is de-duplicated like any image, the KTX2's
      // hash maps to it too.
      const what = `${where}: image '${name}'`;
      const image = decodeBasisImage(bytes, what, this.codecs, (n) => {
        if (glb) {
          // RGBA8 pixels, a possible flipped copy, PNG scanlines and the compressed result.
          chargeBytes(glb, n * 4, `decoding Basis image '${name}'`);
          chargeSteps(glb, n / 4, `decoding Basis image '${name}'`);
        }
        this.chargeDecoded(where, n, what);
      });
      const index = this.add(encodeRgbaPng(image.width, image.height, image.rgba, this.codecs.deflateRaw), name, 'image/png', where, warn);
      this.images[index].ktx2 ??= bytes;
      this.byHash.set(hash, index);
      return index;
    }
    const sniffed = sniffImage(bytes);
    if (!sniffed) {
      throw new GlbError(`${where}: image '${name}' is not PNG, JPEG, WebP, AVIF or KTX2 (the packer stores encoded images only)`);
    }
    if (sniffed.mimeType === 'image/avif' && !(sniffed.width > 0 && sniffed.height > 0)) {
      throw new GlbError(`${where}: image '${name}' is an AVIF file that states no image size; it is truncated or damaged`);
    }
    if (declaredMime !== undefined && declaredMime !== sniffed.mimeType) {
      warn(`${where}: image '${name}' is declared ${String(declaredMime)} but its bytes are ${sniffed.mimeType}`);
    }
    const index = this.images.length;
    this.images.push({ name, hash, bytes, mimeType: sniffed.mimeType, width: sniffed.width, height: sniffed.height, usages: [] });
    this.byHash.set(hash, index);
    return index;
  }

  use(index: number, usage: TextureUsage): void {
    const u = this.images[index].usages;
    if (!u.includes(usage)) u.push(usage);
  }
}

export function colorSpaceOf(usages: readonly TextureUsage[]): TextureColorSpace {
  // The specular weight is read from A, which an sRGB texture leaves linear: the reader draws both specular slots from the sRGB texture.
  const srgb = usages.some((u) => u === 'baseColor' || u === 'emissive' || u === 'specular' || u === 'specularColor' || u === 'sheenColor' || u === 'impostorColor');
  const linear = usages.some((u) => u === 'normal' || u === 'occlusion' || u === 'metallicRoughness' || u === 'transmission' || u === 'thickness'
    || u === 'clearcoat' || u === 'clearcoatRoughness' || u === 'clearcoatNormal' || u === 'sheenRoughness' || u === 'diffuseRoughness' || u === 'iridescence' || u === 'iridescenceThickness' || u === 'anisotropy' || u === 'impostorNormal' || u === 'bump');
  return srgb && linear ? 'both' : srgb ? 'srgb' : 'linear';
}

/** The TOC entry of an image: `section` −1 when the pack leaves the image out; `variants` only when there are some. */
export function textureEntry(img: ImageRecord, section: number, variants: TocTextureVariant[] = []): TocTexture {
  return {
    name: img.name,
    mimeType: img.mimeType,
    section,
    width: img.width,
    height: img.height,
    colorSpace: colorSpaceOf(img.usages),
    usages: [...img.usages],
    hash: img.hash,
    ...(variants.length > 0 ? { variants } : {}),
  };
}

// ---------------------------------------------------------------------------
// Image header sniffing (no pixel decoding)

function be16(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
function be32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function le16(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}
function le24(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
}
function ascii(b: Uint8Array, o: number, n: number): string {
  let s = '';
  for (let i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]);
  return s;
}

export function sniffImage(b: Uint8Array): { mimeType: TextureMimeType; width: number; height: number } | null {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG' && ascii(b, 12, 4) === 'IHDR') {
    return { mimeType: 'image/png', width: be32(b, 16), height: be32(b, 20) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    let pos = 2;
    while (pos + 9 <= b.length) {
      if (b[pos] !== 0xff) return { mimeType: 'image/jpeg', width: 0, height: 0 };
      const marker = b[pos + 1];
      if (marker === 0xff) {
        pos++;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        pos += 2;
        continue;
      }
      const len = be16(b, pos + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mimeType: 'image/jpeg', width: be16(b, pos + 7), height: be16(b, pos + 5) };
      }
      if (len < 2) break;
      pos += 2 + len;
    }
    return { mimeType: 'image/jpeg', width: 0, height: 0 };
  }
  if (b.length >= 30 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') {
    const chunk = ascii(b, 12, 4);
    if (chunk === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      return { mimeType: 'image/webp', width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
    }
    if (chunk === 'VP8L' && b[20] === 0x2f) {
      const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
      return { mimeType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') {
      return { mimeType: 'image/webp', width: le24(b, 24) + 1, height: le24(b, 27) + 1 };
    }
    return { mimeType: 'image/webp', width: 0, height: 0 };
  }
  if (isAvif(b)) return { mimeType: 'image/avif', ...avifSize(b) };
  return null;
}

// ---------------------------------------------------------------------------
// glTF materials

const WRAP: Record<number, AddressMode> = { 33071: 'clamp-to-edge', 33648: 'mirror-repeat', 10497: 'repeat' };

/**
 * The sampler of a glTF texture as the TOC keeps it, per texture reference. A value glTF does not define
 * is read as the default of its field (repeat, linear, linear between mip levels), with a warning.
 */
function samplerOf(glb: Glb, index: unknown, where: string, warn: (m: string) => void): TocSampler {
  const s: TocSampler = {
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    mipmaps: true,
  };
  if (index === undefined) return s;
  const samplers: any[] = glb.json.samplers ?? [];
  if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= samplers.length) {
    throw new GlbError(`${glb.file}: ${where} refers to missing sampler ${String(index)}`);
  }
  const d = samplers[index as number];
  if (typeof d !== 'object' || d === null) throw new GlbError(`${glb.file}: ${where}: samplers[${String(index)}] is not an object`);
  const unknown = (key: string, fallback: string): void => {
    warn(`${glb.file}: samplers[${String(index)}] has ${key} ${JSON.stringify(d[key])}, which glTF does not define; read as ${fallback}`);
  };
  for (const [key, axis] of [['wrapS', 'addressModeU'], ['wrapT', 'addressModeV']] as const) {
    if (d[key] === undefined) continue;
    // Own keys only: a wrap mode named after an inherited property ('constructor') is one glTF does not define.
    const mode = typeof d[key] === 'number' && Object.hasOwn(WRAP, d[key]) ? WRAP[d[key]] : undefined;
    if (mode) s[axis] = mode;
    else unknown(key, 'repeat');
  }
  if (d.magFilter === 9728) s.magFilter = 'nearest';
  else if (d.magFilter !== undefined && d.magFilter !== 9729) unknown('magFilter', 'linear');
  const min: number | undefined = d.minFilter;
  if (min !== undefined) {
    switch (min) {
      case 9728: s.minFilter = 'nearest'; s.mipmaps = false; break;
      case 9729: s.minFilter = 'linear'; s.mipmaps = false; break;
      case 9984: s.minFilter = 'nearest'; s.mipmapFilter = 'nearest'; break;
      case 9985: s.minFilter = 'linear'; s.mipmapFilter = 'nearest'; break;
      case 9986: s.minFilter = 'nearest'; s.mipmapFilter = 'linear'; break;
      case 9987: break;
      default: unknown('minFilter', 'linear, linear between mip levels'); break;
    }
  }
  return s;
}

function finiteVec(v: unknown, n: number): v is number[] {
  return Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number' && Number.isFinite(x));
}

const SUPPORTED_MATERIAL_EXTENSIONS = new Set([
  'KHR_materials_emissive_strength', 'KHR_materials_unlit', 'KHR_materials_specular',
  'KHR_materials_ior', 'KHR_materials_transmission', 'KHR_materials_volume', 'KHR_materials_dispersion', 'KHR_materials_clearcoat',
  'KHR_materials_sheen', 'KHR_materials_diffuse_roughness', 'KHR_materials_iridescence', 'KHR_materials_anisotropy', 'EXT_materials_bump',
]);

export interface MaterialContext {
  glb: Glb;
  images: ImageTable;
  /** Maps a glTF image index to its pack texture index (per input file). */
  imageIndex: Map<number, number>;
  warn: (m: string) => void;
}

/** A texture info as read and checked, its image not yet in the table. */
export interface ReadRef {
  /** The glTF image index, its name, declared type and encoded bytes. */
  readonly source: number;
  readonly name: string;
  readonly mimeType: unknown;
  readonly bytes: () => Uint8Array;
  readonly texCoord: number;
  readonly sampler: TocSampler;
  readonly transform: TocTextureTransform | null;
}

function textureRef(ctx: MaterialContext, info: any, usage: TextureUsage, where: string): TocTextureRef | null {
  const ref = readRef(ctx, info, where);
  return ref === null ? null : bindRef(ctx, ref, usage);
}

/** Puts the image of a read texture info in the table (once per file) and gives its TOC reference. */
function bindRef(ctx: MaterialContext, ref: ReadRef, usage: TextureUsage): TocTextureRef {
  let packIndex = ctx.imageIndex.get(ref.source);
  if (packIndex === undefined) {
    packIndex = ctx.images.add(ref.bytes(), ref.name, ref.mimeType, ctx.glb.file, ctx.warn, ctx.glb);
    ctx.imageIndex.set(ref.source, packIndex);
  }
  ctx.images.use(packIndex, usage);
  return { texture: packIndex, texCoord: ref.texCoord, sampler: ref.sampler, transform: ref.transform };
}

function readRef(ctx: MaterialContext, info: any, where: string): ReadRef | null {
  if (info === undefined) return null;
  const { glb } = ctx;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: ${msg}`);
  };
  if (typeof info !== 'object' || info === null) fail('texture info is not an object');
  const textures: any[] = glb.json.textures ?? [];
  const ti = info.index;
  if (!Number.isInteger(ti) || ti < 0 || ti >= textures.length) fail(`refers to missing texture ${ti}`);
  const tex = textures[ti];
  if (typeof tex !== 'object' || tex === null) fail(`texture ${ti} is not an object`);
  // Prefer the AVIF source, then the WebP one: smaller downloads, and every WebGPU browser decodes both. A KTX2 source
  // (KHR_texture_basisu) only without another: a PNG, JPEG, WebP or AVIF one is stored as it is, where the KTX2 one is
  // decoded from lossy data.
  const source: unknown = tex.extensions?.EXT_texture_avif?.source ?? tex.extensions?.EXT_texture_webp?.source ?? tex.source
    ?? tex.extensions?.KHR_texture_basisu?.source;
  if (source === undefined) fail(`texture ${ti} has no image source`);
  const imagesDef: any[] = glb.json.images ?? [];
  if (!Number.isInteger(source) || (source as number) < 0 || (source as number) >= imagesDef.length) {
    fail(`texture ${ti} refers to missing image ${String(source)}`);
  }
  const imageDef = imagesDef[source as number];
  if (typeof imageDef !== 'object' || imageDef === null) fail(`image ${source} is not an object`);
  if (imageDef.uri !== undefined) {
    fail(`image ${source} uses a URI; external and data URIs are not supported (embed images in the GLB)`);
  }
  let texCoord = info.texCoord ?? 0;
  let transform: TocTextureTransform | null = null;
  const tt = info.extensions?.KHR_texture_transform;
  if (tt) {
    const offset = tt.offset ?? [0, 0];
    const scale = tt.scale ?? [1, 1];
    const rotation = tt.rotation ?? 0;
    if (!finiteVec(offset, 2) || !finiteVec(scale, 2) || typeof rotation !== 'number' || !Number.isFinite(rotation)) {
      fail('KHR_texture_transform has invalid values');
    }
    if (tt.texCoord !== undefined) texCoord = tt.texCoord;
    if (offset[0] !== 0 || offset[1] !== 0 || scale[0] !== 1 || scale[1] !== 1 || rotation !== 0) {
      transform = { offset: [offset[0], offset[1]], rotation, scale: [scale[0], scale[1]] };
    }
  }
  if (texCoord !== 0 && texCoord !== 1) fail(`uses TEXCOORD_${texCoord}; packs store uv0 and uv1 only`);
  return {
    source: source as number,
    name: typeof imageDef.name === 'string' && imageDef.name ? imageDef.name : `image${source}`,
    mimeType: imageDef.mimeType,
    bytes: () => bufferViewBytes(glb, imageDef.bufferView, `images[${source}]`),
    texCoord, sampler: samplerOf(glb, tex.sampler, `textures[${ti}]`, ctx.warn), transform,
  };
}

function withChannel(ref: TocTextureRef | null, channel: ColorChannel): TocChannelRef | null {
  return ref ? { ...ref, channel } : null;
}

function sameSource(a: TocTextureRef, b: TocTextureRef): boolean {
  return a.texture === b.texture && a.texCoord === b.texCoord && JSON.stringify([a.transform, a.sampler]) === JSON.stringify([b.transform, b.sampler]);
}

/**
 * KHR_materials_specular of a glTF material, its defaults filled in; null without it. The extension must not
 * be used with KHR_materials_unlit, so on an unlit material it is dropped with a warning.
 */
function specularOf(ctx: MaterialContext, ext: any, unlit: boolean, where: string): TocSpecular | null {
  if (ext === undefined) return null;
  const { glb } = ctx;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: KHR_materials_specular ${msg}`);
  };
  if (typeof ext !== 'object' || ext === null) fail('is not an object');
  if (unlit) {
    ctx.warn(`${glb.file}: ${where} has KHR_materials_specular and KHR_materials_unlit, which the extension excludes; drawn unlit, without it`);
    return null;
  }
  const factor = ext.specularFactor ?? 1;
  if (typeof factor !== 'number' || !Number.isFinite(factor)) fail('specularFactor is not a finite number');
  const colorFactor = ext.specularColorFactor ?? [1, 1, 1];
  if (!finiteVec(colorFactor, 3)) fail('specularColorFactor is not 3 finite numbers');
  return {
    factor,
    colorFactor: [...colorFactor] as Vec3,
    texture: textureRef(ctx, ext.specularTexture, 'specular', `${where} specularTexture`),
    colorTexture: textureRef(ctx, ext.specularColorTexture, 'specularColor', `${where} specularColorTexture`),
  };
}

/**
 * KHR_materials_clearcoat of a glTF material, its defaults filled in; null without it, and for a factor of zero,
 * which turns the layer off (its textures are then not stored for it). The extension must not be used with
 * KHR_materials_unlit, so on an unlit material it is dropped with a warning. Strength is read in R of
 * clearcoatTexture, roughness in G of clearcoatRoughnessTexture; every coat texture is linear.
 */
function clearcoatOf(ctx: MaterialContext, ext: any, unlit: boolean, where: string): TocClearcoat | null {
  if (ext === undefined) return null;
  const { glb } = ctx;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: KHR_materials_clearcoat ${msg}`);
  };
  if (typeof ext !== 'object' || ext === null || Array.isArray(ext)) fail('is not an object');
  if (unlit) {
    ctx.warn(`${glb.file}: ${where} has KHR_materials_clearcoat and KHR_materials_unlit, which the extension excludes; drawn unlit, without the coat`);
    return null;
  }
  const unit = (v: unknown, key: string): number => {
    if (v === undefined) return 0;
    if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${key} is not a finite number`);
    if ((v as number) < 0 || (v as number) > 1) fail(`${key} is ${v as number}, not in [0, 1]`);
    return v as number;
  };
  const factor = unit(ext.clearcoatFactor, 'clearcoatFactor');
  const roughnessFactor = unit(ext.clearcoatRoughnessFactor, 'clearcoatRoughnessFactor');
  const normalInfo = ext.clearcoatNormalTexture;
  const normalScale = normalInfo?.scale ?? 1;
  if (typeof normalScale !== 'number' || !Number.isFinite(normalScale)) fail('clearcoatNormalTexture.scale is not a finite number');
  if (factor === 0) return null;
  return {
    factor,
    roughnessFactor,
    texture: textureRef(ctx, ext.clearcoatTexture, 'clearcoat', `${where} clearcoatTexture`),
    roughnessTexture: textureRef(ctx, ext.clearcoatRoughnessTexture, 'clearcoatRoughness', `${where} clearcoatRoughnessTexture`),
    normalTexture: textureRef(ctx, normalInfo, 'clearcoatNormal', `${where} clearcoatNormalTexture`),
    normalScale,
  };
}

/**
 * KHR_materials_sheen of a glTF material, its defaults filled in; null without it and for a black colour factor, which
 * turns the lobe off (its textures are then not stored for it). The extension must not be used with
 * KHR_materials_unlit, and the renderer draws no sheen on glass: it is dropped on either with a warning. The colour is
 * sRGB in RGB, the roughness linear in A.
 */
function sheenOf(ctx: MaterialContext, ext: any, unlit: boolean, glass: boolean, where: string): TocSheen | null {
  if (ext === undefined) return null;
  const { glb } = ctx;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: KHR_materials_sheen ${msg}`);
  };
  if (typeof ext !== 'object' || ext === null || Array.isArray(ext)) fail('is not an object');
  const color: unknown = ext.sheenColorFactor ?? [0, 0, 0];
  if (!finiteVec(color, 3) || color.some((c) => c < 0 || c > 1)) fail('sheenColorFactor is not three numbers in [0, 1]');
  const roughness: unknown = ext.sheenRoughnessFactor ?? 0;
  if (typeof roughness !== 'number' || !(roughness >= 0 && roughness <= 1)) fail('sheenRoughnessFactor is not a number in [0, 1]');
  if ((color as number[]).every((c) => c === 0)) return null;
  if (unlit || glass) {
    ctx.warn(`${glb.file}: ${where} has KHR_materials_sheen with ${unlit ? 'KHR_materials_unlit' : 'transmission'}, which is not drawn together; drawn without the sheen`);
    return null;
  }
  return {
    colorFactor: [...color as number[]] as Vec3,
    roughnessFactor: roughness as number,
    colorTexture: textureRef(ctx, ext.sheenColorTexture, 'sheenColor', `${where} sheenColorTexture`),
    roughnessTexture: textureRef(ctx, ext.sheenRoughnessTexture, 'sheenRoughness', `${where} sheenRoughnessTexture`),
  };
}

/**
 * KHR_materials_diffuse_roughness of a glTF material; null without it and for a factor of zero, which is the Lambert
 * diffuse. Dropped with a warning on an unlit or transmissive material, which the renderer does not draw it on. The
 * factor's texture is linear, in R.
 */
function diffuseRoughnessOf(ctx: MaterialContext, ext: any, unlit: boolean, glass: boolean, where: string): TocDiffuseRoughness | null {
  if (ext === undefined) return null;
  const { glb } = ctx;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: KHR_materials_diffuse_roughness ${msg}`);
  };
  if (typeof ext !== 'object' || ext === null || Array.isArray(ext)) fail('is not an object');
  const factor: unknown = ext.diffuseRoughnessFactor ?? 0;
  if (typeof factor !== 'number' || !(factor >= 0 && factor <= 1)) fail('diffuseRoughnessFactor is not a number in [0, 1]');
  if (factor === 0) return null;
  if (unlit || glass) {
    ctx.warn(`${glb.file}: ${where} has KHR_materials_diffuse_roughness with ${unlit ? 'KHR_materials_unlit' : 'transmission'}, which is not drawn together; drawn without it`);
    return null;
  }
  return { factor: factor as number, texture: textureRef(ctx, ext.diffuseRoughnessTexture, 'diffuseRoughness', `${where} diffuseRoughnessTexture`) };
}

/**
 * KHR_materials_iridescence of a glTF material, with the extension's defaults; null without it and for a factor of zero,
 * which the extension defines as no effect. Dropped with a warning on an unlit or transmissive material. The strength is
 * in R and the thickness in G, both linear.
 */
function iridescenceOf(ctx: MaterialContext, ext: any, unlit: boolean, glass: boolean, where: string): TocIridescence | null {
  if (ext === undefined) return null;
  const { glb } = ctx;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: KHR_materials_iridescence ${msg}`);
  };
  if (typeof ext !== 'object' || ext === null || Array.isArray(ext)) fail('is not an object');
  const number = (name: string, fallback: number, min: number, max = Number.MAX_VALUE): number => {
    const v: unknown = ext[name] ?? fallback;
    if (typeof v !== 'number' || !(v >= min && v <= max)) {
      if (max === 1) fail(`${name} is not a number in [0, 1]`);
      fail(`${name} is not a number of at least ${min}`);
    }
    return v as number;
  };
  const factor = number('iridescenceFactor', 0, 0, 1);
  const ior = number('iridescenceIor', 1.3, 1);
  const thicknessMinimum = number('iridescenceThicknessMinimum', 100, 0);
  const thicknessMaximum = number('iridescenceThicknessMaximum', 400, 0);
  if (factor === 0) return null;
  if (unlit || glass) {
    ctx.warn(`${glb.file}: ${where} has KHR_materials_iridescence with ${unlit ? 'KHR_materials_unlit' : 'transmission'}, which is not drawn together; drawn without it`);
    return null;
  }
  return {
    factor, ior, thicknessMinimum, thicknessMaximum,
    texture: textureRef(ctx, ext.iridescenceTexture, 'iridescence', `${where} iridescenceTexture`),
    thicknessTexture: textureRef(ctx, ext.iridescenceThicknessTexture, 'iridescenceThickness', `${where} iridescenceThicknessTexture`),
  };
}

/**
 * KHR_materials_anisotropy of a glTF material, with the extension's defaults; null without it and for a strength of
 * zero, which is the isotropic highlight. Dropped with a warning on an unlit or transmissive material. The texture is
 * linear: the direction in RG, the strength in B.
 */
function anisotropyOf(ctx: MaterialContext, ext: any, unlit: boolean, glass: boolean, where: string): TocAnisotropy | null {
  if (ext === undefined) return null;
  const { glb } = ctx;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: KHR_materials_anisotropy ${msg}`);
  };
  if (typeof ext !== 'object' || ext === null || Array.isArray(ext)) fail('is not an object');
  const strength: unknown = ext.anisotropyStrength ?? 0, rotation: unknown = ext.anisotropyRotation ?? 0;
  if (typeof strength !== 'number' || !(strength >= 0 && strength <= 1)) fail('anisotropyStrength is not a number in [0, 1]');
  if (typeof rotation !== 'number' || !Number.isFinite(rotation)) fail('anisotropyRotation is not a finite number');
  if (strength === 0) return null;
  if (unlit || glass) {
    ctx.warn(`${glb.file}: ${where} has KHR_materials_anisotropy with ${unlit ? 'KHR_materials_unlit' : 'transmission'}, which is not drawn together; drawn without it`);
    return null;
  }
  return { strength: strength as number, rotation: rotation as number, texture: textureRef(ctx, ext.anisotropyTexture, 'anisotropy', `${where} anisotropyTexture`) };
}

/**
 * EXT_materials_bump of a glTF material (the draft at KhronosGroup/glTF 1901df9); null without it and for a factor of
 * zero, which bends nothing. Dropped with a warning on an unlit or transmissive material.
 */
function bumpOf(ctx: MaterialContext, ext: any, unlit: boolean, glass: boolean, where: string): TocBump | null {
  if (ext === undefined) return null;
  const { glb } = ctx;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: EXT_materials_bump ${msg}`);
  };
  if (typeof ext !== 'object' || ext === null || Array.isArray(ext)) fail('is not an object');
  const factor: unknown = ext.bumpFactor, heightSpace: unknown = ext.heightSpace ?? 'object';
  if (typeof factor !== 'number' || !Number.isFinite(factor)) fail('bumpFactor is not a finite number');
  if (heightSpace !== 'object' && heightSpace !== 'world') fail('heightSpace is not "object" or "world"');
  if (ext.bumpTexture === undefined) fail('has no bumpTexture');
  if (factor === 0) return null;
  if (unlit || glass) {
    ctx.warn(`${glb.file}: ${where} has EXT_materials_bump with ${unlit ? 'KHR_materials_unlit' : 'transmission'}, which is not drawn together; drawn without it`);
    return null;
  }
  return { factor: factor as number, heightSpace: heightSpace as TocBump['heightSpace'], texture: textureRef(ctx, ext.bumpTexture, 'bump', `${where} bumpTexture`)! };
}

export interface BuiltMaterial {
  material: TocMaterial;
  normalMapped: boolean;
  /** Where the material's texture transforms end up; the packer's own share is material.uvBake. */
  uv: UvPlacement;
}

export function defaultMaterial(model: number): TocMaterial {
  return {
    name: 'default',
    model,
    alphaMode: 'opaque',
    alphaCutoff: 0.5,
    doubleSided: false,
    unlit: false,
    baseColorFactor: [1, 1, 1, 1],
    metallicFactor: 1,
    roughnessFactor: 1,
    emissiveFactor: [0, 0, 0],
    emissiveStrength: 1,
    normalScale: 1,
    occlusionStrength: 1,
    baseColorTexture: null,
    normalTexture: null,
    emissiveTexture: null,
    occlusion: null,
    roughness: null,
    metallic: null,
    ormPacked: false,
  };
}

export function buildMaterial(
  glb: Glb,
  index: number,
  model: number,
  images: ImageTable,
  imageIndex: Map<number, number>,
  warn: (m: string) => void,
  animated: ReadonlySet<UvSlot> | null = null,
): BuiltMaterial {
  if (index < 0) {
    const material = defaultMaterial(model);
    return { material, normalMapped: false, uv: placeMaterialUv(material) };
  }
  const mats: any[] = glb.json.materials ?? [];
  if (!Number.isInteger(index) || index >= mats.length) throw new GlbError(`${glb.file}: a primitive refers to missing material ${JSON.stringify(index)}`);
  const m = mats[index];
  if (typeof m !== 'object' || m === null) throw new GlbError(`${glb.file}: materials[${index}] is not an object`);
  const where = `materials[${index}] ('${m.name ?? ''}')`;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: ${msg}`);
  };
  const ctx: MaterialContext = { glb, images, imageIndex, warn };
  const pbr = m.pbrMetallicRoughness ?? {};
  const baseColorFactor = pbr.baseColorFactor ?? [1, 1, 1, 1];
  if (!finiteVec(baseColorFactor, 4)) fail('baseColorFactor is not 4 finite numbers');
  const emissiveFactor = m.emissiveFactor ?? [0, 0, 0];
  if (!finiteVec(emissiveFactor, 3)) fail('emissiveFactor is not 3 finite numbers');
  const num = (v: unknown, fallback: number, key: string): number => {
    if (v === undefined) return fallback;
    if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${key} is not a finite number`);
    return v as number;
  };
  const alphaModes: Record<string, 'opaque' | 'mask' | 'blend'> = { OPAQUE: 'opaque', MASK: 'mask', BLEND: 'blend' };
  const alphaMode = Object.hasOwn(alphaModes, m.alphaMode ?? 'OPAQUE') ? alphaModes[m.alphaMode ?? 'OPAQUE'] : undefined;
  if (!alphaMode) return fail(`unknown alphaMode ${m.alphaMode}`);
  for (const ext of Object.keys(m.extensions ?? {})) {
    if (!SUPPORTED_MATERIAL_EXTENSIONS.has(ext)) {
      warn(`${glb.file}: ${where} ignores ${ext}`);
    }
  }
  const unlit = m.extensions?.KHR_materials_unlit !== undefined;

  const extensions = m.extensions;
  for (const key of ['KHR_materials_ior', 'KHR_materials_transmission', 'KHR_materials_volume', 'KHR_materials_dispersion']) {
    const ext = extensions?.[key];
    if (ext === undefined) continue;
    if (typeof ext !== 'object' || ext === null || Array.isArray(ext)) fail(`${key} is not an object`);
    if (unlit) warn(`${glb.file}: ${where} ignores ${key} on an unlit material`);
  }
  const ior = unlit ? 1.5 : num(extensions?.KHR_materials_ior?.ior, 1.5, 'ior');
  if (ior !== 0 && ior < 1) fail('ior must be zero or at least one');
  const transmission = unlit ? undefined : extensions?.KHR_materials_transmission;
  const volume = unlit ? undefined : extensions?.KHR_materials_volume;
  const transmissionFactor = num(transmission?.transmissionFactor, 0, 'transmissionFactor');
  const thicknessFactor = num(volume?.thicknessFactor, 0, 'thicknessFactor');
  const dispersion = unlit ? 0 : num(extensions?.KHR_materials_dispersion?.dispersion, 0, 'dispersion');
  if (dispersion < 0) fail('dispersion must be non-negative');
  if (dispersion > 0 && volume === undefined) {
    warn(`${glb.file}: ${where} ignores KHR_materials_dispersion without KHR_materials_volume`);
  }
  const attenuationColor = volume?.attenuationColor ?? [1, 1, 1];
  const attenuationDistance = volume?.attenuationDistance;
  if (transmissionFactor < 0 || transmissionFactor > 1) fail('transmissionFactor must be in [0, 1]');
  if (thicknessFactor < 0) fail('thicknessFactor must be non-negative');
  if (!finiteVec(attenuationColor, 3) || attenuationColor.some((c: number) => c < 0 || c > 1)) fail('attenuationColor must be RGB in [0, 1]');
  if (attenuationDistance !== undefined && num(attenuationDistance, 1, 'attenuationDistance') <= 0) fail('attenuationDistance must be positive');
  const glass: TocGlass | undefined = transmissionFactor > 0 ? {
    transmissionFactor, thicknessFactor, attenuationColor: [...attenuationColor] as Vec3,
    ...(dispersion > 0 && volume !== undefined ? { dispersion } : {}),
    ...(attenuationDistance !== undefined ? { attenuationDistance } : {}),
    transmissionTexture: textureRef(ctx, transmission.transmissionTexture, 'transmission', `${where} transmissionTexture`),
    thicknessTexture: thicknessFactor > 0 ? textureRef(ctx, volume?.thicknessTexture, 'thickness', `${where} thicknessTexture`) : null,
  } : undefined;

  const baseColorTexture = textureRef(ctx, pbr.baseColorTexture, 'baseColor', `${where} baseColorTexture`);
  const normalTexture = textureRef(ctx, m.normalTexture, 'normal', `${where} normalTexture`);
  const emissiveTexture = textureRef(ctx, m.emissiveTexture, 'emissive', `${where} emissiveTexture`);
  const occlusionRead = readRef(ctx, m.occlusionTexture, `${where} occlusionTexture`);
  const mrRead = readRef(ctx, pbr.metallicRoughnessTexture, `${where} metallicRoughnessTexture`);
  // Two compatible PNGs become one ORM image; anything else keeps its own occlusion map (orm.ts).
  const merged = occlusionRead && mrRead && !animated?.has('orm') ? mergeOrm(ctx, occlusionRead, mrRead, `${where}`) : null;
  const occlusionRef = merged ?? (occlusionRead && bindRef(ctx, occlusionRead, 'occlusion'));
  const mrRef = merged ?? (mrRead && bindRef(ctx, mrRead, 'metallicRoughness'));
  if (merged) ctx.images.use(merged.texture, 'occlusion');
  const specular = specularOf(ctx, m.extensions?.KHR_materials_specular, unlit, where);
  const clearcoat = clearcoatOf(ctx, m.extensions?.KHR_materials_clearcoat, unlit, where);
  const sheen = sheenOf(ctx, m.extensions?.KHR_materials_sheen, unlit, (glass?.transmissionFactor ?? 0) > 0, where);
  const iridescence = iridescenceOf(ctx, m.extensions?.KHR_materials_iridescence, unlit, (glass?.transmissionFactor ?? 0) > 0, where);
  const anisotropy = anisotropyOf(ctx, m.extensions?.KHR_materials_anisotropy, unlit, (glass?.transmissionFactor ?? 0) > 0, where);
  const diffuseRoughness = diffuseRoughnessOf(ctx, m.extensions?.KHR_materials_diffuse_roughness, unlit, (glass?.transmissionFactor ?? 0) > 0, where);
  const bump = bumpOf(ctx, m.extensions?.EXT_materials_bump, unlit, (glass?.transmissionFactor ?? 0) > 0, where);
  const occlusion = withChannel(occlusionRef, 'r');
  const roughness = withChannel(mrRef, 'g');
  const metallic = withChannel(mrRef, 'b');
  // False where the occlusion map is in another image than the metallic-roughness one, or placed otherwise in it: the
  // renderer then binds it on its own (pack-toc-states.ts).
  const ormPacked = occlusionRef && mrRef ? sameSource(occlusionRef, mrRef) : !!(occlusionRef || mrRef);

  const material: TocMaterial = {
    name: typeof m.name === 'string' ? m.name : `material${index}`,
    model,
    alphaMode,
    alphaCutoff: num(m.alphaCutoff, 0.5, 'alphaCutoff'),
    doubleSided: m.doubleSided === true,
    unlit,
    baseColorFactor: [...baseColorFactor] as Vec4,
    metallicFactor: num(pbr.metallicFactor, 1, 'metallicFactor'),
    roughnessFactor: num(pbr.roughnessFactor, 1, 'roughnessFactor'),
    emissiveFactor: [...emissiveFactor] as Vec3,
    emissiveStrength: num(m.extensions?.KHR_materials_emissive_strength?.emissiveStrength, 1, 'emissiveStrength'),
    normalScale: num(m.normalTexture?.scale, 1, 'normalTexture.scale'),
    occlusionStrength: num(m.occlusionTexture?.strength, 1, 'occlusionTexture.strength'),
    baseColorTexture,
    normalTexture,
    emissiveTexture,
    occlusion,
    roughness,
    metallic,
    ormPacked,
    ...(specular ? { specular } : {}),
    ...(ior !== 1.5 ? { ior } : {}),
    ...(glass ? { glass } : {}),
    ...(clearcoat ? { clearcoat } : {}),
    ...(sheen ? { sheen } : {}),
    ...(diffuseRoughness ? { diffuseRoughness } : {}),
    ...(iridescence ? { iridescence } : {}),
    ...(anisotropy ? { anisotropy } : {}),
    ...(bump ? { bump } : {}),
  };
  // Texture transforms: the packer bakes what a scale and an offset cannot express, and says here
  // what the renderer will not show as the file asks (the reader says it again at load).
  // A transform a clip moves (KHR_animation_pointer, `animated`) is never baked (ARCHITECTURE §8, Material animation).
  const bake = bakeFor(material, animated);
  if (bake) material.uvBake = bake;
  // A separate occlusion map and a height map are no slots of their own (texture-transform.ts), yet may ask for the second UV set.
  const separate = occlusionRef && !(ormPacked && mrRef) ? occlusionRef : null;
  if ([...Object.values(slotRefs(material)), separate, bump?.texture ?? null].some(ref => ref !== null && ref.texCoord !== (bake?.texCoord ?? 0))) {
    material.secondaryUv = true;
  }
  const uv = placeMaterialUv(material, animated);
  for (const note of uv.notes) warn(`${glb.file}: ${where}: ${note}`);
  // Samplers are kept per texture as the file gives them; the renderer binds one per material (the reader says it again at load).
  for (const note of placeMaterialSampler(material).notes) warn(`${glb.file}: ${where}: ${note}`);
  return { material, normalMapped: hasNormalMap(material), uv };
}
