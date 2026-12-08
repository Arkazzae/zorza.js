// The start ratchet in tools/check-package.ts: which files a backend's start loads
// in a Vite build manifest, how a measured start compares with its ceiling, and
// how --write-ceiling lowers the committed ceiling without raising it.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BROTLI_SLACK, compareStart, lowerCeiling, ROLLDOWN_VERSION, START_BACKENDS, START_CEILING_FILE, startFiles, VITE_VERSION,
  type StartCeiling, type ViteManifest,
} from '../../tools/check-package.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GPU = '../node_modules/zorzajs/dist/src/render/webgpu-backend.js';
const GL = '../node_modules/zorzajs/dist/src/render/gl/renderer.js';
const BACKENDS = { webgpu: 'zorzajs/dist/src/render/webgpu-backend.js', webgl2: 'zorzajs/dist/src/render/gl/renderer.js' };

/** An entry that imports a shared chunk, and two backends that import each other's chunks in a cycle. */
const manifest = (): Record<string, { file: string; isEntry?: boolean; isDynamicEntry?: boolean; imports?: string[] }> => ({
  'index.html': { file: 'assets/index.js', isEntry: true, imports: ['_shared.js'] },
  '_shared.js': { file: 'assets/shared.js' },
  [GPU]: { file: 'assets/webgpu.js', isDynamicEntry: true, imports: ['_gpu-a.js', '_shared.js'] },
  '_gpu-a.js': { file: 'assets/gpu-a.js', imports: ['_gpu-b.js'] },
  '_gpu-b.js': { file: 'assets/gpu-b.js', imports: ['_gpu-a.js'] },
  [GL]: { file: 'assets/gl.js', isDynamicEntry: true, imports: ['_gl.js'] },
  '_gl.js': { file: 'assets/gl-chunk.js' },
  '../node_modules/zorzajs/dist/src/render/lazy.js': { file: 'assets/lazy.js', isDynamicEntry: true },
});

describe('the files of each start', () => {
  test('the entry and the backend with what they import statically, each file once, through cycles', () => {
    assert.deepEqual(startFiles(manifest(), BACKENDS), {
      webgpu: ['assets/gpu-a.js', 'assets/gpu-b.js', 'assets/index.js', 'assets/shared.js', 'assets/webgpu.js'],
      webgl2: ['assets/gl-chunk.js', 'assets/gl.js', 'assets/index.js', 'assets/shared.js'],
    });
  });

  test('the backends the check measures are the two createEngine imports', () => {
    assert.deepEqual(START_BACKENDS, BACKENDS);
  });

  test('a manifest without exactly one entry is refused', () => {
    const none = manifest();
    delete none['index.html'];
    assert.throws(() => startFiles(none, BACKENDS), /has 0 entries, not one/);
    const two = { ...manifest(), 'other.html': { file: 'assets/other.js', isEntry: true } };
    assert.throws(() => startFiles(two, BACKENDS), /has 2 entries, not one/);
  });

  test('a backend that is missing or not loaded dynamically is refused rather than measured as nothing', () => {
    const missing = manifest();
    delete missing[GL];
    assert.throws(() => startFiles(missing, BACKENDS), /no dynamic entry for zorzajs\/dist\/src\/render\/gl\/renderer\.js/);
    const inlined = manifest();
    inlined[GPU] = { file: 'assets/webgpu.js', imports: [] };
    assert.throws(() => startFiles(inlined, BACKENDS), /no dynamic entry for zorzajs\/dist\/src\/render\/webgpu-backend\.js/);
    const lookalike: ViteManifest = { ...missing, '../node_modules/zorzajs/dist/src/render/gl/old-renderer.js': { file: 'x.js', isDynamicEntry: true } };
    assert.throws(() => startFiles(lookalike, BACKENDS), /no dynamic entry/);
  });

  test('an import the manifest does not list is refused', () => {
    const dangling = manifest();
    dangling['_gl.js'] = { file: 'assets/gl-chunk.js', imports: ['_gone.js'] };
    assert.throws(() => startFiles(dangling, BACKENDS), /imports _gone\.js but does not list it/);
  });
});

describe('the ceiling', () => {
  const ceiling = { minified: 400_000, brotli: 120_000 };

  test('a start at its ceiling passes and asks for nothing', () => {
    const r = compareStart('webgpu', ceiling, ceiling);
    assert.equal(r.ok, true);
    assert.doesNotMatch(r.detail, /lower the ceiling/);
  });

  test('a start under its ceiling passes and says how to lower it', () => {
    for (const measured of [{ minified: 399_999, brotli: 120_000 }, { minified: 400_000, brotli: 119_999 }]) {
      const r = compareStart('webgpu', measured, ceiling);
      assert.equal(r.ok, true);
      assert.match(r.detail, /lower the ceiling with node tools\/check-package\.ts --write-ceiling/);
    }
  });

  test('one minified byte over fails', () => {
    const r = compareStart('webgl2', { minified: 400_001, brotli: 119_000 }, ceiling);
    assert.equal(r.ok, false);
    assert.match(r.detail, /grew by 1 B minified; trim it, the ceiling only moves down/);
  });

  test('brotli passes within the slack between brotli builds and fails beyond it', () => {
    const slack = Math.floor(ceiling.brotli * BROTLI_SLACK);
    assert.ok(slack > 0 && slack < 1000);
    assert.equal(compareStart('webgpu', { minified: 400_000, brotli: ceiling.brotli + slack }, ceiling).ok, true);
    const r = compareStart('webgpu', { minified: 400_000, brotli: ceiling.brotli + slack + 1 }, ceiling);
    assert.equal(r.ok, false);
    assert.match(r.detail, new RegExp(`grew by ${slack + 1} B brotli`));
  });

  test('a backend without a ceiling fails', () => {
    const r = compareStart('webgl2', ceiling, undefined);
    assert.equal(r.ok, false);
    assert.match(r.detail, /has no ceiling for webgl2/);
  });

  test('--write-ceiling lowers each figure and never raises one', () => {
    const previous: StartCeiling = { vite: '8.4.0', rolldown: '1.3.4', starts: { webgpu: { minified: 100, brotli: 50 }, webgl2: { minified: 90, brotli: 40 } } };
    const measured: StartCeiling = { vite: '8.4.0', rolldown: '1.3.4', starts: { webgpu: { minified: 99, brotli: 51 }, webgl2: { minified: 95, brotli: 30 } } };
    assert.deepEqual(lowerCeiling(previous, measured).starts, { webgpu: { minified: 99, brotli: 50 }, webgl2: { minified: 90, brotli: 30 } });
  });

  test('--write-ceiling takes the measurement whole when there is no ceiling or the toolchain changed', () => {
    const measured: StartCeiling = { vite: '8.5.0', rolldown: '1.4.0', starts: { webgpu: { minified: 120, brotli: 60 } } };
    assert.deepEqual(lowerCeiling(null, measured), measured);
    const previous: StartCeiling = { vite: '8.4.0', rolldown: '1.3.4', starts: { webgpu: { minified: 100, brotli: 50 } } };
    assert.deepEqual(lowerCeiling(previous, measured), measured);
  });

  test('the committed ceiling was measured with the pinned toolchain and covers both backends', async () => {
    const committed = JSON.parse(await readFile(join(ROOT, START_CEILING_FILE), 'utf8')) as StartCeiling;
    assert.equal(committed.vite, VITE_VERSION);
    assert.equal(committed.rolldown, ROLLDOWN_VERSION);
    assert.deepEqual(Object.keys(committed.starts).sort(), Object.keys(START_BACKENDS).sort());
    for (const size of Object.values(committed.starts)) {
      assert.ok(Number.isSafeInteger(size.minified) && Number.isSafeInteger(size.brotli) && size.brotli > 0 && size.brotli < size.minified);
    }
  });
});
