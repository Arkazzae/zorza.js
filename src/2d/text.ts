// 2D text (docs/reference/api/2d.md, Text): loaded by createEngine2D when the engine declares `text: true`. It adds
// createFont and destroyFont to the engine and gives the engine the scene class of scenes that declare text.

import { fail } from '../core/assert.ts';
import type { DrawScene, Texture2D, TextureRecord } from './scene.ts';
import { canvasRasterizer } from './text-canvas.ts';
import { BitmapFont, DynamicFont, type FontHost, type Glyph } from './text-font.ts';
import { LayoutScratch } from './text-layout.ts';
import { TextScene, type TextFont, type TextShared } from './text-scene.ts';
import type { Font2D, GlyphRasterizer2D, TextEngine2D } from './text-types.ts';

export interface TextSystem<R extends TextureRecord> {
  readonly Scene: typeof TextScene;
  /** Checks a scene's text capacities and returns its glyph slots (zero without text). */
  glyphs(textCapacity: number | undefined, glyphCapacity: number | undefined): number;
  attach<B>(scene: DrawScene<R, B>, spriteCapacity: number, textCapacity: number, glyphs: number): void;
}

/** Most glyph slots per scene: the scene's handle space holds them with its sprites and lines. */
const MAX_GLYPHS = 1 << 22;

export function attachText<R extends TextureRecord>(
  engine: TextEngine2D, textures: ReadonlyMap<Texture2D, R>, limit: number, checkOpen: () => void,
): TextSystem<R> {
  const fonts = new Map<Font2D, TextFont<R>>();
  const dynamic: DynamicFont<R>[] = [];
  // Both the placeholder and atlas pages use the engine factory, whose textures belong to the renderer ledger.
  const allocatePage = engine.createTexture;
  const placeholder = textures.get(allocatePage({ width: 1, height: 1 }))!;
  const segmenter = typeof Intl === 'object' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  const shared: TextShared<R> = { fonts, dynamic, placeholder, scratch: new LayoutScratch<Glyph<R>>(), segmenter, resets: 0 };
  const host: FontHost<R> = { engine, allocatePage, textures, limit };
  let canvas: GlyphRasterizer2D | null | undefined;

  engine.createFont = options => {
    checkOpen();
    if (typeof options !== 'object' || options === null) fail('2D font: expected font options');
    let font: TextFont<R>;
    if (options.kind === 'bitmap') {
      font = new BitmapFont(options, textures);
    } else if (options.kind === undefined || options.kind === 'dynamic') {
      let rasterizer = options.rasterizer;
      if (rasterizer === undefined) rasterizer = (canvas ??= canvasRasterizer()) ?? undefined;
      if (rasterizer === undefined) {
        fail('2D font: dynamic fonts need Canvas 2D (an OffscreenCanvas or a document); pass a rasterizer where there is none');
      }
      if (!rasterizer || typeof rasterizer.measure !== 'function' || typeof rasterizer.draw !== 'function') {
        fail('2D font: a rasterizer needs measure and draw functions');
      }
      font = new DynamicFont(options, host, rasterizer);
      dynamic.push(font);
    } else {
      fail('2D font: kind must be dynamic or bitmap');
    }
    const handle: Font2D = Object.freeze({ kind: font.kind });
    fonts.set(handle, font);
    return handle;
  };

  engine.destroyFont = handle => {
    checkOpen();
    const font = fonts.get(handle);
    if (!font) fail('2D font is destroyed or belongs to another engine');
    if (font.labels > 0) fail('2D font is still used by a text item');
    font.release();
    fonts.delete(handle);
    if (font.kind === 'dynamic') dynamic.splice(dynamic.indexOf(font), 1);
  };

  return {
    Scene: TextScene,
    glyphs(textCapacity, glyphCapacity) {
      if (textCapacity === undefined) {
        if (glyphCapacity !== undefined && glyphCapacity !== 0) fail('2D scene: glyphCapacity needs a textCapacity');
        return 0;
      }
      const glyphs = glyphCapacity ?? textCapacity * 16;
      if (!Number.isInteger(textCapacity) || textCapacity <= 0 || !Number.isInteger(glyphs) || glyphs < textCapacity || glyphs > MAX_GLYPHS) {
        fail('2D scene: textCapacity must be a positive integer, and glyphCapacity an integer from textCapacity to 4,194,304');
      }
      return glyphs;
    },
    attach<B>(scene: DrawScene<R, B>, spriteCapacity: number, textCapacity: number, glyphs: number) {
      (scene as TextScene<R, B>).attachText(shared, spriteCapacity, textCapacity, glyphs);
    },
  };
}
