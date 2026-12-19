// Fonts of 2D text (docs/reference/api/2d.md, Text). A dynamic font measures and rasterizes glyphs on first use, one
// face per size in device pixels, into shelf-packed RGBA8 atlas pages it owns; a bitmap font is a validated glyph
// table over caller pages. Glyph lookups and cached kerning allocate nothing; a miss measures, places and queues the
// glyph, and flush() rasterizes each run of new glyphs on one shelf with one draw and one region upload.

import { fail } from '../core/assert.ts';
import type { Engine2D } from './engine.ts';
import type { Texture2D, TextureRecord } from './scene.ts';
import type {
  BitmapFontOptions2D, BitmapGlyph2D, BitmapKerning2D, DynamicFontOptions2D, GlyphMetrics2D, GlyphRasterizer2D,
} from './text-types.ts';

/** A glyph in face units: device pixels of a dynamic face, texels of a bitmap font. */
export class Glyph<R> {
  /** Dense per face, for kerning; −1 for a cluster or run, which does not kern. */
  readonly id: number;
  readonly advance: number;
  /** Ink box in texels; zero for a glyph without ink. */
  readonly width: number;
  readonly height: number;
  /** From the pen position on the baseline to the ink box's top-left corner. */
  readonly ox: number;
  readonly oy: number;
  readonly page: R | null;
  readonly u: number;
  readonly v: number;
  readonly uw: number;
  readonly vh: number;

  constructor(id: number, advance: number, width: number, height: number, ox: number, oy: number, page: R | null,
    u: number, v: number, uw: number, vh: number) {
    this.id = id; this.advance = advance; this.width = width; this.height = height; this.ox = ox; this.oy = oy;
    this.page = page; this.u = u; this.v = v; this.uw = uw; this.vh = vh;
  }
}

export interface Face<R> {
  /** Raster size in device pixels (dynamic), or the em size in texels (bitmap). */
  readonly px: number;
  readonly lineHeight: number;
  /** From the top of a line box of `lineHeight` to its baseline. */
  readonly baseline: number;
  glyph(code: number): Glyph<R>;
  /** A grapheme cluster or a run rasterized whole. */
  cluster(text: string): Glyph<R>;
  kern(a: Glyph<R>, b: Glyph<R>): number;
}

export interface FontHost<R extends TextureRecord> {
  readonly engine: Pick<Engine2D, 'writeTextureRegion' | 'destroyTexture'>;
  readonly allocatePage: Engine2D['createTexture'];
  readonly textures: ReadonlyMap<Texture2D, R>;
  /** Largest texture edge. */
  readonly limit: number;
}

function pairKern(table: Map<number, Map<number, number>>, a: number, b: number): number | undefined {
  return table.get(a)?.get(b);
}

function setPairKern(table: Map<number, Map<number, number>>, a: number, b: number, amount: number): void {
  let row = table.get(a);
  if (!row) table.set(a, row = new Map());
  row.set(b, amount);
}

// ---- Bitmap fonts ----

const MAX_CHARS = 65536;
const MAX_KERNINGS = 262144;
const MAX_PAGES = 16;
const BOUND = 65536;

function integerIn(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high;
}

function bounded(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= BOUND;
}

export class BitmapFont<R extends TextureRecord> implements Face<R> {
  readonly kind = 'bitmap';
  readonly px: number;
  readonly lineHeight: number;
  readonly baseline: number;
  readonly records: readonly R[];
  labels = 0;
  readonly generation = 0;
  readonly #glyphs = new Map<number, Glyph<R>>();
  readonly #kerning = new Map<number, Map<number, number>>();
  readonly #fallback: Glyph<R>;

  constructor(desc: BitmapFontOptions2D, textures: ReadonlyMap<Texture2D, R>) {
    const pages = desc.pages;
    if (!Array.isArray(pages) || pages.length < 1 || pages.length > MAX_PAGES) {
      fail('2D bitmap font: expected 1 to 16 RGBA8 pages of this engine');
    }
    const records: R[] = [];
    for (const page of pages as readonly Texture2D[]) {
      const record = textures.get(page);
      if (!record || (record.format ?? 'rgba8') !== 'rgba8' || record.renderTarget) {
        fail('2D bitmap font: expected 1 to 16 RGBA8 pages of this engine');
      }
      records.push(record);
    }
    const { size, lineHeight, base } = desc;
    if (!bounded(size) || !bounded(lineHeight) || !bounded(base) || size <= 0 || lineHeight <= 0) {
      fail('2D bitmap font: size, lineHeight and base must be finite, with a positive size and line height');
    }
    const chars = desc.chars, kernings = desc.kernings ?? [];
    if (!Array.isArray(chars) || chars.length > MAX_CHARS) fail('2D bitmap font: expected an array of at most 65,536 chars');
    if (!Array.isArray(kernings) || kernings.length > MAX_KERNINGS) fail('2D bitmap font: expected an array of at most 262,144 kernings');
    const glyphs = this.#glyphs;
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i] as Partial<BitmapGlyph2D> | null;
      if (typeof c !== 'object' || c === null) fail(`2D bitmap font: char ${i} is not an object`);
      const page = c.page ?? 0;
      if (!integerIn(c.id, 0, 0x10ffff) || !integerIn(page, 0, records.length - 1) || !integerIn(c.x, 0, BOUND) ||
        !integerIn(c.y, 0, BOUND) || !integerIn(c.width, 0, BOUND) || !integerIn(c.height, 0, BOUND) ||
        !bounded(c.xoffset) || !bounded(c.yoffset) || !bounded(c.xadvance)) {
        fail(`2D bitmap font: char ${i} needs an integer id, page and pixel rectangle and finite offsets and advance`);
      }
      const record = records[page];
      if (c.x + c.width > record.width || c.y + c.height > record.height) fail(`2D bitmap font: char ${i} lies outside its page`);
      if (glyphs.has(c.id)) fail(`2D bitmap font: duplicate char id ${c.id}`);
      const ink = c.width > 0 && c.height > 0;
      glyphs.set(c.id, new Glyph(glyphs.size, c.xadvance, ink ? c.width : 0, ink ? c.height : 0, c.xoffset, c.yoffset - base,
        ink ? record : null, c.x / record.width, c.y / record.height, c.width / record.width, c.height / record.height));
    }
    for (let i = 0; i < kernings.length; i++) {
      const k = kernings[i] as Partial<BitmapKerning2D> | null;
      if (typeof k !== 'object' || k === null || !integerIn(k.first, 0, 0x10ffff) || !integerIn(k.second, 0, 0x10ffff) || !bounded(k.amount)) {
        fail(`2D bitmap font: kerning ${i} needs two code points and a finite amount`);
      }
      const a = glyphs.get(k.first), b = glyphs.get(k.second);
      if (a && b) setPairKern(this.#kerning, a.id, b.id, k.amount);
    }
    this.px = size;
    this.lineHeight = lineHeight;
    this.baseline = base;
    this.records = records;
    this.#fallback = glyphs.get(0xfffd) ?? glyphs.get(0x3f) ?? new Glyph<R>(-1, 0, 0, 0, 0, 0, null, 0, 0, 0, 0);
    for (const record of records) record.users++;
  }

  glyph(code: number): Glyph<R> { return this.#glyphs.get(code) ?? this.#fallback; }

  cluster(text: string): Glyph<R> { return this.glyph(text.codePointAt(0) ?? 0x20); }

  kern(a: Glyph<R>, b: Glyph<R>): number { return a.id < 0 || b.id < 0 ? 0 : pairKern(this.#kerning, a.id, b.id) ?? 0; }

  release(): void { for (const record of this.records) record.users--; }
}

// ---- Dynamic fonts ----

/** Glyphs are separated by a transparent texel on every side. */
const PAD = 1;

interface Pending {
  readonly page: number;
  readonly shelf: number;
  /** Padded box in the atlas. */
  readonly x: number;
  readonly width: number;
  /** Baseline origin within the padded box. */
  readonly originX: number;
  readonly originY: number;
  readonly text: string;
  readonly font: string;
}

const NO_INK_PAGE = null;

export class DynamicFace<R extends TextureRecord> implements Face<R> {
  readonly px: number;
  readonly lineHeight: number;
  readonly baseline: number;
  readonly css: string;
  readonly #font: DynamicFont<R>;
  readonly #codes = new Map<number, Glyph<R>>();
  readonly #clusters = new Map<string, Glyph<R>>();
  readonly #kerning = new Map<number, Map<number, number>>();
  readonly #texts: string[] = [];

  constructor(font: DynamicFont<R>, px: number) {
    this.#font = font;
    this.px = px;
    this.css = `${font.style} ${font.weight} ${px}px ${font.family}`;
    const m = font.measure(this.css, ' ');
    const ascent = m.fontAscent > 0 ? m.fontAscent : 0.8 * px, descent = m.fontDescent >= 0 ? m.fontDescent : 0.2 * px;
    this.lineHeight = ascent + descent;
    this.baseline = ascent;
  }

  glyph(code: number): Glyph<R> {
    return this.#codes.get(code) ?? this.#make(String.fromCodePoint(code), code);
  }

  cluster(text: string): Glyph<R> {
    return this.#clusters.get(text) ?? this.#make(text, -1);
  }

  kern(a: Glyph<R>, b: Glyph<R>): number {
    if (a.id < 0 || b.id < 0) return 0;
    const cached = pairKern(this.#kerning, a.id, b.id);
    if (cached !== undefined) return cached;
    const pair = this.#texts[a.id] + this.#texts[b.id];
    // Quantized, so rounding noise in the measurements does not move pens.
    const amount = Math.round((this.#font.measure(this.css, pair).advance - a.advance - b.advance) * 64) / 64;
    setPairKern(this.#kerning, a.id, b.id, amount);
    return amount;
  }

  #make(text: string, code: number): Glyph<R> {
    const font = this.#font, m = font.measure(this.css, text);
    // The measured ink box, widened by a pixel for antialiasing.
    const x0 = Math.floor(-m.left) - 1, x1 = Math.ceil(m.right) + 1, y0 = Math.floor(-m.ascent) - 1, y1 = Math.ceil(m.descent) + 1;
    const width = x1 - x0, height = y1 - y0;
    const id = code < 0 ? -1 : this.#texts.length;
    let glyph: Glyph<R>;
    if (width <= 2 || height <= 2 || /^\s*$/.test(text)) {
      glyph = new Glyph<R>(id, m.advance, 0, 0, 0, 0, NO_INK_PAGE, 0, 0, 0, 0);
    } else {
      const placed = font.place(width + 2 * PAD, height + 2 * PAD, text, this.css, -x0, -y0);
      // A full atlas: the glyph draws nothing now and is not cached, and the caller resets the font.
      if (placed === null) return new Glyph<R>(-1, m.advance, 0, 0, 0, 0, NO_INK_PAGE, 0, 0, 0, 0);
      const size = font.pageSize, x = placed.x + PAD, y = placed.y + PAD;
      glyph = new Glyph<R>(id, m.advance, width, height, x0, y0, placed.record, x / size, y / size, width / size, height / size);
    }
    if (code < 0) {
      this.#clusters.set(text, glyph);
    } else {
      this.#codes.set(code, glyph);
      this.#texts.push(text);
    }
    return glyph;
  }
}

/** Atlas placement of a new glyph's padded box. */
export interface Placement<R> { readonly x: number; readonly y: number; readonly record: R }

export class DynamicFont<R extends TextureRecord> {
  readonly kind = 'dynamic';
  readonly family: string;
  readonly weight: number;
  readonly style: string;
  readonly pageSize: number;
  readonly maxPages: number;
  /** Raster sizes above this draw scaled up from it, so a glyph always fits a page. */
  readonly maxPx: number;
  /** Changes when the atlas is reset: glyphs of an older generation are gone. */
  generation = 0;
  /** A glyph found no room since the last reset. */
  full = false;
  labels = 0;
  readonly pages: Texture2D[] = [];
  readonly records: R[] = [];
  readonly #host: FontHost<R>;
  readonly #rasterizer: GlyphRasterizer2D;
  readonly #faces = new Map<number, DynamicFace<R>>();
  readonly #metrics: GlyphMetrics2D = { advance: 0, left: 0, right: 0, ascent: 0, descent: 0, fontAscent: 0, fontDescent: 0 };
  // Shelves: page, top, height and fill cursor; and each page's first free row.
  readonly #shelfPage: number[] = [];
  readonly #shelfY: number[] = [];
  readonly #shelfHeight: number[] = [];
  readonly #shelfX: number[] = [];
  readonly #pageTop: number[] = [];
  #pending: Pending[] = [];

  constructor(desc: DynamicFontOptions2D, host: FontHost<R>, rasterizer: GlyphRasterizer2D) {
    const { family, weight = 400, style = 'normal', maxPages = 4 } = desc;
    if (typeof family !== 'string' || family.length === 0 || family.length > 256 || /[;{}\n\r\\]/.test(family)) {
      fail('2D font: family must be a CSS font-family list of 1 to 256 characters');
    }
    if (!integerIn(weight, 1, 1000)) fail('2D font: weight must be an integer from 1 to 1000');
    if (style !== 'normal' && style !== 'italic' && style !== 'oblique') fail('2D font: style must be normal, italic or oblique');
    const pageSize = desc.pageSize ?? Math.min(1024, host.limit);
    if (!integerIn(pageSize, 64, host.limit) || (pageSize & (pageSize - 1)) !== 0) {
      fail('2D font: pageSize must be a power of two from 64 to the GPU texture limit');
    }
    if (!integerIn(maxPages, 1, MAX_PAGES)) fail('2D font: maxPages must be an integer from 1 to 16');
    this.family = family;
    this.weight = weight;
    this.style = style;
    this.pageSize = pageSize;
    this.maxPages = maxPages;
    this.maxPx = pageSize / 4;
    this.#host = host;
    this.#rasterizer = rasterizer;
  }

  /** The face rasterized at `px` device pixels, quantized to 1/16 pixel. */
  /**
   * The face of raster size key / 16 px, key being Math.max(1, Math.round(px * 16)): an integer rather than the size,
   * so that a call V8 does not inline boxes no number.
   */
  face(key: number): DynamicFace<R> {
    let face = this.#faces.get(key);
    if (!face) this.#faces.set(key, face = new DynamicFace(this, key / 16));
    return face;
  }

  measure(css: string, text: string): GlyphMetrics2D {
    const m = this.#metrics;
    this.#rasterizer.measure(css, text, m);
    const limit = this.pageSize;
    if (!(Math.abs(m.advance) <= limit && Math.abs(m.left) <= limit && Math.abs(m.right) <= limit &&
      Math.abs(m.ascent) <= limit && Math.abs(m.descent) <= limit &&
      (Number.isNaN(m.fontAscent) || Math.abs(m.fontAscent) <= limit) &&
      (Number.isNaN(m.fontDescent) || Math.abs(m.fontDescent) <= limit))) {
      fail('2D font: the rasterizer measured a non-finite glyph or one larger than an atlas page');
    }
    return m;
  }

  /** Reserves a padded box and queues its glyph for flush(); null when no page has room. */
  place(width: number, height: number, text: string, css: string, originX: number, originY: number): Placement<R> | null {
    const size = this.pageSize;
    if (width > size || height > size) fail('2D font: a glyph is larger than an atlas page; raise pageSize or draw smaller text');
    // The shelf that wastes least height; otherwise a new shelf, on a new page if needed.
    let best = -1;
    for (let s = 0; s < this.#shelfY.length; s++) {
      const h = this.#shelfHeight[s];
      if (h >= height && h <= height + Math.max(2, height >> 2) && this.#shelfX[s] + width <= size &&
        (best < 0 || h < this.#shelfHeight[best])) best = s;
    }
    if (best < 0) {
      const shelfHeight = Math.min(size, (height + 1) & ~1);
      let page = 0;
      while (page < this.#pageTop.length && this.#pageTop[page] + shelfHeight > size) page++;
      if (page === this.#pageTop.length) {
        if (page >= this.maxPages) {
          this.full = true;
          return null;
        }
        this.#addPage();
      }
      best = this.#shelfY.length;
      this.#shelfPage.push(page);
      this.#shelfY.push(this.#pageTop[page]);
      this.#shelfHeight.push(shelfHeight);
      this.#shelfX.push(0);
      this.#pageTop[page] += shelfHeight;
    }
    const x = this.#shelfX[best], page = this.#shelfPage[best];
    this.#shelfX[best] = x + width;
    this.#pending.push({ page, shelf: best, x, width, originX: originX + PAD, originY: originY + PAD, text, font: css });
    return { x, y: this.#shelfY[best], record: this.records[page] };
  }

  #addPage(): void {
    const texture = this.#host.allocatePage({ width: this.pageSize, height: this.pageSize });
    this.pages.push(texture);
    this.records.push(this.#host.textures.get(texture)!);
    this.records[this.records.length - 1].users++;
    this.#pageTop.push(0);
  }

  /** Placements that still need an upload, or an atlas waiting for a rebuild. */
  get pending(): boolean { return this.full || this.#pending.length !== 0; }

  /** Rasterizes the queued glyphs: one draw and one upload per run of adjacent new glyphs on a shelf. */
  flush(): void {
    const pending = this.#pending;
    if (pending.length === 0) return;
    const texts: string[] = [], xs: number[] = [], ys: number[] = [];
    for (let i = 0; i < pending.length;) {
      const first = pending[i];
      let end = first.x + first.width, j = i + 1;
      while (j < pending.length && pending[j].shelf === first.shelf && pending[j].font === first.font && pending[j].x === end) {
        end += pending[j].width;
        j++;
      }
      texts.length = xs.length = ys.length = 0;
      for (let k = i; k < j; k++) {
        texts.push(pending[k].text);
        xs.push(pending[k].x - first.x + pending[k].originX);
        ys.push(pending[k].originY);
      }
      const width = end - first.x, height = this.#shelfHeight[first.shelf];
      const bytes = this.#rasterizer.draw(first.font, texts, xs, ys, texts.length, width, height);
      if (!(bytes instanceof Uint8Array || bytes instanceof Uint8ClampedArray) || bytes.length < width * height * 4) {
        fail('2D font: the rasterizer returned fewer bytes than the surface it was asked to draw');
      }
      this.#host.engine.writeTextureRegion(this.pages[first.page], { x: first.x, y: this.#shelfY[first.shelf], width, height }, bytes);
      i = j;
    }
    pending.length = 0;
  }

  /** Drops every glyph and face: the pages are refilled by the text that draws next. */
  reset(): void {
    this.generation++;
    this.full = false;
    this.#faces.clear();
    this.#pending = [];
    this.#shelfPage.length = this.#shelfY.length = this.#shelfHeight.length = this.#shelfX.length = 0;
    this.#pageTop.fill(0);
  }

  release(): void {
    for (let i = 0; i < this.pages.length; i++) {
      this.records[i].users--;
      this.#host.engine.destroyTexture(this.pages[i]);
    }
    this.pages.length = this.records.length = 0;
  }
}
