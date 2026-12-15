// Public types of 2D text (docs/reference/api/2d.md, Text). Types only: the code lives in the text-*.ts modules,
// which load at engine creation when the engine declares `text: true`.

import type { Engine2D } from './engine.ts';
import type { Color2D, Scene2D, SceneOptions2D, Texture2D } from './scene.ts';
import type { BlendMode2D } from './shapes.ts';

/** A font the engine owns: glyphs rasterized on demand, or a prebuilt bitmap font. */
export interface Font2D { readonly kind: 'dynamic' | 'bitmap' }

/** Glyphs rasterized on demand with Canvas 2D into atlas pages the font owns. */
export interface DynamicFontOptions2D {
  kind?: 'dynamic';
  /** A CSS font-family list, such as `'Inter, system-ui, sans-serif'`. Load a web font before text first draws with it. */
  family: string;
  /** CSS font weight from 1 to 1000. Defaults to 400. */
  weight?: number;
  style?: 'normal' | 'italic' | 'oblique';
  /** Atlas page edge in texels, a power of two from 64 to the GPU limit. Defaults to 1024 or the limit if smaller. */
  pageSize?: number;
  /** Most atlas pages, from 1 to 16. Defaults to 4. */
  maxPages?: number;
  /** Replaces Canvas 2D, for example in Node, where there is none. */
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
  /** Index into `pages`. Defaults to 0. */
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
  /** At most 262,144 pairs; pairs that name a missing glyph are ignored. */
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
  /** The font's ascent and descent, which set the default line height. */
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
  text?: string;
  /** World position of the pivot. */
  x?: number;
  y?: number;
  /** Em size in world units. Defaults to 16, or a bitmap font's own size. */
  size?: number;
  /** Linear RGB with straight alpha. Defaults to opaque white. */
  color?: Color2D;
  /** Aligns lines within the block: `maxWidth` when it is set, otherwise the widest line. */
  align?: TextAlign2D;
  /** Wraps lines wider than this many world units. */
  maxWidth?: number;
  /** Distance between baselines in world units. Defaults to the font's line height at this size. */
  lineHeight?: number;
  /** Extra advance after each character, in world units. */
  letterSpacing?: number;
  layer?: number;
  /** Normalized pivot within the laid-out block, defaults to its top-left corner. */
  pivotX?: number;
  pivotY?: number;
  /** Clockwise radians around the pivot. */
  angle?: number;
  blend?: BlendMode2D;
  emission?: number;
  /** Glyph slots to reserve, so later longer text keeps its painter order without growing. Defaults to the text's length. */
  capacity?: number;
}

/** A scene that declared `textCapacity`. Text handles also work with setTint, setLayer, setVisible, setBlend, setEmission and remove. */
export interface TextScene2D extends Scene2D {
  addText(options: TextOptions2D): number;
  setText(handle: number, text: string): void;
  /** Shows `value` with `fractionDigits` (0 to 9) digits after the point, formatted without allocating. */
  setTextNumber(handle: number, value: number, fractionDigits?: number): void;
  /** Shows `count` code points from `codes`, read without allocating. */
  setTextCodes(handle: number, codes: ArrayLike<number>, count?: number): void;
  /** Places the pivot and sets its clockwise angle in radians. */
  setTextPose(handle: number, x: number, y: number, angle?: number): void;
}

export interface TextSceneOptions2D extends SceneOptions2D {
  /** Most text items alive at once. */
  textCapacity?: number;
  /** Glyph slots shared by the scene's text items. Defaults to 16 per text item. */
  glyphCapacity?: number;
}

/** An engine created with `text: true`. */
export interface TextEngine2D extends Engine2D {
  createFont(options: FontOptions2D): Font2D;
  /** Fails while a text item uses the font. Releases a dynamic font's atlas pages; a bitmap font's pages stay the caller's. */
  destroyFont(font: Font2D): void;
  createScene(options: TextSceneOptions2D & { textCapacity: number }): TextScene2D;
  createScene(options?: SceneOptions2D): Scene2D;
}
