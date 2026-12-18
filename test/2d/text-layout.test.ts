// Text layout without fonts (src/2d/text-layout.ts): break opportunities, greedy line breaking against known
// advances, UTF-16 decoding and the allocation-free number formatter against toFixed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BREAK_AFTER, LayoutScratch, NO_BREAK_BEFORE, SPACE, breakLines, codeCount, codeFlags, decode, formatNumber, joins,
  markBreaks, rightToLeft, shaped,
} from '../../src/2d/text-layout.ts';

/** Lays out `text` with every character advancing 10 units (a space 5) and returns its lines as strings. */
function lines(text: string, maxWidth: number): { lines: string[]; widths: number[]; x: number[] } {
  const s = new LayoutScratch<string>();
  const codes = new Uint32Array(text.length);
  const n = decode(text, codes);
  s.reserve(n);
  for (let i = 0; i < n; i++) {
    s.flags[i] = codeFlags(codes[i]);
    s.glyph[i] = String.fromCodePoint(codes[i]);
    s.advance[i] = codes[i] === 0x20 ? 5 : codes[i] === 0x0a ? 0 : 10;
    s.kern[i] = 0;
  }
  s.items = n;
  markBreaks(s.flags, n);
  s.measure[1] = maxWidth;
  const count = breakLines(s);
  const out: string[] = Array(count).fill('');
  for (let i = 0; i < n; i++) if (codes[i] !== 0x0a) out[s.line[i]] += s.glyph[i];
  return { lines: out, widths: Array.from(s.width.subarray(0, count)), x: Array.from(s.x.subarray(0, n)) };
}

test('2D text breaks lines at spaces, keeps trailing spaces out of the width and honours explicit breaks', () => {
  assert.deepEqual(lines('ab cd ef', Infinity).lines, ['ab cd ef']);
  const wrapped = lines('ab cd ef', 50);
  assert.deepEqual(wrapped.lines, ['ab cd ', 'ef']);
  assert.deepEqual(wrapped.widths, [45, 20], 'the hanging space does not count');
  assert.deepEqual(lines('ab cd ef', 45).lines, ['ab cd ', 'ef']);
  assert.deepEqual(lines('ab cd ef', 44).lines, ['ab ', 'cd ', 'ef']);
  const explicit = lines('ab\ncd\n', Infinity);
  assert.deepEqual(explicit.lines, ['ab', 'cd', '']);
  assert.deepEqual(explicit.widths, [20, 20, 0]);
  assert.deepEqual(lines('a\r\nb', Infinity).lines.length, 3, 'decoding alone keeps CR and LF; the scene folds CR LF');
});

test('2D text breaks a word wider than the line between its characters, and positions restart on each line', () => {
  const long = lines('abcdefgh ij', 30);
  assert.deepEqual(long.lines, ['abc', 'def', 'gh ', 'ij']);
  assert.deepEqual(long.x, [0, 10, 20, 0, 10, 20, 0, 10, 20, 0, 10]);
  assert.deepEqual(lines('abc', 5).lines, ['a', 'b', 'c'], 'one character per line when even that overflows');
  assert.deepEqual(lines('', 10).lines, [''], 'empty text is one empty line');
});

test('2D text breaks between ideographs but not before closing punctuation, and after hyphens', () => {
  assert.deepEqual(lines('日本語です', 30).lines, ['日本語', 'です']);
  assert.deepEqual(lines('日本。語', 20).lines, ['日', '本。', '語'], 'no break before an ideographic full stop');
  assert.deepEqual(lines('ab-cd', 40).lines, ['ab-', 'cd']);
  assert.deepEqual(lines('a !b', 30).lines, ['a !', 'b'], 'no break before an exclamation mark');
  assert.equal(codeFlags(0x20) & (SPACE | BREAK_AFTER), SPACE | BREAK_AFTER);
  assert.equal(codeFlags(0x3002) & NO_BREAK_BEFORE, NO_BREAK_BEFORE);
});

test('2D text classifies joining, right-to-left and shaped code points', () => {
  assert.equal(joins(0x41), false);
  assert.equal(joins(0x0301), true, 'combining acute');
  assert.equal(joins(0x200d), true, 'zero-width joiner');
  assert.equal(joins(0x1f600), false, 'a lone emoji is one code point');
  assert.equal(joins(0x1f3fd), true, 'skin tone modifier');
  assert.equal(joins(0xac00), false, 'precomposed Hangul');
  assert.equal(rightToLeft(0x05d0) && rightToLeft(0x0627), true, 'Hebrew and Arabic');
  assert.equal(rightToLeft(0x0915), false);
  assert.equal(shaped(0x0915) && shaped(0x0e01), true, 'Devanagari and Thai');
  assert.equal(shaped(0x41) || shaped(0x0627), false);
});

test('2D text decodes UTF-16 to code points and counts them without decoding', () => {
  const out = new Uint32Array(8);
  const text = 'a\u{1f600}b\ud800c';
  assert.equal(codeCount(text), 5);
  assert.equal(decode(text, out), 5);
  assert.deepEqual(Array.from(out.subarray(0, 5)), [0x61, 0x1f600, 0x62, 0xfffd, 0x63]);
  assert.equal(decode('abcdefghij', new Uint32Array(3)), 3, 'stops at the end of the output');
});

test('2D text formats numbers like toFixed without allocating strings', () => {
  const out = new Uint32Array(400);
  const text = (value: number, digits: number): string => String.fromCodePoint(...out.subarray(0, formatNumber(value, digits, out)));
  const values = [0, -0, 1, -1, 0.5, 1.5, 2.5, -2.5, 9.995, 2.675, 1.005, -3.155, 12345.678, -0.004, 0.05, 1e15, 123456789.25, 3.14159, -7, 99.999];
  for (const value of values) {
    for (let digits = 0; digits <= 9; digits++) {
      assert.equal(text(value, digits), value.toFixed(digits).replace(/^-(0\.?0*)$/, '$1'), `${value} with ${digits} digits`);
    }
  }
  assert.equal(text(NaN, 2), 'NaN');
  assert.equal(text(Infinity, 0), 'Infinity');
  assert.equal(text(-Infinity, 3), '-Infinity');
  assert.equal(text(1e300, 0), String(BigInt(1e300)));
  assert.equal(text(Number.MAX_VALUE, 9), String(BigInt(Number.MAX_VALUE)) + '.000000000');
});
