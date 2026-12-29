// The pictures of a scene's decal materials as the layers of one texture array, made on the CPU while the scene loads,
// for both backends.
//
// A colour layer holds the colour premultiplied by the coverage in linear light, encoded as sRGB, and the coverage in
// alpha: filtering and mips then keep edges free of halos. A surface layer holds normal X and Y and roughness as the
// bytes they are, and metallic in alpha. Both live in one sRGB array, so one texture unit serves all materials; the
// shader encodes what the sampler decoded to get a surface layer's bytes back (shaders/decals.wgsl.ts), which keeps
// their 8 bits: a flat normal (128, 128) stays flat and a roughness of 0.05 stays 0.05.

import { fail } from '../core/assert.ts';
import { srgbToLinear } from '../core/math/color.ts';
import type { DecalLook } from './pool.ts';

/** RGBA bytes, the colour in sRGB and the others linear, as an ImageData holds them. */
export interface DecalPixels {
  readonly width: number;
  readonly height: number;
  readonly data: ArrayLike<number>;
}

/** A picture of a decal material: pixels of exactly textureSize², or an image the browser can draw, scaled to it. */
export type DecalImage = DecalPixels | ImageBitmap | HTMLImageElement | HTMLCanvasElement | OffscreenCanvas;

/** One kind of mark (DecalPoolOptions.materials). A decal changes only what its material names. */
export interface DecalMaterialDesc {
  readonly name: string;
  /** The mark's colour (sRGB) and coverage (alpha). Without one the whole box is covered. */
  readonly map?: DecalImage;
  /** A tangent-space normal map, +Y up (glTF). */
  readonly normalMap?: DecalImage;
  /** Roughness in green and metallic in blue (glTF's metallic-roughness texture). */
  readonly ormMap?: DecalImage;
  /** Linear RGB and coverage, multiplied with `map`. Given without a map, the box takes this colour. */
  readonly color?: readonly [number, number, number, number];
  /** True: `map` gives only the mark's shape, and the surface keeps its colour (a dent, a wet patch). @default false */
  readonly keepColor?: boolean;
  /** 0 to 1; multiplies ormMap's green. */
  readonly roughness?: number;
  /** 0 to 1; multiplies ormMap's blue. */
  readonly metallic?: number;
  /** The strength of normalMap. @default 1 */
  readonly normalScale?: number;
  /** Linear RGB light the mark gives off. */
  readonly emissive?: readonly [number, number, number];
}

export const DECAL_MATERIALS = 64;

/** The texture array: every mip level holds `layers` layers of (size >> level)² RGBA bytes. */
export interface DecalTextures {
  readonly size: number;
  readonly layers: number;
  readonly levels: readonly Uint8Array<ArrayBuffer>[];
}

/** The pixels of `image` at size × size: what is not already pixels is drawn. */
export type ReadImage = (image: Exclude<DecalImage, DecalPixels>, size: number) => DecalPixels;

export const readImage: ReadImage = (image, size) => {
  const context = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true })!;
  context.drawImage(image, 0, 0, size, size);
  return context.getImageData(0, 0, size, size);
};

const encode = (c: number): number => Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));

function range(v: unknown, lo: number, hi: number, what: string): void {
  if (typeof v !== 'number' || !(v >= lo && v <= hi)) fail(`${what} must be from ${lo} to ${hi}`);
}

function pixels(image: unknown, size: number, what: string, read: ReadImage): DecalPixels {
  if (typeof image !== 'object' || image === null) fail(`${what} must be an image or pixels`);
  const raw = image as Partial<DecalPixels>;
  if (raw.data === undefined) return read(image as Exclude<DecalImage, DecalPixels>, size);
  if (raw.width !== size || raw.height !== size || raw.data.length !== size * size * 4) {
    fail(`${what}: pixels must be ${size} × ${size} RGBA (textureSize), not ${raw.width} × ${raw.height} with ${raw.data.length} values`);
  }
  return raw as DecalPixels;
}

interface Layer {
  readonly values: Float32Array;
  readonly color: boolean;
}

/**
 * Checks the materials and makes their records' constants and the texture array of `size`² layers, with mips. A layer
 * starts as floats: premultiplied linear colour and coverage, or the four surface bytes over 255.
 */
export function buildDecalMaterials(
  materials: readonly DecalMaterialDesc[], size: number, read: ReadImage = readImage,
): { looks: DecalLook[]; names: Map<string, number>; textures: DecalTextures } {
  if (!Array.isArray(materials) || materials.length < 1 || materials.length > DECAL_MATERIALS) {
    fail(`decals: materials must list 1 to ${DECAL_MATERIALS} materials`);
  }
  if (!Number.isInteger(size) || size < 4 || size > 1024 || (size & (size - 1)) !== 0) fail('decals: textureSize must be a power of two from 4 to 1024');
  const layers: Layer[] = [];
  const names = new Map<string, number>(), looks: DecalLook[] = [];
  (materials as readonly DecalMaterialDesc[]).forEach((m, index) => {
    if (typeof m !== 'object' || m === null || typeof m.name !== 'string' || m.name === '') fail(`decals: material ${index} needs a name`);
    const what = `decals: material "${m.name}"`;
    if (names.has(m.name)) fail(`${what} is listed twice`);
    names.set(m.name, index);
    const color = m.color ?? [1, 1, 1, 1];
    if (color.length !== 4) fail(`${what}: color must be [r, g, b, a]`);
    for (const c of color) range(c, 0, 64, `${what}: color`);
    range(color[3], 0, 1, `${what}: color alpha`);
    const emissive = m.emissive ?? [0, 0, 0];
    if (emissive.length !== 3) fail(`${what}: emissive must be [r, g, b]`);
    for (const c of emissive) range(c, 0, 1e5, `${what}: emissive`);
    if (m.roughness !== undefined) range(m.roughness, 0, 1, `${what}: roughness`);
    if (m.metallic !== undefined) range(m.metallic, 0, 1, `${what}: metallic`);
    if (m.normalScale !== undefined) {
      range(m.normalScale, 0, 4, `${what}: normalScale`);
      if (m.normalMap === undefined) fail(`${what}: normalScale needs a normalMap`);
    }
    let colorLayer = -1, surfaceLayer = -1;
    if (m.map !== undefined) {
      const source = pixels(m.map, size, `${what}: map`, read).data, values = new Float32Array(size * size * 4);
      for (let i = 0; i < values.length; i += 4) {
        const a = source[i + 3] / 255;
        for (let c = 0; c < 3; c++) values[i + c] = srgbToLinear(source[i + c] / 255) * a;
        values[i + 3] = a;
      }
      colorLayer = layers.push({ values, color: true }) - 1;
    }
    if (m.normalMap !== undefined || m.ormMap !== undefined) {
      const n = m.normalMap === undefined ? null : pixels(m.normalMap, size, `${what}: normalMap`, read).data;
      const orm = m.ormMap === undefined ? null : pixels(m.ormMap, size, `${what}: ormMap`, read).data;
      const values = new Float32Array(size * size * 4);
      for (let i = 0; i < values.length; i += 4) {
        values[i] = (n === null ? 128 : n[i]) / 255;
        values[i + 1] = (n === null ? 128 : n[i + 1]) / 255;
        values[i + 2] = (orm === null ? 255 : orm[i + 1]) / 255;
        values[i + 3] = (orm === null ? 255 : orm[i + 2]) / 255;
      }
      surfaceLayer = layers.push({ values, color: false }) - 1;
    }
    const keep = m.keepColor === true;
    if (keep && m.color !== undefined && m.map === undefined) fail(`${what}: keepColor leaves color with nothing to do`);
    looks.push({
      color: [color[0], color[1], color[2], color[3]],
      emissive: [emissive[0], emissive[1], emissive[2]],
      roughness: m.roughness ?? 1,
      metallic: m.metallic ?? 1,
      colorWeight: !keep && (m.map !== undefined || m.color !== undefined) ? 1 : 0,
      roughnessWeight: m.roughness !== undefined || m.ormMap !== undefined ? 1 : 0,
      metallicWeight: m.metallic !== undefined || m.ormMap !== undefined ? 1 : 0,
      normalScale: m.normalMap === undefined ? 0 : m.normalScale ?? 1,
      colorLayer,
      surfaceLayer,
    });
  });
  return { looks, names, textures: mips(layers, size) };
}

/** The layers' mip chain: each level the 2 × 2 means of the one above, then every level encoded to bytes. */
function mips(layers: readonly Layer[], size: number): DecalTextures {
  const count = Math.max(1, layers.length), levels: Uint8Array<ArrayBuffer>[] = [];
  let current = layers.map((l) => l.values);
  for (let side = size; side >= 1; side >>= 1) {
    const bytes = new Uint8Array(side * side * 4 * count);
    current.forEach((values, layer) => {
      const at = layer * side * side * 4, color = layers[layer].color;
      for (let i = 0; i < values.length; i++) {
        bytes[at + i] = color && (i & 3) !== 3 ? encode(values[i]) : Math.round(values[i] * 255);
      }
    });
    levels.push(bytes);
    if (side === 1) break;
    const half = side >> 1;
    current = current.map((values) => {
      const out = new Float32Array(half * half * 4);
      for (let y = 0; y < half; y++) {
        for (let x = 0; x < half; x++) {
          for (let c = 0; c < 4; c++) {
            const a = (y * 2 * side + x * 2) * 4 + c, b = a + side * 4;
            out[(y * half + x) * 4 + c] = (values[a] + values[a + 4] + values[b] + values[b + 4]) / 4;
          }
        }
      }
      return out;
    });
  }
  return { size, layers: count, levels };
}
