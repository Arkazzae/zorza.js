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
    'bytes==0-5', 'bytes=1 2-5', 'bytes=0-5-6', 'bytes=a-5', 'bytes=0-b', 'bytes=0x10-20', 'bytes=1.5-2', 'bytes=+1-2', 'bytes=0–5',
    // A unit other than bytes must be ignored (RFC 9110 §14.2), and a last position before the first is invalid (§14.1.1).
    'ziemniaki=0-10', 'items=0-5', 'none=0-5', 'bytesx=0-5', 'bytes=500-100', 'bytes=1-0', 'bytes=2000-1000']) {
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

test('the server answers the whole file for a range it must ignore', async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  // Plain mode serves ranges for every file, so package.json stands in for a media file.
  const server = await startServer({ root, mode: 'plain', port: 0 });
  try {
    const whole = await (await fetch(server.pageUrl('package.json'))).arrayBuffer();
    assert.ok(whole.byteLength > 100);
    const part = await fetch(server.pageUrl('package.json'), { headers: { Range: 'bytes=10-19' } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 10);
    for (const range of ['bytes=100-10', 'ziemniaki=0-10']) {
      const response = await fetch(server.pageUrl('package.json'), { headers: { Range: range } });
      assert.equal(response.status, 200, range);
      assert.equal(response.headers.get('content-range'), null, range);
      assert.equal((await response.arrayBuffer()).byteLength, whole.byteLength, range);
    }
  } finally { await server.close(); }
});

test('a HEAD request ignores its Range header', async () => {
  // RFC 9110 §14.2: GET is the only method for which range handling is defined, and a server
  // must ignore Range on any other. Plain mode serves ranges for every file, so package.json
  // stands in for a media file.
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const server = await startServer({ root, mode: 'plain', port: 0 });
  try {
    const plain = await fetch(server.pageUrl('package.json'), { method: 'HEAD' });
    const length = plain.headers.get('content-length');
    assert.equal(plain.status, 200);
    assert.ok(Number(length) > 100, `content-length ${length}`);
    for (const range of ['bytes=0-9', 'bytes=-5', 'bytes=999999-']) {
      const r = await fetch(server.pageUrl('package.json'), { method: 'HEAD', headers: { Range: range } });
      assert.equal(r.status, 200, `${range}: status ${r.status}, Content-Range ${r.headers.get('content-range')}`);
      assert.equal(r.headers.get('content-range'), null, range);
      assert.equal(r.headers.get('content-length'), length, range);
    }
    // GET keeps its ranges.
    const part = await fetch(server.pageUrl('package.json'), { headers: { Range: 'bytes=0-9' } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 10);
  } finally { await server.close(); }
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
