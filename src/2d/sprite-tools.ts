import type { Group2D } from './sprite-objects.ts';
import { fail } from '../core/assert.ts';
import type { Engine2D } from './engine.ts';
import { validRegion, type Scene2D, type SpriteOptions2D, type Texture2D } from './scene.ts';

export interface GroupOptions2D {
  /** Horizontal position in world units, positive to the right. @default 0 */
  x?: number;
  /** Vertical position in world units, positive downward. @default 0 */
  y?: number;
  /** Clockwise radians around the group's local origin. @default 0 */
  rotation?: number;
  /** Uniform positive scale, preserving the local angles. @default 1 */
  scale?: number;
}

const LIMIT = 2 ** 128 - 2 ** 103;

function createGroup(scene: Scene2D, options: GroupOptions2D): Group2D {
  const group = scene.addGroup();
  group.x = options.x ?? 0;
  group.y = options.y ?? 0;
  group.scale = options.scale ?? 1;
  group.rotation = options.rotation ?? 0;
  return group;
}

/** One atlas region drawn across a local rectangle, starting at the group's origin. */
export interface PanelOptions2D extends GroupOptions2D,
  Pick<SpriteOptions2D, 'texture' | 'region' | 'layer' | 'tint' | 'alpha' | 'blend' | 'emission' | 'hook' | 'colorMap'> {
  width: number;
  height: number;
}

export interface NineSliceOptions2D extends PanelOptions2D {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TileOptions2D extends PanelOptions2D {
  /** Pixel within the source tile under the top-left corner. Signed offsets wrap. @default 0 */
  offsetX?: number;
  /** Signed vertical tile offset in texels. @default 0 */
  offsetY?: number;
}

function sourceRect(options: PanelOptions2D) {
  const { texture, width, height } = options;
  const region = options.region ?? { x: 0, y: 0, width: texture.width, height: texture.height };
  if (!validRegion(texture, region.x, region.y, region.width, region.height) ||
    !(width > 0 && width < LIMIT && height > 0 && height < LIMIT)) {
    fail('2D panel: expected a valid source region and positive dimensions');
  }
  return region;
}

function part(
  group: Group2D, options: PanelOptions2D, x: number, y: number, width: number, height: number,
  sx: number, sy: number, sw: number, sh: number,
): void {
  if (width <= 0 || height <= 0 || sw === 0 || sh === 0) return;
  const { texture, layer, tint, alpha, blend, emission, hook, colorMap } = options;
  group.addSprite({ texture, x, y, width, height, region: { x: sx, y: sy, width: sw, height: sh },
    layer, tint, alpha, blend, emission, hook, colorMap });
}

function borders(size: number, before: number, after: number): number[] {
  const sum = before + after;
  if (size >= sum) return [0, before, size - after, size];
  // At small sizes collapse the centre and share the axis in proportion to the two borders.
  const split = before / sum * size;
  return [0, split, split, size];
}

/** Up to nine ordinary quads. Corners keep their source size while the centre and edges stretch. */
export function nineSlice(scene: Scene2D, options: NineSliceOptions2D): Group2D {
  const source = sourceRect(options);
  const { width, height, left, top, right, bottom } = options;
  if (![left, top, right, bottom].every(edge => Number.isInteger(edge) && edge >= 0) ||
    left + right >= source.width || top + bottom >= source.height) {
    fail('2D nine-slice: expected non-negative integer borders leaving a source centre');
  }
  const xs = borders(width, left, right), ys = borders(height, top, bottom);
  const us = borders(source.width, left, right), vs = borders(source.height, top, bottom);
  const group = createGroup(scene, options);
  try {
    for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) {
      part(group, options, xs[i], ys[j], xs[i + 1] - xs[i], ys[j + 1] - ys[j],
        source.x + us[i], source.y + vs[j], us[i + 1] - us[i], vs[j + 1] - vs[j]);
    }
    return group;
  } catch (error) {
    group.remove();
    throw error;
  }
}

/** Repeat a texture region at one world unit per texel and crop the partial tiles on all four sides. */
export function tile(scene: Scene2D, options: TileOptions2D): Group2D {
  const source = sourceRect(options);
  const { width, height, offsetX = 0, offsetY = 0 } = options;
  if (![width, height, offsetX, offsetY].every(Number.isSafeInteger)) {
    fail('2D tile: dimensions and offsets must be safe integers');
  }
  const startX = (offsetX % source.width + source.width) % source.width;
  const startY = (offsetY % source.height + source.height) % source.height;
  const group = createGroup(scene, options);
  try {
    for (let y = 0, v = startY; y < height; v = 0) {
      const h = Math.min(height - y, source.height - v);
      for (let x = 0, u = startX; x < width; u = 0) {
        const w = Math.min(width - x, source.width - u);
        part(group, options, x, y, w, h, source.x + u, source.y + v, w, h);
        x += w;
      }
      y += h;
    }
    return group;
  } catch (error) {
    group.remove();
    throw error;
  }
}

type Bytes = Uint8Array | Uint8ClampedArray;

export interface SpriteMaskOptions2D {
  width: number;
  height: number;
  /** Straight-alpha RGBA8 source. Kept by reference and reread on update. */
  data: Bytes;
  /** One linear coverage byte per texel, 0 transparent to 255 unchanged. */
  coverage: Bytes;
  /** Optional scene whose point picks should see the combined alpha. @default none */
  picking?: Scene2D;
  /** Ignore texels at or below this alpha when picking. @default 0 */
  threshold?: number;
}

export interface SpriteMask2D {
  readonly texture: Texture2D;
  update(coverage: Bytes): void;
  destroy(): void;
}

function bytes(value: Bytes, count: number): boolean {
  return (value instanceof Uint8Array || value instanceof Uint8ClampedArray) && value.length === count;
}

/** Compose coverage into a dedicated straight-alpha texture, compatible with the stock and multi-texture pipelines. */
export function createMask2D(engine: Engine2D, options: SpriteMaskOptions2D): SpriteMask2D {
  const { width, height, data, picking, threshold = 0 } = options;
  const count = width * height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || !bytes(data, 4 * count)) {
    fail('2D sprite mask: expected a positive size and a matching RGBA8 source');
  }
  const pixels = new Uint8Array(count * 4);
  function compose(coverage: Bytes): void {
    if (!bytes(coverage, count) || !bytes(data, 4 * count)) fail('2D sprite mask: expected one coverage byte per source texel');
    for (let i = 0, j = 0; i < count; i++, j += 4) {
      pixels[j] = data[j]; pixels[j + 1] = data[j + 1]; pixels[j + 2] = data[j + 2];
      pixels[j + 3] = Math.round(data[j + 3] * coverage[i] / 255);
    }
  }
  compose(options.coverage);
  const allocate = engine.createTexture;
  const texture = allocate({ width, height, data: pixels });
  try {
    picking?.setHitMask(texture, pixels, threshold);
  } catch (error) {
    engine.destroyTexture(texture);
    throw error;
  }
  let closed = false;
  return {
    texture,
    update(coverage) {
      if (closed) fail('2D sprite mask was destroyed');
      compose(coverage);
      engine.writeTexture(texture, pixels);
      if (!picking?.destroyed) picking?.setHitMask(texture, pixels, threshold);
    },
    destroy() {
      if (closed) return;
      engine.destroyTexture(texture);
      closed = true;
    },
  };
}
