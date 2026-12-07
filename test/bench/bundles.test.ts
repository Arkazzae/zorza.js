// The bundle census's split accounting (tools/bench/bundles.ts): which outputs of a split build a page that starts each
// backend fetches, read from esbuild's metafile, and their sizes.

import { strict as assert } from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKEND_MODULES, compressedSizes, filesSizes, largestInputs, outputOf, splitCensus, splitFetches, type SplitMeta } from '../../tools/bench/bundles.ts';

// entry → shared (static); entry ⇢ webgpu (dynamic) → shared, gpu-only; entry ⇢ gl (dynamic) → shared; entry ⇢ lazy.
const META: SplitMeta = { outputs: {
  'out/zorza.js': { bytes: 100, entryPoint: 'bench/.out/bench/adapters/zorza.js', imports: [
    { path: 'out/chunks/shared.js', kind: 'import-statement' },
    { path: 'out/chunks/webgpu-backend.js', kind: 'dynamic-import' },
    { path: 'out/chunks/renderer.js', kind: 'dynamic-import' },
    { path: 'out/chunks/particles.js', kind: 'dynamic-import' },
    { path: 'node:fs', kind: 'import-statement', external: true },
  ], inputs: { 'src/engine.js': { bytesInOutput: 60 }, 'bench/adapters/zorza.js': { bytesInOutput: 40 } } },
  'out/chunks/shared.js': { bytes: 50, imports: [], inputs: { 'src/render/materials.js': { bytesInOutput: 50 } } },
  'out/chunks/webgpu-backend.js': { bytes: 80, entryPoint: 'bench/.out/src/render/webgpu-backend.js', imports: [
    { path: 'out/chunks/shared.js', kind: 'import-statement' }, { path: 'out/chunks/gpu-only.js', kind: 'import-statement' },
  ], inputs: { 'src/render/renderer.js': { bytesInOutput: 80 } } },
  'out/chunks/gpu-only.js': { bytes: 30, imports: [], inputs: { 'shaders/forward.wgsl.js': { bytesInOutput: 30 } } },
  'out/chunks/renderer.js': { bytes: 70, entryPoint: 'bench/.out/src/render/gl/renderer.js', imports: [
    { path: 'out/chunks/shared.js', kind: 'import-statement' },
  ], inputs: { 'src/render/gl/renderer.js': { bytesInOutput: 70 } } },
  'out/chunks/particles.js': { bytes: 20, entryPoint: 'bench/.out/src/fx/particles.js', imports: [] },
} };

test('a start fetches the entry with its static imports and its backend chunk with its own, nothing lazy besides', () => {
  assert.deepEqual(splitFetches(META, 'bench/adapters/zorza.js', []), ['out/zorza.js', 'out/chunks/shared.js']);
  assert.deepEqual(splitFetches(META, 'bench/adapters/zorza.js', [BACKEND_MODULES.webgpu]),
    ['out/zorza.js', 'out/chunks/shared.js', 'out/chunks/webgpu-backend.js', 'out/chunks/gpu-only.js']);
  assert.deepEqual(splitFetches(META, 'bench/adapters/zorza.js', [BACKEND_MODULES.webgl2]),
    ['out/zorza.js', 'out/chunks/shared.js', 'out/chunks/renderer.js']);
  assert.equal(outputOf(META, 'src/render/gl/renderer.js'), 'out/chunks/renderer.js');
  assert.equal(outputOf(META, 'render/renderer.js'), null, 'a suffix matches whole path segments only');
  assert.throws(() => splitFetches(META, 'bench/adapters/zorza.js', ['src/2d/webgpu.js']), /no chunk for the dynamic import/);
  assert.throws(() => splitFetches(META, 'bench/adapters/other.js', []), /no output for the entry/);
});

test('the largest inputs sum over the fetched files', () => {
  const files = splitFetches(META, 'bench/adapters/zorza.js', [BACKEND_MODULES.webgpu]);
  assert.deepEqual(largestInputs(META, files, 3), [
    { input: 'src/render/renderer.js', bytes: 80 }, { input: 'src/engine.js', bytes: 60 }, { input: 'src/render/materials.js', bytes: 50 },
  ]);
});

test('sizes sum each file compressed on its own; an engine without a backend chunk has no start of its own', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bundles-test-'));
  try {
    const text = (n: number, c: string): string => `export const x=${JSON.stringify(c.repeat(n))};`;
    const files: Record<string, string> = {
      'out/zorza.js': text(100, 'a'), 'out/chunks/shared.js': text(50, 'b'), 'out/chunks/webgpu-backend.js': text(80, 'c'),
      'out/chunks/gpu-only.js': text(30, 'd'), 'out/chunks/renderer.js': text(70, 'e'), 'out/chunks/particles.js': text(20, 'f'),
    };
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'out/chunks'), { recursive: true });
    for (const [f, t] of Object.entries(files)) await writeFile(join(dir, f), t);
    const one = await compressedSizes(new TextEncoder().encode(files['out/zorza.js']));
    const two = await compressedSizes(new TextEncoder().encode(files['out/chunks/shared.js']));
    const entry = await filesSizes(dir, ['out/zorza.js', 'out/chunks/shared.js']);
    assert.deepEqual(entry, { minified: one.minified + two.minified, gzip: one.gzip + two.gzip, brotli: one.brotli + two.brotli });
    const census = await splitCensus(dir, META, 'bench/adapters/zorza.js');
    assert.deepEqual(census.entry, entry);
    assert.deepEqual(census.webgpu?.files, ['out/zorza.js', 'out/chunks/shared.js', 'out/chunks/webgpu-backend.js', 'out/chunks/gpu-only.js']);
    assert.ok(census.webgpu!.minified > census.entry.minified && census.all.minified > census.webgpu!.minified);
    // An engine older than 0.6 (no backend modules): its start is its entry, and the census says so with null.
    const old: SplitMeta = { outputs: { 'out/zorza.js': META.outputs['out/zorza.js'], 'out/chunks/shared.js': META.outputs['out/chunks/shared.js'] } };
    const oldCensus = await splitCensus(dir, { outputs: { ...old.outputs, 'out/zorza.js': { ...old.outputs['out/zorza.js'], imports: [{ path: 'out/chunks/shared.js', kind: 'import-statement' }] } } }, 'bench/adapters/zorza.js');
    assert.equal(oldCensus.webgpu, null);
    assert.equal(oldCensus.webgl2, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
