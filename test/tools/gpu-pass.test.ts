// tools/gpu-pass.ts: the table it reads from docs/development/gpu-testing.md, and the runs it plans for each page.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { importedExampleSources, pageBackends, pageRows, planRow, withBackend } from '../../tools/gpu-pass.ts';

const doc = readFileSync(new URL('../../docs/development/gpu-testing.md', import.meta.url), 'utf8');

test('every row of the example-pages table is read, with its parameters and text', () => {
  const rows = pageRows(doc);
  assert.ok(rows.length >= 20, `${rows.length} rows`);
  for (const r of rows) assert.ok(/^examples\/[\w-]+\/index\.html$/.test(r.page), r.page);
  const viewer = rows.find((r) => r.page === 'examples/viewer/index.html')!;
  assert.equal(viewer.params, 'scene=materials&tier=high&shot=1');
  assert.equal(rows.find((r) => r.page === 'examples/edit-check/index.html')!.params, '');
});

test('a page runs on both backends when it reads ?backend=, once on the backend it forces, else once with the default', () => {
  assert.deepEqual(pageBackends(`const b = new URLSearchParams(location.search).get('backend');`), { kind: 'both' });
  assert.deepEqual(pageBackends(`createEngine(canvas, { backend: 'webgpu', tier })`), { kind: 'forced', backend: 'webgpu' });
  assert.deepEqual(pageBackends(`createEngine(canvas, { tier })`), { kind: 'default' });
  assert.equal(withBackend('scene=materials&backend=webgpu', 'webgl2'), 'scene=materials&backend=webgl2');
  const prep = { page: 'examples/rooms-check/index.html', params: 'backend=webgpu', text: 'After the build, write its rooms with `node bench/gen/rooms-check.ts dist/examples/rooms-check`. Pass `--timeout 300`.' };
  const runs = planRow(prep, `get('backend')`);
  assert.deepEqual(runs.map((r) => [r.backend, r.params, r.timeout, r.prepare]), [
    ['webgpu', 'backend=webgpu', 300, ['node bench/gen/rooms-check.ts dist/examples/rooms-check']],
    ['webgl2', 'backend=webgl2', 300, ['node bench/gen/rooms-check.ts dist/examples/rooms-check']],
  ]);
  // A page that takes the parameter through a module it imports (examples/shared/temporal-page.ts) runs on both.
  assert.deepEqual(pageBackends(`import { BACKEND } from '../shared/temporal-page.ts';`, [`export const BACKEND = new URLSearchParams(location.search).get('backend');`]), { kind: 'both' });
  // A backend the page itself forces wins over a module it imports.
  assert.deepEqual(pageBackends(`createEngine(canvas, { backend: 'webgpu' })`, [`get('backend')`]), { kind: 'forced', backend: 'webgpu' });
  const only = planRow({ page: 'examples/direct-check/index.html', params: '', text: '' }, `createEngine(canvas, { backend: 'webgpu' })`);
  assert.equal(only.length, 1);
  assert.match(only[0].note, /WebGPU only/);
});

test('the listed pages: each one\'s source is where the table says, and every page that reads ?backend= gets two runs', () => {
  const read = (path: string): string | null => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
  for (const row of pageRows(doc)) {
    const main = fileURLToPath(new URL(`../../${row.page.replace('index.html', 'main.ts')}`, import.meta.url));
    const source = read(main) ?? '';
    const imported = importedExampleSources(main, read);
    const runs = planRow(row, source, imported);
    assert.equal(runs.length, pageBackends(source, imported).kind === 'both' ? 2 : 1, row.page);
    // taa-check and ssr-check read ?backend= in examples/shared/temporal-page.ts.
    if (/\/(taa|ssr)-check\//.test(row.page)) assert.equal(runs.length, 2, row.page);
  }
});
