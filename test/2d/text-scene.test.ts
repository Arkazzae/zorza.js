// 2D text items on both fake backends (src/2d/text-scene.ts, text-font.ts, text.ts): glyph placement against the
// known metrics of the test rasterizer (text-fixtures.ts), painter order and batching with sprites, text objects,
// capacities, the device-pixel scale and its zoom buckets, the atlas and its uploads, and bitmap fonts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D } from '../../src/2d/engine.ts';
import { DrawScene, QUAD_FLOATS } from '../../src/2d/scene.ts';
import type { Scene2D } from '../../src/2d/scene.ts';
import type { Text2D, TextScene2D } from '../../src/2d/text-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { fakeRasterizer, textEngine } from './text-fixtures.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

const backends = ['webgpu', 'webgl2'] as const;

/** The drawn quads of a scene after its last render: x, y, width, height and the batch texture order. */
function quads(scene: Scene2D): { x: number; y: number; w: number; h: number; u: number; v: number }[] {
  const s = scene as DrawScene;
  return Array.from({ length: s.visible }, (_, i) => {
    const o = i * QUAD_FLOATS, q = s.upload;
    return { x: q[o], y: q[o + 1], w: q[o + 2], h: q[o + 5], u: q[o + 6], v: q[o + 7] };
  });
}

for (const backend of backends) {
  test(`2D text (${backend}): an engine without text has no fonts, and a dynamic font needs Canvas 2D or a rasterizer`, async () => {
    const fake = createFakeGl();
    const plain = await createEngine2D(new FakeCanvas(fake.gl, 32, 32).canvas, { backend: 'webgl2' });
    assert.equal('createFont' in plain, false);
    assert.throws(() => plain.createScene({ textCapacity: 4 } as never), /text was not declared at engine creation/);
    plain.destroy();
    await assert.rejects(createEngine2D(new FakeCanvas(createFakeGl().gl, 32, 32).canvas, { backend: 'webgl2', text: 1 as never }),
      /text must be a boolean/);

    const rig = await textEngine(backend);
    const { engine } = rig;
    assert.throws(() => engine.createFont({ family: 'serif' }), /dynamic fonts need Canvas 2D/);
    assert.throws(() => engine.createFont({ family: 'a;b', rasterizer: fakeRasterizer() }), /family must be/);
    assert.throws(() => engine.createFont({ family: 'serif', pageSize: 100, rasterizer: fakeRasterizer() }), /power of two/);
    assert.throws(() => engine.createFont({ family: 'serif', rasterizer: {} as never }), /measure and draw/);
    assert.throws(() => engine.createScene({ textCapacity: 2, glyphCapacity: 1 }), /glyphCapacity an integer from textCapacity/);
    const font = engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
    assert.equal(font.kind, 'dynamic');
    engine.destroyFont(font);
    assert.throws(() => engine.destroyFont(font), /destroyed or belongs to another engine/);
    rig.destroy();
  });

  test(`2D text (${backend}): glyphs land on the pixel grid at their measured advances, kerned, wrapped and aligned`, async () => {
    const rig = await textEngine(backend);
    const { engine } = rig;
    const rasterizer = fakeRasterizer();
    const font = engine.createFont({ family: 'serif', rasterizer });
    const scene = engine.createScene({ spriteCapacity: 4, textCapacity: 4, glyphCapacity: 64 });
    const camera = engine.createCamera({ x: 32, y: 24, pixelSnap: true });
    const label = scene.addText({ font, text: 'AV ab', x: 2.3, y: 3, size: 16 });
    engine.render(scene, camera);
    assert.deepEqual(rasterizer.fonts, ['normal 400 16px serif']);
    // 16 px: advances 8 (space 4), "AV" kerns by −2: pens 0, 6, 18, 26. Ink boxes start a pixel left of the pen and
    // 13 pixels above the baseline (0.7 × 16 = 11.2, widened), which sits 12.8 → 13 below the top. 2.3 + pen − 1 rounds.
    const drawn = quads(scene);
    assert.deepEqual(drawn.map(q => q.x), [1, 7, 19, 27]);
    assert.deepEqual(drawn.map(q => q.y), [3, 3, 3, 3]);
    assert.deepEqual(drawn.map(q => [q.w, q.h]), [[9, 16], [9, 16], [9, 16], [9, 16]]);
    assert.equal(engine.stats.drawCalls, 1, 'one atlas page draws in one call');

    label.text = 'ab cd ef';
    engine.render(scene, camera);
    assert.deepEqual(quads(scene).map(q => q.x), [1, 9, 21, 29, 41, 49]);
    // Wrapped at 44 units: "ab cd " (36 wide) / "ef" (16), 16 units apart, right-aligned in a 44-unit block.
    const wrapped = scene.addText({ font, text: 'ab cd ef', x: 0, y: 0, maxWidth: 44, align: 'right' });
    engine.render(scene, camera);
    const lines = quads(scene).slice(6);
    assert.deepEqual(lines.map(q => q.x), [7, 15, 27, 35, 27, 35]);
    assert.deepEqual(lines.map(q => q.y), [0, 0, 0, 0, 16, 16]);
    wrapped.remove();
    rig.destroy();
  });
}

test('2D text: letter spacing, line height, anchor and rotation place the block around its anchor', async () => {
  const rig = await textEngine('webgl2');
  const { engine } = rig;
  const font = engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
  const scene = engine.createScene({ textCapacity: 2 });
  const camera = engine.createCamera({ x: 32, y: 24, pixelSnap: true });
  // Two lines of "ab" (width 16 + 2 × 2 spacing = 20 with the trailing spacing), 20 units apart, centred on (40, 40).
  const label = scene.addText({ font, text: 'ab\nab', x: 40, y: 40, letterSpacing: 2, lineHeight: 20, anchorX: 0.5, anchorY: 0.5 });
  engine.render(scene, camera);
  let drawn = quads(scene);
  // Block 20 × 40: its top-left is (30, 20); the first baseline sits at (20 − 16) / 2 + 12.8 = 14.8 → 15.
  assert.deepEqual(drawn.map(q => q.x), [29, 39, 29, 39]);
  assert.deepEqual(drawn.map(q => q.y), [22, 22, 42, 42]);
  label.x = 40; label.y = 40; label.rotation = Math.PI / 2;
  engine.render(scene, camera);
  drawn = quads(scene);
  // A quarter turn clockwise about the anchor: local (−11, −18) maps to (40 + 18, 40 − 11).
  assert.ok(Math.abs(drawn[0].x - 58) < 1e-4 && Math.abs(drawn[0].y - 29) < 1e-4, `${drawn[0].x},${drawn[0].y}`);
  rig.destroy();
});

test('2D text: a label keeps its painter order among sprites when it grows, and objects stay apart', async () => {
  const rig = await textEngine('webgl2');
  const { engine } = rig;
  const font = engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
  const scene = engine.createScene({ spriteCapacity: 2, lineCapacity: 1, textCapacity: 2, glyphCapacity: 8 }) as TextScene2D;
  const camera = engine.createCamera({ x: 32, y: 24 });
  const white = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
  const label = scene.addText({ font, text: 'a', x: 0, y: 0 });
  const sprite = scene.addSprite({ texture: white, x: 50, y: 0, width: 4, height: 4 });
  label.text = 'abc';
  engine.render(scene, camera);
  assert.deepEqual(quads(scene).map(q => q.x), [-1, 7, 15, 50], 'the grown label still draws below the later sprite');
  assert.equal(engine.stats.drawCalls, 2);

  // Each object carries only its own kind's members: a label has no sprite region or line ends, a sprite no text.
  assert.equal('region' in label, false);
  assert.equal('set' in label, false);
  assert.equal('text' in sprite, false);
  scene.addSprite({ texture: white, x: 60 });
  assert.throws(() => scene.addSprite({ texture: white }), /sprite capacity exceeded/, 'glyph slots are not the caller\'s sprites');
  scene.addLine({ x0: 0, y0: 0, x1: 1, y1: 1 });
  assert.throws(() => scene.addLine({ x0: 0, y0: 0, x1: 1, y1: 1 }), /line capacity exceeded/, 'glyph slots are not lines');
  assert.throws(() => { label.text = 'abcdefghi'; }, /glyph capacity exceeded/);
  assert.throws(() => scene.addText({ font, text: 'abcdef' }), /glyph capacity exceeded/);
  assert.throws(() => engine.destroyFont(font), /still used by a text item/);

  label.tint = [1, 0, 0];
  label.alpha = 0.5;
  label.layer = -1;
  engine.render(scene, camera);
  const s = scene as unknown as DrawScene;
  assert.deepEqual(Array.from(s.upload.subarray(10, 14)), [1, 0, 0, 0.5]);
  assert.equal(s.upload[0], -1, 'a lower layer draws first');
  label.visible = false;
  engine.render(scene, camera);
  assert.equal(s.visible, 3, 'the sprites and the line');
  label.remove();
  assert.throws(() => { label.text = 'x'; }, /2D item was removed/);
  engine.destroyFont(font);
  rig.destroy();
});

test('2D text: 1,000 labels on one atlas page draw in one call, and an unchanged frame lays out and uploads nothing', async () => {
  const rig = await textEngine('webgpu');
  const { engine } = rig;
  const rasterizer = fakeRasterizer();
  const font = engine.createFont({ family: 'sans-serif', rasterizer });
  const scene = engine.createScene({ spriteCapacity: 0, lineCapacity: 0, textCapacity: 1000, glyphCapacity: 12_000 });
  const camera = engine.createCamera({ x: 32, y: 24 });
  let last: Text2D | null = null;
  for (let i = 0; i < 1000; i++) last = scene.addText({ font, text: `label ${String(i).padStart(4, '0')}`, x: (i % 4) * 16, y: Math.floor(i / 4) % 48, size: 4 });
  engine.render(scene, camera);
  assert.equal(engine.stats.drawCalls, 1);
  assert.ok(engine.stats.textureUploadBytes > 0, 'the first frame rasterizes the glyphs');
  const measured = rasterizer.measured, draws = rasterizer.draws.length;
  engine.render(scene, camera);
  assert.equal(engine.stats.instanceUploadBytes, 0);
  assert.equal(engine.stats.textureUploadBytes, 0);
  assert.throws(() => scene.addText({ font }), /text capacity exceeded/);
  last!.remove();
  const label = scene.addText({ font, text: 'label 0001', size: 4 });
  engine.render(scene, camera);
  assert.equal(engine.stats.textureUploadBytes, 0, 'cached glyphs upload nothing');
  assert.equal(rasterizer.measured, measured, 'and measure nothing, kerning included');
  assert.equal(rasterizer.draws.length, draws);
  label.remove();
  rig.destroy();
});

test('2D text: new glyphs rasterize in one draw and one upload per shelf run, and a full atlas resets', async () => {
  const rig = await textEngine('webgl2');
  const { engine, fake } = rig;
  const rasterizer = fakeRasterizer();
  const font = engine.createFont({ family: 'serif', pageSize: 64, maxPages: 1, rasterizer });
  const scene = engine.createScene({ textCapacity: 4, glyphCapacity: 128 });
  // Leave the entire 20-glyph run on screen, including its right end.
  engine.resize(192, 48);
  const camera = engine.createCamera({ x: 96, y: 24 });
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
  fake!.calls.length = 0;
  // 8 px: boxes 6 × 9 texels with padding 8 × 11: a 64-texel page holds 8 per shelf and 5 shelves (40 glyphs).
  const label = scene.addText({ font, text: ascii.slice(1, 41), size: 8 });
  engine.render(scene, camera);
  assert.equal(rasterizer.draws.length, 5, 'one draw per shelf');
  assert.equal(fake!.named('texSubImage2D').length, 5, 'one upload per shelf');
  assert.equal(engine.stats.textureUploadBytes, 5 * 64 * 12 * 4);
  // More glyphs than the page holds at once fail; fewer, after a reset, draw.
  label.text = ascii.slice(1);
  assert.throws(() => engine.render(scene, camera), /do not fit its atlas/);
  assert.throws(() => engine.render(scene, camera), /do not fit its atlas/, 'unchanged invalid text remains an error');
  label.text = ascii.slice(41, 61);
  engine.render(scene, camera);
  assert.equal(quads(scene).length, 20);
  assert.ok(quads(scene).every(q => q.v * 64 < 30), 'the reset refilled the page from the top');
  rig.destroy();
});

test('2D text: the device pixel ratio and the camera zoom in eighth-octave buckets set the raster size', async () => {
  const rig = await textEngine('webgl2', 1.5);
  const { engine } = rig;
  const rasterizer = fakeRasterizer();
  const font = engine.createFont({ family: 'serif', rasterizer });
  const scene = engine.createScene({ textCapacity: 1 });
  const camera = engine.createCamera({ x: 32, y: 24, pixelSnap: true });
  scene.addText({ font, text: 'abc', x: 10.1, y: 5, size: 10 });
  engine.render(scene, camera);
  assert.deepEqual(rasterizer.fonts, ['normal 400 15px serif']);
  for (const q of quads(scene)) {
    assert.ok(Math.abs(q.x * 1.5 - Math.round(q.x * 1.5)) < 1e-4, 'glyph origins on device pixels');
    assert.ok(Math.abs(q.w * 1.5 - Math.round(q.w * 1.5)) < 1e-4, 'one texel per device pixel');
  }
  camera.setView(32, 24, 1.04);
  engine.render(scene, camera);
  assert.deepEqual(rasterizer.fonts, ['normal 400 15px serif'], 'a zoom inside the bucket keeps the raster size');
  assert.ok(Math.abs(quads(scene)[0].w * 1.5 * 1.04 - 8) < 1e-4, 'and still draws one texel per device pixel');
  camera.setView(32, 24, 1.5);
  engine.render(scene, camera);
  // 2^(round(8 log2 1.5) / 8) = 2^(5/8): 15 × 1.542 = 23.13 px, quantized to 1/16.
  assert.equal(rasterizer.fonts.length, 2);
  assert.match(rasterizer.fonts[1], /^normal 400 23\.125px serif$/);
  rig.destroy();
});

test('2D text: grapheme clusters and right-to-left runs rasterize whole', async () => {
  const rig = await textEngine('webgl2');
  const { engine } = rig;
  const rasterizer = fakeRasterizer();
  const font = engine.createFont({ family: 'serif', rasterizer });
  const scene = engine.createScene({ textCapacity: 2 });
  const camera = engine.createCamera({ x: 32, y: 24 });
  scene.addText({ font, text: 'é שלום 12 עולם x', size: 8 });
  engine.render(scene, camera);
  const texts = rasterizer.draws.flatMap(d => d.texts);
  assert.ok(texts.includes('é'), 'a base and its combining mark');
  assert.ok(texts.includes('שלום 12 עולם'), 'a right-to-left run with its spaces and digits');
  assert.ok(texts.includes('x'));
  assert.equal(quads(scene).length, 3);
  rig.destroy();
});

test('2D text: numbers and code arrays replace the text without strings', async () => {
  const rig = await textEngine('webgl2');
  const { engine } = rig;
  const font = engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
  const scene = engine.createScene({ textCapacity: 1 });
  const camera = engine.createCamera({ x: 32, y: 24 });
  const label = scene.addText({ font, capacity: 8 });
  label.setNumber(-12.345, 2);
  engine.render(scene, camera);
  assert.equal(quads(scene).length, 6, '-12.35');
  label.setCodes(Uint16Array.of(0x41, 0x56, 0x42), 2);
  engine.render(scene, camera);
  assert.deepEqual(quads(scene).map(q => q.x), [-1, 5], 'AV kerned');
  assert.throws(() => label.setNumber(1, 10), /0 to 9 fraction digits/);
  assert.throws(() => label.setCodes([0x110000]), /code points/);
  assert.throws(() => label.setCodes([1, 2], 3), /count exceeds/);
  rig.destroy();
});

test('2D text: steady label changes and frames allocate nothing under every inlining set (text-alloc-probe.ts)', async () => {
  await checkAllocationProbe(new URL('./text-alloc-probe.ts', import.meta.url));
});

for (const backend of backends) {
  test(`2D text (${backend}): bitmap fonts validate pages, glyphs and kerning before retaining resources`, async () => {
    const rig = await textEngine(backend);
    const { engine } = rig;
    const page = engine.createTexture({ width: 16, height: 8 });
    const char = { id: 65, x: 0, y: 0, width: 8, height: 8, xadvance: 8, xoffset: 0, yoffset: 0 };
    const desc = { kind: 'bitmap' as const, size: 8, lineHeight: 8, base: 7, pages: [page], chars: [char] };
    for (const invalid of [
      { size: 0 }, { base: Infinity }, { lineHeight: NaN }, { pages: [] }, { pages: [{ ...page }] },
      { pages: Array(17).fill(page) }, { chars: [null] }, { chars: [char, char] }, { chars: Array(65537) },
      { chars: [{ ...char, id: -1 }] }, { chars: [{ ...char, y: 1 }] }, { chars: [{ ...char, xadvance: NaN }] },
      { chars: [{ ...char, page: 1 }] }, { chars: [{ ...char, width: 1.1 }] }, { kernings: Array(262145) },
      { kernings: [null] }, { kernings: [{ first: 65, second: 66, amount: Infinity }] },
    ]) assert.throws(() => engine.createFont({ ...desc, ...invalid } as typeof desc), /bitmap font/);
    const font = engine.createFont({ ...desc, kernings: [{ first: 65, second: 65, amount: -1 }] });
    const scene = engine.createScene({ textCapacity: 1 });
    assert.throws(() => engine.createScene({ textCapacity: 0 }), /positive integer/);
    for (let i = 0; i < 5; i++) scene.addText({ font, text: 'A' }).remove();
    const label = scene.addText({ font, text: 'AA' });
    engine.render(scene, engine.createCamera({ x: 32, y: 24 }));
    assert.deepEqual(quads(scene).map(q => q.x), [0, 7]);
    assert.throws(() => engine.destroyFont(font), /still used/);
    assert.throws(() => engine.destroyTexture(page), /still referenced/);
    label.remove();
    engine.destroyFont(font);
    engine.destroyTexture(page);
    rig.destroy();
  });
}

test('2D text retries a failed atlas upload without losing glyphs', async () => {
  const rig = await textEngine('webgl2');
  const { engine } = rig;
  const rasterizer = fakeRasterizer(), draw = rasterizer.draw;
  rasterizer.draw = () => new Uint8Array(0);
  const font = engine.createFont({ family: 'sans-serif', rasterizer });
  const scene = engine.createScene({ textCapacity: 1 });
  const camera = engine.createCamera({ x: 32, y: 24 });
  scene.addText({ text: 'A', font });
  assert.throws(() => engine.render(scene, camera), /fewer bytes/);
  rasterizer.draw = draw;
  engine.render(scene, camera);
  assert.ok(engine.stats.textureUploadBytes > 0);
  assert.equal(engine.stats.visibleItems, 1);
  rig.destroy();
});

for (const backend of backends) {
  test(`2D text (${backend}): a failed rasterizer cannot block a different scene's font`, async t => {
    const rig = await textEngine(backend);
    t.after(() => rig.destroy());
    const { engine } = rig, camera = engine.createCamera({ x: 32, y: 24 });
    const broken = fakeRasterizer(), healthy = fakeRasterizer();
    let attempts = 0;
    broken.draw = () => { attempts++; return new Uint8Array(0); };
    const first = engine.createFont({ family: 'serif', rasterizer: broken });
    const second = engine.createFont({ family: 'sans-serif', rasterizer: healthy });
    const a = engine.createScene({ textCapacity: 1 }), b = engine.createScene({ textCapacity: 1 });
    a.addText({ text: 'A', font: first });
    const label = b.addText({ text: 'B', font: second });
    assert.throws(() => engine.render(a, camera), /fewer bytes/);
    engine.render(b, camera);
    assert.deepEqual(healthy.draws.flatMap(d => d.texts), ['B']);
    assert.throws(() => engine.render(a, camera), /fewer bytes/);
    a.destroy();
    label.text = 'C';
    engine.render(b, camera);
    assert.equal(attempts, 2);
    assert.deepEqual(healthy.draws.flatMap(d => d.texts), ['B', 'C']);
    assert.equal(engine.stats.visibleItems, 1);
    engine.destroyFont(first);
  });

  test(`2D text (${backend}): a shared atlas recovers without replaying another scene's failed glyph`, async t => {
    const rig = await textEngine(backend);
    t.after(() => rig.destroy());
    const { engine } = rig, camera = engine.createCamera({ x: 32, y: 24 });
    const rasterizer = fakeRasterizer(), draw = rasterizer.draw;
    rasterizer.draw = (...args) => args[1].includes('X') ? new Uint8Array(0) : draw(...args);
    const font = engine.createFont({ family: 'serif', rasterizer });
    const a = engine.createScene({ textCapacity: 1 }), b = engine.createScene({ textCapacity: 1 });
    a.addText({ text: 'X', font });
    const label = b.addText({ text: 'B', font });
    engine.render(b, camera);
    assert.throws(() => engine.render(a, camera), /fewer bytes/);
    engine.render(b, camera);
    assert.equal(engine.stats.visibleItems, 1);
    label.text = 'C';
    engine.render(b, camera);
    assert.deepEqual(rasterizer.draws.at(-1)?.texts, ['C']);
    a.destroy();
    label.text = 'X';
    assert.throws(() => engine.render(b, camera), /fewer bytes/, 'a missing glyph cannot masquerade as uploaded');
    rasterizer.draw = draw;
    engine.render(b, camera);
    assert.deepEqual(rasterizer.draws.at(-1)?.texts, ['X']);
    assert.ok(engine.stats.textureUploadBytes > 0);
    b.destroy();
    engine.destroyFont(font);
  });
}

test('dynamic text falls back for missing font bounds and still validates glyph ink', async () => {
  const rig = await textEngine('webgl2');
  const { engine } = rig;
  try {
    const rasterizer = fakeRasterizer(), measure = rasterizer.measure;
    let invalid = false;
    rasterizer.measure = (css, text, out) => {
      measure(css, text, out);
      out.fontAscent = out.fontDescent = NaN;
      if (invalid) out.ascent = NaN;
    };
    const font = engine.createFont({ family: 'sans-serif', rasterizer });
    const scene = engine.createScene({ textCapacity: 1 });
    const camera = engine.createCamera({ x: 32, y: 24 });
    const label = scene.addText({ font, text: 'A\nA', size: 16 });
    engine.render(scene, camera);
    const drawn = quads(scene);
    assert.equal(drawn.length, 2);
    assert.equal(drawn[1].y - drawn[0].y, 16);
    invalid = true;
    label.text = 'Z';
    assert.throws(() => engine.render(scene, camera), /non-finite/);
  } finally { rig.destroy(); }
});
