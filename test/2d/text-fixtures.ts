// A rasterizer with known metrics for the text tests (Node has no Canvas 2D). At P pixels: a space and 'i' advance
// P/4, every other code point P/2, and the pair "AV" kerns by −P/8. Ink spans from the origin to 0.1 P before the
// advance, 0.7 P above the baseline and 0.1 P below it (0.2 P for descenders). The font ascent is 0.8 P and its
// descent 0.2 P. draw() fills each text's ink box with opaque white and records the call.

import { createEngine2D } from '../../src/2d/engine.ts';
import type { GlyphMetrics2D, GlyphRasterizer2D, TextEngine2D } from '../../src/2d/text-types.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

export interface FakeRasterizer extends GlyphRasterizer2D {
  readonly fonts: string[];
  measured: number;
  draws: { font: string; texts: string[]; width: number; height: number }[];
}

export function pixels(font: string): number {
  const match = /(\d+(?:\.\d+)?)px/.exec(font);
  if (!match) throw new Error(`no size in ${font}`);
  return Number(match[1]);
}

export function advanceOf(text: string, px: number): number {
  let advance = 0;
  for (const c of text) advance += c === ' ' || c === 'i' ? px / 4 : px / 2;
  for (let i = 0; i + 1 < text.length; i++) if (text[i] === 'A' && text[i + 1] === 'V') advance -= px / 8;
  return advance;
}

export function fakeRasterizer(): FakeRasterizer {
  const fonts: string[] = [];
  const r: FakeRasterizer = {
    fonts, measured: 0, draws: [],
    measure(font: string, text: string, out: GlyphMetrics2D): void {
      r.measured++;
      if (!fonts.includes(font)) fonts.push(font);
      const px = pixels(font), ink = text.trim().length > 0;
      out.advance = advanceOf(text, px);
      out.left = 0;
      out.right = ink ? out.advance - 0.1 * px : 0;
      out.ascent = ink ? 0.7 * px : 0;
      out.descent = ink ? (/[gjpqy]/.test(text) ? 0.2 : 0.1) * px : 0;
      out.fontAscent = 0.8 * px;
      out.fontDescent = 0.2 * px;
    },
    draw(font, texts, xs, ys, count, width, height) {
      r.draws.push({ font, texts: texts.slice(0, count), width, height });
      const px = pixels(font), out = new Uint8Array(width * height * 4);
      for (let i = 0; i < count; i++) {
        const right = advanceOf(texts[i], px) - 0.1 * px;
        for (let y = Math.floor(ys[i] - 0.7 * px); y < Math.ceil(ys[i] + 0.1 * px); y++) {
          for (let x = Math.floor(xs[i]); x < Math.ceil(xs[i] + right); x++) {
            if (x >= 0 && y >= 0 && x < width && y < height) out.fill(255, (y * width + x) * 4, (y * width + x) * 4 + 4);
          }
        }
      }
      return out;
    },
  };
  return r;
}

export interface TextRig {
  readonly engine: TextEngine2D;
  readonly fake: FakeGl | null;
  destroy(): void;
}

/** A text engine on a fake backend, 64 × 48 CSS pixels at `ratio` backing pixels per CSS pixel. */
export async function textEngine(backend: 'webgpu' | 'webgl2', ratio = 1): Promise<TextRig> {
  const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
  const fake = gpu ? null : createFakeGl();
  const canvas = gpu?.canvas ?? new FakeCanvas(fake!.gl, 64, 48).canvas;
  const engine = await createEngine2D(canvas, { backend, text: true });
  engine.resize(64, 48, ratio);
  return {
    engine, fake,
    destroy() {
      engine.destroy();
      gpu?.restore();
    },
  };
}
