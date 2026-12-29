// Typed 3D and 2D-array textures (TextureDesc.texels), the part both backends share: the description checked at load,
// the mip chains, made on the CPU so that both backends hold the same texels, and the checks of who refers to one.
// Loaded only for a scene that has such a texture or a hook that samples one. Pure, so it runs under Node.
//
// Sizes and filterability of the formats follow the WebGPU specification's texture format capabilities and OpenGL ES
// 3.0 table 3.13; both guarantee every format here is filterable.

import { fail } from '../core/assert.ts';
import { hookTextureBindings } from './bindings.ts';
import { toHalf } from '../gpu/resources.ts';
import type { MaterialDesc, TexelDimension, TexelFormat, TextureDesc, TextureTexels } from '../scene-contract/content-types.ts';

export interface TexelFormatInfo {
  readonly channels: 1 | 2 | 4;
  /** Stored as 8-bit unorm, or as 16-bit floats made from a Float32Array. */
  readonly half: boolean;
  readonly srgb: boolean;
  readonly bytesPerTexel: number;
}

export const TEXEL_FORMATS: Readonly<Record<TexelFormat, TexelFormatInfo>> = {
  r8unorm: { channels: 1, half: false, srgb: false, bytesPerTexel: 1 },
  rg8unorm: { channels: 2, half: false, srgb: false, bytesPerTexel: 2 },
  rgba8unorm: { channels: 4, half: false, srgb: false, bytesPerTexel: 4 },
  'rgba8unorm-srgb': { channels: 4, half: false, srgb: true, bytesPerTexel: 4 },
  r16float: { channels: 1, half: true, srgb: false, bytesPerTexel: 2 },
  rg16float: { channels: 2, half: true, srgb: false, bytesPerTexel: 4 },
  rgba16float: { channels: 4, half: true, srgb: false, bytesPerTexel: 8 },
};

/** The sizes a device or context takes. */
export interface TexelLimits {
  /** The longest side of a 3D texture. */
  readonly max3d: number;
  /** The longest side of a layer of an array. */
  readonly max2d: number;
  readonly maxLayers: number;
}

export type TexelData = Uint8Array | Uint8ClampedArray | Float32Array;

/** One mip level as it is uploaded: tightly packed rows, slice after slice. */
export interface TexelLevel {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  /** Bytes for an 8-bit format, half floats (binary16) for a float one. */
  readonly data: Uint8Array | Uint16Array;
}

export interface CheckedTexels {
  readonly name: string;
  readonly dimension: TexelDimension;
  readonly format: TexelFormat;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly levels: readonly TexelLevel[];
}

function checkData(where: string, data: unknown, info: TexelFormatInfo, texels: number): asserts data is TexelData {
  if (info.half ? !(data instanceof Float32Array) : !(data instanceof Uint8Array || data instanceof Uint8ClampedArray)) {
    fail(`${where}: data must be a ${info.half ? 'Float32Array' : 'Uint8Array or Uint8ClampedArray'}`);
  }
  const need = texels * info.channels, got = (data as TexelData).length;
  if (got !== need) fail(`${where}: data holds ${got} values; it needs ${need}`);
}

const srgbToLinear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const linearToSrgb = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

/**
 * The source texels under each of the `n` texels of a side of `of`, with each one's share: two halves where `of` is
 * twice `n`, and parts of a third texel where `of` is odd.
 */
function taps(of: number, n: number): [at: number, share: number][][] {
  return Array.from({ length: n }, (_, i) => {
    const from = i * of / n, to = (i + 1) * of / n, under: [number, number][] = [];
    for (let j = Math.floor(from); j < to; j++) under.push([j, (Math.min(to, j + 1) - Math.max(from, j)) * n / of]);
    return under;
  });
}

/**
 * The next level of `src` (linear values, `channels` a texel): a box filter, each texel the mean of the area of `src`
 * it covers, across slices too in a 3D texture (`halveDepth`). An odd side loses no texel.
 */
function halve(src: Float32Array, w: number, h: number, d: number, channels: number, halveDepth: boolean): { data: Float32Array; w: number; h: number; d: number } {
  const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1), nd = halveDepth ? Math.max(1, d >> 1) : d;
  const out = new Float32Array(nw * nh * nd * channels);
  const xs = taps(w, nw), ys = taps(h, nh), zs = taps(d, nd);
  for (let z = 0; z < nd; z++) for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) for (let c = 0; c < channels; c++) {
    let sum = 0;
    for (const [k, inZ] of zs[z]) for (const [j, inY] of ys[y]) for (const [i, inX] of xs[x]) {
      sum += src[((k * h + j) * w + i) * channels + c] * (inX * inY * inZ);
    }
    out[((z * nh + y) * nw + x) * channels + c] = sum;
  }
  return { data: out, w: nw, h: nh, d: nd };
}

/** Linear values of a level's source data. */
function toLinear(data: TexelData, info: TexelFormatInfo): Float32Array {
  const out = new Float32Array(data.length);
  if (info.half) out.set(data);
  else for (let i = 0; i < data.length; i++) out[i] = info.srgb && i % 4 !== 3 ? srgbToLinear(data[i] / 255) : data[i] / 255;
  return out;
}

/** Linear values as the format stores them. */
function encode(values: Float32Array, info: TexelFormatInfo): Uint8Array | Uint16Array {
  if (info.half) return Uint16Array.from(values, toHalf);
  const out = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = Math.round((info.srgb && i % 4 !== 3 ? linearToSrgb(values[i]) : values[i]) * 255);
  return out;
}

/** The texels of level 0 as they are uploaded: the caller's own bytes, or its floats as half floats. */
function firstLevel(data: TexelData, info: TexelFormatInfo): Uint8Array | Uint16Array {
  if (info.half) return Uint16Array.from(data, toHalf);
  return data instanceof Uint8Array ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Level 0 from `data`, and with `mips` every level under it. */
export function texelLevels(
  data: TexelData, format: TexelFormat, width: number, height: number, depth: number, dimension: TexelDimension, mips: boolean,
): TexelLevel[] {
  const info = TEXEL_FORMATS[format], volume = dimension === '3d';
  const levels: TexelLevel[] = [{ width, height, depth, data: firstLevel(data, info) }];
  if (!mips) return levels;
  let at = { data: toLinear(data, info), w: width, h: height, d: depth };
  while (at.w > 1 || at.h > 1 || (volume && at.d > 1)) {
    at = halve(at.data, at.w, at.h, at.d, info.channels, volume);
    levels.push({ width: at.w, height: at.h, depth: at.d, data: encode(at.data, info) });
  }
  return levels;
}

/** Checks a description (TextureDesc.texels) against what the context takes, and makes its levels. */
export function checkTexels(name: string, t: TextureDesc, limits: TexelLimits): CheckedTexels {
  const where = `texture ${name}`;
  const texels = t.texels as TextureTexels;
  const other = t as unknown as Record<string, unknown>;
  if (['image', 'bytes', 'compressed', 'target', 'video', 'mime'].some((k) => other[k] !== undefined)) fail(`${where}: texels is the only source a typed texture takes`);
  if (t.usage !== 'data') fail(`${where}: a typed texture's usage is 'data', not ${String(t.usage)}`);
  if (texels === null || typeof texels !== 'object') fail(`${where}: texels must be { dimension, width, height, depth, format?, data }`);
  const { dimension, width, height, depth, format = 'rgba8unorm', data } = texels;
  if (dimension !== '3d' && dimension !== '2d-array') fail(`${where}: dimension '${String(dimension)}' is not '3d' or '2d-array'`);
  if (!Object.hasOwn(TEXEL_FORMATS, format)) fail(`${where}: format '${String(format)}' is not one of ${Object.keys(TEXEL_FORMATS).join(', ')}`);
  const volume = dimension === '3d';
  const side = volume ? limits.max3d : limits.max2d, deep = volume ? limits.max3d : limits.maxLayers;
  for (const [key, v, max] of [['width', width, side], ['height', height, side], ['depth', depth, deep]] as const) {
    if (!(Number.isInteger(v) && v >= 1)) fail(`${where}: ${key} ${String(v)} is not a whole number of at least 1`);
    if (v > max) fail(`${where}: ${key} ${v} is above the ${max} this device takes`);
  }
  const info = TEXEL_FORMATS[format];
  checkData(where, data, info, width * height * depth);
  if (t.colorSpace !== undefined && t.colorSpace !== (info.srgb ? 'srgb' : 'linear')) {
    fail(`${where}: format ${format} is ${info.srgb ? 'sRGB' : 'linear'}; leave colorSpace out`);
  }
  return { name, dimension, format, width, height, depth, levels: texelLevels(data, format, width, height, depth, dimension, t.mipmaps === true) };
}

/** What writeTextureLayer (zorzajs/texels) writes through: one layer of an array, or one slice of a 3D texture. */
export interface LayerWriter {
  writeLayer(layer: number, data: TexelData): void;
}

/**
 * The levels one layer's write uploads, each one layer deep: an array layer with its own mip chain, or a slice of a
 * 3D texture, whose lower levels take in the slices beside it and so cannot be made from it alone.
 */
export function layerLevels(t: CheckedTexels, layer: number, data: TexelData): TexelLevel[] {
  const where = `writeTextureLayer: texture ${t.name}`;
  if (!(Number.isInteger(layer) && layer >= 0 && layer < t.depth)) fail(`${where}: layer ${String(layer)} is not 0 to ${t.depth - 1}`);
  const mips = t.levels.length > 1;
  if (mips && t.dimension === '3d') fail(`${where}: a slice of a 3D texture with mipmaps cannot be written; create it with mipmaps: false`);
  checkData(where, data, TEXEL_FORMATS[t.format], t.width * t.height);
  return texelLevels(data, t.format, t.width, t.height, 1, '2d-array', mips);
}

/** A material's texture slots that take 2D textures: what each is called, and its texture. */
function flatSlots(m: MaterialDesc): [string, number | undefined][] {
  return [
    ['colorTexture', m.colorTexture], ['normalTexture', m.normalTexture], ['ormTexture', m.ormTexture], ['emissiveTexture', m.emissiveTexture],
    ['specular.strengthTexture', m.specular?.strengthTexture], ['specular.colorTexture', m.specular?.colorTexture],
    ['glass.transmissionTexture', m.glass?.transmissionTexture], ['glass.thicknessTexture', m.glass?.thicknessTexture],
    ['clearcoat.strengthTexture', m.clearcoat?.strengthTexture], ['clearcoat.roughnessTexture', m.clearcoat?.roughnessTexture],
    ['clearcoat.normalTexture', m.clearcoat?.normalTexture],
    ['sheen.colorTexture', m.sheen?.colorTexture], ['sheen.roughnessTexture', m.sheen?.roughnessTexture],
    ['diffuseRoughness.texture', m.diffuseRoughness?.texture], ['anisotropy.texture', m.anisotropy?.texture],
    ['iridescence.strengthTexture', m.iridescence?.strengthTexture], ['iridescence.thicknessTexture', m.iridescence?.thicknessTexture],
    ['occlusion.texture', m.occlusion?.texture], ['bump.texture', m.bump?.texture],
  ];
}

/** The hook's dimension of texture k from HookDef.dims (hooks.ts packTextureDims). */
export function dimensionOf(dims: number, k: number): '2d' | TexelDimension {
  return (hookTextureBindings.shapes?.[dims >>> 24]?.[k] ?? '2d') as '2d' | TexelDimension;
}

/**
 * Refuses a material that gives a typed texture where a 2D one goes, and a hooked material that does not give each of
 * its hook's typed textures a typed texture of that dimension: there is no white 3D or array texture to stand in.
 */
export function checkTypedRefs(
  textures: readonly TextureDesc[], materials: readonly MaterialDesc[],
  hookOf: (i: number) => { readonly name: string; readonly textures: readonly string[]; readonly dims?: number } | null,
): void {
  for (const [i, m] of materials.entries()) checkTypedMaterial((t) => textures[t], m, i, hookOf(i));
}

/** checkTypedRefs for material `i` alone, as a scene edit checks one it adds. */
export function checkTypedMaterial(
  textureAt: (t: number) => TextureDesc | undefined, m: MaterialDesc, i: number,
  hook: { readonly name: string; readonly textures: readonly string[]; readonly dims?: number } | null,
): void {
  const typed = (t: number): TexelDimension | null => textureAt(t)?.texels?.dimension ?? null;
  const where = `material ${i} (${m.name})`;
  for (const [slot, t] of flatSlots(m)) {
    if (t !== undefined && t !== null && typed(t) !== null) fail(`${where}: ${slot} is texture ${t} (${textureAt(t)!.name}), a ${typed(t)} texture; the slot takes a 2D one`);
  }
  if (hook === null) return;
  for (const [k, name] of hook.textures.entries()) {
    const want = dimensionOf(hook.dims ?? 0, k), given = m.hookTextures?.[name];
    const got = given === undefined ? null : typed(given) ?? '2d';
    if (want === '2d') {
      if (got !== null && got !== '2d') fail(`${where}: hookTextures.${name} is a ${got} texture, but hook '${hook.name}' samples it as 2D (HookDesc.textureTypes)`);
    } else if (got !== want) {
      fail(`${where}: hook '${hook.name}' samples ${name} as a ${want} texture, and hookTextures gives ${got === null ? 'none' : `a ${got} one`}`);
    }
  }
}
