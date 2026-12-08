// tools/bench/size.ts: a start counts each same-origin file the page fetched once, compressed on its own, and leaves
// out the page, the favicon and other origins (reported apart).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { countStart, fileSizes, sizeTable } from '../../tools/bench/size.ts';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const FILES: Record<string, Uint8Array> = {
  'app.js': enc('import "./chunks/a.js";'.repeat(40)),
  'chunks/a.js': enc('export const a = 1;'.repeat(100)),
  'chunks/b.js': enc('export const b = 2;'),
};

test('a start counts each fetched file once, compressed on its own; the page, favicon and other origins stay out', () => {
  const base = 'http://127.0.0.1:9000/size/zorza/';
  const urls = [`${base}index.html?backend=webgpu`, `${base}app.js`, `${base}chunks/a.js`, `${base}chunks/a.js`, `${base}favicon.ico`, 'https://cdn.example/x.js', 'data:text/plain,1'];
  const c = countStart(urls, base, 'index.html', (p) => FILES[p] ?? null);
  assert.deepEqual(c.files, ['app.js', 'chunks/a.js']);
  assert.deepEqual(c.external, ['https://cdn.example/x.js']);
  const a = fileSizes(FILES['app.js']), b = fileSizes(FILES['chunks/a.js']);
  assert.equal(c.min, a.min + b.min);
  assert.equal(c.gzip, a.gzip + b.gzip);
  assert.equal(c.brotli, a.brotli + b.brotli);
  assert.ok(a.brotli < a.min && a.gzip < a.min, 'repetitive text compresses');
  assert.throws(() => countStart([`${base}missing.js`], base, 'index.html', () => null), /did not write/);
});

test('the table sorts each backend by brotli bytes and gives each engine its ratio to the smallest', () => {
  const row = (engine: string, backend: 'webgpu' | 'webgl2', brotli: number) => ({ engine, backend, frames: 30, heap: 2e6, start: { min: brotli * 4, gzip: brotli * 1.2, brotli, files: ['a.js'], external: [] } });
  const t = sizeTable([row('zorza', 'webgpu', 300_000), row('three', 'webgpu', 200_000), row('zorza', 'webgl2', 250_000)]);
  const gpu = t.split('### WebGL 2')[0];
  assert.ok(gpu.indexOf('| three |') < gpu.indexOf('| zorza |'));
  assert.match(gpu, /\| zorza \| 1 \| 1200\.0 \| 360\.0 \| 300\.0 \| 1\.50 \| 2\.00 \|/);
  assert.match(t, /### WebGL 2[^]*\| zorza \| 1 \| 1000\.0/);
});

test('rows of two bundlers give a table each, in the order named; a row without one is esbuild\'s', () => {
  const row = (engine: string, brotli: number, bundler?: 'esbuild' | 'rollup') => ({ engine, backend: 'webgl2' as const, bundler, frames: 30, heap: 2e6, start: { min: brotli * 4, gzip: brotli * 1.2, brotli, files: ['a.js'], external: [] } });
  const t = sizeTable([row('zorza', 110_000, 'rollup'), row('three', 111_000, 'rollup'), row('zorza', 127_000), row('three', 111_000, 'esbuild')]);
  const [, rollup, esbuild] = t.split(/## Chunks by /);
  assert.ok(rollup.startsWith('Rollup\n') && esbuild.startsWith('esbuild\n'));
  assert.ok(rollup.indexOf('| zorza |') < rollup.indexOf('| three |'), 'smallest first under Rollup');
  assert.ok(esbuild.indexOf('| three |') < esbuild.indexOf('| zorza |'), 'and under esbuild');
  assert.match(esbuild, /\| zorza \| 1 \| 508\.0 \| 152\.4 \| 127\.0 \| 1\.14 \|/);
  assert.ok(!sizeTable([row('zorza', 127_000)]).includes('## Chunks by'), 'one bundler: no heading');
});
