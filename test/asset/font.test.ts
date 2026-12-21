import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFont, textShapes, type OutlineShape } from '../../src/asset/font.ts';
import { extrude, outline } from '../../src/asset/outline.ts';
import { FONT_GPOS, FONT_KERN } from '../../examples/text-3d-check/font-fixture.ts';

// The fixtures' outlines, 1000 units to the em (examples/text-3d-check/font-fixture.ts, built with fontTools):
//   Z: two bars 500 by 120 and a slant 170 wide over 460. O: quadratic outer 350000, inner 100000 (diamonds plus
//   two thirds of the control triangles). o: four control points and no point on the curve. Ä: A with a dot half the
//   size of a 200 square above it. T: Ä turned a quarter turn, a composite of a composite.
const AREA = { Z: 198200, O: 250000, o: 80000 + 4 * (2 / 3) * 20000, R: 286350 - 44800, A: 221150 - 22950, V: 175000 };

const gpos = parseFont(Buffer.from(FONT_GPOS, 'base64'));
const kern = parseFont(Buffer.from(FONT_KERN, 'base64'));

function meshArea(shapes: readonly OutlineShape[]): number {
  let area = 0;
  for (const s of shapes) {
    const { positions: p, indices } = outline(s);
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = [indices[i] * 3, indices[i + 1] * 3, indices[i + 2] * 3];
      area += ((p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[c] - p[a]) * (p[b + 1] - p[a + 1])) / 2;
    }
  }
  return area;
}

function bounds(shapes: readonly OutlineShape[]): number[] {
  const all = shapes.flatMap(s => s.extractPoints().shape);
  return [Math.min(...all.map(p => p[0])), Math.min(...all.map(p => p[1])), Math.max(...all.map(p => p[0])), Math.max(...all.map(p => p[1]))];
}

const close = (a: number, b: number, tolerance: number, what = ''): void => assert.ok(Math.abs(a - b) <= tolerance, `${what} ${a} is not ${b} ± ${tolerance}`);
const glyph = (char: string) => gpos.glyphShapes(gpos.glyphIndex(char.codePointAt(0)!), 1, 0.05);

test('metrics and the character map, formats 4 and 12', () => {
  assert.deepEqual([gpos.unitsPerEm, gpos.ascender, gpos.descender, gpos.lineGap, gpos.glyphCount], [1000, 800, -200, 90, 11]);
  const advances = { ' ': 250, Z: 600, O: 700, o: 600, R: 650, A: 680, V: 600, '.': 200, 'Ä': 680, T: 1000, '?': 500 };
  for (const [char, advance] of Object.entries(advances)) assert.equal(gpos.advanceWidth(gpos.glyphIndex(char.codePointAt(0)!)), advance, char);
  assert.equal(gpos.glyphIndex('?'.codePointAt(0)!), 0);
  // Past the basic plane only format 12 reaches.
  assert.equal(gpos.glyphIndex(0x1f600), gpos.glyphIndex('O'.codePointAt(0)!));
  assert.equal(kern.glyphIndex(0x1f600), 0);
  assert.equal(kern.glyphIndex('Ä'.codePointAt(0)!), gpos.glyphIndex('Ä'.codePointAt(0)!));
});

test('glyph areas, holes and bounds', () => {
  const holes = { Z: 0, O: 1, o: 0, R: 1, A: 1, V: 0 };
  for (const [char, count] of Object.entries(holes)) {
    const shapes = glyph(char);
    assert.equal(shapes.length, 1, char);
    assert.equal(shapes[0].holes.length, count, char);
    close(meshArea(shapes), AREA[char as keyof typeof AREA], 60, char);
    assert.ok(extrude(shapes[0], { depth: 10 }).indices.length > 0);
  }
  for (const [char, box] of [['Z', [50, 0, 550, 700]], ['O', [50, 0, 650, 700]], ['o', [100, 0, 500, 400]], ['A', [20, 0, 660, 700]]] as const) {
    bounds(glyph(char)).forEach((v, i) => close(v, box[i], 0.06, char));
  }
  assert.equal(glyph(' ').length, 0);
});

test('composite glyphs: offsets, scales and a 2 by 2 matrix, nested', () => {
  const dotted = glyph('Ä');
  assert.equal(dotted.length, 2);
  close(meshArea(dotted), AREA.A + 100 * 100, 1);
  assert.deepEqual(bounds(dotted), [20, 0, 660, 860]);
  // x' = 900 − y, y' = x.
  const turned = glyph('T');
  close(meshArea(turned), AREA.A + 100 * 100, 1);
  assert.deepEqual(bounds(turned), [40, 20, 900, 660]);
});

test('textShapes places glyphs by advance, GPOS pair kerning and tracking', () => {
  const xs = (text: string, font = gpos, options = {}): number[] => textShapes(font, text, { size: 1000, ...options }).glyphs.map(g => g.x);
  // A V: a listed pair (−80), which the class pair after it does not add to. V A and V O: the class pair (−60).
  assert.deepEqual(xs('AV'), [0, 600]);
  assert.deepEqual(xs('VA'), [0, 540]);
  assert.deepEqual(xs('VO'), [0, 540]);
  // Z O: the second lookup, behind an extension subtable. A O: no pair.
  assert.deepEqual(xs('ZO'), [0, 570]);
  assert.deepEqual(xs('AO'), [0, 680]);
  // Without GPOS the kern table stands: A V −70, V A −50.
  assert.deepEqual(xs('AVA', kern), [0, 610, 610 + 600 - 50]);
  assert.deepEqual(xs('AV', gpos, { kerning: false }), [0, 680]);
  assert.deepEqual(xs('AVA', kern, { tracking: 25 }), [0, 635, 635 + 600 - 50 + 25]);
  const line = textShapes(gpos, 'A V?', { size: 2, tracking: 0.1 });
  const expected = [0, 1.46, 2.06, 3.36];
  line.glyphs.forEach((g, i) => close(g.x, expected[i], 1e-9, g.char));
  close(line.width, 4.36, 1e-9);
  assert.deepEqual(line.missing, ['?']);
  assert.deepEqual(line.glyphs.map(g => g.shapes.length), [1, 0, 1, 1]);
  close(bounds(line.glyphs[2].shapes)[0], 2.06 + 0.04, 1e-9);
  close(meshArea(line.glyphs[0].shapes), AREA.A * 4e-6, 1e-6);
});

test('curves flatten to the tolerance, in output units', () => {
  const points = (tolerance: number): number => textShapes(gpos, 'O', { size: 1, tolerance }).glyphs[0].shapes[0].extractPoints().shape.length;
  assert.ok(points(0.0001) > points(0.01) * 3);
});

test('bad input: CFF, other containers, truncation, damage, options', () => {
  const sfnt = (tag: string): Uint8Array => new Uint8Array([...Buffer.from(tag, 'latin1'), 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.throws(() => parseFont(sfnt('OTTO')), /CFF \(PostScript\) outlines are not supported/);
  assert.throws(() => parseFont(sfnt('ttcf')), /collections/);
  assert.throws(() => parseFont(sfnt('wOF2')), /WOFF/);
  assert.throws(() => parseFont(sfnt('abcd')), /not a TrueType font/);
  assert.throws(() => parseFont(new Uint8Array(3)), /too short/);
  assert.throws(() => textShapes(gpos, 'A\nV'), /one line at a time/);
  assert.throws(() => textShapes(gpos, 'A', { size: 0 }), /size/);
  assert.throws(() => textShapes(gpos, 'A', { tracking: NaN }), /tracking/);
  assert.throws(() => textShapes({ ...gpos }, 'A'), /parseFont/);
  assert.throws(() => gpos.advanceWidth(11), /no glyph 11/);
  const whole = new Uint8Array(Buffer.from(FONT_GPOS, 'base64'));
  const attempt = (bytes: Uint8Array): void => {
    const font = parseFont(bytes);
    textShapes(font, 'ZORZA Ä T VAo.');
  };
  for (let length = 0; length < whole.length; length += 13) {
    try {
      attempt(whole.subarray(0, length));
    } catch (error) {
      assert.match(String(error), /EngineError/, `cut at ${length}: ${(error as Error).stack}`);
    }
  }
  // Every third byte flipped: the text lays out or is refused with the engine's error, never another.
  for (let i = 0; i < whole.length; i += 3) {
    const damaged = whole.slice();
    damaged[i] ^= 0xff;
    try {
      attempt(damaged);
    } catch (error) {
      assert.match(String(error), /EngineError/, `damaged at ${i}: ${(error as Error).stack}`);
    }
  }
});
