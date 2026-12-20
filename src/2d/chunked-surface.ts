import { fail } from '../core/assert.ts';
import { finite32 } from './camera.ts';
import type { ColorMap2D } from './color-map.ts';
import { checkColorMap } from './scene-effects.ts';
import type { Engine2D, PixelLayout2D } from './engine.ts';
import { DrawScene, validRegion, type Region2D, type Scene2D, type Texture2D } from './scene.ts';
import type { Sprite2D } from './sprite-objects.ts';
import { checkTexturePixels, textureFormatInfo, type Pixels2D, type TextureFormat2D } from './texture-formats.ts';

export interface ChunkedSurfaceOptions2D {
  width: number;
  height: number;
  /** Side of each dirty tile in texels. */
  tileSize: number;
  format?: TextureFormat2D;
  /** An optional tightly packed backing array. The surface keeps this reference. */
  data?: Pixels2D;
  /** Top-left position of the surface at one world unit per texel. */
  x?: number;
  y?: number;
  layer?: number;
  /** Required for a data texture. Shared across all the page sprites. */
  colorMap?: ColorMap2D;
  /** An optional lower texture edge for finer page culling. */
  pageLimit?: number;
}

export interface ChunkedSurface2D {
  readonly data: Pixels2D;
  readonly width: number;
  readonly height: number;
  readonly tileSize: number;
  readonly pageCount: number;
  /** Marks all tiles that overlap a rectangle in surface texels. */
  markDirty(x: number, y: number, width: number, height: number): void;
  /** Uploads coalesced dirty runs and returns the number of submitted texture bytes. */
  flush(): number;
  destroy(): void;
}

type SurfaceEngine = Pick<Engine2D, 'createTexture' | 'destroyTexture' | 'writeTextureRegion'>;
type SurfaceScene = Pick<Scene2D, 'addSprite' | 'destroyed'>;

interface Page {
  readonly texture: Texture2D;
  readonly sprite: Sprite2D;
  readonly tileX: number;
  readonly tileY: number;
  readonly columns: number;
  readonly rows: number;
}

function allocate(format: TextureFormat2D, width: number, height: number): Pixels2D {
  const size = width * height;
  if (format === 'r16uint') return new Uint16Array(size);
  if (format === 'r32float') return new Float32Array(size);
  return new Uint8Array(size * textureFormatInfo(format).bytesPerTexel);
}

/**
 * A large texture split into pages of sprites in `scene`, whose dirty tiles upload on `flush()`. Imported beside the
 * engine, so a game without chunked surfaces downloads none of this code.
 */
export function createChunkedSurface(scene: Scene2D, options: ChunkedSurfaceOptions2D): ChunkedSurface2D {
  const link = scene instanceof DrawScene ? scene.link : null;
  if (!link) fail('2D scene is destroyed or belongs to another engine');
  link.check(scene as DrawScene);
  // Before any page texture exists; addSprite would fail too, after the surface had made its pages.
  if (options?.colorMap !== undefined) checkColorMap((scene as DrawScene).mapFormats, options.format ?? 'rgba8');
  return buildChunkedSurface(link.engine as SurfaceEngine, scene, options, link.limit, link.gone);
}

/** Surface pages stay in the engine's existing texture and sprite lifetime tables. */
export function buildChunkedSurface(
  engine: SurfaceEngine, scene: SurfaceScene, options: ChunkedSurfaceOptions2D,
  textureLimit: number, engineDestroyed: () => boolean,
): ChunkedSurface2D {
  const {
    width, height, tileSize, format = 'rgba8', x = 0, y = 0, layer = 0, colorMap,
    pageLimit = textureLimit,
  } = options;
  const bytes = textureFormatInfo(format).bytesPerTexel, stride = width * bytes;
  // This is the public engine factory, whose textures are registered in the backend ledger.
  const allocatePageTexture = engine.createTexture;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
    !Number.isSafeInteger(stride * height) || stride > 0xffff_ffff ||
    !Number.isInteger(tileSize) || tileSize < 1 || !Number.isInteger(pageLimit) ||
    pageLimit > textureLimit || pageLimit < tileSize) {
    fail('2D chunked surface: invalid size, tile size or page limit');
  }
  if (!finite32(Math.abs(x) + width) || !finite32(Math.abs(y) + height) || (layer | 0) !== layer) {
    fail('2D chunked surface: invalid position or layer');
  }
  if ((format !== 'rgba8') !== (colorMap !== undefined)) fail('2D chunked surface: a data format requires a colour map');
  const data = options.data ?? allocate(format, width, height);
  if (options.data) checkTexturePixels(data, width, height, format);
  const columns = Math.ceil(width / tileSize), rows = Math.ceil(height / tileSize);
  const tilesPerPage = Math.floor(pageLimit / tileSize);
  const size = { width, height };
  const region: Region2D = { x: 0, y: 0, width: 0, height: 0 };
  const layout: PixelLayout2D = { offset: 0, bytesPerRow: stride };
  const dirty = new Uint32Array(Math.ceil(columns * rows / 32));
  const pages: Page[] = [];
  let dirtyCount = 0, destroyed = false;

  function mark(tile: number): void {
    const word = Math.floor(tile / 32), bit = 1 << (tile % 32);
    if ((dirty[word] & bit) === 0) {
      dirty[word] |= bit;
      dirtyCount++;
    }
  }

  function marked(tile: number): boolean {
    return (dirty[Math.floor(tile / 32)] & (1 << (tile % 32))) !== 0;
  }

  function clear(tile: number): void {
    dirty[Math.floor(tile / 32)] &= ~(1 << (tile % 32));
    dirtyCount--;
  }

  function checkOpen(): void {
    if (destroyed || scene.destroyed || engineDestroyed()) fail('2D chunked surface was destroyed');
  }

  function destroyPages(): void {
    for (let i = pages.length - 1; i >= 0; i--) {
      const page = pages[i];
      if (!scene.destroyed) page.sprite.remove();
      engine.destroyTexture(page.texture);
    }
    pages.length = 0;
  }

  function uploadPage(page: Page, x0: number, x1: number, y0: number, y1: number): number {
    const x = x0 * tileSize, y = y0 * tileSize;
    region.x = x - page.tileX * tileSize;
    region.y = y - page.tileY * tileSize;
    region.width = Math.min(width, x1 * tileSize) - x;
    region.height = Math.min(height, y1 * tileSize) - y;
    layout.offset = y * stride + x * bytes;
    engine.writeTextureRegion(page.texture, region, data, layout);
    return region.width * region.height * bytes;
  }

  try {
    for (let ty = 0; ty < rows; ty += tilesPerPage) {
      for (let tx = 0; tx < columns; tx += tilesPerPage) {
        const tilesX = Math.min(tilesPerPage, columns - tx), tilesY = Math.min(tilesPerPage, rows - ty);
        const pageWidth = Math.min(width - tx * tileSize, tilesX * tileSize);
        const pageHeight = Math.min(height - ty * tileSize, tilesY * tileSize);
        const texture = allocatePageTexture({ width: pageWidth, height: pageHeight, format });
        let sprite: Sprite2D;
        try {
          sprite = scene.addSprite({ texture, x: x + tx * tileSize, y: y + ty * tileSize, layer, colorMap });
        } catch (problem) {
          engine.destroyTexture(texture);
          throw problem;
        }
        const page = { texture, sprite, tileX: tx, tileY: ty, columns: tilesX, rows: tilesY };
        pages.push(page);
        if (options.data) uploadPage(page, tx, tx + tilesX, ty, ty + tilesY);
      }
    }
  } catch (problem) {
    destroyPages();
    throw problem;
  }

  return {
    data, width, height, tileSize, pageCount: pages.length,
    markDirty(x, y, w, h) {
      checkOpen();
      if (!validRegion(size, x, y, w, h, 0)) {
        fail('2D chunked surface: dirty rectangle lies outside the surface');
      }
      if (!w || !h) return;
      const left = Math.floor(x / tileSize), right = Math.ceil((x + w) / tileSize);
      const top = Math.floor(y / tileSize), bottom = Math.ceil((y + h) / tileSize);
      for (let ty = top; ty < bottom; ty++) {
        const row = ty * columns;
        for (let tx = left; tx < right; tx++) mark(row + tx);
      }
    },
    flush() {
      checkOpen();
      let uploaded = 0;
      for (let i = 0; i < pages.length && dirtyCount; i++) {
        const page = pages[i], right = page.tileX + page.columns, bottom = page.tileY + page.rows;
        for (let y = page.tileY; y < bottom && dirtyCount; y++) {
          const row = y * columns;
          let x = page.tileX;
          while (x < right) {
            if (!marked(row + x)) {
              x++;
              continue;
            }
            const start = x++;
            while (x < right && marked(row + x)) x++;
            uploaded += uploadPage(page, start, x, y, y + 1);
            // Preserve a run for retry if the renderer rejected the upload above.
            for (let tile = start; tile < x; tile++) clear(row + tile);
          }
        }
      }
      return uploaded;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (!engineDestroyed()) destroyPages();
      pages.length = 0;
    },
  };
}
