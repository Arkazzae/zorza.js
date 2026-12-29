// The npm package build (tools/build-package.ts): the file map from sources to
// dist/, the published package.json, the specifier rewrite in JavaScript and in
// declarations, a complete build of the real entries under Node, and the
// development copy beside it (dist/dev, the "development" condition).
//
// This file takes longer than 15 s: it builds the real entries once (about 16 s alone on h3, 12 s of it TypeScript's
// declaration emit), and a smaller tree could not show that this repository's package builds, strips and imports.
// Every other build in it is of a one-module tree.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { build, rewriteSpecifiers, stripFile } from '../../tools/build.ts';
import { CODE_PATTERN, errorTable } from '../../tools/error-codes.ts';
import { commentIndex, productionModule, stripDevelopmentOnly } from '../../tools/production.ts';
import {
  buildPackage, copyCrossing, declarationPathOf, DEV_DIST, devJsPathOf, DIST, entriesOf, jsPathOf, leftoverTsSpecifiers, multilineLiteralTypes,
  publishedManifest, reachedFiles, referenceDirectives, rewriteReadmeForNpm, type PackageResult, type RepoManifest,
} from '../../tools/build-package.ts';
import { allowedInTarball, commandOnly, copyImportProblems, knownProductionMessage, packProductionRefusal, tarballProblems } from '../../tools/check-package.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repo = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as RepoManifest;

const ENTRIES: Readonly<Record<string, string>> = {
  '.': 'src/index.ts',
  './2d': 'src/2d/index.ts',
  './anim': 'src/anim/index.ts',
  './audio': 'src/audio/index.ts',
  './audio/raw': 'src/audio/raw.ts',
  './input': 'src/input/index.ts',
  './input/raw': 'src/input/raw.ts',
  './physics': 'src/physics/index.ts',
  './physics2d': 'src/physics2d/index.ts',
  './navigation': 'src/navigation/index.ts',
  './cloth': 'src/cloth/index.ts',
  './screen-effects': 'src/screen-effects/index.ts',
  './compute': 'src/compute/index.ts',
  './background': 'src/render/background.ts',
  './upscale': 'src/render/upscale.ts',
  './tone': 'src/render/tone.ts',
  './water': 'src/water/index.ts',
  './capture': 'src/render/cube-capture.ts',
  './lights': 'src/lights/index.ts',
  './occlusion': 'src/occlusion/index.ts',
  './pass-times': 'src/pass-times/index.ts',
  './probe-boxes': 'src/render/probe-boxes.ts',
  './wireframe': 'src/render/wireframe.ts',
  './decals': 'src/decals/index.ts',
  './first-person': 'src/first-person/index.ts',
  './reflection-probes': 'src/reflection-probes/index.ts',
  './asset': 'src/asset/pack-reader.ts',
  './fetch-pack': 'src/asset/fetch-pack.ts',
  './fetch-pack/worker': 'src/asset/fetch-pack-worker.ts',
  './geometry': 'src/asset/geometry.ts',
  './marching-cubes': 'src/asset/marching-cubes.ts',
  './controls': 'src/scene/controls.ts',
  './editing': 'src/scene/editing.ts',
  './prefabs': 'src/scene/prefabs.ts',
  './shadow-slots': 'src/scene/shadow-slots.ts',
  './volumes': 'src/scene/add-volume.ts',
  './volume-hooks': 'src/volume-hooks/index.ts',
  './variants': 'src/scene/variants.ts',
  './exchange': 'src/exchange/index.ts',
  './exr': 'src/asset/exr.ts',
  './css3d': 'src/css3d/index.ts',
  './snapshot': 'src/snapshot/index.ts',
  './svg': 'src/asset/svg.ts',
  './font': 'src/asset/font.ts',
  './core': 'src/core/index.ts',
  './cluster-lod': 'src/cluster-lod/index.ts',
  './gi': 'src/gi/index.ts',
  './gi/gpu': 'src/gi/gpu.ts',
  './gi/rays': 'src/gi/rays.ts',
  './gi/worker': 'src/gi/worker.ts',
  './pack': 'src/pack/index.ts',
  './pack/worker': 'src/pack/worker.ts',
  './pack/analyze': 'src/pack/analyze.ts',
  './materials': 'src/materials/index.ts',
  './ui': 'src/ui/index.ts',
  './devtools': 'src/devtools/index.ts',
  './video': 'src/video/index.ts',
  './readback': 'src/readback/index.ts',
  './texels': 'src/texels/index.ts',
};

describe('the file map', () => {
  test('entries come from the repository exports, without ./package.json', () => {
    assert.deepEqual(entriesOf(repo), ENTRIES);
  });

  test('an export that is not a .ts module under src/ or shaders/ is refused', () => {
    for (const target of ['./src/gpu/webgpu-constants.d.ts', './dist/src/index.js', './README.md', './tools/build.ts']) {
      assert.throws(() => entriesOf({ name: 'x', version: '0.0.0', exports: { '.': target } }), /must name a \.ts file/, target);
    }
    assert.throws(() => entriesOf({ name: 'x', version: '0.0.0', exports: { './core': './src/core/index.ts' } }), /no "\." entry/);
  });

  test('sources map to dist/ beside each other, so relative imports between src/ and shaders/ hold', () => {
    assert.equal(jsPathOf('src/index.ts'), `${DIST}/src/index.js`);
    assert.equal(jsPathOf('shaders/pbr.wgsl.ts'), `${DIST}/shaders/pbr.wgsl.js`);
    assert.equal(declarationPathOf('src/anim/index.ts'), `${DIST}/src/anim/index.d.ts`);
    assert.equal(declarationPathOf('shaders/pbr.wgsl.ts'), `${DIST}/shaders/pbr.wgsl.d.ts`);
    assert.equal(declarationPathOf('src/gpu/webgpu-constants.d.ts'), `${DIST}/src/gpu/webgpu-constants.d.ts`);
    assert.throws(() => jsPathOf('src/gpu/webgpu-constants.d.ts'));
  });

  test('the development copy includes the library and command under dist/dev/', () => {
    assert.equal(DEV_DIST, `${DIST}/dev`);
    assert.equal(devJsPathOf('src/index.ts'), `${DIST}/dev/src/index.js`);
    assert.equal(devJsPathOf('shaders/pbr.wgsl.ts'), `${DIST}/dev/shaders/pbr.wgsl.js`);
    assert.equal(devJsPathOf('tools/cli.ts'), `${DIST}/dev/tools/cli.js`);
    for (const source of ['test/cli.ts', 'src/gpu/webgpu-constants.d.ts']) assert.throws(() => devJsPathOf(source), source);
  });

  test('an import that crosses between the development copy and the rest is refused, either way', () => {
    assert.equal(copyCrossing('dist/dev/src/index.js', 'dist/dev/shaders/pbr.wgsl.js'), null);
    assert.equal(copyCrossing('dist/src/index.js', 'dist/shaders/pbr.wgsl.js'), null);
    assert.equal(copyCrossing('dist/dev/tools/cli.js', 'dist/dev/src/asset/pack-format.js'), null);
    assert.equal(copyCrossing('dist/dev/src/index.js', 'dist/src/core/assert.js'), 'leaves the development copy for dist/src/core/assert.js');
    assert.equal(copyCrossing('dist/src/index.js', 'dist/dev/src/core/assert.js'), 'names dist/dev/src/core/assert.js of the development copy');
    assert.equal(copyCrossing('dist/dev/tools/cli.js', 'dist/src/asset/pack-format.js'), 'leaves the development copy for dist/src/asset/pack-format.js');
  });

  test('the entries reach the WebGPU flag declarations and the shaders, and nothing outside src/ and shaders/', () => {
    const reached = reachedFiles(ROOT, Object.values(ENTRIES));
    assert.ok(reached.includes('src/gpu/webgpu-constants.d.ts'));
    assert.ok(reached.some(f => f.startsWith('shaders/')));
    for (const f of reached) assert.match(f, /^(src|shaders)\/.+\.ts$/);
    for (const f of Object.values(ENTRIES)) assert.ok(reached.includes(f));
  });

  test('the reference directive of src/gpu/gpu.ts is found as written', () => {
    return readFile(join(ROOT, 'src/gpu/gpu.ts'), 'utf8').then(code => {
      assert.deepEqual(referenceDirectives(code), ['/// <reference path="./webgpu-constants.d.ts" />']);
    });
  });
});

describe('the published package.json', () => {
  const published = publishedManifest(repo) as Record<string, unknown> & { exports: Record<string, unknown> };

  test('keeps the identity of the repository package', () => {
    for (const field of ['name', 'version', 'description', 'license', 'repository', 'homepage', 'bugs', 'keywords']) {
      assert.deepEqual(published[field], repo[field], field);
    }
    assert.equal(published.type, 'module');
  });

  test('maps each entry to its declarations, its development copy and its JavaScript, "types" first and "default" last', () => {
    const expected: Record<string, unknown> = {};
    for (const [subpath, source] of Object.entries(ENTRIES)) {
      const stem = source.slice(0, -3);
      expected[subpath] = { types: `./${DIST}/${stem}.d.ts`, development: `./${DIST}/dev/${stem}.js`, default: `./${DIST}/${stem}.js` };
    }
    expected['./package.json'] = './package.json';
    assert.deepEqual(published.exports, expected);
    for (const subpath of Object.keys(ENTRIES)) assert.deepEqual(Object.keys(published.exports[subpath] as object), ['types', 'development', 'default']);
    assert.equal(published.types, (published.exports['.'] as { types: string }).types);
  });

  test('ships dist/ with a CLI and no install scripts', () => {
    assert.deepEqual(published.files, [DIST]);
    assert.deepEqual(published.bin, { zorzajs: './dist/dev/tools/cli.js' });
    assert.deepEqual(published.sideEffects, ['asset/fetch-pack-worker', 'gi/worker', 'pack/worker'].flatMap((w) => [`./dist/src/${w}.js`, `./dist/dev/src/${w}.js`]));
    for (const field of ['scripts', 'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'engines', 'private']) {
      assert.equal(published[field], undefined, field);
    }
  });

  test('the tarball filter accepts the manifest, readme, licence and dist/ only, and no declarations in the development copy', () => {
    for (const p of ['package.json', 'README.md', 'LICENSE', 'dist/src/index.js', 'dist/src/index.d.ts', 'dist/dev/src/index.js', 'dist/dev/shaders/pbr.wgsl.js']) {
      assert.ok(allowedInTarball(p), p);
    }
    for (const p of ['src/index.ts', 'test/package/entry.test.ts', 'tools/build.ts', 'examples/viewer/main.ts', 'dist/src/index.ts', 'dist/x.map',
      'dist/dev/src/index.d.ts', 'dist/dev/tools/cli.ts', 'dist/dev/index.js', 'dist/dev/src/index.ts']) {
      assert.ok(!allowedInTarball(p), p);
    }
  });

  test('the contents check fails a tarball without the licence or the readme', () => {
    const exportsMap = {
      '.': { types: './dist/src/index.d.ts', development: './dist/dev/src/index.js', default: './dist/src/index.js' }, './package.json': './package.json',
    };
    const full = ['package.json', 'README.md', 'LICENSE', 'dist/src/index.js', 'dist/src/index.d.ts', 'dist/dev/src/index.js', 'dist/dev/tools/cli.js'];
    assert.deepEqual(tarballProblems(full, exportsMap), []);
    for (const file of ['LICENSE', 'README.md']) {
      assert.deepEqual(tarballProblems(full.filter(p => p !== file), exportsMap), [`missing ${file}`], file);
    }
    assert.deepEqual(tarballProblems([...full, 'src/index.ts'], exportsMap), ['unexpected src/index.ts']);
    assert.deepEqual(tarballProblems(full.filter(p => p !== 'dist/src/index.d.ts'), exportsMap), [
      'exports["."] names ./dist/src/index.d.ts, which the tarball lacks', 'dist/src/index.js has no .d.ts',
    ]);
  });

  test('the contents check fails an entry without the development condition, in another order, or on another module', () => {
    const full = ['package.json', 'README.md', 'LICENSE', 'dist/src/index.js', 'dist/src/index.d.ts', 'dist/src/a.js', 'dist/src/a.d.ts',
      'dist/dev/src/index.js', 'dist/dev/src/a.js'];
    const entry = (conditions: Record<string, string>): Record<string, Record<string, string> | string> => ({ '.': conditions, './package.json': './package.json' });
    assert.deepEqual(tarballProblems(full, entry({ types: './dist/src/index.d.ts', default: './dist/src/index.js' })), [
      'exports["."] has the conditions types, default, not types, development, default',
    ]);
    assert.deepEqual(tarballProblems(full, { '.': './dist/src/index.js' }), ['exports["."] has no conditions, not types, development, default']);
    assert.deepEqual(tarballProblems(full, entry({ types: './dist/src/index.d.ts', default: './dist/src/index.js', development: './dist/dev/src/index.js' })), [
      'exports["."] has the conditions types, default, development, not types, development, default',
    ]);
    for (const development of ['./dist/dev/src/a.js', './dist/src/index.js']) {
      assert.deepEqual(tarballProblems(full, entry({ types: './dist/src/index.d.ts', development, default: './dist/src/index.js' })), [
        `exports["."] "development" names ${development}, not the development copy of ./dist/src/index.js`,
      ], development);
    }
    assert.deepEqual(tarballProblems(full.filter(p => p !== 'dist/dev/src/index.js'), entry({ types: './dist/src/index.d.ts', development: './dist/dev/src/index.js', default: './dist/src/index.js' })), [
      'exports["."] names ./dist/dev/src/index.js, which the tarball lacks',
    ]);
    // A module of the development copy copies a production module, whose declarations it shares.
    const lone = [...full, 'dist/dev/src/b.js'];
    assert.deepEqual(tarballProblems(lone, entry({ types: './dist/src/index.d.ts', development: './dist/dev/src/index.js', default: './dist/src/index.js' })), [
      'dist/dev/src/b.js copies no production module (dist/src/b.js)',
    ]);
  });
});

describe('specifiers in declarations', () => {
  test('the rewrite turns every relative .ts specifier of tsc output into .js and keeps the length', () => {
    const dts = [
      `export * from './engine.ts';`,
      `export { EngineError } from './core/assert.ts';`,
      `import { type Caps } from './caps.ts';`,
      `export type { MaterialSpecular } from '../render/content-types.ts';`,
      `    readonly camera: import("./scene/camera.ts").Camera;`,
      `/// <reference path="./webgpu-constants.d.ts" />`,
    ].join('\n');
    const out = rewriteSpecifiers(dts);
    assert.equal(out.length, dts.length);
    assert.deepEqual(leftoverTsSpecifiers(dts), ['./engine.ts', './core/assert.ts', './caps.ts', '../render/content-types.ts', './scene/camera.ts']);
    assert.deepEqual(leftoverTsSpecifiers(out), []);
    assert.ok(out.includes(`import("./scene/camera.js").Camera`));
    assert.ok(out.includes('/// <reference path="./webgpu-constants.d.ts" />'));
  });
});

describe('text repeated in declarations', () => {
  test('a declared type that is a multi-line string is found, by export name', () => {
    const dts = [
      'export declare const FOG_WGSL = "\\nfn fogFactor(clip: vec4f) -> f32 {\\n}\\n";',
      'declare const _default: "\\nstruct FullscreenOut {\\n}\\n";',
      'export default _default;',
      'export declare const PBR_SPECULAR_WGSL: string;',
      'export declare const DEFAULT_SAMPLER_KEY = "repeat|repeat|linear|linear|linear";',
      'export declare const ESCAPED = "a\\\\nb";',
    ].join('\n');
    assert.deepEqual(multilineLiteralTypes(dts), ['FOG_WGSL', '_default']);
  });

  test('every exported WGSL text in shaders/ and src/ is typed string, not inferred as its own text', async () => {
    const files = reachedFiles(ROOT, Object.values(ENTRIES)).filter(f => !f.endsWith('.d.ts'));
    for (const file of files) {
      const code = await readFile(join(ROOT, file), 'utf8');
      for (const m of code.matchAll(/^export const (\w+) = \/\* wgsl \*\/ `/gm)) assert.fail(`${file}: ${m[1]} needs ": string"`);
      if (/^export default \/\* wgsl \*\/ `/m.test(code)) assert.match(code, /^` as string;$/m, `${file}: the default export needs "as string"`);
    }
  });
});

describe('the published build of the entries', () => {
  let dir: string;
  let result: PackageResult;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zorza-build-package-'));
    result = await buildPackage({ root: ROOT, outDir: join(dir, 'package') });
  });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  test('writes JavaScript, library declarations, the development copy of what the entries reach, and package metadata', () => {
    // The start barrels are what the plan of this build lists (tools/start-barrels.ts), under dist/barrels/ and nowhere else.
    const barrels = result.barrels!.barrels;
    assert.ok(barrels.length > 0, 'the build writes start barrels');
    for (const b of barrels) assert.match(b.path, /^dist\/barrels\/[\w-]+\.js$/);
    const library = reachedFiles(ROOT, Object.values(ENTRIES));
    const expected = ['LICENSE', 'README.md', 'package.json', ...library.filter(s => !s.endsWith('.d.ts')).map(jsPathOf),
      ...library.map(declarationPathOf), ...result.sources.filter(s => !s.endsWith('.d.ts')).map(devJsPathOf),
      ...barrels.map(b => b.path)].sort();
    assert.deepEqual(result.files, expected);
    assert.deepEqual(JSON.parse(JSON.stringify(result.manifest)), publishedManifest(repo));
    const entries = result.manifest.exports as Record<string, Record<string, string> | string>;
    const command = commandOnly(result.outDir, './dist/dev/tools/cli.js', entries);
    assert.ok(command.includes('dist/dev/src/pack/report.js'));
    assert.ok(result.files.includes('dist/dev/tools/pack/encode-worker.js'));
    assert.deepEqual(tarballProblems(result.files, entries, command), []);
  });

  test('every .js keeps the line and column of its production form (tools/production.ts), and no relative .ts specifier is left', async () => {
    const index = commentIndex(ROOT);
    for (const source of reachedFiles(ROOT, Object.values(ENTRIES)).filter(s => !s.endsWith('.d.ts'))) {
      const original = await readFile(join(ROOT, source), 'utf8');
      const ts = productionModule(original, source, index);
      const js = await readFile(join(result.outDir, jsPathOf(source)), 'utf8');
      // A start barrel rewrite (tools/start-barrels.ts) changes the columns of the import and re-export lines it routes
      // through a barrel and of the root's line that takes the barrel's pull; the plan names those lines. Every other
      // column stays, and no error position or stack frame points into an import statement.
      const rewritten = result.barrels!.lines.get(jsPathOf(source)) ?? new Set<number>();
      const columns = (code: string): (number | null)[] => code.split('\n').map((l, i) => (rewritten.has(i) ? null : l.length));
      assert.equal(js.split('\n').length, ts.split('\n').length, source);
      assert.deepEqual(columns(js), columns(ts), source);
      if (rewritten.size === 0) assert.equal(js.length, ts.length, source);
      assert.equal(js.split('\n').length, original.split('\n').length, `${source}: the production form keeps the line count`);
      assert.deepEqual(leftoverTsSpecifiers(js), [], source);
    }
  });

  test('every entry imports under Node from the built files, and the math, the physics and the geometry run', async () => {
    const manifest = JSON.parse(await readFile(join(result.outDir, 'package.json'), 'utf8')) as { exports: Record<string, { default: string } | string> };
    const modules: Record<string, Record<string, unknown>> = {};
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      if (typeof target === 'string') continue;
      modules[subpath] = await import(pathToFileURL(join(result.outDir, target.default)).href) as Record<string, unknown>;
      assert.ok(Object.keys(modules[subpath]).length > 0, subpath);
    }
    const core = modules['./core'] as { vec3: { create(x?: number, y?: number, z?: number): Float32Array; cross(o: Float32Array, a: Float32Array, b: Float32Array): Float32Array } };
    assert.deepEqual([...core.vec3.cross(core.vec3.create(), core.vec3.create(1, 0, 0), core.vec3.create(0, 1, 0))], [0, 0, 1]);
    type World = { createBody(def: object): { position: { y: number } }; step(dt: number): void };
    const physics = modules['./physics'] as { World: new () => World; boxShape(x: number, y: number, z: number): unknown; sphereShape(r: number): unknown };
    const world = new physics.World();
    world.createBody({ type: 'static', shape: physics.boxShape(20, 1, 20), position: [0, -0.5, 0] });
    const ball = world.createBody({ shape: physics.sphereShape(0.5), mass: 1, position: [0, 2, 0] });
    for (let i = 0; i < 120; i++) world.step(1 / 60);
    const y = ball.position.y;
    assert.ok(Math.abs(y - 0.5) < 0.05, `the ball rests on the ground, at y = ${y}`);
    type Model = { add(g: unknown, o?: object): Model; build(name: string, o?: object): { vertexCount: number; submeshes: unknown[] } };
    const geometry = modules['./geometry'] as { createModel(): Model; box(...a: number[]): unknown; sphere(...a: number[]): unknown };
    const mesh = geometry.createModel().add(geometry.box(1, 2, 1), { material: 1 }).add(geometry.sphere(0.5, 8, 4), { position: [0, 1.5, 0] }).build('m');
    assert.equal(mesh.vertexCount, 24 + 9 * 5);
    assert.equal(mesh.submeshes.length, 2);
  });

  test('shader text ships without its comments and composes as the sources do: every text, forward module and GL program', async () => {
    // A text as it reads without its comments: each line up to its `//`, without the spaces that end it.
    const bare = (t: string): string => t.split('\n').map(l => l.replace(/\s*\/\/.*$/, '').trimEnd()).join('\n');
    const both = async (source: string): Promise<[Record<string, unknown>, Record<string, unknown>]> => [
      await import(pathToFileURL(join(ROOT, source)).href) as Record<string, unknown>,
      await import(pathToFileURL(join(result.outDir, jsPathOf(source))).href) as Record<string, unknown>,
    ];
    const same = (what: string, make: (m: Record<string, unknown>) => unknown, dev: Record<string, unknown>, shipped: Record<string, unknown>): number => {
      let a: unknown, b: unknown;
      try { a = make(dev); } catch { a = Error; }
      try { b = make(shipped); } catch { b = Error; }
      const text = (v: unknown): string => typeof v === 'string' ? v : JSON.stringify(v);
      assert.equal(a === Error, b === Error, `${what}: one throws`);
      if (a !== Error) assert.equal(bare(text(b)), bare(text(a)), what);
      return a === Error ? 0 : text(a).length - text(b).length;
    };
    // Every string a shaders/ module exports; an anchor (a string with a comment that another one holds) stays in it.
    let devBytes = 0, shippedBytes = 0;
    const strings: [string, string, string][] = [];
    for (const source of result.sources.filter(s => s.startsWith('shaders/') && !s.endsWith('.d.ts'))) {
      const [dev, shipped] = await both(source);
      for (const [name, value] of Object.entries(dev)) {
        if (typeof value !== 'string') continue;
        same(`${source} ${name}`, m => m[name], dev, shipped);
        devBytes += value.length; shippedBytes += (shipped[name] as string).length;
        strings.push([`${source} ${name}`, value, shipped[name] as string]);
      }
    }
    for (const [anchor, devAnchor, shippedAnchor] of strings.filter(([, v]) => v.includes('//') && v.length < 400)) {
      for (const [holder, devText, shippedText] of strings) {
        if (holder !== anchor && devText.includes(devAnchor)) assert.ok(shippedText.includes(shippedAnchor), `${holder} holds ${anchor}`);
      }
    }
    assert.ok(devBytes - shippedBytes > 5000, `the exported texts lost ${devBytes - shippedBytes} bytes of comments`);
    // Every forward module of one feature and of two, with the impostor text loaded.
    const [fd, fs] = await both('shaders/forward.wgsl.ts');
    await (fd.loadImpostorText as () => Promise<void>)();
    await (fs.loadImpostorText as () => Promise<void>)();
    await (fd.loadGlassText as () => Promise<void>)();
    await (fs.loadGlassText as () => Promise<void>)();
    const flags = Object.entries(fd).filter(([k, v]) => k.startsWith('MODULE_') && typeof v === 'number').map(([, v]) => v as number);
    let forward = 0;
    for (const f of [0, ...flags]) for (const g of [0, ...flags]) {
      forward += same(`forwardModuleWgsl(${f | g})`, m => (m.forwardModuleWgsl as (w: number) => string)(f | g), fd, fs);
    }
    assert.ok(forward > 0, 'the forward modules lost their comments');
    // The GL programs of the output pass (with the anchor screen hooks are put before) and of the bloom chain.
    const [od, os] = await both('shaders/gl/output.glsl.ts');
    for (const range of [false, true]) for (const transparent of [false, true]) {
      same(`outputFragmentGlsl(${range}, ${transparent})`, m => (m.outputFragmentGlsl as (r: boolean, t: boolean) => string)(range, transparent), od, os);
      assert.ok((os.outputFragmentGlsl as (r: boolean, t: boolean) => string)(range, transparent).includes(os.GL_OUTPUT_DISPLAY_ANCHOR as string));
    }
  });

  test('the library throws coded EngineErrors with their values and a link; no long message text ships; every code resolves', async () => {
    const manifest = JSON.parse(await readFile(join(result.outDir, 'package.json'), 'utf8')) as { version: string; exports: Record<string, { default: string } | string> };
    const load = async (subpath: string): Promise<Record<string, unknown>> => {
      const target = manifest.exports[subpath] as { default: string };
      return await import(pathToFileURL(join(result.outDir, target.default)).href) as Record<string, unknown>;
    };
    const main = await load('.') as { EngineError: new (m: string) => Error };
    type Model = { add(g: unknown): Model; build(name: string): unknown };
    const geometry = await load('./geometry') as { sphere(...a: number[]): unknown; box(...a: number[]): unknown; createModel(): Model };
    const table = errorTable(ROOT);
    const caught = (f: () => unknown): Error => { try { f(); } catch (e) { return e as Error; } throw new Error('expected a throw'); };
    // A message with values: its code, the values in order, the link; the class and instanceof are the package's own.
    const e = caught(() => geometry.sphere(Number.NaN));
    assert.ok(e instanceof main.EngineError, 'an EngineError of the package');
    assert.equal(e.name, 'EngineError');
    const m = /^(ZE[0-9A-Z]{5}) sphere\|radius\|NaN https:\/\/github\.com\/[^ ]+\/errors\.md#(ze[0-9a-z]{5})$/.exec(e.message);
    assert.ok(m, e.message);
    assert.match(e.message, knownProductionMessage(), 'the message tools/check-package.ts expects of the production files');
    assert.ok(e.message.includes(`/blob/v${manifest.version}/`));
    assert.equal(m![2], m![1].toLowerCase());
    assert.match(table.get(m![1])![0].template, /^\{0\}: \{1\} is \{2\}, not a finite number$/);
    // A message without values: the code and the link alone.
    const e2 = caught(() => geometry.createModel().add(geometry.box(1, 1, 1)).build(''));
    assert.match(e2.message, /^ZE[0-9A-Z]{5} https:\/\/github\.com\/[^ ]+\/errors\.md#ze[0-9a-z]{5}$/);
    assert.equal(table.get(e2.message.slice(0, 7))![0].template, 'model.build: the mesh needs a name (a non-empty string)');
    const input = await load('./input/raw') as { parseBinding(text: string, resolve: null, dims: null): unknown };
    const binding = caught(() => input.parseBinding('not-a-control', null, null));
    assert.ok(binding instanceof main.EngineError);
    assert.equal(table.get(binding.message.slice(0, 7))![0].template, "binding '{0}': unknown control '{1}'");
    assert.ok(binding.message.includes('not-a-control'));

    const pack = await load('./asset') as { PackError: new (m: string) => Error; openPack(data: Uint8Array): Promise<unknown> };
    await assert.rejects(pack.openPack(new Uint8Array(0)), e => {
      assert.ok(e instanceof pack.PackError);
      assert.match(e.message, /^ZE[0-9A-Z]{5} 0\|[0-9]+ https:\/\/github\.com\//);
      assert.match(table.get(e.message.slice(0, 7))![0].template, /^pack: file is \{0\} bytes, shorter than/);
      return true;
    });

    // A packer refusal uses the PackError class of zorzajs/asset and carries the input file and byte count.
    const packer = await load('./pack') as { buildPack(inputs: unknown[]): unknown; GlbError: new (m: string) => Error; PackError: new (m: string) => Error };
    const refused = caught(() => packer.buildPack([{ file: 'x.glb', bytes: new Uint8Array(4) }]));
    assert.ok(refused instanceof packer.GlbError && refused instanceof pack.PackError);
    assert.equal(packer.PackError, pack.PackError);
    assert.match(refused.message, packProductionRefusal());

    // Every code in the package's JavaScript is in the table, and none of the table's longer texts ships.
    const codes = new Set<string>();
    const texts = [...table.values()].map((sites) => sites[0].template.split(/\{\d+\}/).sort((a, b) => b.length - a.length)[0]).filter((t) => t.length >= 32);
    for (const source of reachedFiles(ROOT, Object.values(ENTRIES)).filter(s => !s.endsWith('.d.ts'))) {
      const js = await readFile(join(result.outDir, jsPathOf(source)), 'utf8');
      for (const c of js.matchAll(CODE_PATTERN)) codes.add(c[0]);
      // Comments can describe the same behaviour as a message. Check the actual string and template literals.
      const file = ts.createSourceFile(source, js, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
      const literals: string[] = [];
      function visit(n: ts.Node): void {
        if (ts.isStringLiteralLike(n) || ts.isTemplateLiteralToken(n)) literals.push(n.text);
        ts.forEachChild(n, visit);
      }
      visit(file);
      const text = literals.join('\0');
      for (const t of texts) assert.ok(!text.includes(t), `${source} still has "${t}"`);
    }
    assert.ok(codes.size > 1000, `${codes.size} codes`);
    for (const c of codes) assert.ok(table.has(c), `${c} is not in the table`);
  });

  test('the development copy is each module as tools/build.ts writes it: no code, no link, shader comments kept', async () => {
    const devBuild = join(dir, 'dev-build');
    await build({ root: ROOT, outDir: devBuild, dirs: ['src', 'shaders'] });
    const developed = result.files.filter(f => f.startsWith(`${DEV_DIST}/`));
    assert.equal(developed.length, result.sources.filter(s => !s.endsWith('.d.ts')).length);
    let shaderComments = 0;
    for (const file of developed) {
      const js = await readFile(join(result.outDir, file), 'utf8');
      if (file.startsWith(`${DEV_DIST}/tools/`)) {
        const source = file.slice(DEV_DIST.length + 1, -3) + '.ts';
        assert.equal(js, rewriteSpecifiers(stripFile(await readFile(join(ROOT, source), 'utf8'), source)));
      } else {
        assert.equal(js, await readFile(join(devBuild, file.slice(DEV_DIST.length + 1)), 'utf8'), `${file} is the dev build of its source`);
      }
      assert.deepEqual(js.match(CODE_PATTERN), null, `${file} holds an error code`);
      assert.ok(!js.includes('errors.md'), `${file} links to the error table`);
      if (file.startsWith(`${DEV_DIST}/shaders/`) && js !== await readFile(join(result.outDir, file.replace(`${DEV_DIST}/`, `${DIST}/`)), 'utf8')) shaderComments++;
    }
    assert.ok(shaderComments > 0, 'the shader text of the development copy keeps its comments');
  });

  test('the development copy imports only itself, and nothing else imports it', async () => {
    const files: Record<string, string> = {};
    for (const file of result.files.filter(f => f.endsWith('.js'))) files[file] = await readFile(join(result.outDir, file), 'utf8');
    assert.deepEqual(copyImportProblems(files), []);
  });

  test('only the development copy warns about extreme principal moments', async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const manifest = JSON.parse(await readFile(join(result.outDir, 'package.json'), 'utf8'));
    for (const key of ['default', 'development']) {
      const file = manifest.exports['./physics'][key];
      const { World, sphereShape } = await import(pathToFileURL(join(result.outDir, file)).href);
      const w = new World();
      w.createBody({ shape: sphereShape(1), centerOfMass: [1e6, 0, 0] });
      assert.equal(warn.mock.callCount(), key === 'development' ? 1 : 0);
    }
  });

  test('the development entries throw EngineErrors with the text as written, of their own class', async () => {
    const manifest = JSON.parse(await readFile(join(result.outDir, 'package.json'), 'utf8')) as { exports: Record<string, Record<string, string> | string> };
    const load = async (subpath: string, condition: 'development' | 'default'): Promise<Record<string, unknown>> => {
      const target = manifest.exports[subpath] as Record<string, string>;
      return await import(pathToFileURL(join(result.outDir, target[condition]!)).href) as Record<string, unknown>;
    };
    const main = await load('.', 'development') as { EngineError: new (m: string) => Error };
    const core = await load('./core', 'development') as { EngineError: unknown };
    const shipped = await load('.', 'default') as { EngineError: new (m: string) => Error };
    assert.equal(core.EngineError, main.EngineError, 'zorzajs and zorzajs/core export one class');
    assert.notEqual(shipped.EngineError, main.EngineError, 'the production files have a class of their own');
    type Model = { add(g: unknown): Model; build(name: string): unknown };
    const geometry = await load('./geometry', 'development') as { sphere(...a: number[]): unknown; box(...a: number[]): unknown; createModel(): Model };
    const caught = (f: () => unknown): Error => { try { f(); } catch (e) { return e as Error; } throw new Error('expected a throw'); };
    const e = caught(() => geometry.sphere(Number.NaN));
    assert.equal(e instanceof main.EngineError, true, 'an EngineError of the development copy');
    assert.equal(e instanceof shipped.EngineError, false, 'not one of the production files');
    assert.equal(e.name, 'EngineError');
    assert.equal(e.message, 'sphere: radius is NaN, not a finite number');
    assert.equal(caught(() => geometry.createModel().add(geometry.box(1, 1, 1)).build('')).message, 'model.build: the mesh needs a name (a non-empty string)');
    const physics = await load('./physics', 'development') as { boxShape(x: number, y: number, z: number): unknown };
    assert.equal(caught(() => physics.boxShape(0, 4, 6)).message, 'physics: box width must be a positive number, got 0');
    const packer = await load('./pack', 'development') as { buildPack(inputs: unknown[]): unknown };
    assert.equal(caught(() => packer.buildPack([{ file: 'x.glb', bytes: new Uint8Array(4) }])).message, 'x.glb: not a GLB (only 4 bytes)');
    const pack = await load('./asset', 'development') as { PackError: new (m: string) => Error; openPack(data: Uint8Array): Promise<unknown> };
    await assert.rejects(pack.openPack(new Uint8Array(0)), e => {
      assert.ok(e instanceof pack.PackError);
      assert.match((e as Error).message, /^pack: file is 0 bytes, shorter than /);
      return true;
    });
  });

  test('rewrites relative README images and links for npm without touching code fences', async () => {
    const sample = [
      '<source srcset="docs/assets/a.svg">',
      '<img src="docs/assets/b.svg">',
      '![shot](docs/assets/c.png)',
      '[guide](docs/start/installing.md#npm) [dir](examples/2d/) [ext](https://example.com) [top](#top)',
      '```md',
      '[keep](docs/keep.md)',
      '```',
    ].join('\n');
    const out = rewriteReadmeForNpm(sample, { name: 'zorzajs', version: '0.5.2', exports: {}, repository: { url: 'git+https://github.com/Arkazzae/zorza.js.git' } });
    assert.ok(out.includes('srcset="https://raw.githubusercontent.com/Arkazzae/zorza.js/v0.5.2/docs/assets/a.svg"'));
    assert.ok(out.includes('src="https://raw.githubusercontent.com/Arkazzae/zorza.js/v0.5.2/docs/assets/b.svg"'));
    assert.ok(out.includes('![shot](https://raw.githubusercontent.com/Arkazzae/zorza.js/v0.5.2/docs/assets/c.png)'));
    assert.ok(out.includes('[guide](https://github.com/Arkazzae/zorza.js/blob/v0.5.2/docs/start/installing.md#npm)'));
    assert.ok(out.includes('[dir](https://github.com/Arkazzae/zorza.js/tree/v0.5.2/examples/2d/)'));
    assert.ok(out.includes('[ext](https://example.com) [top](#top)'));
    assert.ok(out.includes('[keep](docs/keep.md)'));
    const builtReadme = await readFile(join(result.outDir, 'README.md'), 'utf8');
    assert.ok(builtReadme.includes('https://raw.githubusercontent.com/Arkazzae/zorza.js/'));
  });
});

describe('safety', () => {
  // A package of one module: the property is what happens to the output directory, which does not depend on what the
  // entries hold (the build above checks that), and a build of the repository takes half a minute.
  test('a second build replaces the first: the same files, and a file left in the package is gone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'zorza-build-package-again-'));
    try {
      const files: Record<string, string> = {
        'package.json': JSON.stringify({ name: repo.name, version: '0.0.0', exports: { '.': './src/index.ts', './package.json': './package.json' } }),
        'src/index.ts': 'export const one: number = 1;\n',
        'tools/cli.ts': 'export const cli: number = 1;\n',
        'README.md': '# One\n',
        'LICENSE': 'MIT\n',
      };
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      }
      const outDir = join(root, 'package');
      const first = await buildPackage({ root, outDir, barrels: false });
      assert.ok(first.files.includes(jsPathOf('src/index.ts')), first.files.join(' '));
      const left = join(outDir, DIST, 'left.js');
      await writeFile(left, 'export {};\n');
      const again = await buildPackage({ root, outDir, barrels: false });
      assert.deepEqual(again.files, first.files);
      await assert.rejects(readFile(left), { code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('refuses to empty the repository, a part of it, or an unrelated directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zorza-build-package-guard-'));
    try {
      await mkdir(join(dir, 'other'));
      await writeFile(join(dir, 'other', 'keep.txt'), 'mine');
      for (const outDir of [ROOT, join(ROOT, 'src'), join(ROOT, 'tools', 'x'), dirname(ROOT), join(dir, 'other')]) {
        await assert.rejects(buildPackage({ root: ROOT, outDir }), /refusing to empty/, outDir);
      }
      assert.equal(await readFile(join(dir, 'other', 'keep.txt'), 'utf8'), 'mine');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test('the production form blanks development-only statements, keeping every line, and refuses a marker that is not a line of its own', async () => {
  const code = 'a();\n// development only {\nwarn(1);\n// } development only\nb();\n';
  const out = stripDevelopmentOnly(code, 'x.ts');
  assert.deepEqual(out.split('\n').map((l) => l.trim()), ['a();', '', '', '', 'b();', '']);
  assert.deepEqual(out.split('\n').map((l) => l.length), code.split('\n').map((l) => l.length));
  assert.throws(() => stripDevelopmentOnly('// development only {\nwarn();\n', 'x.ts'), /without its own/);
  assert.throws(() => stripDevelopmentOnly('// development only {\n// development only {\n// } development only\n', 'x.ts'), /without its own/);
  assert.throws(() => stripDevelopmentOnly('a();\n// } development only\n', 'x.ts'), /with no/);
  // A marker is a line comment alone on its line, and a region whole statements: anything else is refused, never read
  // one way in development and another in production.
  const O = '// development only {', C = '// } development only';
  for (const [name, odd, refusal] of [
    ['both markers in one string', `const a = '${O} x ${C}';\nexport const b = a.length;\n`, /alone on its line/],
    ['an open marker in a string, a region after it', `const s = '${O}';\nkeep();\n${O}\nwarn();\n${C}\n`, /alone on its line/],
    ['markers alone on lines of a template literal', 'const t = `\n' + O + '\nkept text\n' + C + '\n`;\nexport const n = t.length;\n', /alone on its line/],
    ['a close marker in a string inside a region', `${O}\nconst x = '${C}'; warn(x);\n${C}\n`, /alone on its line/],
    ['markers beside code', `keep(); ${O}\nwarn();\n${C} keep2();\n`, /alone on its line/],
    ['markers inside block comments', `/* ${O} */\nkeep();\n/* ${C} */\n`, /alone on its line/],
    ['markers alone on lines of a block comment', `/*\n${O}\n*/\nkeep();\n/*\n${C}\n*/\n`, /alone on its line/],
    ['a region that opens a block and closes outside it', `if (a) {\n${O}\n}\nwarn();\n${C}\n`, /not whole statements/],
    ['a region that closes inside a block it did not open', `${O}\nwarn();\nif (a) {\n${C}\n}\n`, /not whole statements/],
  ] as const) assert.throws(() => stripDevelopmentOnly(odd, 'x.ts'), refusal, name);
  // Indented, inside a function's body, as whole statements: blanked.
  const body = `function f() {\n  ${O}\n  if (a) warn();\n  ${C}\n  return 1;\n}\n`;
  assert.equal(stripDevelopmentOnly(body, 'x.ts').replace(/ +\n/g, '\n'), 'function f() {\n\n\n\n  return 1;\n}\n');
  assert.throws(() => productionModule("warn('x');\n// } development only\n", 'src/pack/p.ts', commentIndex(ROOT)), /with no/);
  // The pack workers' warning about a pool without onWorkerError is the development copy's alone.
  const source = await readFile(join(ROOT, 'src/pack/workers.ts'), 'utf8');
  const production = productionModule(source, 'src/pack/workers.ts', commentIndex(ROOT));
  assert.match(source, /console\.warn\('\[zorza\] createPackWorkers has no onWorkerError/);
  assert.doesNotMatch(production, /console\.warn|warnedUnreported/);
  assert.equal(production.split('\n').length, source.split('\n').length);
});
