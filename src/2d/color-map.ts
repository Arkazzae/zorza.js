import { fail } from '../core/assert.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { finite32 } from './camera.ts';
import type { Texture2D } from './scene.ts';
import { textureFormats2D, type TextureFormat2D } from './texture-formats.ts';

interface Palette2D {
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
  let mode = INDEX, row = 0, min = 0, inverse = 0;
  if (map.mode === 'index') {
    if (format === 'r32float') fail('2D colour map: index mode requires a byte or integer source');
    if (format === 'rg8') mode = INDEX_RG;
  } else if (map.mode === 'range') {
    min = Math.fround(map.min);
    const max = Math.fround(map.max);
    inverse = Math.fround(1 / (max - min));
    row = map.row ?? 0;
    if (!finite32(min) || !finite32(max) || max <= min || !finite32(inverse) || inverse <= 0 ||
      !Number.isInteger(row) || row < 0 || row >= palette.height ||
      (map.filter !== undefined && map.filter !== 'nearest' && map.filter !== 'linear')) {
      fail('2D colour map: invalid range, row or filter');
    }
    mode = map.filter === 'linear' ? RANGE_LINEAR : RANGE_NEAREST;
  } else {
    fail('2D colour map: unknown mode');
  }

  return { kind: 'map', palette, emission: emission ?? null, words: new Float32Array([mode, row, min, inverse]) };
}
