// Text layout without a font engine (docs/reference/api/2d.md, Text): code points, the clusters and runs they
// draw as, break opportunities, and greedy line breaking. Everything works in a face's units (device pixels of a
// dynamic font, texels of a bitmap font) on scratch arrays that grow and are then reused, so laying out text whose
// glyphs are cached allocates nothing. Text with code points that join (combining marks, emoji sequences, scripts
// that need shaping) takes a slower path through Intl.Segmenter, which allocates.

// Item flags.
export const SPACE = 1;
export const NEWLINE = 2;
export const BREAK_AFTER = 4;
export const NO_BREAK_BEFORE = 8;
export const NO_BREAK_AFTER = 16;
/** An item that is no glyph: a zero-width space or a control character. */
export const EMPTY = 32;
/** A break is allowed before this item too (ideographic text); markBreaks resolves it. */
const BREAK_BEFORE = 64;

/** Longest text a text item holds, in code points. */
export const MAX_CODES = 65536;

// Inclusive code point ranges, ascending.
// Clusters and runs: combining marks, joiners and selectors, conjoining jamo, emoji modifiers and tags, and the
// scripts below that join or reorder.
const JOINING = [
  0x0300, 0x036f, 0x0483, 0x0489, 0x0590, 0x109f, 0x1100, 0x11ff, 0x135d, 0x135f, 0x1700, 0x18af, 0x1a00, 0x1aff,
  0x1b00, 0x1cff, 0x1dc0, 0x1dff, 0x200c, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069, 0x20d0, 0x20ff, 0x302a, 0x302f,
  0x3099, 0x309a, 0xa800, 0xabff, 0xd7b0, 0xd7ff, 0xfb1d, 0xfdff, 0xfe00, 0xfe0f, 0xfe20, 0xfe2f, 0xfe70, 0xfefe,
  0x10800, 0x11fff, 0x1e800, 0x1efff, 0x1f1e6, 0x1f1ff, 0x1f3fb, 0x1f3ff, 0xe0000, 0xe01ef,
];
// Right-to-left scripts: Hebrew, Arabic, Syriac, Thaana, NKo, Samaritan, Mandaic and their extensions.
const RTL = [0x0590, 0x08ff, 0xfb1d, 0xfdff, 0xfe70, 0xfefe, 0x10800, 0x10fff, 0x1e800, 0x1efff];
// Left-to-right scripts that shape or reorder: Indic, Sinhala, Thai, Lao, Tibetan, Myanmar, Khmer, Mongolian and others.
const SHAPED = [
  0x0900, 0x0dff, 0x0e00, 0x0fff, 0x1000, 0x109f, 0x1700, 0x18af, 0x1a00, 0x1aaf, 0x1b00, 0x1c4f, 0xa800, 0xa82f,
  0xa840, 0xa8ff, 0xa900, 0xa9df, 0xa9e0, 0xaaff, 0xabc0, 0xabff, 0x11000, 0x11fff,
];
// Text that breaks between characters: CJK symbols, kana, ideographs, Hangul syllables and fullwidth forms.
const IDEOGRAPHIC = [0x2e80, 0x9fff, 0xac00, 0xd7af, 0xf900, 0xfaff, 0xff00, 0xffef, 0x20000, 0x3ffff];

function within(ranges: readonly number[], code: number): boolean {
  for (let i = 0; i < ranges.length; i += 2) {
    if (code < ranges[i]) return false;
    if (code <= ranges[i + 1]) return true;
  }
  return false;
}

export function joins(code: number): boolean { return code >= 0x0300 && within(JOINING, code); }
export function rightToLeft(code: number): boolean { return code >= 0x0590 && within(RTL, code); }
export function shaped(code: number): boolean { return code >= 0x0900 && within(SHAPED, code); }

// No break before closing punctuation, nor after opening punctuation (a short form of the line breaking rules).
const CLOSING = new Set([
  0x21, 0x29, 0x2c, 0x2e, 0x3a, 0x3b, 0x3f, 0x5d, 0x7d, 0x3001, 0x3002, 0x3009, 0x300b, 0x300d, 0x300f, 0x3011,
  0x3015, 0x3017, 0x3019, 0x30fb, 0x30fc, 0xff01, 0xff09, 0xff0c, 0xff0e, 0xff1a, 0xff1b, 0xff1f, 0xff3d, 0xff5d,
]);
const OPENING = new Set([0x28, 0x5b, 0x7b, 0x3008, 0x300a, 0x300c, 0x300e, 0x3010, 0x3014, 0x3016, 0x3018, 0xff08, 0xff3b, 0xff5b]);

/** Flags of one code point drawn on its own. */
export function codeFlags(code: number): number {
  if (code === 0x20 || code === 0x09 || code === 0x3000 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a && code !== 0x2007)) {
    return SPACE | BREAK_AFTER;
  }
  if (code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d || code === 0x85 || code === 0x2028 || code === 0x2029) {
    return NEWLINE;
  }
  if (code === 0x200b) return EMPTY | BREAK_AFTER;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0) || code === 0xad || code === 0xfeff) return EMPTY;
  let flags = 0;
  if (code === 0x2d || code === 0x2010) flags |= BREAK_AFTER;
  if (code >= 0x2e80 && within(IDEOGRAPHIC, code)) flags |= BREAK_AFTER | BREAK_BEFORE;
  if (CLOSING.has(code)) flags |= NO_BREAK_BEFORE;
  if (OPENING.has(code)) flags |= NO_BREAK_AFTER;
  return flags;
}

/**
 * Turns per-item break hints into BREAK_AFTER on the item before each allowed break; clears it where the next
 * item refuses a break before it or the item refuses one after it.
 */
export function markBreaks(flags: Uint8Array, n: number): void {
  for (let i = 0; i < n; i++) {
    if (i + 1 < n && (flags[i + 1] & BREAK_BEFORE) !== 0) flags[i] |= BREAK_AFTER;
    if ((i + 1 < n && (flags[i + 1] & NO_BREAK_BEFORE) !== 0) || (flags[i] & NO_BREAK_AFTER) !== 0) flags[i] &= ~BREAK_AFTER;
  }
  for (let i = 0; i < n; i++) flags[i] &= ~BREAK_BEFORE;
}

/** Decodes UTF-16 into code points; a lone surrogate becomes U+FFFD. Returns the count, at most out.length. */
export function decode(text: string, out: Uint32Array): number {
  let n = 0;
  for (let i = 0; i < text.length && n < out.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else {
        code = 0xfffd;
      }
    }
    out[n++] = code;
  }
  return n;
}

/** Code points a string decodes to, without decoding it. */
export function codeCount(text: string): number {
  let n = text.length;
  for (let i = 0; i + 1 < text.length; i++) {
    const code = text.charCodeAt(i), next = text.charCodeAt(i + 1);
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { n--; i++; }
  }
  return n;
}

const POW10 = [1, 10, 100, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9];
const NAN = [0x4e, 0x61, 0x4e], INFINITY = [0x49, 0x6e, 0x66, 0x69, 0x6e, 0x69, 0x74, 0x79];

/** Writes fixed-point digits, suppressing the sign on rounded zero. The caller provides 330 code points. */
export function formatNumber(value: number, digits: number, out: Uint32Array): number {
  let n = 0;
  if (value !== value) {
    for (let i = 0; i < NAN.length; i++) out[n++] = NAN[i];
    return n;
  }
  if (value < 0) out[n++] = 0x2d;
  if (value === Infinity || value === -Infinity) {
    for (let i = 0; i < INFINITY.length; i++) out[n++] = INFINITY[i];
    return n;
  }
  const magnitude = Math.abs(value), scale = POW10[digits];
  let integer = Math.floor(magnitude);
  const fraction = magnitude - integer, product = fraction * scale;
  let decimal = Math.round(product);
  // A product rounded to a half may have been just below it, e.g. 2.675 at two places.
  // Split each factor into high and low words and recover the sign of the discarded product.
  if (product === decimal - 0.5) {
    const a = 134217729 * fraction, b = 134217729 * scale;
    const ah = a - (a - fraction), al = fraction - ah, bh = b - (b - scale), bl = scale - bh;
    if (((ah * bh - product + al * bh) + ah * bl) + al * bl < 0) decimal--;
  }
  if (decimal === scale) { integer++; decimal = 0; }
  if (!integer && !decimal) n = 0;
  // Large doubles are exact multiples of powers of two. Extract the significand first,
  // then restore those powers in decimal; scaling MAX_VALUE up would overflow.
  let shifts = 0;
  while (integer >= 2 ** 53) { integer *= 0.5; shifts++; }
  let end = out.length;
  do {
    const digit = integer % 10;
    out[--end] = 0x30 + digit;
    integer = (integer - digit) / 10;
  } while (integer);
  while (shifts-- > 0) {
    let carry = 0;
    for (let i = out.length - 1; i >= end; i--) {
      const digit = (out[i] - 0x30) * 2 + carry;
      out[i] = 0x30 + digit % 10;
      carry = digit >= 10 ? 1 : 0;
    }
    if (carry) out[--end] = 0x31;
  }
  out.copyWithin(n, end);
  n += out.length - end;
  if (digits) out[n++] = 0x2e;
  for (let i = digits - 1; i >= 0; i--) {
    out[n + i] = 0x30 + decimal % 10;
    decimal = Math.floor(decimal / 10);
  }
  return n + digits;
}

/**
 * Scratch storage for one layout. Items are glyphs, spaces and line breaks in logical order; `x` and `line` are
 * their pen positions and lines after breakLines, `width` the ink-free width of each line (trailing spaces excluded).
 */
export class LayoutScratch<G> {
  items = 0;
  lines = 0;
  glyph: (G | null)[] = [];
  flags = new Uint8Array(0);
  advance = new Float64Array(0);
  kern = new Float64Array(0);
  x = new Float64Array(0);
  line = new Int32Array(0);
  width = new Float64Array(1);
  /** Decoded code points of the text being laid out, and a cluster string per item on the slow path. */
  codes = new Uint32Array(0);
  text: (string | null)[] = [];
  /**
   * The label's letter spacing and the width its lines break at, in face units: written here rather than passed, so
   * that a call V8 does not inline boxes neither. The rest holds the shaped block for TextScene (#shape).
   */
  readonly measure = new Float64Array(7);

  /** Room for `n` items; grows geometrically, so steady layouts reuse it. */
  reserve(n: number): void {
    if (n <= this.flags.length) return;
    const size = Math.max(n, this.flags.length * 2, 16);
    this.glyph = Array<G | null>(size).fill(null);
    this.text = Array<string | null>(size).fill(null);
    this.flags = new Uint8Array(size);
    this.advance = new Float64Array(size);
    this.kern = new Float64Array(size);
    this.x = new Float64Array(size);
    this.line = new Int32Array(size);
    this.width = new Float64Array(size + 1);
  }
}

// Writes rather than returns the width, so a call that is not inlined boxes no double.
function endLine<G>(s: LayoutScratch<G>, start: number, end: number, line: number): void {
  s.width[line] = 0;
  for (let j = end - 1; j >= start; j--) {
    if ((s.flags[j] & (SPACE | NEWLINE | EMPTY)) === 0) {
      s.width[line] = s.x[j] + s.advance[j];
      return;
    }
  }
}

/**
 * Places items on lines: a line ends at a NEWLINE item, and a line wider than `s.measure[1]` breaks after its last break
 * opportunity, or before the item that overflows when it has none. Spaces hang at the end of a line. Returns the
 * line count (at least one).
 */
export function breakLines<G>(s: LayoutScratch<G>): number {
  const maxWidth = s.measure[1], n = s.items, flags = s.flags, advance = s.advance, kern = s.kern, x = s.x, lineOf = s.line;
  let line = 0, start = 0, pen = 0, opportunity = -1;
  for (let i = 0; i < n; i++) {
    const f = flags[i];
    if ((f & NEWLINE) !== 0) {
      x[i] = pen;
      lineOf[i] = line;
      endLine(s, start, i, line++);
      start = i + 1; pen = 0; opportunity = -1;
      continue;
    }
    let at = i > start ? pen + kern[i] : pen;
    while ((f & (SPACE | EMPTY)) === 0 && i > start && at + advance[i] > maxWidth) {
      const cut = opportunity >= start ? opportunity + 1 : i;
      endLine(s, start, cut, line++);
      const shift = cut < i ? x[cut] : 0;
      for (let j = cut; j < i; j++) {
        x[j] -= shift;
        lineOf[j] = line;
      }
      start = cut;
      opportunity = -1;
      pen = cut < i ? x[i - 1] + advance[i - 1] : 0;
      at = i > start ? pen + kern[i] : pen;
    }
    x[i] = at;
    lineOf[i] = line;
    pen = at + advance[i];
    if ((f & BREAK_AFTER) !== 0) opportunity = i;
  }
  endLine(s, start, n, line);
  s.lines = line + 1;
  return s.lines;
}
