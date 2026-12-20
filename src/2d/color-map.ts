import { fail } from '../core/assert.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { Texture2D } from './scene.ts';
import { textureFormats2D, type TextureFormat2D } from './texture-formats.ts';

export interface Palette2D {
  /** An ordinary sRGB RGBA8 colour texture. */
  readonly palette: Texture2D;
  /** Optional linear r8 strength texture with the same dimensions as the palette. */
  readonly emissionPalette?: Texture2D;
}

/** Options of `createColorMap`: the palette and how a source value picks its colour. */
export type ColorMapOptions2D = Palette2D & (
  | {
    /** Byte or integer sources: the value is the palette column; rg8 sources take the row from their second channel. */
    readonly mode: 'index';
  }
  | {
    /** The value between `min` and `max` walks along one palette row. */
    readonly mode: 'range';
    /** Source value drawn with the row's first texel. Finite, below `max`. */
    readonly min: number;
    /** Source value drawn with the row's last texel. */
    readonly max: number;
    /** Palette row, from 0 to the palette's height minus one. @default 0 */
    readonly row?: number;
    /** Between palette texels. @default 'nearest' */
    readonly filter?: 'nearest' | 'linear';
  }
);

/**
 * A colour map made by `createColorMap`. Sprites and chunked surfaces take it as their `colorMap`; sprites that draw
 * one map over one source texture batch together.
 */
export interface ColorMap2D {
  readonly palette: Texture2D;
  readonly emissionPalette: Texture2D | undefined;
  readonly mode: 'index' | 'range';
  /**
   * Moves a range map's bounds in every sprite and surface that draws it, from the next render. Validates like
   * `createColorMap` and allocates nothing.
   */
  setRange(min: number, max: number): void;
}

/** Internal: what a scene asks of a map. The map validates and makes a record per source texture. */
export interface ColorMapSource2D extends ColorMap2D {
  readonly sceneEffects: typeof import('./scene-effects.ts')['createSceneEffects'];
  record<R extends ColorMapTexture>(format: TextureFormat2D, textures: ReadonlyMap<Texture2D, R>): ColorMapRecord<R>;
  /** Called once the scene bound the record; setRange writes it from then on. */
  retain<R extends ColorMapTexture>(record: ColorMapRecord<R>, backend: ColorMapBackend<R> | undefined): void;
  release<R extends ColorMapTexture>(record: ColorMapRecord<R>): void;
}

export interface ColorMapTexture extends Texture2D {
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

/** Colour-map shader variants by how they read the source: bit 0 filters floats, bit 1 loads r16uint integers. */
export const MAP_FLOAT = 1, MAP_UINT = 2;

/** Only the data formats declared for a scene have compiled colour-map variants. */
export function checkColorMap(formats: readonly TextureFormat2D[] | undefined, format: TextureFormat2D): void {
  if (format !== 'rgba8' && !formats?.includes(format)) fail(`2D scene: colour maps over ${format} textures were not declared`);
}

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
