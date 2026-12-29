// The start ratchet in tools/check-package.ts: which files a backend's start loads
// in a Vite build manifest, how its bytes are measured apart from the hashes in
// chunk names, how a measured start compares with its ceiling, and
// how --write-ceiling lowers the committed ceiling without raising it, for the
// createEngine page and the createEngine2D page. Then the checks of the
// development copy: imports that cross between it and the production files, and
// what Node and a bundle must show with the development condition and without it.
// And that the guides' examples it compiles are still where it looks for them.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { errorCode, errorsUrl, errorTable } from '../../tools/error-codes.ts';
import {
  brotliUnitProblem, bundleProblems, compareStart, errorsLinks, GATED_BROTLI_QUALITY, measuredBytes, MEASURED_ERRORS_REF, SERVED_BROTLI_QUALITY, versionlessErrorsLink, conditionProblems, copyImportProblems, ENTRY_CONDITIONS, externalizedModules, guideSources, hashlessChunks, KNOWN_ERROR,
  knownProductionMessage, lowerCeiling, nodeSpecifiers, PACK_REFUSAL, ROLLDOWN_VERSION, START_BACKENDS, START_BACKENDS_2D, START_BROTLI, START_CEILING_FILE,
  START_PAGES, startFiles, startSize, VITE_VERSION, type ConditionRun, type StartCeiling, type ViteManifest,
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

test('the examples the package check compiles are where it looks for them in the README and the guides', async () => {
  // guideSources throws when a page gained or lost an example; `check-package` itself runs only in CI and before a release.
  const names = guideSources(await readFile(join(ROOT, 'README.md'), 'utf8')).map(([name]) => name);
  for (const name of ['first-sprite', 'first-model', 'quick-start', 'moved-camera', 'packed-level', 'first-game']) assert.ok(names.includes(name), name);
  assert.equal(new Set(names).size, names.length);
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

  test('the 2D page measures the two backends createEngine2D imports, each from its own source', async () => {
    assert.deepEqual(START_BACKENDS_2D, { webgpu: 'zorzajs/dist/src/2d/webgpu.js', webgl2: 'zorzajs/dist/src/2d/webgl2.js' });
    const engine = await readFile(join(ROOT, 'src/2d/engine.ts'), 'utf8');
    for (const path of Object.values(START_BACKENDS_2D)) {
      const source = path.replace('zorzajs/dist/', '').replace(/\.js$/, '.ts');
      assert.ok(existsSync(join(ROOT, source)), `${source} exists`);
      assert.match(engine, new RegExp(`await import\\('\\./${source.slice('src/2d/'.length).replace('.', '\\.')}'\\)`), `createEngine2D imports ${source} dynamically`);
    }
    assert.deepEqual(Object.fromEntries(Object.entries(START_PAGES).map(([page, { field, backends }]) => [page, [field, backends]])), {
      engine: ['starts', START_BACKENDS], '2d': ['starts2d', START_BACKENDS_2D],
    });
  });

  test('a 2D manifest yields the 2D starts, and the engine backends are not in it', () => {
    const gpu2d = '../node_modules/zorzajs/dist/src/2d/webgpu.js', gl2d = '../node_modules/zorzajs/dist/src/2d/webgl2.js';
    const twoD: ViteManifest = {
      'index.html': { file: 'assets/index.js', isEntry: true, imports: ['_scene.js'] },
      '_scene.js': { file: 'assets/scene.js' },
      [gpu2d]: { file: 'assets/webgpu.js', isDynamicEntry: true, imports: ['_scene.js', '_gpu.js'] },
      '_gpu.js': { file: 'assets/gpu.js' },
      [gl2d]: { file: 'assets/webgl2.js', isDynamicEntry: true, imports: ['_scene.js'] },
      '../node_modules/zorzajs/dist/src/2d/shapes-webgpu.js': { file: 'assets/shapes.js', isDynamicEntry: true, imports: ['_gpu.js'] },
    };
    assert.deepEqual(startFiles(twoD, START_BACKENDS_2D), {
      webgpu: ['assets/gpu.js', 'assets/index.js', 'assets/scene.js', 'assets/webgpu.js'],
      webgl2: ['assets/index.js', 'assets/scene.js', 'assets/webgl2.js'],
    });
    assert.throws(() => startFiles(twoD, START_BACKENDS), /no dynamic entry for zorzajs\/dist\/src\/render\/webgpu-backend\.js/);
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

describe('the start measure', () => {
  // One start file that names six chunks loaded later, as two builds write it: every byte alike but the hashes.
  const LATER = ['taa', 'post', 'shadow', 'views', 'gl-taa', 'edit'];
  const HASHES = [
    ['DkP3x9aB', 'B1x2y3z4', 'C_aQ-9fL', 'x7Yw0PqR', 'Zm4-kT_e', 'h2JvN8sU'],
    ['Qe81LmZt', 'u-0RkV3c', 'W9d_iYb2', 'a5GfHx7n', 'oC6pTz1M', 'S3jEw-4_'],
  ];
  const body = (n: number): string => Array.from({ length: n }, (_, i) => `function f${i}(a,b){return a*${i % 97}+b>>${i % 5}}`).join(';');
  const build = (hashes: readonly string[], extra = ''): { manifest: ViteManifest; start: string } => ({
    manifest: {
      'index.html': { file: 'assets/index-Aa0_Bb1-.js', isEntry: true },
      ...Object.fromEntries(LATER.map((name, i) => [`_${name}.js`, { file: `assets/${name}-${hashes[i]}.js` }])),
    },
    start: `${LATER.map((name, i) => `const ${name.replace('-', '')}=()=>import("./${name}-${hashes[i]}.js")`).join(';')};${body(300)}${extra}`,
  });
  const measure = (b: { manifest: ViteManifest; start: string }): { minified: number; brotli: number; served: number } => {
    const dir = mkdtempSync(join(tmpdir(), 'zorza-start-'));
    try {
      mkdirSync(join(dir, 'assets'));
      writeFileSync(join(dir, 'assets', 'index-Aa0_Bb1-.js'), b.start);
      return startSize(dir, ['assets/index-Aa0_Bb1-.js'], hashlessChunks(b.manifest));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('two builds that differ only in the hashes of chunks loaded later measure alike', () => {
    const [a, b] = HASHES.map(h => measure(build(h)));
    assert.equal(a!.minified, b!.minified);
    assert.equal(a!.brotli, b!.brotli);
  });

  test('the ceiling\'s figure is brotli at quality 9 of the normalized file, and the served one quality 11 of the file as it is', () => {
    const b = build(HASHES[0]!);
    const m = measure(b);
    const code = Buffer.from(b.start);
    const quality = (bytes: Buffer, q: number): number => brotliCompressSync(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: q } }).length;
    assert.equal(GATED_BROTLI_QUALITY, 9);
    assert.equal(SERVED_BROTLI_QUALITY, 11);
    assert.equal(m.brotli, quality(hashlessChunks(b.manifest)(code), 9));
    assert.equal(m.served, quality(code, 11));
  });

  test('a byte added to the start still shows, whatever the hashes', () => {
    const base = measure(build(HASHES[0]!));
    for (const hashes of HASHES) {
      const grown = measure(build(hashes, ';f0(1,2)'));
      assert.equal(grown.minified, base.minified + 8);
      assert.ok(grown.brotli > base.brotli, `${grown.brotli} against ${base.brotli}`);
    }
  });

  test('a chunk the start newly names shows too', () => {
    const base = measure(build(HASHES[0]!));
    const b = build(HASHES[0]!, ';const more=()=>import("./more-Tt5_Uu6-.js")');
    const more = measure({ manifest: { ...b.manifest, '_more.js': { file: 'assets/more-Tt5_Uu6-.js' } }, start: b.start });
    assert.ok(more.minified > base.minified && more.brotli > base.brotli);
  });

  test('every hash is zeroed in place: the length holds, and nothing else moves', () => {
    const b = build(HASHES[0]!);
    const plain = hashlessChunks(b.manifest)(Buffer.from(b.start)).toString('latin1');
    assert.equal(plain.length, b.start.length);
    for (const hash of HASHES[0]!) assert.ok(!plain.includes(hash), hash);
    assert.ok(plain.includes('import("./gl-taa-00000000.js")') && plain.includes('import("./taa-00000000.js")'));
    let restored = plain;
    LATER.forEach((name, i) => { restored = restored.replace(`./${name}-00000000.js`, `./${name}-${HASHES[0]![i]}.js`); });
    assert.equal(restored, b.start);
  });

  test('bytes that are not text pass through untouched', () => {
    const b = build(HASHES[0]!);
    const code = Buffer.concat([Buffer.from([0xff, 0xc3, 0x28, 0x00]), Buffer.from('"é ż 界"'), Buffer.from('import("./taa-DkP3x9aB.js")')]);
    const plain = hashlessChunks(b.manifest)(code);
    assert.equal(plain.length, code.length);
    assert.deepEqual(plain.subarray(0, code.length - 27), code.subarray(0, code.length - 27));
    assert.equal(plain.subarray(code.length - 27).toString(), 'import("./taa-00000000.js")');
  });

  test('a script named without a hash is refused, and files that are not scripts are left out', () => {
    assert.throws(() => hashlessChunks({ 'index.html': { file: 'assets/index.js', isEntry: true } }), /names the script assets\/index\.js without a content hash/);
    assert.throws(() => hashlessChunks({ 'a.js': { file: 'assets/a-short.js' } }), /without a content hash/);
    const style = hashlessChunks({ 'a.css': { file: 'assets/a-DkP3x9aB.css' } });
    assert.equal(style(Buffer.from('url(a-DkP3x9aB.css)')).toString(), 'url(a-DkP3x9aB.css)');
  });
});

describe('the version in the errors link', () => {
  // A start file as the production build writes it: the coded-error class with the link of its version, a hashed chunk.
  const coded = (version: string): string =>
    `class E extends Error{constructor(e){super(/^ZE[0-9A-Z]{5}( |$)/.test(e)?\`\${e} ${errorsUrl(version)}#\${e.slice(0,7).toLowerCase()}\`:e)}}`
    + `const t=()=>import("./taa-DkP3x9aB.js");export{E,t};`;
  const MANIFEST: ViteManifest = { 'index.html': { file: 'assets/index-Aa0_Bb1-.js', isEntry: true }, '_taa.js': { file: 'assets/taa-DkP3x9aB.js' } };

  test('the version in the link reads as one fixed text, so every version gives the same bytes', () => {
    const zeroed = versionlessErrorsLink('0.7.2')(Buffer.from(coded('0.7.2'))).toString('latin1');
    assert.equal(zeroed, coded('0.7.2').replace('/blob/v0.7.2/', `/blob/${MEASURED_ERRORS_REF}/`));
    const at = (version: string): string => measuredBytes(MANIFEST, version)(Buffer.from(coded(version))).toString('latin1');
    const versions = [...Array.from({ length: 10 }, (_, i) => `0.7.${i}`), ...Array.from({ length: 10 }, (_, i) => `0.8.${i}`), '0.10.0', '0.8.10', '1.0.0-rc.2', '0.8.0-dev'];
    for (const version of versions) assert.equal(at(version), at('0.7.2'), version);
    // A development version links to main, which reads as the same text.
    assert.ok(coded('0.8.0-dev').includes('/blob/main/docs/reference/errors.md#'));
  });

  test('the measure takes both figures of the normalized file, so a longer version moves neither', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zorza-version-'));
    try {
      mkdirSync(join(dir, 'assets'));
      const size = (version: string): { minified: number; brotli: number } => {
        writeFileSync(join(dir, 'assets', 'index-Aa0_Bb1-.js'), coded(version));
        const { minified, brotli } = startSize(dir, ['assets/index-Aa0_Bb1-.js'], measuredBytes(MANIFEST, version));
        return { minified, brotli };
      };
      assert.deepEqual(size('0.10.0'), size('0.7.2'));
      assert.deepEqual(size('0.8.0-dev'), size('0.7.2'));
      assert.equal(size('0.7.2').minified, coded('0.7.2').length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('every link in a file is zeroed and counted, and a file without one passes untouched', () => {
    const two = Buffer.from(`${coded('0.7.2')}${coded('0.7.2')}`);
    const zeroed = versionlessErrorsLink('0.7.2')(two).toString('latin1');
    assert.equal(zeroed.split(`/blob/${MEASURED_ERRORS_REF}/`).length, 3);
    assert.ok(!zeroed.includes('v0.7.2'));
    assert.equal(errorsLinks(two), 2);
    const plain = Buffer.from('export const x=1;');
    assert.equal(versionlessErrorsLink('0.7.2')(plain), plain);
    assert.equal(errorsLinks(plain), 0);
  });

  test('a link of another shape or another version is refused, so the version cannot stay in the measure unseen', () => {
    const zero = versionlessErrorsLink('0.7.2');
    for (const shape of [
      coded('0.7.3'),
      coded('0.7.2').replace('/blob/v0.7.2/', '/tree/v0.7.2/'),
      coded('0.7.2').replace('https://github.com/', 'https://gitlab.com/'),
      coded('0.7.2').replace('/blob/v0.7.2/', '/blob/0.7.2/'),
      'docs/reference/errors.md',
    ]) {
      assert.throws(() => zero(Buffer.from(shape)), /names docs\/reference\/errors\.md as ".*", not in the link https:\/\/github\.com\/\S+\/blob\/v0\.7\.2\/docs\/reference\/errors\.md whose version the measure zeroes/, shape);
    }
  });

  test('the measure counts the links each file of a start holds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zorza-link-'));
    try {
      mkdirSync(join(dir, 'assets'));
      writeFileSync(join(dir, 'assets', 'index-Aa0_Bb1-.js'), coded('0.7.2'));
      writeFileSync(join(dir, 'assets', 'taa-DkP3x9aB.js'), 'export const a=1;');
      const normalize = measuredBytes(MANIFEST, '0.7.2');
      assert.equal(startSize(dir, ['assets/index-Aa0_Bb1-.js'], normalize).links, 1);
      assert.equal(startSize(dir, ['assets/taa-DkP3x9aB.js'], normalize).links, 0);
      assert.equal(startSize(dir, ['assets/index-Aa0_Bb1-.js', 'assets/taa-DkP3x9aB.js'], normalize).links, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the ceiling', () => {
  const ceiling = { minified: 400_000, brotli: 120_000 };

  test('the as-served figure is reported beside the two that are compared', () => {
    const r = compareStart('webgl2', { minified: 400_000, brotli: 120_000, served: 120_431 }, ceiling);
    assert.equal(r.ok, true);
    assert.ok(r.detail.endsWith('120,000 B brotli (ceiling 120,000 B), 120,431 B brotli as served'), r.detail);
    // It is not compared: a start over the ceiling only as served passes, and one under it only as served fails.
    assert.equal(compareStart('webgl2', { minified: 400_000, brotli: 120_000, served: 130_000 }, ceiling).ok, true);
    assert.equal(compareStart('webgl2', { minified: 400_000, brotli: 121_000, served: 119_000 }, ceiling).ok, false);
  });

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

  test('one extra Brotli byte fails even when the minified start shrinks', () => {
    const r = compareStart('starts2d.webgl2', { minified: 399_999, brotli: 120_001 }, ceiling);
    assert.equal(r.ok, false);
    assert.match(r.detail, /grew by 1 B brotli/);
  });

  test('the WebGPU start fails on a 42-byte increase with chunk hashes zeroed', () => {
    const previous = { minified: 364_896, brotli: 113_355 };
    const r = compareStart('webgpu', { minified: 364_896, brotli: 113_397, served: 114_372 }, previous);
    assert.equal(r.ok, false);
    assert.match(r.detail, /grew by 42 B brotli/);
  });

  test('a backend without a ceiling fails and still reports what it measured', () => {
    const r = compareStart('webgl2', ceiling, undefined);
    assert.equal(r.ok, false);
    assert.match(r.detail, /has no ceiling for webgl2/);
    assert.ok(r.detail.startsWith(`${ceiling.minified.toLocaleString('en-US')} B minified, ${ceiling.brotli.toLocaleString('en-US')} B brotli; `));
  });

  test('a 2D backend without a ceiling names its record', () => {
    const r = compareStart('starts2d.webgpu', ceiling, undefined);
    assert.equal(r.ok, false);
    assert.match(r.detail, /has no ceiling for starts2d\.webgpu: add it with --write-ceiling/);
  });

  test('--write-ceiling lowers each figure of each page and never raises one', () => {
    const previous: StartCeiling = {
      vite: '8.4.0', rolldown: '1.3.4',
      starts: { webgpu: { minified: 100, brotli: 50 }, webgl2: { minified: 90, brotli: 40 } },
      starts2d: { webgpu: { minified: 30, brotli: 12 }, webgl2: { minified: 25, brotli: 10 } },
    };
    const measured: StartCeiling = {
      vite: '8.4.0', rolldown: '1.3.4',
      starts: { webgpu: { minified: 99, brotli: 51 }, webgl2: { minified: 95, brotli: 30 } },
      starts2d: { webgpu: { minified: 31, brotli: 11 }, webgl2: { minified: 24, brotli: 10 } },
    };
    const lowered = lowerCeiling(previous, measured);
    assert.deepEqual(lowered.starts, { webgpu: { minified: 99, brotli: 50 }, webgl2: { minified: 90, brotli: 30 } });
    assert.deepEqual(lowered.starts2d, { webgpu: { minified: 30, brotli: 11 }, webgl2: { minified: 24, brotli: 10 } });
  });

  test('--write-ceiling refuses a ceiling whose brotli figures are in another unit, and only lowers within the unit', () => {
    const starts = { webgpu: { minified: 100, brotli: 50 }, webgl2: { minified: 90, brotli: 40 } };
    const starts2d = { webgpu: { minified: 30, brotli: 12 }, webgl2: { minified: 25, brotli: 10 } };
    const measured: StartCeiling = {
      vite: '8.4.0', rolldown: '1.3.4', brotli: START_BROTLI,
      starts: { webgpu: { minified: 99, brotli: 48 }, webgl2: { minified: 95, brotli: 41 } },
      starts2d: { webgpu: { minified: 30, brotli: 11 }, webgl2: { minified: 24, brotli: 10 } },
    };
    // The unit before quality 9, and a file older than any unit, which holds brotli as served.
    assert.throws(() => lowerCeiling({ vite: '8.4.0', rolldown: '1.3.4', brotli: 'chunk hashes zeroed', starts, starts2d }, measured),
      new RegExp(`^Error: ${START_CEILING_FILE} holds brotli in the unit "chunk hashes zeroed", and this check measures it in the unit "${START_BROTLI}": the figures cannot be compared\\. .*--write-ceiling only lowers figures of its own unit$`));
    assert.throws(() => lowerCeiling({ vite: '8.4.0', rolldown: '1.3.4', starts, starts2d }, measured), /holds brotli as served, and this check measures it in the unit/);
    assert.equal(brotliUnitProblem(START_CEILING_FILE, START_BROTLI, START_BROTLI), null);
    const again = lowerCeiling({ vite: '8.4.0', rolldown: '1.3.4', brotli: START_BROTLI, starts, starts2d }, measured);
    assert.deepEqual(again.starts, { webgpu: { minified: 99, brotli: 48 }, webgl2: { minified: 90, brotli: 40 } });
  });

  test('--write-ceiling takes the measurement whole when there is no ceiling or the toolchain changed', () => {
    const measured: StartCeiling = {
      vite: '8.5.0', rolldown: '1.4.0', starts: { webgpu: { minified: 120, brotli: 60 } }, starts2d: { webgpu: { minified: 40, brotli: 15 } },
    };
    assert.deepEqual(lowerCeiling(null, measured), measured);
    const previous: StartCeiling = {
      vite: '8.4.0', rolldown: '1.3.4', starts: { webgpu: { minified: 100, brotli: 50 } }, starts2d: { webgpu: { minified: 30, brotli: 12 } },
    };
    assert.deepEqual(lowerCeiling(previous, measured), measured);
  });

  test('--write-ceiling adds the 2D starts to a ceiling written before the 2D page had one', () => {
    const previous = { vite: '8.4.0', rolldown: '1.3.4', starts: { webgpu: { minified: 100, brotli: 50 } } } as unknown as StartCeiling;
    const measured: StartCeiling = {
      vite: '8.4.0', rolldown: '1.3.4', starts: { webgpu: { minified: 101, brotli: 49 } }, starts2d: { webgpu: { minified: 30, brotli: 12 } },
    };
    assert.deepEqual(lowerCeiling(previous, measured), {
      vite: '8.4.0', rolldown: '1.3.4', starts: { webgpu: { minified: 100, brotli: 49 } }, starts2d: { webgpu: { minified: 30, brotli: 12 } },
    });
  });

  test('the committed ceiling was measured with the pinned toolchain and covers both backends of both pages', async () => {
    const committed = JSON.parse(await readFile(join(ROOT, START_CEILING_FILE), 'utf8')) as StartCeiling;
    assert.equal(committed.vite, VITE_VERSION);
    assert.equal(committed.rolldown, ROLLDOWN_VERSION);
    assert.equal(committed.brotli, START_BROTLI, 'the brotli figures are held at quality 9 with chunk hashes and the version zeroed');
    assert.deepEqual(Object.keys(committed).sort(), ['brotli', 'rolldown', 'starts', 'starts2d', 'vite']);
    for (const { field, backends } of Object.values(START_PAGES)) {
      assert.deepEqual(Object.keys(committed[field]).sort(), Object.keys(backends).sort(), field);
      for (const size of Object.values(committed[field])) {
        assert.ok(Number.isSafeInteger(size.minified) && Number.isSafeInteger(size.brotli) && size.brotli > 0 && size.brotli < size.minified);
      }
    }
    for (const backend of Object.keys(START_BACKENDS_2D)) {
      assert.ok(committed.starts2d[backend]!.minified < committed.starts[backend]!.minified, `the 2D start of ${backend} is smaller than the 3D one`);
    }
  });
});

describe('the development copy', () => {
  const code = errorCode(KNOWN_ERROR.template);
  const link = `https://github.com/Arkazzae/zorza.js/blob/v0.7.0/docs/reference/errors.md#${code.toLowerCase()}`;

  test('every entry lists the shared declarations, then the development copy, then the production files', () => {
    assert.deepEqual(ENTRY_CONDITIONS, ['types', 'development', 'default']);
  });

  test('the known error is a message of the sources, with its values in place', () => {
    const sites = [...errorTable(ROOT).values()].find(list => list[0]!.template === KNOWN_ERROR.template);
    assert.ok(sites, KNOWN_ERROR.template);
    assert.ok(sites.some(s => s.file === 'src/asset/primitives.ts'));
    assert.equal(KNOWN_ERROR.template.replace(/\{(\d)\}/g, (_, i: string) => KNOWN_ERROR.values[Number(i)]!), KNOWN_ERROR.text);
    assert.equal(KNOWN_ERROR.template.split(/\{\d+\}/).sort((a, b) => b.length - a.length)[0], KNOWN_ERROR.fragment);
  });

  test('an import across the development copy, either way, or to no module, is reported', () => {
    const files = {
      'dist/src/index.js': `export * from './core/assert.js';\nexport const x = () => import('../shaders/a.wgsl.js');\n`,
      'dist/src/core/assert.js': 'export class EngineError extends Error {}\n',
      'dist/shaders/a.wgsl.js': 'export default "";\n',
      'dist/dev/src/index.js': `export * from './core/assert.js';\nexport const x = () => import('../shaders/a.wgsl.js');\n`,
      'dist/dev/src/core/assert.js': 'export class EngineError extends Error {}\n',
      'dist/dev/shaders/a.wgsl.js': 'export default "";\n',
      'dist/tools/cli.js': `import { readFile } from 'node:fs/promises';\nimport '../src/core/assert.js';\n`,
    };
    assert.deepEqual(copyImportProblems(files), []);
    assert.deepEqual(copyImportProblems({ ...files, 'dist/dev/src/index.js': `export * from '../../src/core/assert.js';\n` }), [
      `dist/dev/src/index.js: '../../src/core/assert.js' leaves the development copy for dist/src/core/assert.js`,
    ]);
    assert.deepEqual(copyImportProblems({ ...files, 'dist/src/index.js': `const w = new URL('../dev/shaders/a.wgsl.js', import.meta.url);\n` }), [
      `dist/src/index.js: '../dev/shaders/a.wgsl.js' names dist/dev/shaders/a.wgsl.js of the development copy`,
    ]);
    assert.deepEqual(copyImportProblems({ ...files, 'dist/dev/src/index.js': `import('./gone.js');\n` }), [
      `dist/dev/src/index.js: './gone.js' names no module of the package`,
    ]);
  });

  const entries = (prefix: string): Record<string, string> => ({ zorzajs: `${prefix}/src/index.js`, 'zorzajs/geometry': `${prefix}/src/asset/geometry.js` });
  const development: ConditionRun = { resolved: entries('dist/dev'), sameClass: true, error: { message: KNOWN_ERROR.text, engineError: true } };
  const production: ConditionRun = { resolved: entries('dist'), sameClass: true, error: { message: `${code} sphere|radius|NaN ${link}`, engineError: true } };

  test('Node with the development condition loads the copy and says the text; without it, the production files and the code', () => {
    assert.match(production.error!.message, knownProductionMessage());
    assert.deepEqual(conditionProblems(development, true), []);
    assert.deepEqual(conditionProblems(production, false), []);
    assert.deepEqual(conditionProblems(production, true), [
      'zorzajs loads dist/src/index.js, not the development copy',
      'zorzajs/geometry loads dist/src/asset/geometry.js, not the development copy',
      `sphere(Number.NaN) says "${production.error!.message}", not "${KNOWN_ERROR.text}"`,
    ]);
    assert.deepEqual(conditionProblems(development, false), [
      'zorzajs loads dist/dev/src/index.js, not the production files',
      'zorzajs/geometry loads dist/dev/src/asset/geometry.js, not the production files',
      `sphere(Number.NaN) says "${KNOWN_ERROR.text}", not ${code} with sphere|radius|NaN and the link`,
    ]);
  });

  test('one copy loaded part way, two classes, or no EngineError is reported', () => {
    const mixed = { ...development, resolved: { ...development.resolved, 'zorzajs/core': 'dist/src/core/index.js' } };
    assert.deepEqual(conditionProblems(mixed, true), ['zorzajs/core loads dist/src/core/index.js, not the development copy']);
    assert.deepEqual(conditionProblems({ ...development, sameClass: false }, true), ['zorzajs and zorzajs/core export different EngineError classes']);
    assert.deepEqual(conditionProblems({ ...development, error: { message: KNOWN_ERROR.text, engineError: false } }, true), [
      'sphere(Number.NaN) threw something other than the EngineError of zorzajs and zorzajs/core',
    ]);
    assert.deepEqual(conditionProblems({ ...production, error: null }, false), ['sphere(Number.NaN) did not throw']);
    assert.deepEqual(conditionProblems({ ...production, error: { message: `${code} sphere|radius|NaN`, engineError: true } }, false), [
      `sphere(Number.NaN) says "${code} sphere|radius|NaN", not ${code} with sphere|radius|NaN and the link`,
    ]);
  });

  test('a bundle with the development condition has the text and no code; one without has the code and not the text', () => {
    const devBundle = 'function r(e,n,r){return Number.isFinite(r)||t(`${e}: ${n} is ${r}, not a finite number`),r}';
    const shipped = 'function r(e,n,r){return Number.isFinite(r)||t(`' + code + ' ${e}|${n}|${r}`),r}class E extends Error{constructor(e){super(/^ZE[0-9A-Z]{5}( |$)/.test(e)?`${e} https://x/errors.md#${e.slice(0,7).toLowerCase()}`:e)}}';
    assert.deepEqual(bundleProblems(devBundle, true), []);
    assert.deepEqual(bundleProblems(shipped, false), []);
    assert.deepEqual(bundleProblems(shipped, true), [
      `the text "${KNOWN_ERROR.fragment}" is missing`, `it holds error codes (${code}), so production modules are in it`, 'it holds the link of the production EngineError',
    ]);
    assert.deepEqual(bundleProblems(devBundle, false), [`it holds the text "${KNOWN_ERROR.fragment}"`, `the code ${code} is missing`]);
  });
});

describe('the packer entry', () => {
  test('a Node module a page imports is found in Vite\'s warnings, which is all Vite 8 leaves of it', () => {
    // Vite 8.4.0 with rolldown 1.3.4, building a page that imports node:zlib and fs (the bundle holds an empty stub).
    const log = '[plugin rolldown:vite-resolve] Module "node:zlib" has been externalized for browser compatibility, imported by "/p/main.js". '
      + 'See https://vite.dev/guide/troubleshooting.html#module-externalized-for-browser-compatibility for more details.\n'
      + '[plugin rolldown:vite-resolve] Module "fs" has been externalized for browser compatibility, imported by "/p/main.js".\n';
    assert.deepEqual(externalizedModules(log), ['node:zlib', 'fs']);
    assert.deepEqual(externalizedModules('vite v8.4.0 building for production...\n'), []);
  });

  test('a bundle\'s node: modules are found in imports, exports and dynamic imports, and nowhere else', () => {
    const js = 'import{a}from"node:fs";export*from\'node:zlib\';const m=import(`node:child_process`);const t="a node: module";';
    assert.deepEqual(nodeSpecifiers(js), ['node:fs', 'node:zlib', 'node:child_process']);
    assert.deepEqual(nodeSpecifiers('const s="nodes";function node(){}'), []);
  });

  test('the Node check expects the file and length in both builds', async () => {
    const glb = await readFile(join(ROOT, 'src', 'pack', 'glb.ts'), 'utf8');
    assert.ok(glb.includes('`not a GLB (only ${bytes.length} bytes)`'), 'src/pack/glb.ts still says it');
    assert.equal(PACK_REFUSAL.text, 'x.glb: not a GLB (only 4 bytes)');
    const table = errorTable(ROOT);
    for (const t of PACK_REFUSAL.templates) assert.ok(table.get(errorCode(t))?.some(site => site.file === 'src/pack/glb.ts'));
  });
});
