import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { starterFiles, templates } from '../../tools/init/templates.ts';
import { FakeDocument, FakeElement, FakeWindow } from '../input/fake-dom.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

function workspace(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'zorza-init-'));
  // Node's compile cache for the CLI processes, beside the workspace (whose contents the tests list): each process
  // loads the same CLI, and the second on reads it compiled. The tests check exit codes, output and files only.
  const cache = mkdtempSync(join(tmpdir(), 'zorza-init-cache-'));
  t.after(() => { rmSync(cwd, { force: true, recursive: true }); rmSync(cache, { force: true, recursive: true }); });
  const env = { ...process.env, NODE_COMPILE_CACHE: cache };
  const cli = (...args: string[]) => spawnSync(process.execPath, [join(root, 'tools/cli.ts'), 'init', ...args], { cwd, encoding: 'utf8', env });
  return { cwd, cli };
}

test('init defaults to JavaScript and uses the CLI package version', t => {
  const { cwd, cli } = workspace(t);
  const help = cli('--help');
  assert.equal(help.status, 0);
  for (const id of templates) assert.ok(help.stdout.includes(id));
  assert.deepEqual(readdirSync(cwd), []);
  const result = cli('moja-gra');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /cd moja-gra\n\s+npm install\n\s+npm run dev/);
  const folder = join(cwd, 'moja-gra');
  assert.deepEqual(readdirSync(folder).sort(), ['.gitignore', 'index.html', 'main.js', 'package.json']);
  const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, { zorzajs: version });
  assert.deepEqual(Object.keys(pkg.devDependencies), ['vite']);
  assert.match(readFileSync(join(folder, 'main.js'), 'utf8'), /cube\.rotation\.set\(0, time, 0\)/);

  const other = cli('next', '--template', 'third-person', '--lang', 'ts', '--yes');
  assert.equal(other.status, 0, other.stderr);
  assert.match(readFileSync(join(cwd, 'next/main.ts'), 'utf8'), /updateFollowCamera/);
  assert.equal(JSON.parse(readFileSync(join(cwd, 'next/tsconfig.json'), 'utf8')).compilerOptions.strict, true);
});

test('init validates choices and refuses existing paths without writing', t => {
  const { cwd, cli } = workspace(t);
  const folder = join(cwd, 'keep');
  mkdirSync(folder);
  writeFileSync(join(folder, 'main.js'), 'keep my changes');
  symlinkSync(folder, join(cwd, 'link'), 'junction');
  for (const args of [
    [], ['keep'], ['link'], ['.'], ['..'], ['nested/path'], ['a\\b'], ['other', 'name'],
    ['game', '--template', 'constructor'], ['game', '--lang', 'coffee'], ['game', '--unknown'],
  ]) {
    const result = cli(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /zorzajs init/);
  }
  assert.deepEqual(readdirSync(cwd).sort(), ['keep', 'link']);
  assert.deepEqual(readdirSync(folder), ['main.js']);
  assert.equal(readFileSync(join(folder, 'main.js'), 'utf8'), 'keep my changes');
});

test('all twelve entry files type-check against the exported engine and need no extra runtime packages', t => {
  const { cwd } = workspace(t);
  mkdirSync(join(cwd, 'node_modules'));
  symlinkSync(root, join(cwd, 'node_modules/zorzajs'), 'junction');
  const entries: string[] = [];
  for (const template of templates) {
    for (const lang of ['js', 'ts'] as const) {
      const files = starterFiles('game', template, lang, version);
      const entry = `main.${lang}`;
      assert.ok(files['index.html'].includes(`src="./${entry}"`));
      const pkg = JSON.parse(files['package.json']);
      assert.deepEqual(pkg.dependencies, { zorzajs: version });
      assert.equal(!!pkg.devDependencies.typescript, lang === 'ts');
      assert.equal(!!files['tsconfig.json'], lang === 'ts');
      const path = join(cwd, `${template}.${lang}`);
      writeFileSync(path, files[entry]);
      entries.push(path);
    }
  }
  const program = ts.createProgram(entries, {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true, types: [], strict: true, allowJs: true, checkJs: true, allowImportingTsExtensions: true,
  });
  // Check each generated entry here. The repository typecheck covers the implementation separately.
  for (const path of entries) {
    const source = program.getSourceFile(path);
    assert.ok(source);
    const errors = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)];
    assert.equal(errors.length, 0, ts.formatDiagnostics(errors, {
      getCurrentDirectory: () => cwd, getCanonicalFileName: name => name, getNewLine: () => '\n',
    }));
  }
});

for (const template of templates) {
  test(`init ${template} releases resources if scheduling the first frame fails`, async t => {
    const { cwd } = workspace(t);
    mkdirSync(join(cwd, 'node_modules'));
    symlinkSync(root, join(cwd, 'node_modules/zorzajs'), 'junction');
    const files = starterFiles('game', template, 'js', version);
    const entry = join(cwd, 'main.mjs');
    writeFileSync(entry, files['main.js']);

    const gpu = installFakeWebGpu();
    const win = new FakeWindow(), doc = new FakeDocument();
    const canvas = Object.assign(new FakeElement(), gpu.canvas, { doc, clientWidth: 320, clientHeight: 240 });
    const observers = new Set<Observer>();
    class Observer {
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    }
    t.after(() => {
      gpu.restore();
      for (const key of ['window', 'document', 'ResizeObserver', 'devicePixelRatio']) Reflect.deleteProperty(globalThis, key);
    });
    const message = new Promise<string>(resolve => {
      const output = { set textContent(text: string) { resolve(text); } };
      Object.assign(doc, { querySelector: (selector: string) => selector === 'canvas' ? canvas : output });
    });
    t.mock.method(console, 'error', () => {});
    Object.assign(globalThis, {
      window: win, document: doc, ResizeObserver: Observer, devicePixelRatio: 1,
      requestAnimationFrame() { throw new Error('first frame unavailable'); },
    });
    await import(pathToFileURL(entry).href);
    assert.equal(await message, 'Error: first frame unavailable');
    assert.equal(observers.size, 0);
    for (const target of [canvas, win, doc]) for (const listeners of target.listeners.values()) assert.equal(listeners.size, 0);
    assert.equal(gpu.contextConfigured(), false);
    assert.equal(gpu.live.size, 0);
    assert.deepEqual(gpu.misuse, []);
  });
}
