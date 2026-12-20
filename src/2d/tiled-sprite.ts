import { fail } from '../core/assert.ts';
import { validRegion, type Scene2D } from './scene.ts';
import type { SpriteHookDesc2D } from './sprite-hook-record.ts';
import type { Sprite2D } from './sprite-objects.ts';
import type { TileOptions2D } from './sprite-tools.ts';

/** Register once in createEngine2D({ spriteHooks: [tiledSpriteHook] }). */
export const tiledSpriteHook: SpriteHookDesc2D = {
  name: 'tiledSpriteHook',
  params: { rect: 'vec4f', panel: 'vec4f' },
  // Divide at texel centers. A rounded-down quotient at an exact multiple
  // of the period would otherwise read the texel just outside the region.
  wgsl: `fn sprite(i: SpriteHookIn) -> vec4f {
    let point = floor(i.uv * i.params.panel.xy) + i.params.panel.zw + vec2f(0.5);
    let period = i.params.rect.zw;
    let wrapped = point - floor(point / period) * period;
    return textureLoad(source, vec2i(i.params.rect.xy + wrapped), 0);
  }`,
};

export type TiledSpriteOptions2D = Omit<TileOptions2D, 'hook' | 'colorMap' | 'blend' | 'emission' | 'tint' | 'alpha'>;

export interface TiledSprite2D {
  readonly sprite: Sprite2D;
  /** Absolute signed offsets in source texels, positive right and down. */
  setOffset(x: number, y: number): void;
  remove(): void;
}

function checkOffset(x: number, y: number): void {
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) fail('2D tiled sprite: expected safe integer offsets');
}

function wrap(value: number, period: number): number {
  const remainder = value % period;
  return remainder < 0 ? remainder + period : remainder || 0; // Canonicalize -0.
}

/** Repeat a nearest-sampled RGBA8 region across a single quad at one local unit per texel. */
export function addTiledSprite(scene: Scene2D, options: TiledSpriteOptions2D): TiledSprite2D {
  const { texture, width, height, offsetX = 0, offsetY = 0 } = options;
  const { x, y, width: w, height: h } = options.region ?? { x: 0, y: 0, width: texture.width, height: texture.height };
  if (!validRegion(texture, x, y, w, h)) fail('2D tiled sprite: invalid texture region');
  // Leave room for sub-texel interpolation in the fragment's float32 coordinates.
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 65536 || height > 65536) {
    fail('2D tiled sprite: expected integer dimensions from 1 to 65536');
  }
  checkOffset(offsetX, offsetY);
  const panel = [width, height, wrap(offsetX, w), wrap(offsetY, h)];
  const sampling = { rect: [x, y, w, h], panel };
  const sprite = scene.addSprite({ texture, width, height, x: options.x, y: options.y,
    layer: options.layer, scale: options.scale, rotation: options.rotation,
    hook: { name: tiledSpriteHook.name, params: sampling } });
  sprite.tiled = sampling;
  const params = sprite.params;
  let uploaded = true;
  return {
    sprite,
    setOffset(x, y) {
      checkOffset(x, y);
      const u = wrap(x, w), v = wrap(y, h);
      // Fractional scrolling rounded by the caller often repeats a texel.
      // Keep removal checks and retry a failed uniform write on the next call.
      if (uploaded && panel[2] === u && panel[3] === v && sprite.alive) return;
      uploaded = false;
      panel[2] = u;
      panel[3] = v;
      params.panel = panel;
      uploaded = true;
    },
    remove() { sprite.remove(); },
  };
}
