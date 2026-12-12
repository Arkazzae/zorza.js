import { fail } from '../core/assert.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { finite32 } from './camera.ts';
import type { Texture2D } from './scene.ts';
import { textureFormats2D, type TextureFormat2D } from './texture-formats.ts';

export interface Palette2D {
  /** An ordinary sRGB RGBA8 colour texture. */
  readonly palette: Texture2D;
  /** Optional linear r8 strength texture with the same dimensions as the palette. */
  readonly emissionPalette?: Texture2D;
}

export type ColorMap2D = Palette2D & (
  | { readonly mode: 'index' }
  | {
    readonly mode: 'range';
    readonly min: number;
    readonly max: number;
    readonly row?: number;
    readonly filter?: 'nearest' | 'linear';
  }
);

interface ColorMapTexture extends Texture2D {
  readonly format?: TextureFormat2D;
  readonly renderTarget?: boolean;
}

export interface ColorMapRecord<R extends ColorMapTexture> {
  readonly kind: 'map';
  readonly palette: R;
  readonly emission: R | null;
  /** Uniform words: lookup code, row, minimum scalar, reciprocal input span. */
  readonly words: Float32Array<ArrayBuffer>;
}

export interface ColorMapBackend<R extends ColorMapTexture> {
  /** Binds a map's textures and words; its pipeline variants compiled with the scene that declared them. */
  prepareColorMap(scope: GpuMemory, source: R, map: ColorMapRecord<R>): void;
  /** Uploads a prepared map's words after they changed in place, into the storage it is bound with. */
  writeColorMap(map: ColorMapRecord<R>): void;
  releaseColorMap(scope: GpuMemory, map: ColorMapRecord<R>): void;
}

const INDEX = 0, INDEX_RG = 1, RANGE_NEAREST = 2, RANGE_LINEAR = 3;

/** Colour-map shader variants by how they read the source: bit 0 filters floats, bit 1 loads r16uint integers. */
export const MAP_FLOAT = 1, MAP_UINT = 2;

/** The variant bit a colour-mapped source of this format draws with. */
export function colorMapSample(format: TextureFormat2D): number {
  return format === 'r16uint' ? MAP_UINT : MAP_FLOAT;
}

/** Variant bits for a scene's declared colour-map source formats; each must be a data format. */
export function colorMapSamples(formats: readonly TextureFormat2D[] | undefined): number {
  if (formats === undefined) return 0;
  if (!Array.isArray(formats) || (formats as readonly string[]).some(f => f === 'rgba8' || !Object.hasOwn(textureFormats2D, f))) {
    fail('2D scene: colour maps take an array of data texture formats');
  }
  let bits = 0;
  for (const format of formats) bits |= colorMapSample(format);
  return bits;
}

export function createColorMapRecord<R extends ColorMapTexture>(
  map: ColorMap2D, format: TextureFormat2D, textures: ReadonlyMap<Texture2D, R>,
): ColorMapRecord<R> {
  const palette = textures.get(map.palette);
  if (!palette || palette.renderTarget || (palette.format ?? 'rgba8') !== 'rgba8') fail('2D colour map: expected an owned RGBA8 palette');
  const emission = map.emissionPalette === undefined ? null : textures.get(map.emissionPalette);
  if (emission !== null && (!emission || emission.format !== 'r8' || emission.width !== palette.width || emission.height !== palette.height)) {
    fail('2D colour map: expected an owned r8 emission palette matching the colour palette dimensions');
  }

  if (format === 'rgba8') fail('2D colour map: expected a data texture');
  const words = new Float32Array(4);
  if (map.mode === 'index') {
    if (format === 'r32float') fail('2D colour map: index mode requires a byte or integer source');
    words[0] = format === 'rg8' ? INDEX_RG : INDEX;
  } else if (map.mode === 'range') {
    const row = map.row ?? 0;
    if (!Number.isInteger(row) || row < 0 || row >= palette.height ||
      (map.filter !== undefined && map.filter !== 'nearest' && map.filter !== 'linear')) {
      fail('2D colour map: invalid row or filter');
    }
    writeRange(words, map.min, map.max);
    words[0] = map.filter === 'linear' ? RANGE_LINEAR : RANGE_NEAREST;
    words[1] = row;
  } else {
    fail('2D colour map: unknown mode');
  }

  return { kind: 'map', palette, emission: emission ?? null, words };
}

/** Rewrites a range map's bounds in its existing words, validating before it writes and allocating nothing. */
export function setColorMapRange(map: ColorMapRecord<ColorMapTexture>, min: number, max: number): void {
  if (map.words[0] < RANGE_NEAREST) fail('2D colour map: bounds apply to range mode only');
  writeRange(map.words, min, max);
}

// The shader takes the minimum and the reciprocal span, both as the 32-bit floats it reads. Math.fround sees only
// numbers: one call with another type would leave optimised code calling the generic builtin, which allocates.
function writeRange(words: Float32Array, min: number, max: number): void {
  if (typeof min !== 'number' || typeof max !== 'number' || !validRange(Math.fround(min), Math.fround(max))) {
    fail('2D colour map: invalid range');
  }
  const low = Math.fround(min);
  words[2] = low;
  words[3] = 1 / (Math.fround(max) - low);
}

function validRange(low: number, high: number): boolean {
  const inverse = Math.fround(1 / (high - low));
  return finite32(low) && finite32(high) && high > low && finite32(inverse) && inverse > 0;
}
