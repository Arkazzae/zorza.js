// Public types of 2D text (docs/reference/api/2d.md, Text). Types only: the code lives in the text-*.ts modules,
// which load at engine creation when the engine declares `text: true`.

import type { Engine2D } from './engine.ts';
import type { Scene2D, SceneOptions2D, Texture2D } from './scene.ts';
import type { Item2D, Tint2D } from './sprite-objects.ts';
import type { BlendMode2D } from './shapes.ts';

/** A font the engine owns: glyphs rasterized on demand, or a prebuilt bitmap font. */
export interface Font2D { readonly kind: 'dynamic' | 'bitmap' }

/** Glyphs rasterized on demand with Canvas 2D into atlas pages the font owns. */
export interface DynamicFontOptions2D {
  /** Font source. @default 'dynamic' */
  kind?: 'dynamic';
  /** A CSS font-family list, such as `'Inter, system-ui, sans-serif'`. Load a web font before text first draws with it. */
  family: string;
  /** CSS font weight from 1 to 1000. Defaults to 400. @default 400 */
  weight?: number;
  /** CSS font style. @default 'normal' */
  style?: 'normal' | 'italic' | 'oblique';
  /** Atlas page edge in texels, a power of two from 64 to the GPU limit. Defaults to 1024 or the limit if smaller. @default min(1024, GPU limit) */
  pageSize?: number;
  /** Most atlas pages, from 1 to 16. Defaults to 4. @default 4 */
  maxPages?: number;
  /** Replaces Canvas 2D, for example in Node, where there is none. @default Canvas 2D */
  rasterizer?: GlyphRasterizer2D;
}

/** One glyph of a bitmap font, in texels of its page. The field names follow the AngelCode BMFont format. */
export interface BitmapGlyph2D {
  /** Unicode code point. */
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** From the pen position to the glyph's left edge. */
  xoffset: number;
  /** From the top of the line to the glyph's top edge. */
  yoffset: number;
  xadvance: number;
  /** Index into `pages`. Defaults to 0. @default 0 */
  page?: number;
}

/** A pen adjustment between two code points, in texels. */
export interface BitmapKerning2D { first: number; second: number; amount: number }

/** A prebuilt atlas and its glyph table, checked as untrusted input. */
export interface BitmapFontOptions2D {
  kind: 'bitmap';
  /** RGBA8 textures of this engine, at most 16. Glyphs draw their colour multiplied by the text colour. */
  pages: readonly Texture2D[];
  /** Em size the glyphs were drawn at, in texels: text of this size draws them one texel per world unit. */
  size: number;
  /** Distance between baselines in texels. */
  lineHeight: number;
  /** From the top of a line to its baseline, in texels. */
  base: number;
  /** At most 65,536 glyphs with distinct ids. */
  chars: readonly BitmapGlyph2D[];
  /** At most 262,144 pairs; pairs that name a missing glyph are ignored. @default [] */
  kernings?: readonly BitmapKerning2D[];
}

export type FontOptions2D = DynamicFontOptions2D | BitmapFontOptions2D;

/** What a rasterizer measures, in pixels, as Canvas 2D's `measureText` reports it. */
export interface GlyphMetrics2D {
  /** Pen advance. */
  advance: number;
  /** Ink extent left of the origin (positive to the left), right of it, above the baseline and below it. */
  left: number;
  right: number;
  ascent: number;
  descent: number;
  /** The font's ascent and descent, which set the default line height. Use NaN for unavailable font bounds. */
  fontAscent: number;
  fontDescent: number;
}

/** Rasterizes text for a dynamic font. `font` is a CSS font shorthand whose size is in device pixels. */
export interface GlyphRasterizer2D {
  measure(font: string, text: string, out: GlyphMetrics2D): void;
  /**
   * Draws `count` texts in white on a transparent `width` × `height` surface, each with its alphabetic baseline origin
   * at (xs[i], ys[i]), and returns the surface as RGBA8 bytes with straight alpha, top row first.
   */
  draw(font: string, texts: readonly string[], xs: ArrayLike<number>, ys: ArrayLike<number>, count: number,
    width: number, height: number): Uint8Array | Uint8ClampedArray;
}

export type TextAlign2D = 'left' | 'center' | 'right';

export interface TextOptions2D {
  font: Font2D;
  /** Initial contents of the label. @default '' */
  text?: string;
  /** World position of the pivot. @default 0 */
  x?: number;
  /** Vertical position in world units, positive downward. @default 0 */
  y?: number;
  /** Em size in world units. Defaults to 16, or a bitmap font's own size. @default 16 or the bitmap font size */
  size?: number;
  /** Defaults to white. @default 0xffffff */
  tint?: Tint2D;
  /** Opacity from 0 to 1. @default 1 */
  alpha?: number;
  /** Aligns lines within the block: `maxWidth` when it is set, otherwise the widest line. @default 'left' */
  align?: TextAlign2D;
  /** Wraps lines wider than this many world units. @default Infinity */
  maxWidth?: number;
  /** Distance between baselines in world units. Defaults to the font's line height at this size. @default font line height */
  lineHeight?: number;
  /** Extra advance after each character, in world units. @default 0 */
  letterSpacing?: number;
  /** Signed 32-bit draw order. Higher values draw later. @default 0 */
  layer?: number;
  /** Normalized anchor within the laid-out block on both axes, defaults to its top-left corner. @default 0 */
  anchor?: number;
  /** Horizontal anchor from 0 to 1. @default anchor */
  anchorX?: number;
  /** Vertical anchor from 0 to 1. @default anchor */
  anchorY?: number;
  /** Clockwise radians around the anchor. @default 0 */
  rotation?: number;
  /** Draw and pick the item while its ancestors are visible. @default true */
  visible?: boolean;
  /** A blend mode declared on the scene. @default 'alpha' */
  blend?: BlendMode2D;
  /** Nonnegative glow strength. Positive values need scene emission. @default 0 */
  emission?: number;
  /** Glyph slots to reserve, so later longer text keeps its painter order without growing. Defaults to the text's length. @default 0 */
  capacity?: number;
}

/** A scene that declared `textCapacity`. */
export interface TextScene2D extends Scene2D {
  addText(options: TextOptions2D): Text2D;
}

/** A text label: an item with its text and its pose. */
export interface Text2D extends Item2D {
  text: string;
  /** Shows `value` with `fractionDigits` (0 to 9) digits after the point, formatted without allocating. */
  setNumber(value: number, fractionDigits?: number): void;
  /** Shows `count` code points from `codes`, read without allocating. */
  setCodes(codes: ArrayLike<number>, count?: number): void;
  /**
   * The size of the laid-out block (lines, wrapping and letter spacing included) in world units, before the scale of
   * the label's groups. It lays the text out at once, so call it when the text changes rather than every frame.
   */
  measure(out?: { width: number; height: number }): { width: number; height: number };
  x: number;
  y: number;
  rotation: number;
}

export interface TextSceneOptions2D extends SceneOptions2D {
  /** Most text items alive at once. @default 32 */
  textCapacity?: number;
  /** Glyph slots shared by the scene's text items. Defaults to 16 per text item. @default 16 * textCapacity */
  glyphCapacity?: number;
}

/** An engine created with `text: true`. */
export interface TextEngine2D extends Engine2D {
  createFont(options: FontOptions2D): Font2D;
  /** Fails while a text item uses the font. Releases a dynamic font's atlas pages; a bitmap font's pages stay the caller's. */
  destroyFont(font: Font2D): void;
  createScene(options?: TextSceneOptions2D): TextScene2D;
}
