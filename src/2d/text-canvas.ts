// The Canvas 2D glyph rasterizer of dynamic fonts: an OffscreenCanvas, or a canvas element that is never attached to
// the document, so it works in workers and in an opaque-origin sandboxed iframe. Only atlas misses reach it.

import type { GlyphMetrics2D, GlyphRasterizer2D } from './text-types.ts';

type Context = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/** Null where there is no Canvas 2D (Node). */
export function canvasRasterizer(): GlyphRasterizer2D | null {
  let canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  if (typeof OffscreenCanvas === 'function') canvas = new OffscreenCanvas(64, 64);
  else if (typeof document === 'object' && document !== null && typeof document.createElement === 'function') canvas = document.createElement('canvas');
  const context = canvas?.getContext('2d', { willReadFrequently: true }) as Context | null | undefined;
  if (!canvas || !context) return null;
  const surface = canvas, ctx = context;
  let font = '';
  function setFont(css: string): void {
    if (css === font) return;
    ctx.font = css;
    font = css;
  }
  return {
    measure(css: string, text: string, out: GlyphMetrics2D): void {
      setFont(css);
      const m = ctx.measureText(text);
      out.advance = m.width;
      out.left = m.actualBoundingBoxLeft;
      out.right = m.actualBoundingBoxRight;
      out.ascent = m.actualBoundingBoxAscent;
      out.descent = m.actualBoundingBoxDescent;
      out.fontAscent = m.fontBoundingBoxAscent ?? NaN;
      out.fontDescent = m.fontBoundingBoxDescent ?? NaN;
    },
    draw(css, texts, xs, ys, count, width, height) {
      if (surface.width < width || surface.height < height) {
        // Resizing clears the context state.
        surface.width = Math.max(surface.width, width);
        surface.height = Math.max(surface.height, height);
        font = '';
      }
      setFont(css);
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      for (let i = 0; i < count; i++) ctx.fillText(texts[i], xs[i], ys[i]);
      return ctx.getImageData(0, 0, width, height).data;
    },
  };
}
