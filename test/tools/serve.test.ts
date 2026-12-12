import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { rangeFor, startServer } from '../../tools/serve.ts';

const WHOLE = { whole: true }, NONE = { unsatisfiable: true };

test('rangeFor reads one byte range', () => {
  assert.deepEqual(rangeFor('bytes=0-99', 1000), { first: 0, last: 99 });
  assert.deepEqual(rangeFor('bytes=500-', 1000), { first: 500, last: 999 });
  assert.deepEqual(rangeFor('bytes=-200', 1000), { first: 800, last: 999 });
  assert.deepEqual(rangeFor('bytes=-5000', 1000), { first: 0, last: 999 });
  assert.deepEqual(rangeFor('bytes=990-5000', 1000), { first: 990, last: 999 });
  assert.deepEqual(rangeFor('  bytes  =  10  -  20  ', 1000), { first: 10, last: 20 });
  assert.deepEqual(rangeFor('\tBYTES=7-7\t', 1000), { first: 7, last: 7 });
});

test('rangeFor answers the whole body when there is no single well-formed range', () => {
  for (const header of [undefined, '', 'bytes', 'bytes=', 'bytes=5', 'bytes=0-1,5-6', '=0-5', 'by tes=0-5', 'by-tes=0-5', 'bytes2=0-5',
    'bytes==0-5', 'bytes=1 2-5', 'bytes=0-5-6', 'bytes=a-5', 'bytes=0-b', 'bytes=0x10-20', 'bytes=1.5-2', 'bytes=+1-2', 'bytes=0–5']) {
    assert.deepEqual(rangeFor(header, 1000), WHOLE, String(header));
  }
  assert.deepEqual(rangeFor('bytes=0-99', 0), WHOLE);
});

test('rangeFor reports ranges that cannot be satisfied', () => {
  assert.deepEqual(rangeFor('bytes=-', 1000), NONE);
  assert.deepEqual(rangeFor('bytes= - ', 1000), NONE);
  assert.deepEqual(rangeFor('bytes=1000-', 1000), NONE);
  assert.deepEqual(rangeFor('bytes=2000-3000', 1000), NONE);
  assert.deepEqual(rangeFor('bytes=-0', 1000), NONE);
});

test('rangeFor takes time linear in the header', () => {
  // Runs of spaces where a number may stand, with and without the "-" after them: the single
  // pattern this parser replaced took time quadratic in their length on the first shape.
  const shapes = [
    (n: number): string => 'bytes=' + ' '.repeat(n) + 'x' + ' '.repeat(n),
    (n: number): string => 'bytes=' + ' '.repeat(n) + '-' + ' '.repeat(n) + 'x',
    (n: number): string => ' '.repeat(n) + 'bytes' + ' '.repeat(n) + '=' + ' '.repeat(n) + '1' + ' '.repeat(n) + '-' + ' '.repeat(n),
  ];
  for (const shape of shapes) {
    const time = (n: number): number => {
      const header = shape(n);
      let best = Infinity;
      for (let i = 0; i < 5; i++) { const t = performance.now(); rangeFor(header, 1000); best = Math.min(best, performance.now() - t); }
      return best;
    };
    time(1000);
    const small = time(20_000), large = time(2_000_000);
    // 100 times the length: a quadratic parser would take 10 000 times as long. The bound leaves room for timer noise.
    assert.ok(large < 100 && large < Math.max(1, small) * 1000, `2 000 000 spaces took ${large.toFixed(2)} ms (20 000: ${small.toFixed(3)} ms)`);
  }
  assert.deepEqual(rangeFor(shapes[0](1000), 1000), WHOLE);
  assert.deepEqual(rangeFor(shapes[1](1000), 1000), WHOLE);
  assert.deepEqual(rangeFor(shapes[2](1000), 1000), { first: 1, last: 999 });
});

test('only opt-in plain local responses isolate the browser clock', async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  for (const isolatedClock of [false, true]) {
    const server = await startServer({ root, mode: 'plain', port: 0, isolatedClock });
    try {
      const response = await fetch(server.pageUrl('package.json'));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cross-origin-opener-policy'), isolatedClock ? 'same-origin' : null);
      assert.equal(response.headers.get('cross-origin-embedder-policy'), isolatedClock ? 'require-corp' : null);
      await response.text();
    } finally { await server.close(); }
  }
  for (const mode of ['opaque', 'origin'] as const) {
    await assert.rejects(startServer({ root, mode, isolatedClock: true }), /requires plain mode/);
  }
});
