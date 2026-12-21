// TrueType fonts supplied by the application, as outlines for flat and extruded 3D text, written from the OpenType
// specification (sfnt tables head, maxp, hhea, hmtx, cmap formats 4 and 12, loca, glyf, kern and GPOS). Load-time
// code, pure: it runs under Node and in a worker. Entry `zorzajs/font`.
//
// This is not text shaping: one glyph per code point, placed by its advance and pair kerning. No ligatures, no
// contextual forms, no mark positioning, no right-to-left order. CFF outlines (OTTO) are refused.

import { fail } from '../core/assert.ts';
import { flattenCubic, nestContours, type Point } from './contours.ts';
import { readKerning, type Kerning } from './font-kerning.ts';
import type { OutlineShape } from './shape.ts';

export type { OutlineShape };

/** A parsed font. Metrics are in font units, `unitsPerEm` to the em, y upwards. */
export interface Font {
  readonly unitsPerEm: number;
  readonly ascender: number;
  /** Below the baseline, so negative. */
  readonly descender: number;
  readonly lineGap: number;
  readonly glyphCount: number;
  /** The glyph of a code point; 0, the missing glyph, where the font has none. */
  glyphIndex(codePoint: number): number;
  advanceWidth(glyph: number): number;
  /** The adjustment of the space between two glyphs, negative to draw them closer. */
  kerning(left: number, right: number): number;
  /** The filled shapes of one glyph at its origin, scaled by `scale`; curves flattened within `tolerance` (after scaling). */
  glyphShapes(glyph: number, scale?: number, tolerance?: number): OutlineShape[];
}

export interface TextShapesOptions {
  /** The em square in the output's units (default 1). */
  size?: number;
  /** Extra space between neighbouring glyphs, in the output's units (default 0). */
  tracking?: number;
  /** Apply the font's pair kerning (default true). */
  kerning?: boolean;
  /** The furthest a flattened curve may lie from the true one, in the output's units (default size / 500). */
  tolerance?: number;
}

export interface TextGlyph {
  readonly char: string;
  readonly glyph: number;
  /** Where the glyph's origin lies along the baseline. */
  readonly x: number;
  readonly advance: number;
  /** Filled shapes already placed at `x`; none for a space. */
  readonly shapes: OutlineShape[];
}

export interface TextShapes {
  readonly glyphs: readonly TextGlyph[];
  /** From the first origin to the end of the last advance. */
  readonly width: number;
  /** Characters the font has no glyph for; they show as its missing glyph. */
  readonly missing: readonly string[];
}

interface Table {
  readonly offset: number;
  readonly length: number;
}

/** A glyph point: on the curve, or a quadratic control point. */
interface GlyphPoint {
  x: number;
  y: number;
  readonly on: boolean;
}

const MAX_DEPTH = 8;
const MAX_COMPONENTS = 1024;
const MAX_POINTS = 1 << 18;

/** Runs a read of the font's bytes, naming a read past their end. */
function guarded<T>(what: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof RangeError) fail(`font: ${what} reads past the end of the file`);
    throw error;
  }
}

function tables(view: DataView): Map<string, Table> {
  if (view.byteLength < 12) fail('font: the file is too short to be a font');
  const tag = (at: number): string => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
  const version = tag(0);
  if (version === 'OTTO') fail('font: CFF (PostScript) outlines are not supported; use a TrueType (glyf) font');
  if (version === 'ttcf') fail('font: font collections are not supported; extract one face');
  if (version === 'wOFF' || version === 'wOF2') fail('font: WOFF is not supported; supply the TTF file');
  if (version !== '\0\u0001\0\0' && version !== 'true') fail('font: not a TrueType font');
  const out = new Map<string, Table>();
  const count = view.getUint16(4);
  if (12 + count * 16 > view.byteLength) fail('font: the table directory runs past the end of the file');
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16, offset = view.getUint32(at + 8), length = view.getUint32(at + 12);
    if (offset + length > view.byteLength) fail(`font: table ${tag(at)} runs past the end of the file`);
    out.set(tag(at), { offset, length });
  }
  return out;
}

/** The code point to glyph mapping of a format 12 subtable, else a format 4 one. */
function characterMap(view: DataView, cmap: Table): (codePoint: number) => number {
  let four = -1, twelve = -1;
  for (let i = 0, n = view.getUint16(cmap.offset + 2); i < n; i++) {
    const record = cmap.offset + 4 + i * 8;
    const platform = view.getUint16(record), encoding = view.getUint16(record + 2);
    // Unicode: platform 0, or Windows with the BMP (1) or full (10) encoding.
    if (platform !== 0 && !(platform === 3 && (encoding === 1 || encoding === 10))) continue;
    const at = cmap.offset + view.getUint32(record + 4), format = view.getUint16(at);
    if (format === 4) four = at;
    else if (format === 12) twelve = at;
  }
  if (twelve >= 0) {
    const groups = view.getUint32(twelve + 12);
    if (twelve + 16 + groups * 12 > view.byteLength) fail('font: cmap format 12 runs past the end of the file');
    return codePoint => {
      for (let low = 0, high = groups - 1; low <= high;) {
        const mid = (low + high) >> 1, at = twelve + 16 + mid * 12, start = view.getUint32(at);
        if (codePoint < start) high = mid - 1;
        else if (codePoint > view.getUint32(at + 4)) low = mid + 1;
        else return view.getUint32(at + 8) + codePoint - start;
      }
      return 0;
    };
  }
  if (four < 0) fail('font: no Unicode cmap of format 4 or 12');
  const segments = view.getUint16(four + 6) >> 1;
  const ends = four + 14, starts = ends + segments * 2 + 2, deltas = starts + segments * 2, ranges = deltas + segments * 2;
  if (ranges + segments * 2 > view.byteLength) fail('font: cmap format 4 runs past the end of the file');
  return codePoint => {
    if (codePoint > 0xffff) return 0;
    for (let low = 0, high = segments - 1; low <= high;) {
      const mid = (low + high) >> 1;
      if (codePoint > view.getUint16(ends + mid * 2)) low = mid + 1;
      else if (codePoint < view.getUint16(starts + mid * 2)) high = mid - 1;
      else {
        const delta = view.getUint16(deltas + mid * 2), range = view.getUint16(ranges + mid * 2);
        if (range === 0) return (codePoint + delta) & 0xffff;
        // The offset counts from its own place in the array, into the glyph ids that follow.
        const glyph = view.getUint16(ranges + mid * 2 + range + (codePoint - view.getUint16(starts + mid * 2)) * 2);
        return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
      }
    }
    return 0;
  };
}

/** The contours of a simple glyph at `at`: flags with repeats, then the x and the y deltas. */
function simpleGlyph(view: DataView, at: number, contours: number): GlyphPoint[][] {
  const ends: number[] = [];
  for (let i = 0; i < contours; i++) {
    const end = view.getUint16(at + 10 + i * 2);
    if (end < (ends.at(-1) ?? -1)) fail('font: glyph contour ends are out of order');
    ends.push(end);
  }
  const count = contours === 0 ? 0 : ends[contours - 1] + 1;
  let pos = at + 10 + contours * 2;
  pos += 2 + view.getUint16(pos);
  const flags = new Uint8Array(count);
  for (let i = 0; i < count;) {
    const flag = view.getUint8(pos++);
    let repeat = flag & 8 ? view.getUint8(pos++) + 1 : 1;
    while (repeat-- > 0 && i < count) flags[i++] = flag;
  }
  const read = (short: number, same: number): number[] => {
    const out: number[] = [];
    for (let i = 0, v = 0; i < count; i++) {
      if (flags[i] & short) v += flags[i] & same ? view.getUint8(pos++) : -view.getUint8(pos++);
      else if (!(flags[i] & same)) {
        v += view.getInt16(pos);
        pos += 2;
      }
      out.push(v);
    }
    return out;
  };
  const x = read(2, 16), y = read(4, 32);
  let first = 0;
  return ends.map(end => {
    const ring: GlyphPoint[] = [];
    for (let i = first; i <= end; i++) ring.push({ x: x[i], y: y[i], on: (flags[i] & 1) !== 0 });
    first = end + 1;
    return ring;
  });
}

/** Flattens a TrueType contour: two control points in a row have an on-curve point halfway between them. */
function flattenContour(ring: readonly GlyphPoint[], scale: number, dx: number, tolerance: number): Point[] {
  if (ring.length < 2) return [];
  const p = ring.map((q): GlyphPoint => ({ x: q.x * scale + dx, y: q.y * scale, on: q.on }));
  const middle = (a: GlyphPoint, b: GlyphPoint): GlyphPoint => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true });
  // Start on the curve: an on point, else the middle of the first and last control points.
  const on = p.findIndex(q => q.on);
  const points = on >= 0 ? [...p.slice(on), ...p.slice(0, on)] : [middle(p[p.length - 1], p[0]), ...p];
  points.push(points[0]);
  const out: Point[] = [[points[0].x, points[0].y]];
  let control: GlyphPoint | null = null;
  const curve = (c: GlyphPoint, end: GlyphPoint): void => {
    const [ax, ay] = out[out.length - 1];
    flattenCubic(out, (ax + 2 * c.x) / 3, (ay + 2 * c.y) / 3, (end.x + 2 * c.x) / 3, (end.y + 2 * c.y) / 3, end.x, end.y, tolerance);
  };
  for (let i = 1; i < points.length; i++) {
    const q = points[i];
    if (q.on) {
      if (control) curve(control, q);
      else out.push([q.x, q.y]);
      control = null;
    } else {
      if (control) curve(control, middle(control, q));
      control = q;
    }
  }
  return out;
}

class TrueType implements Font {
  readonly unitsPerEm: number;
  readonly ascender: number;
  readonly descender: number;
  readonly lineGap: number;
  readonly glyphCount: number;
  private readonly view: DataView;
  private readonly metrics: number;
  private readonly advances: Table;
  private readonly glyf: Table;
  private readonly offsets: Uint32Array;
  private readonly map: (codePoint: number) => number;
  private readonly pairs: Kerning;

  constructor(view: DataView) {
    this.view = view;
    const all = tables(view);
    const table = (tag: string, length: number): Table => {
      const t = all.get(tag);
      if (!t) {
        if (tag === 'glyf' && (all.has('CFF ') || all.has('CFF2'))) fail('font: CFF outlines are not supported; use a TrueType (glyf) font');
        fail(`font: missing table ${tag}`);
      }
      if (t.length < length) fail(`font: table ${tag} is too short`);
      return t;
    };
    const head = table('head', 54), hhea = table('hhea', 36), maxp = table('maxp', 6);
    this.glyf = table('glyf', 0);
    this.unitsPerEm = view.getUint16(head.offset + 18);
    if (view.getUint32(head.offset + 12) !== 0x5f0f3cf5 || this.unitsPerEm < 16 || this.unitsPerEm > 16384) fail('font: invalid head table');
    this.glyphCount = view.getUint16(maxp.offset + 4);
    this.ascender = view.getInt16(hhea.offset + 4);
    this.descender = view.getInt16(hhea.offset + 6);
    this.lineGap = view.getInt16(hhea.offset + 8);
    this.metrics = view.getUint16(hhea.offset + 34);
    if (this.glyphCount < 1 || this.metrics < 1 || this.metrics > this.glyphCount) fail('font: invalid glyph or metric count');
    this.advances = table('hmtx', this.metrics * 4 + (this.glyphCount - this.metrics) * 2);
    const long = view.getInt16(head.offset + 50) !== 0;
    const loca = table('loca', (this.glyphCount + 1) * (long ? 4 : 2));
    this.offsets = new Uint32Array(this.glyphCount + 1);
    for (let i = 0; i <= this.glyphCount; i++) {
      const at = long ? view.getUint32(loca.offset + i * 4) : view.getUint16(loca.offset + i * 2) * 2;
      if (at > this.glyf.length || (i > 0 && at < this.offsets[i - 1])) fail(`font: loca entry ${i} is out of order or past the glyf table`);
      this.offsets[i] = at;
    }
    this.map = characterMap(view, table('cmap', 4));
    const gpos = all.get('GPOS'), kern = all.get('kern');
    this.pairs = readKerning(view, gpos ? gpos.offset : null, kern ?? null);
  }

  private check(glyph: number): number {
    if (!Number.isInteger(glyph) || glyph < 0 || glyph >= this.glyphCount) fail(`font: no glyph ${glyph} (the font has ${this.glyphCount})`);
    return glyph;
  }

  glyphIndex(codePoint: number): number {
    const glyph = guarded('cmap', () => this.map(codePoint));
    return glyph < this.glyphCount ? glyph : 0;
  }

  advanceWidth(glyph: number): number {
    const i = Math.min(this.check(glyph), this.metrics - 1);
    return this.view.getUint16(this.advances.offset + i * 4);
  }

  kerning(left: number, right: number): number {
    this.check(left);
    this.check(right);
    return guarded('kerning', () => this.pairs(left, right));
  }

  /** The glyph's contours in font units, components placed; `budget` bounds what nested components may add. */
  private contours(glyph: number, depth: number, budget: { components: number; points: number }): GlyphPoint[][] {
    const view = this.view, at = this.glyf.offset + this.offsets[glyph];
    if (this.offsets[glyph + 1] === this.offsets[glyph]) return [];
    const count = view.getInt16(at);
    if (count >= 0) {
      const out = simpleGlyph(view, at, count);
      for (const ring of out) budget.points -= ring.length;
      if (budget.points < 0) fail(`font: glyph has more than ${MAX_POINTS} points`);
      return out;
    }
    if (depth === MAX_DEPTH) fail(`font: composite glyph ${glyph} nests deeper than ${MAX_DEPTH}`);
    const out: GlyphPoint[][] = [];
    let pos = at + 10, flags: number;
    do {
      flags = view.getUint16(pos);
      const part = view.getUint16(pos + 2), words = (flags & 1) !== 0, xy = (flags & 2) !== 0;
      pos += 4;
      // Offsets are signed; point numbers, for matching, are not.
      const argument = (): number => {
        const v = words ? (xy ? view.getInt16(pos) : view.getUint16(pos)) : xy ? view.getInt8(pos) : view.getUint8(pos);
        pos += words ? 2 : 1;
        return v;
      };
      const first = argument(), second = argument();
      const scalar = (): number => {
        const v = view.getInt16(pos) / 16384;
        pos += 2;
        return v;
      };
      let a = 1, b = 0, c = 0, d = 1;
      if (flags & 0x8) a = d = scalar();
      else if (flags & 0x40) { a = scalar(); d = scalar(); }
      else if (flags & 0x80) { a = scalar(); b = scalar(); c = scalar(); d = scalar(); }
      if (part >= this.glyphCount) fail(`font: composite glyph ${glyph} names glyph ${part}`);
      if (--budget.components < 0) fail(`font: composite glyph ${glyph} has more than ${MAX_COMPONENTS} parts`);
      const rings = this.contours(part, depth + 1, budget);
      for (const ring of rings) for (const p of ring) [p.x, p.y] = [a * p.x + c * p.y, b * p.x + d * p.y];
      let dx = first, dy = second;
      if (!xy) {
        // The part moves so that its point `second` lands on point `first` of what is assembled already.
        const to = out.flat()[first], from = rings.flat()[second];
        if (!to || !from) fail(`font: composite glyph ${glyph} matches a missing point`);
        dx = to.x - from.x;
        dy = to.y - from.y;
      } else if (flags & 0x800) {
        dx = a * first + c * second;
        dy = b * first + d * second;
      }
      for (const ring of rings) {
        for (const p of ring) { p.x += dx; p.y += dy; }
        out.push(ring);
      }
    } while (flags & 0x20);
    return out;
  }

  private shapesAt(glyph: number, scale: number, x: number, tolerance: number): OutlineShape[] {
    const rings = guarded(`glyph ${glyph}`, () => this.contours(this.check(glyph), 0, { components: MAX_COMPONENTS, points: MAX_POINTS }));
    return nestContours(rings.map(ring => flattenContour(ring, scale, x, tolerance)), 'nonzero');
  }

  glyphShapes(glyph: number, scale = 1, tolerance = scale * this.unitsPerEm / 500): OutlineShape[] {
    if (!(scale > 0 && Number.isFinite(scale) && tolerance > 0 && Number.isFinite(tolerance))) fail('glyphShapes: scale and tolerance must be positive numbers');
    return this.shapesAt(glyph, scale, 0, tolerance);
  }

  /** textShapes, with the glyphs placed along the baseline. */
  layout(text: string, { size = 1, tracking = 0, kerning = true, tolerance = size / 500 }: TextShapesOptions): TextShapes {
    if (!(size > 0 && Number.isFinite(size))) fail('textShapes: size must be a positive number');
    if (!Number.isFinite(tracking)) fail('textShapes: tracking must be finite');
    if (!(tolerance > 0 && Number.isFinite(tolerance))) fail('textShapes: tolerance must be a positive number');
    const scale = size / this.unitsPerEm;
    const glyphs: TextGlyph[] = [], missing = new Set<string>();
    let pen = 0, previous = -1;
    for (const char of text) {
      const codePoint = char.codePointAt(0)!;
      if (codePoint < 32 || codePoint === 127) fail('textShapes: control characters have no glyph; lay out one line at a time');
      const glyph = this.glyphIndex(codePoint);
      if (glyph === 0) missing.add(char);
      if (previous >= 0) pen += tracking + (kerning ? this.kerning(previous, glyph) * scale : 0);
      const advance = this.advanceWidth(glyph) * scale;
      glyphs.push({ char, glyph, x: pen, advance, shapes: this.shapesAt(glyph, scale, pen, tolerance) });
      pen += advance;
      previous = glyph;
    }
    return { glyphs, width: pen, missing: [...missing] };
  }
}

/**
 * Reads a TrueType font the application supplies (the bytes of a .ttf file). The bytes are kept and read as glyphs are
 * asked for. CFF outlines, collections and WOFF are refused, and a damaged file throws an EngineError.
 */
export function parseFont(input: ArrayBuffer | Uint8Array): Font {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return guarded('the header', () => new TrueType(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
}

/**
 * The outlines of one line of text along the baseline y = 0, one entry per character, ready to extrude. Glyphs are
 * placed by their advance widths, pair kerning and `tracking`; there is no other shaping.
 */
export function textShapes(font: Font, text: string, options: TextShapesOptions = {}): TextShapes {
  if (!(font instanceof TrueType)) fail('textShapes: font must come from parseFont');
  if (typeof text !== 'string') fail('textShapes: text must be a string');
  return font.layout(text, options);
}
