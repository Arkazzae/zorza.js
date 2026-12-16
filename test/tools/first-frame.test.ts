// The first-frame gate in tools/check-package.ts: which files a kind of content loads up to its first frame in a Vite
// build and in how many rounds, how its bytes are measured apart from the hashes in chunk names, how a kind compares
// with its ceiling and how --write-first-frame-ceiling lowers it, the scan for names of features a kind does not use,
// and the table of kinds itself. What each kind's page imports dynamically is test/tools/first-frame-loading.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  blockModuleProblems, startSize, compareFirstFrame, featureControl, featureNames, featureProblems, firstFrameGroups, FIRST_FRAME_BROTLI, FIRST_FRAME_CEILING_FILE, FIRST_FRAME_FEATURES,
  FIRST_FRAME_KINDS, firstFrameFiles, lowerFirstFrameCeiling, ROLLDOWN_VERSION, START_BACKENDS, START_BACKENDS_2D, VITE_VERSION,
  hashlessChunks, type ChunkModules, type FirstFrameCeiling, type FirstFrameFeature, type ViteManifest,
} from '../../tools/check-package.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const id = (source: string): string => `/project/node_modules/zorzajs/dist/${source}`;

/**
 * A build of a page: an entry with a shared chunk, the WebGPU backend with a chunk of its own, the scene runtime, the
 * texture upload, and a shared chunk that holds the hooks module. `hash` names every chunk's content hash.
 */
function build(hash: (name: string) => string): { manifest: ViteManifest; modules: ChunkModules } {
  const f = (name: string): string => `assets/${name}-${hash(name)}.js`;
  const manifest: ViteManifest = {
    'index.html': { file: f('index'), isEntry: true, imports: ['_shared.js'] },
    '_shared.js': { file: f('shared') },
    '../node_modules/zorzajs/dist/src/render/webgpu-backend.js': { file: f('webgpu-backend'), isDynamicEntry: true, imports: ['_shared.js', '_gpu.js'] },
    '_gpu.js': { file: f('gpu'), imports: ['_shared.js'] },
    '../node_modules/zorzajs/dist/src/engine-scene.js': { file: f('engine-scene'), isDynamicEntry: true, imports: ['_shared.js', '_hooks.js'] },
    '../node_modules/zorzajs/dist/src/render/texture-upload.js': { file: f('texture-upload'), isDynamicEntry: true, imports: ['_gpu.js'] },
    '_hooks.js': { file: f('hooks'), imports: ['_shared.js'] },
    '../node_modules/zorzajs/dist/src/render/taa-frame.js': { file: f('taa-frame'), isDynamicEntry: true },
  };
  const modules: ChunkModules = {
    [f('index')]: ['/project/index.html', '/project/main.js', id('src/index.js')],
    [f('shared')]: [id('src/core/assert.js')],
    [f('webgpu-backend')]: [id('src/render/webgpu-backend.js'), id('src/render/renderer.js')],
    [f('gpu')]: [id('src/gpu/gpu.js'), id('src/gpu/resources-webgpu.js')],
    [f('engine-scene')]: [id('src/engine-scene.js')],
    [f('texture-upload')]: [id('src/render/texture-upload.js')],
    [f('hooks')]: [id('src/render/hooks.js'), id('src/render/wgsl-subset.js')],
    [f('taa-frame')]: [id('src/render/taa-frame.js')],
  };
  return { manifest, modules };
}
const plain = build(() => 'AAAAAAAA');

describe('the files of a first frame', () => {
  test('the entry with its static imports, then each round of dynamic imports with theirs, each file once', () => {
    const imports = [['src/gpu/gpu.ts', 'src/render/webgpu-backend.ts'], ['src/engine-scene.ts'], ['src/render/texture-upload.ts']];
    assert.deepEqual(firstFrameFiles(plain.manifest, plain.modules, 'index.html', imports), {
      files: ['assets/engine-scene-AAAAAAAA.js', 'assets/gpu-AAAAAAAA.js', 'assets/hooks-AAAAAAAA.js', 'assets/index-AAAAAAAA.js',
        'assets/shared-AAAAAAAA.js', 'assets/texture-upload-AAAAAAAA.js', 'assets/webgpu-backend-AAAAAAAA.js'],
      rounds: 4,
    });
  });

  test('a plain pack keeps the block modules lazy, even if a shared chunk has no format names', () => {
    const lazy = 'assets/blocks-AAAAAAAA.js';
    const modules = { ...plain.modules, [lazy]: [id('src/gpu/block-formats.js'), id('src/render/texture-blocks.js')] };
    const manifest = { ...plain.manifest, '_blocks.js': { file: lazy, isDynamicEntry: true } };
    const files = firstFrameFiles(manifest, modules, 'index.html', []).files;
    assert.deepEqual(blockModuleProblems('pack', files, modules, ['blockNames']), []);
    assert.deepEqual(blockModuleProblems('pack-variants', files, modules, ['blocks', 'blockNames']),
      ['pack-variants uses block textures but its chunks do not include src/gpu/block-formats.ts']);
    const used = firstFrameFiles(manifest, modules, 'index.html', [['src/render/texture-blocks.ts']]);
    assert.deepEqual(blockModuleProblems('pack-variants', used.files, modules, ['blocks', 'blockNames']), []);

    // Only the static import changes. The same bytes must now fail the plain pack even with no format strings.
    const eager = { ...manifest, '_shared.js': { file: 'assets/shared-AAAAAAAA.js', imports: ['_blocks.js'] } };
    const leaked = firstFrameFiles(eager, modules, 'index.html', []).files;
    assert.deepEqual(blockModuleProblems('pack', leaked, modules, ['blockNames']), [
      `${lazy} loads src/gpu/block-formats.ts, which pack does not use`,
      `${lazy} loads src/render/texture-blocks.ts, which pack does not use`,
    ]);
    const gl = { ...modules, [lazy]: [id('src/gpu/block-textures-gl.js').replaceAll('/', '\\')] };
    assert.deepEqual(blockModuleProblems('png', leaked, gl, []), [`${lazy} loads src/gpu/block-textures-gl.ts, which png does not use`]);
    assert.deepEqual(blockModuleProblems('png', leaked, plain.modules, []), [`no module list for ${lazy}`]);
  });

  test('a module that is no entry is found in the chunk that holds it', () => {
    const { files, rounds } = firstFrameFiles(plain.manifest, plain.modules, 'index.html', [['src/render/webgpu-backend.ts'], ['src/render/hooks.ts']]);
    assert.ok(files.includes('assets/hooks-AAAAAAAA.js') && !files.includes('assets/engine-scene-AAAAAAAA.js'));
    assert.equal(rounds, 3);
  });

  test('a round whose chunks were all loaded before is no round', () => {
    // The texture upload's only chunk import is the backend's; gpu.ts is in that chunk too.
    const imports = [['src/render/webgpu-backend.ts'], ['src/gpu/resources-webgpu.ts'], ['src/engine-scene.ts']];
    assert.equal(firstFrameFiles(plain.manifest, plain.modules, 'index.html', imports).rounds, 3);
  });

  test('a module in no chunk and a page that is no entry are refused rather than measured as nothing', () => {
    assert.throws(() => firstFrameFiles(plain.manifest, plain.modules, 'index.html', [['src/render/texture-blocks.ts']]),
      /the Vite build has no chunk with zorzajs\/dist\/src\/render\/texture-blocks\.js/);
    assert.throws(() => firstFrameFiles(plain.manifest, plain.modules, 'png.html', []), /the Vite manifest has no entry png\.html/);
    assert.throws(() => firstFrameFiles(plain.manifest, plain.modules, '_shared.js', []), /the Vite manifest has no entry _shared\.js/);
    const dangling = { ...plain.manifest, '_gpu.js': { file: 'assets/gpu-AAAAAAAA.js', imports: ['_gone.js'] } };
    assert.throws(() => firstFrameFiles(dangling, plain.modules, 'index.html', [['src/render/webgpu-backend.ts']]), /imports _gone\.js but does not list it/);
  });

  test('a page of a build with several entries loads its own entry and what they share, not the other pages', () => {
    const two: ViteManifest = {
      ...plain.manifest,
      'index.html': { file: 'assets/index-AAAAAAAA.js', isEntry: true, imports: ['_common.js'] },
      'other.html': { file: 'assets/other-AAAAAAAA.js', isEntry: true, imports: ['_common.js'] },
      '_common.js': { file: 'assets/common-AAAAAAAA.js', imports: ['_shared.js'] },
    };
    const modules = { ...plain.modules, 'assets/other-AAAAAAAA.js': ['/project/other.js'], 'assets/common-AAAAAAAA.js': [id('src/engine.js')] };
    assert.deepEqual(firstFrameFiles(two, modules, 'other.html', []), {
      files: ['assets/common-AAAAAAAA.js', 'assets/other-AAAAAAAA.js', 'assets/shared-AAAAAAAA.js'], rounds: 1,
    });
  });
});

describe('the bytes of a first frame', () => {
  /** Writes a build's scripts: each chunk names the chunks it imports and the lazy one, as Vite's preload lists do. */
  function write(dir: string, { manifest }: ReturnType<typeof build>, extra = ''): void {
    const files = Object.values(manifest).map((c) => c.file);
    mkdirSync(join(dir, 'assets'), { recursive: true });
    for (const [i, file] of files.entries()) {
      const names = files.map((f) => `"./${f.slice('assets/'.length)}"`).join(',');
      writeFileSync(join(dir, file), `const m${i}=[${names}];export function f${i}(x){return x*${i}+m${i}.length}${file.includes('engine-scene') ? extra : ''}\n`);
    }
  }
  const imports = [['src/render/webgpu-backend.ts'], ['src/engine-scene.ts']];
  const measure = (dir: string, b: ReturnType<typeof build>): { minified: number; brotli: number; served: number; rounds: number } => {
    const { files, rounds } = firstFrameFiles(b.manifest, b.modules, 'index.html', imports);
    return { ...startSize(dir, files, hashlessChunks(b.manifest)), rounds };
  };

  test('two builds that differ only in the hashes of chunk names measure the same, and one more byte fails the kind', () => {
    const temp = mkdtempSync(join(tmpdir(), 'zorza-first-frame-bytes-'));
    try {
      // A change to the lazy TAA chunk alone moves its hash, which every chunk names; then other hashes for all.
      const other = build((name) => (name === 'taa-frame' ? 'Zz9_-Qq1' : 'AAAAAAAA'));
      const all = build((name) => `${name.length.toString(36)}b_C-d7E`.slice(0, 8));
      const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((n) => join(temp, n));
      write(a!, plain); write(b!, other); write(c!, all); write(d!, plain, ';');
      const first = measure(a!, plain);
      for (const [dir, built] of [[b!, other], [c!, all]] as const) {
        const again = measure(dir, built);
        assert.deepEqual({ ...again, served: 0 }, { ...first, served: 0 });
        assert.ok(again.served > 0);
      }
      const ceiling = { minified: first.minified, brotli: first.brotli, rounds: first.rounds };
      assert.equal(compareFirstFrame('scene.webgpu', first, ceiling).ok, true);
      const grown = measure(d!, plain);
      assert.equal(grown.minified, first.minified + 1);
      const r = compareFirstFrame('scene.webgpu', grown, ceiling);
      assert.equal(r.ok, false);
      assert.match(r.detail, /the first frame grew by 1 B minified/);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('a script of the build without a hash in its name is refused', () => {
    const named = { ...plain.manifest, '_plain.js': { file: 'assets/plain.js' } };
    assert.throws(() => hashlessChunks(named), /names the script assets\/plain\.js without a content hash/);
  });

  test('a name that ends another keeps its own hash zeroed, not the longer name\'s', () => {
    const manifest: ViteManifest = {
      'index.html': { file: 'assets/a-b-12345678.js', isEntry: true },
      '_b.js': { file: 'assets/b-12345678.js' },
    };
    const code = Buffer.from('import"./a-b-12345678.js";import"./b-12345678.js"');
    assert.equal(hashlessChunks(manifest)(code).toString(), 'import"./a-b-00000000.js";import"./b-00000000.js"');
  });
});

describe('the first-frame ceiling', () => {
  const ceiling = { minified: 400_000, brotli: 120_000, rounds: 4 };

  test('a kind at its ceiling passes and asks for nothing; under it, it says how to lower it', () => {
    const r = compareFirstFrame('png.webgpu', ceiling, ceiling);
    assert.equal(r.ok, true);
    assert.doesNotMatch(r.detail, /lower the ceiling/);
    for (const measured of [{ ...ceiling, minified: 399_999 }, { ...ceiling, brotli: 119_999 }, { ...ceiling, rounds: 3 }]) {
      const under = compareFirstFrame('png.webgpu', measured, ceiling);
      assert.equal(under.ok, true);
      assert.match(under.detail, /lower the ceiling with node tools\/check-package\.ts --write-first-frame-ceiling/);
    }
  });

  test('one byte over, minified or brotli, or one more round fails: there is no slack', () => {
    for (const [measured, grew] of [
      [{ ...ceiling, minified: 400_001 }, '1 B minified'], [{ ...ceiling, brotli: 120_001 }, '1 B brotli'], [{ ...ceiling, rounds: 5 }, '1 round'],
    ] as const) {
      const r = compareFirstFrame('png.webgl2', measured, ceiling);
      assert.equal(r.ok, false, grew);
      assert.match(r.detail, new RegExp(`the first frame grew by ${grew}; trim it, the ceiling only moves down`));
    }
  });

  test('a kind without a ceiling fails, names its record and still reports what it measured', () => {
    const r = compareFirstFrame('gi.webgl2', { ...ceiling, served: 125_000 }, undefined);
    assert.equal(r.ok, false);
    assert.equal(r.detail, `400,000 B minified, 120,000 B brotli, 125,000 B brotli as served, 4 rounds; ${FIRST_FRAME_CEILING_FILE} has no ceiling for gi.webgl2: add it with --write-first-frame-ceiling`);
  });

  const file = (kinds: FirstFrameCeiling['kinds'], toolchain: Partial<FirstFrameCeiling> = {}): FirstFrameCeiling =>
    ({ vite: '8.4.0', rolldown: '1.3.4', brotli: FIRST_FRAME_BROTLI, kinds, ...toolchain });

  test('--write-first-frame-ceiling lowers each figure of each kind and never raises one', () => {
    const previous = file({ scene: { webgpu: { minified: 100, brotli: 50, rounds: 3 }, webgl2: { minified: 90, brotli: 40, rounds: 3 } } });
    const measured = file({ scene: { webgpu: { minified: 99, brotli: 51, rounds: 4 }, webgl2: { minified: 95, brotli: 30, rounds: 2 } } });
    assert.deepEqual(lowerFirstFrameCeiling(previous, measured).kinds, {
      scene: { webgpu: { minified: 99, brotli: 50, rounds: 3 }, webgl2: { minified: 90, brotli: 30, rounds: 2 } },
    });
  });

  test('--write-first-frame-ceiling adds a new kind, drops one no longer measured, and takes the measurement whole for another toolchain', () => {
    const previous = file({ scene: { webgpu: { minified: 100, brotli: 50, rounds: 3 } }, gone: { webgpu: { minified: 1, brotli: 1, rounds: 1 } } });
    const measured = file({ scene: { webgpu: { minified: 101, brotli: 49, rounds: 3 } }, taa: { webgpu: { minified: 120, brotli: 60, rounds: 4 } } });
    assert.deepEqual(lowerFirstFrameCeiling(previous, measured).kinds, {
      scene: { webgpu: { minified: 100, brotli: 49, rounds: 3 } }, taa: { webgpu: { minified: 120, brotli: 60, rounds: 4 } },
    });
    assert.deepEqual(lowerFirstFrameCeiling(null, measured), measured);
    for (const changed of [{ vite: '8.5.0' }, { rolldown: '1.4.0' }]) {
      assert.deepEqual(lowerFirstFrameCeiling(file(previous.kinds, changed), measured), measured, JSON.stringify(changed));
    }
  });

  test('--write-first-frame-ceiling refuses a ceiling whose brotli figures are in another unit', () => {
    const previous = file({ scene: { webgpu: { minified: 100, brotli: 50, rounds: 3 } } }, { brotli: 'chunk hashes zeroed' });
    const measured = file({ scene: { webgpu: { minified: 99, brotli: 40, rounds: 3 } } });
    assert.throws(() => lowerFirstFrameCeiling(previous, measured),
      new RegExp(`${FIRST_FRAME_CEILING_FILE} holds brotli in the unit "chunk hashes zeroed", and this check measures it in the unit "${FIRST_FRAME_BROTLI}": the figures cannot be compared.*only lowers`));
  });

  test('a committed ceiling, once there is one, was measured with the pinned toolchain and holds every kind on each of its backends', () => {
    const path = join(ROOT, FIRST_FRAME_CEILING_FILE);
    if (!existsSync(path)) return; // written by the integration owner; until then the check reports without one
    const committed = JSON.parse(readFileSync(path, 'utf8')) as FirstFrameCeiling;
    assert.deepEqual([committed.vite, committed.rolldown, committed.brotli], [VITE_VERSION, ROLLDOWN_VERSION, FIRST_FRAME_BROTLI]);
    assert.deepEqual(Object.keys(committed.kinds).sort(), Object.keys(FIRST_FRAME_KINDS).sort());
    for (const [kind, { backends }] of Object.entries(FIRST_FRAME_KINDS)) {
      assert.deepEqual(Object.keys(committed.kinds[kind]!).sort(), Object.keys(backends).sort(), kind);
      for (const { minified, brotli, rounds } of Object.values(committed.kinds[kind]!)) {
        assert.ok(Number.isSafeInteger(minified) && Number.isSafeInteger(brotli) && brotli > 0 && brotli < minified && rounds >= 2, kind);
      }
    }
  });
});

describe('the names of features a kind does not use', () => {
  test('a name of a feature the kind does not use fails it, naming the file, its bytes and the name', () => {
    const temp = mkdtempSync(join(tmpdir(), 'zorza-first-frame-scan-'));
    try {
      writeFileSync(join(temp, 'scene.js'), 'const a=1;');
      writeFileSync(join(temp, 'sources.js'), 'const t={"bc7-rgba-unorm-srgb":1,"etc2-rgb8unorm":2};');
      const found = featureNames(temp, ['scene.js', 'sources.js']);
      assert.deepEqual(featureProblems('png', found, []), [
        "sources.js (53 B) holds 'bc7-rgba-unorm-srgb', a name of the block-compressed texture code, which png does not use",
        "sources.js (53 B) holds 'etc2-rgb8unorm', a name of the block-compressed texture code, which png does not use",
        "sources.js (53 B) holds 'bc7-rgba-unorm', a name of block-compressed format names, which png does not use",
        "sources.js (53 B) holds 'etc2-', a name of block-compressed format names, which png does not use",
      ]);
      assert.deepEqual(featureProblems('blocks', found, ['blocks', 'blockNames']), []);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('the control fails when no kind that uses a feature fetches one of its names on a backend: the names no longer find the code', () => {
    const name = (feature: FirstFrameFeature) => ({ file: 'a.js', bytes: 1, name: FIRST_FRAME_FEATURES[feature].names[0], feature });
    const blocks = { kind: 'blocks', uses: ['blocks', 'blockNames'] as FirstFrameFeature[] };
    const pack = { kind: 'pack', uses: ['blockNames'] as FirstFrameFeature[] };
    const held = featureControl([
      { ...blocks, backend: 'webgpu', found: [name('blocks'), name('blockNames')] }, { ...pack, backend: 'webgpu', found: [] },
      { ...blocks, backend: 'webgl2', found: [name('blocks')] }, { ...pack, backend: 'webgl2', found: [name('blockNames')] },
      { kind: 'scene', backend: 'webgl2', uses: [], found: [] },
    ]);
    assert.deepEqual(held, { ok: true, detail: 'names found: blocks on webgpu in blocks; blocks on webgl2 in blocks; blockNames on webgpu in blocks; blockNames on webgl2 in pack' });
    const lost = featureControl([{ ...blocks, backend: 'webgl2', found: [name('blockNames')] }, { ...pack, backend: 'webgl2', found: [] }]);
    assert.equal(lost.ok, false);
    assert.match(lost.detail, /^on webgl2, none of blocks fetches a name of the block-compressed texture code \('bc7-rgba-unorm-srgb', 'etc2-rgb8unorm', 'etc2-rgba8unorm'\): the names no longer find that code, so the scan proves nothing$/);
  });
});

describe('the kinds', () => {
  const backendModule = (path: string): string => path.replace(/^zorzajs\/dist\//, '').replace(/\.js$/, '.ts');

  test('each kind lists, for each of its backends, imports of modules that exist, among them where its start begins', () => {
    for (const [kind, { backends, imports }] of Object.entries(FIRST_FRAME_KINDS)) {
      assert.ok(backends === START_BACKENDS || backends === START_BACKENDS_2D, kind);
      assert.deepEqual(Object.keys(imports).sort(), Object.keys(backends).sort(), kind);
      for (const [backend, start] of Object.entries(backends)) {
        const listed = imports[backend]!.flat();
        assert.ok(listed.includes(backendModule(start)), `${kind} on ${backend} lists ${backendModule(start)}`);
        assert.equal(new Set(listed).size, listed.length, `${kind} on ${backend} lists each module once`);
        for (const source of listed) assert.ok(existsSync(join(ROOT, source)), `${kind} on ${backend}: ${source} exists`);
      }
    }
  });

  test('no page names a feature its kind does not use, so a name found is the engine\'s', () => {
    for (const [kind, { main, uses }] of Object.entries(FIRST_FRAME_KINDS)) {
      for (const [feature, { names }] of Object.entries(FIRST_FRAME_FEATURES)) {
        if (uses.includes(feature as FirstFrameFeature)) continue;
        for (const name of names) assert.ok(!main.includes(name), `${kind}'s page names '${name}'`);
      }
    }
  });

  test('each page is an async main() it calls last, with nothing awaited at its top level', () => {
    // An entry that awaits at its top level makes Rolldown split the start into many chunks.
    for (const [kind, { main }] of Object.entries(FIRST_FRAME_KINDS)) {
      const lines = main.split('\n');
      assert.equal(lines.at(-1), '', kind);
      assert.equal(lines.at(-2), 'main();', kind);
      const top = lines.filter((line) => !line.startsWith('  ') && line !== '');
      const imports = top.filter((line) => line.startsWith('import '));
      assert.deepEqual(top.slice(imports.length), ['async function main() {', '}', 'main();'], kind);
    }
  });

  test('kinds whose pages import the same names share one Vite build; the others build apart', () => {
    assert.deepEqual(firstFrameGroups(FIRST_FRAME_KINDS), {
      scene: ['scene', 'png', 'blocks', 'taa', 'screen-depth', 'gi'],
      pack: ['pack', 'pack-variants'],
      'gi-bake': ['gi-bake'],
      'sprite-2d': ['sprite-2d'],
    });
    const page = (imports: string) => ({ main: `${imports}\nasync function main() {\n  run();\n}\nmain();\n` });
    assert.deepEqual(firstFrameGroups({ a: page("import { x } from 'zorzajs';"), b: page("import { y } from 'zorzajs';"), c: page("import { x } from 'zorzajs';") }), { a: ['a', 'c'], b: ['b'] });
  });

  test('every feature is used by a kind, whose files are the control of its names', () => {
    const used = new Set(Object.values(FIRST_FRAME_KINDS).flatMap((k) => k.uses));
    assert.deepEqual([...used].sort(), Object.keys(FIRST_FRAME_FEATURES).sort());
  });
});
