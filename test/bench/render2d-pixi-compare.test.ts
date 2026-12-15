import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectedHit, fontHeight, fontPixels, fontWidth, glyphs, height, labels, pointerSamples, sprites,
  spriteHeight, spriteWidth, texturePixels, width } from '../../bench/render2d/pixi-compare/fixture.ts';

test('Pixi comparison inputs cover every texture and exercise painter order without clipping', () => {
  for (const count of [16, 17]) {
    const items = sprites(count);
    assert.equal(new Set(items.map(item => item.texture)).size, count);
    assert.equal(new Set(Array.from({ length: count }, (_, i) => String(texturePixels(i)))).size, count);
    assert.ok(items.every(item => item.x + spriteWidth + 1 <= width && item.y + spriteHeight <= height));
    assert.equal(expectedHit(items, 29.5, 15.5, 0), 2);
    assert.equal(expectedHit(items, 29.5, 15.5, 1), 2);
    assert.equal(expectedHit(items, 0.5, 0.5, 1), 0);
  }
});

test('the shared bitmap font covers every label and pointer queries mix hits and misses', () => {
  const atlas = fontPixels();
  assert.equal(atlas.length, fontWidth * fontHeight * 4);
  const glyphsById = new Map(glyphs.map(glyph => [glyph.id, glyph]));
  for (const label of labels()) for (const char of label.text) assert.ok(glyphsById.has(char.charCodeAt(0)));
  const items = sprites(17), samples = pointerSamples();
  assert.deepEqual(pointerSamples(), samples);
  const hits = samples.filter(({ x, y }) => expectedHit(items, x, y, 1) !== 0).length;
  assert.ok(hits > 0 && hits < samples.length);
});
