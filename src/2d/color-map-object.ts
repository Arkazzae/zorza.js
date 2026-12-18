import { fail } from '../core/assert.ts';
import { finite32 } from './camera.ts';
import { createSceneEffects } from './scene-effects.ts';
import type {
  ColorMap2D, ColorMapBackend, ColorMapOptions2D, ColorMapRecord, ColorMapSource2D, ColorMapTexture,
} from './color-map.ts';
import type { Texture2D } from './scene.ts';
import type { TextureFormat2D } from './texture-formats.ts';

const INDEX = 0, INDEX_RG = 1, RANGE_NEAREST = 2, RANGE_LINEAR = 3;

/**
 * Makes a colour map for sprites over data textures and for chunked surfaces. Imported beside the engine, so a game
 * without colour maps downloads none of this. Checks the mode, range, row and filter at once; the palette's owner and
 * the source format are checked when a sprite takes the map.
 */
export function createColorMap(options: ColorMapOptions2D): ColorMap2D {
  return new ColorMap(options);
}

class ColorMap implements ColorMapSource2D {
  readonly palette: Texture2D;
  readonly emissionPalette: Texture2D | undefined;
  readonly mode: 'index' | 'range';
  /** Internal: a scene's first colour-mapped sprite makes the scene's effects through this, so a scene without effects loads none. */
  readonly sceneEffects = createSceneEffects;
  /** Lookup code, row, minimum and reciprocal span; index maps fill the code per source format. */
  readonly #words = new Float32Array(4);
  readonly #records: ColorMapRecord<ColorMapTexture>[] = [];
  readonly #backends: (ColorMapBackend<ColorMapTexture> | undefined)[] = [];

  constructor(options: ColorMapOptions2D) {
    const { palette, emissionPalette, mode } = options;
    this.palette = palette;
    this.emissionPalette = emissionPalette;
    if (options.mode === 'range') {
      const row = options.row ?? 0;
      if (!Number.isInteger(row) || row < 0 || row >= palette?.height ||
        (options.filter !== undefined && options.filter !== 'nearest' && options.filter !== 'linear')) {
        fail('2D colour map: invalid row or filter');
      }
      writeRange(this.#words, options.min, options.max);
      this.#words[0] = options.filter === 'linear' ? RANGE_LINEAR : RANGE_NEAREST;
      this.#words[1] = row;
    } else if (mode !== 'index') {
      fail('2D colour map: unknown mode');
    }
    this.mode = mode;
  }

  setRange(min: number, max: number): void {
    const words = this.#words;
    if (this.mode !== 'range') fail('2D colour map: bounds apply to range mode only');
    writeRange(words, min, max);
    const records = this.#records, backends = this.#backends;
    for (let i = 0; i < records.length; i++) {
      const target = records[i].words;
      target[2] = words[2]; target[3] = words[3];
      backends[i]?.writeColorMap(records[i]);
    }
  }

  record<R extends ColorMapTexture>(format: TextureFormat2D, textures: ReadonlyMap<Texture2D, R>): ColorMapRecord<R> {
    const palette = textures.get(this.palette);
    if (!palette || palette.renderTarget || (palette.format ?? 'rgba8') !== 'rgba8') fail('2D colour map: expected an owned RGBA8 palette');
    const emission = this.emissionPalette === undefined ? null : textures.get(this.emissionPalette);
    if (emission !== null && (!emission || emission.format !== 'r8' || emission.width !== palette.width || emission.height !== palette.height)) {
      fail('2D colour map: expected an owned r8 emission palette matching the colour palette dimensions');
    }
    if (format === 'rgba8') fail('2D colour map: expected a data texture');
    const words = this.#words.slice();
    if (this.mode === 'index') {
      if (format === 'r32float') fail('2D colour map: index mode requires a byte or integer source');
      words[0] = format === 'rg8' ? INDEX_RG : INDEX;
    }
    return { kind: 'map', palette, emission: emission ?? null, words };
  }

  retain<R extends ColorMapTexture>(record: ColorMapRecord<R>, backend: ColorMapBackend<R> | undefined): void {
    this.#records.push(record);
    this.#backends.push(backend as ColorMapBackend<ColorMapTexture> | undefined);
  }

  release<R extends ColorMapTexture>(record: ColorMapRecord<R>): void {
    const records = this.#records, backends = this.#backends, i = records.indexOf(record);
    if (i < 0) return;
    const last = records.length - 1;
    records[i] = records[last]; backends[i] = backends[last];
    records.pop(); backends.pop();
  }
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
