// tools/check-architecture.ts: TypeScript source analysis, every rule on a small
// generated source tree, a clean run on this repository, and a mutation check
// (each kind of violation introduced into a scratch copy of the repository must
// be reported at its file and line). The repository and its mutated copies share one parse cache, so each
// check after the first parses only the files a mutation changed.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkArchitecture, MODULES, ROOTS, tableCycles, type Edge, type ParseCache, type Violation,
} from '../../tools/check-architecture.ts';
import { findImports, parseSource } from '../../tools/typescript-source.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Parsed files of this repository, reused by the mutation checks of its copy (same paths, mostly the same text). */
const REPO_CACHE: ParseCache = new Map();

/** A source tree in a fresh temporary directory: path → contents. */
function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'zorza-arch-'));
  for (const [path, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), code);
  }
  return dir;
}

function check(files: Record<string, string>, options?: Parameters<typeof checkArchitecture>[1]): Violation[] {
  const dir = tree(files);
  try {
    return checkArchitecture(dir, options).violations;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const brief = (v: readonly Violation[]): string[] => v.map(x => `${x.file}:${x.line} ${x.rule}`);

describe('source analysis', () => {
  test('shader variants may only replace text through the counted edit helper', () => {
    const v = check({
      'shaders/edit-text.ts': "export const edit = (s: string) => s.replace('a', 'b');",
      'shaders/fog.wgsl.ts': "export const text = 'a'.replace('a', 'b');",
      'src/render/gl/hooks.ts': "export const text = 'a'['replaceAll']('a', 'b');",
      'src/core/strings.ts': "export const text = 'a'.replace('a', 'b');",
    });
    assert.deepEqual(brief(v), ['shaders/fog.wgsl.ts:1 shader-edit', 'src/render/gl/hooks.ts:1 shader-edit']);
  });

  test('checks expressions inside templates and ignores text, comments and regular expressions', () => {
    const v = check({ 'src/physics/p.ts': [
      "const s = 'Math.random()'; /* Math.cos(0) */ const re = /Math.sin/;",
      'const t = `Math.exp ${`nested ${Math.sin(1)}`}`;',
      'const f = (a: number) => a / 2 / 3 ** 2;',
    ].join('\n') });
    assert.deepEqual(brief(v), ['src/physics/p.ts:2 determinism', 'src/physics/p.ts:3 determinism']);
  });

  test('findImports: every static and dynamic form, and nothing in strings or property names', () => {
    const src = [
      `import a from './a.ts';`,
      `import { b, c as d } from "../b.ts"`,
      `import * as e from './e.ts';`,
      `import './side.ts';`,
      `import type { T } from './t.ts';`,
      `import {`,
      `  f,`,
      `} from`,
      `  './multi.ts';`,
      `export { g } from './g.ts';`,
      `export * from './star.ts';`,
      `export * as ns from './ns.ts';`,
      `export type { U } from './u.ts';`,
      `export const local = 1;`,
      `const m = await import('./lazy.ts');`,
      `new Worker(new URL('./worker.ts', import.meta.url));`,
      `const o = { import: 1, from: './no.ts' }; o.import;`,
      `import.meta.url;`,
      `import { from } from './from.ts';`,
    ].join('\n');
    const found = findImports(parseSource(src)).map(r => `${r.line} ${r.form} ${r.specifier}`);
    assert.deepEqual(found, [
      '1 import ./a.ts', '2 import ../b.ts', '3 import ./e.ts', '4 import ./side.ts', '5 import ./t.ts', '9 import ./multi.ts',
      '10 export ./g.ts', '11 export ./star.ts', '12 export ./ns.ts', '13 export ./u.ts', '15 dynamic ./lazy.ts', '16 url ./worker.ts',
      '19 import ./from.ts',
    ]);
  });
});

describe('rules on generated trees', () => {
  test('direction: an import against the table, a module without a row, a shader importing a non-table module', () => {
    const v = check({
      'src/core/a.ts': `import { x } from '../render/b.ts';\nexport const a = x;\n`,
      'src/render/b.ts': `import { c } from '../core/c.ts';\nexport const x = c;\n`,
      'src/core/c.ts': `export const c = 1;\n`,
      'src/scene/s.ts': `import { x } from '../render/b.ts';\nimport { spawn } from '../render/dynamic-draws.ts';\nexport const s = [x, spawn];\n`,
      'src/render/dynamic-draws.ts': `export const spawn = 1;\n`,
      'src/text/p.ts': `import { c } from '../core/c.ts';\nexport const p = c;\n`,
      'shaders/s.wgsl.ts': `import { x } from '../src/render/b.ts';\nimport { B } from '../src/render/bindings.ts';\nexport default \`\${x}\${B}\`;\n`,
      'src/render/bindings.ts': `export const B = 1;\n`,
    });
    assert.deepEqual(brief(v), ['shaders/s.wgsl.ts:1 direction', 'src/core/a.ts:1 direction', 'src/scene/s.ts:1 direction', 'src/text/p.ts:1 direction']);
    assert.match(v.find(x => x.file === 'src/text/p.ts')!.message, /no row in the module table/);
  });

  test('direction: audio and input depend on core only, so neither may import the GPU layer', () => {
    const v = check({
      'src/core/c.ts': `export const c = 1;\n`,
      'src/gpu/device.ts': `export const device = 1;\n`,
      'src/audio/a.ts': `import { c } from '../core/c.ts';\nimport { device } from '../gpu/device.ts';\nexport const a = [c, device];\n`,
      'src/input/i.ts': `import { c } from '../core/c.ts';\nimport { device } from '../gpu/device.ts';\nexport const i = [c, device];\n`,
    });
    assert.deepEqual(brief(v), ['src/audio/a.ts:2 direction', 'src/input/i.ts:2 direction']);
    assert.match(v[0].message, /src\/audio may not import src\/gpu\/device\.ts \(§3; src\/audio may import: src\/core\)/);
  });

  test('type-only: runtime imports where §3 allows import type only; `import { type A }` stays a runtime import', () => {
    const v = check({
      'src/asset/pack-reader.ts': `export interface Pack { n: number }\nexport const readPack = 1;\n`,
      'src/asset/pack-format.ts': `export const quantize = 1;\n`,
      'src/anim/clip.ts': [
        `import type { Pack } from '../asset/pack-reader.ts';`,
        `import { readPack } from '../asset/pack-reader.ts';`,
        `import { type Pack as P } from '../asset/pack-reader.ts';`,
        `import { quantize } from '../asset/pack-format.ts';`,
        `export const c = (p: Pack | P) => [p, readPack, quantize];`,
      ].join('\n'),
      'src/anim/compress.ts': `import { quantize } from '../asset/pack-format.ts';\nexport const q = quantize;\n`,
    });
    assert.deepEqual(brief(v), ['src/anim/clip.ts:2 type-only', 'src/anim/clip.ts:3 type-only', 'src/anim/clip.ts:4 type-only']);
  });

  test('cycle: runtime imports between files, a self-import; type-only cycles are not cycles; a cycle in the table', () => {
    const v = check({
      'src/core/a.ts': `import { b } from './b.ts';\nexport const a = () => b;\n`,
      'src/core/b.ts': `import { a } from './a.ts';\nexport const b = () => a;\n`,
      'src/core/self.ts': `import { s } from './self.ts';\nexport const s = 1; void s;\n`,
      'src/core/t1.ts': `import type { T2 } from './t2.ts';\nexport interface T1 { t: T2 }\n`,
      'src/core/t2.ts': `import type { T1 } from './t1.ts';\nexport interface T2 { t: T1 }\n`,
    });
    assert.deepEqual(brief(v), ['src/core/a.ts:1 cycle', 'src/core/b.ts:1 cycle', 'src/core/self.ts:1 cycle']);
    const looped: Record<string, readonly Edge[]> = { ...MODULES, 'src/core': [{ to: 'src/audio', why: 'test' }] };
    assert.deepEqual(tableCycles(looped), [['src/audio', 'src/core']]);
    assert.deepEqual(tableCycles(MODULES), [], 'the real table is a partial order without its back edges');
    assert.deepEqual(brief(check({ 'src/core/c.ts': 'export const c = 1;\n' }, { modules: looped })), ['tools/check-architecture.ts:1 cycle']);
  });

  test('node and package: node: in browser code, packages outside bench/, builtins without node:', () => {
    const v = check({
      'src/render/r.ts': `import { readFileSync } from 'node:fs';\nimport * as THREE from 'three';\nexport const r = [readFileSync, THREE];\n`,
      'examples/e.ts': `import { join } from 'node:path';\nexport const e = join;\n`,
      'tools/t.ts': `import { join } from 'node:path';\nimport fs from 'fs';\nexport const t = [join, fs];\n`,
      'bench/b.ts': `import * as THREE from 'three';\nimport { join } from 'node:path';\nexport const b = [THREE, join];\n`,
    });
    assert.deepEqual(brief(v), ['examples/e.ts:1 node', 'src/render/r.ts:1 node', 'src/render/r.ts:2 package', 'tools/t.ts:2 package']);
  });

  test('declared dev dependencies are confined to development tools and tests', () => {
    const source = "import ts from 'typescript';";
    const v = check({
      'package.json': JSON.stringify({ devDependencies: { typescript: '6.0.3' } }),
      'tools/check.ts': source,
      'test/check.test.ts': source,
      'src/core/impl.ts': source,
      'examples/example.ts': source,
    });
    assert.deepEqual(brief(v), ['examples/example.ts:1 package', 'src/core/impl.ts:1 package']);
  });

  test('browser: a browser global in tools/, and one reached through runtime imports; strings, declarations and Node\'s navigator are not', () => {
    const v = check({
      'tools/a.ts': `export const a = () => document.title;\n`,
      'tools/b.ts': [
        `// document.title`,
        `const s = 'window.location' + \`requestAnimationFrame \${1}\`;`,
        `const location = { href: '' }; const o = { window: 1 };`,
        `export const b = [s, location.href, o.window, navigator.hardwareConcurrency];`,
      ].join('\n'),
      'tools/c.ts': `import { u } from '../src/ui/u.ts';\nimport type { F } from '../src/ui/f.ts';\nexport const c = (f: F) => [u, f];\n`,
      'src/ui/u.ts': `import { tick } from '../core/k.ts';\nexport const u = tick;\n`,
      'src/core/k.ts': `export const tick = () => requestAnimationFrame(() => {});\n`,
      'src/ui/f.ts': `export interface F { n: number }\nexport const g = () => document.body;\n`,
      'tools/d.ts': `export const d = () => navigator.gpu;\n`,
    });
    assert.deepEqual(brief(v), ['tools/a.ts:1 browser', 'tools/c.ts:1 browser', 'tools/d.ts:1 browser']);
    assert.match(v[1].message, /src\/ui\/u\.ts → src\/core\/k\.ts, which uses `requestAnimationFrame` \(line 1\)/);
  });

  test('backend: a package entry or WebGL 2 code that statically loads WGSL; dynamic imports and import type do not', () => {
    const v = check({
      'package.json': JSON.stringify({ exports: { '.': './src/index.ts', './2d': './src/2d/index.ts', './package.json': './package.json' } }),
      'src/index.ts': `export { e } from './engine.ts';\n`,
      'src/engine.ts': `import type { W } from './render/w.ts';\nexport const e = (w: W) => import('./render/w.ts').then(m => [m.w, w]);\n`,
      'src/render/w.ts': `import forward from '../../shaders/forward.wgsl.ts';\nexport type W = string;\nexport const w = forward;\n`,
      'shaders/forward.wgsl.ts': `const forward: string = '';\nexport default forward;\n`,
      'src/2d/index.ts': `export const two = 2;\nexport { draw } from './draw.ts';\n`,
      'src/2d/draw.ts': `import { w } from '../render/w.ts';\nexport const draw = w;\n`,
      'src/render/gl/r.ts': `import { ok } from './ok.ts';\nimport { type W } from '../w.ts';\nexport const r = (w: W) => [ok, w];\n`,
      'src/render/gl/ok.ts': `export const ok = 1;\n`,
    }).filter(x => x.rule === 'backend');
    assert.deepEqual(brief(v), ['src/2d/index.ts:2 backend', 'src/render/gl/r.ts:2 backend']);
    assert.match(v[0].message, /loads src\/2d\/draw\.ts → src\/render\/w\.ts → shaders\/forward\.wgsl\.ts through static imports/);
  });

  test('backend: 2D WebGPU code that statically loads GLSL, and 2D WebGL 2 code that loads the 2D WGSL', () => {
    const v = check({
      'package.json': JSON.stringify({ exports: { './package.json': './package.json' } }),
      'src/2d/webgpu.ts': `import { quad } from './quad.ts';\nimport type { G } from './hook-glsl.ts';\nexport const r = (g: G) => [quad, g, import('./hook-glsl.ts')];\n`,
      'src/2d/quad.ts': `import { ok } from './ok.ts';\nimport { SHAPE } from './shape-gl-shaders.ts';\nexport const quad = [ok, SHAPE];\n`,
      'src/2d/shape-gl-shaders.ts': `export const SHAPE: string = '';\n`,
      'src/2d/hook-glsl.ts': `export type G = string;\n`,
      'src/2d/ok.ts': `export const ok = 1;\n`,
      'src/2d/webgl2.ts': `import { ok } from './ok.ts';\nimport { QUAD } from './quad-webgpu-shaders.ts';\nexport const g = [ok, QUAD];\n`,
      'src/2d/quad-webgpu-shaders.ts': `export const QUAD: string = '';\n`,
    }).filter(x => x.rule === 'backend');
    assert.deepEqual(brief(v).sort(), ['src/2d/quad.ts:2 backend', 'src/2d/webgl2.ts:2 backend', 'src/2d/webgpu.ts:1 backend']);
    const webgpu = v.find(x => x.file === 'src/2d/webgpu.ts')!;
    assert.match(webgpu.message, /loads src\/2d\/quad\.ts → src\/2d\/shape-gl-shaders\.ts through static imports \(§3: the 2D WebGPU renderer loads no GLSL/);
  });

  test('lazy: a start that statically loads an opt-in module; dynamic imports and import type do not; a stale pending entry', () => {
    const lazy = [
      { path: 'src/scene/pick.ts', why: 'picking' },
      { path: 'src/scene/edit.ts', why: 'edits', pending: 'someone' },
      { path: 'src/scene/gone.ts', why: 'moved already', pending: 'someone' },
    ];
    const v = check({
      'src/engine.ts': `import { b } from './render/b.ts';\nimport type { P } from './scene/pick.ts';\nexport const e = (p: P) => [b, p, import('./scene/gone.ts')];\n`,
      'src/render/b.ts': `import { pick } from '../scene/pick.ts';\nimport { edit } from '../scene/edit.ts';\nexport const b = [pick, edit];\n`,
      'src/scene/pick.ts': `export type P = number;\nexport const pick = 1;\n`,
      'src/scene/edit.ts': `export const edit = 2;\n`,
      'src/scene/gone.ts': `export const gone = 3;\n`,
    }, { start: ['src/engine.ts'], lazy }).filter(x => x.rule === 'lazy');
    assert.deepEqual(brief(v), ['src/engine.ts:1 lazy', 'tools/check-architecture.ts:1 lazy']);
    assert.match(v[0].message, /loads src\/render\/b\.ts → src\/scene\/pick\.ts through static imports \(picking is opt-in/);
    assert.match(v[1].message, /src\/scene\/gone\.ts is no longer loaded statically by a WebGPU start: drop its pending \(someone\)/);
  });

  test("lazy: a backend's own module stays out of the starts its entry names, and is another start's by right", () => {
    const lazy = [{ path: 'src/gpu/device.ts', why: "the WebGPU device's start", from: ['src/engine.ts', 'src/render/gl/r.ts'] }];
    const files = {
      'src/engine.ts': `export const e = (): unknown => import('./gpu/device.ts');
`,
      'src/render/w.ts': `import { device } from '../gpu/device.ts';
export const w = device;
`,
      'src/render/gl/r.ts': `export const r = 1;
`,
      'src/gpu/device.ts': `export const device = 1;
`,
    };
    const start = ['src/engine.ts', 'src/render/w.ts', 'src/render/gl/r.ts'];
    assert.deepEqual(check(files, { start, lazy }).filter(x => x.rule === 'lazy'), []);
    const v = check({ ...files, 'src/render/gl/r.ts': `import { device } from '../../gpu/device.ts';
export const r = device;
` }, { start, lazy }).filter(x => x.rule === 'lazy');
    assert.deepEqual(brief(v), ['src/render/gl/r.ts:1 lazy']);
    assert.match(v[0].message, /loads src\/gpu\/device\.ts through static imports \(the WebGPU device's start loads only where that backend starts/);
  });

  test('erasable: enum, namespace, parameter properties and decorators', () => {
    const v = check({
      'src/core/e.ts': `export const x = 1;\nexport enum E { A }\n`,
      'src/core/n.ts': `export namespace N { export const y = 1; }\n`,
      'src/core/p.ts': `export class P {\n  constructor(private x: number) {}\n}\n`,
      'src/core/d.ts': `const dec = (c: unknown) => c;\n@dec\nexport class D {}\n`,
      'src/core/ok.ts': `export type T = { a: number };\nexport const f = <A,>(a: A): A => a as A;\n`,
    });
    assert.deepEqual(brief(v), ['src/core/d.ts:2 erasable', 'src/core/e.ts:2 erasable', 'src/core/n.ts:1 erasable', 'src/core/p.ts:2 erasable']);
  });

  test('extension: relative imports end in .ts and name a file; URLs and dynamic imports of planned files are left alone', () => {
    const v = check({
      'src/core/a.ts': `import { b } from './b';\nimport { c } from './c.js';\nimport { m } from './missing.ts';\nexport const a = [b, c, m];\n`,
      'src/core/b.ts': `export const b = 1;\n`,
      'src/core/c.ts': `export const c = 1;\n`,
      'bench/x.ts': `export const w = new URL('./x.wasm', import.meta.url);\nexport const later = () => import('./planned.ts');\n`,
    });
    assert.deepEqual(brief(v), ['src/core/a.ts:1 extension', 'src/core/a.ts:2 extension', 'src/core/a.ts:3 extension']);
  });

  test('determinism: Math functions engines approximate, `**`, aliases, time and randomness, only in deterministic code', () => {
    const body = [
      `export const ok = (x: number) => Math.sqrt(x) + Math.abs(x) + Math.min(x, 1) + Math.floor(x) + Math.PI;`,
      `export const s = (x: number) => Math.sin(x);`,
      `export const p = (x: number) => x ** 2;`,
      `const M = Math;`,
      `const { cos } = Math;`,
      `export const t = () => Date.now() + performance.now() + Math.random();`,
      `export const quiet = 'Math.sin(x) ** 2'; // Math.cos`,
      `export const used = [M, cos];`,
    ].join('\n');
    const v = check({ 'src/physics/step.ts': body, 'src/render/free.ts': body, 'src/asset/pack-format.ts': `export const q = (x: number) => Math.round(x * 65535);\n` });
    assert.deepEqual(brief(v), [
      'src/physics/step.ts:2 determinism', 'src/physics/step.ts:3 determinism', 'src/physics/step.ts:4 determinism', 'src/physics/step.ts:5 determinism',
      'src/physics/step.ts:6 determinism', 'src/physics/step.ts:6 determinism', 'src/physics/step.ts:6 determinism',
    ]);
  });
});

describe('parse cache', () => {
  test('a cached check reports what an uncached one does, for changed, added and removed files', () => {
    const cache: ParseCache = new Map();
    const files: Record<string, string> = {
      'src/core/a.ts': `import { b } from './b.ts';\nexport const a = b;\n`,
      'src/core/b.ts': `export const b = 1;\n`,
      'src/physics/p.ts': `export const p = (x: number) => x / 2;\n`,
      'tools/t.ts': `export const t = 1;\n`,
    };
    assert.deepEqual(check(files, { cache }), []);
    const filled = cache.size;
    assert.equal(filled, 4);
    const variants: Record<string, string>[] = [
      { ...files, 'src/core/b.ts': `import { a } from './a.ts';\nexport const b = () => a;\n` },
      { ...files, 'src/physics/p.ts': `export const p = (x: number) => x ** 2;\n`, 'tools/t.ts': `export const t = () => document.title;\n` },
      { ...files, 'src/core/c.ts': `export enum C { A }\n` },
      { 'src/core/a.ts': files['src/core/a.ts'] },
      files,
    ];
    for (const v of variants) assert.deepEqual(brief(check(v, { cache })), brief(check(v)));
    // The deterministic entry is part of the key: the same text is checked again under another one.
    const det = [{ path: 'src/core/', why: 'core is deterministic here' }];
    const rule = { ...files, 'src/core/b.ts': `export const b = Math.sin(1);\n` };
    assert.deepEqual(brief(check(rule, { cache })), []);
    assert.deepEqual(brief(check(rule, { cache, deterministic: det })), ['src/core/b.ts:1 determinism']);
  });
});

test('this repository passes', () => {
  const result = checkArchitecture(ROOT, { cache: REPO_CACHE });
  assert.deepEqual(result.violations.map(v => `${v.file}:${v.line}: ${v.rule}: ${v.message}`), []);
  assert.ok(result.files > 200 && result.imports > 1000 && result.typeOnly > 100, JSON.stringify({ ...result, violations: undefined }));
});

describe('mutation check: each kind of violation in a copy of this repository is reported', () => {
  let copy = '';
  before(() => {
    copy = mkdtempSync(join(tmpdir(), 'zorza-arch-repo-'));
    cpSync(join(ROOT, 'package.json'), join(copy, 'package.json'));
    for (const r of ROOTS) cpSync(join(ROOT, r), join(copy, r), { recursive: true, filter: (src) => !/[\\/](\.[^\\/]*|node_modules|dist)$/.test(src) });
  });
  after(() => rmSync(copy, { recursive: true, force: true }));

  /** Applies edits (path → old → new; '' as old prepends, a missing file is created), checks, restores. */
  const mutate = (edits: [string, string, string][]): Violation[] => {
    const saved = new Map<string, string | null>();
    try {
      for (const [path, old, next] of edits) {
        const file = join(copy, path);
        let code: string | null = null;
        try { code = readFileSync(file, 'utf8'); } catch { /* created below */ }
        if (!saved.has(path)) saved.set(path, code);
        if (code === null) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, next); continue; }
        if (old === '') { writeFileSync(file, next + code); continue; }
        assert.ok(code.includes(old), `${path} has no '${old}'`);
        writeFileSync(file, code.replace(old, next));
      }
      return checkArchitecture(copy, { cache: REPO_CACHE }).violations;
    } finally {
      for (const [path, code] of saved) {
        if (code === null) rmSync(join(copy, path), { force: true });
        else writeFileSync(join(copy, path), code);
      }
    }
  };
  const has = (v: readonly Violation[], at: string): void => assert.ok(brief(v).includes(at), `${at} not in:\n${brief(v).join('\n')}`);

  test('the unmutated copy passes', () => assert.deepEqual(brief(checkArchitecture(copy, { cache: REPO_CACHE }).violations), []));
  test('direction (and the cycle it closes)', () => {
    const v = mutate([['src/core/assert.ts', '', `import { renderFrame } from '../render/renderer.ts';\nexport const frameFn = renderFrame;\n`]]);
    has(v, 'src/core/assert.ts:1 direction');
    has(v, 'src/core/assert.ts:1 cycle');
  });
  test('type-only', () => {
    // `import { type … }` keeps a runtime import of the module: anim may import asset with import type only.
    const line = readFileSync(join(copy, 'src/anim/clip.ts'), 'utf8').split('\n').findIndex(l => l.startsWith('import type') && l.includes('../asset/pack-reader.ts')) + 1;
    assert.ok(line > 0);
    const v = mutate([['src/anim/clip.ts', 'import type { ClipData, ReducedClipData }', 'import { type ClipData, type ReducedClipData }']]);
    has(v, `src/anim/clip.ts:${line} type-only`);
  });
  test('cycle', () => {
    const v = mutate([['src/core/clock.ts', '', `import { fail } from './assert.ts';\nexport const clockFail = fail;\n`], ['src/core/assert.ts', '', `import { tick } from './clock.ts';\nexport const assertTick = tick;\n`]]);
    has(v, 'src/core/clock.ts:1 cycle');
    has(v, 'src/core/assert.ts:1 cycle');
  });
  test('node', () => has(mutate([['src/render/sort.ts', '', `import { readFileSync } from 'node:fs';\nexport const read = readFileSync;\n`]]), 'src/render/sort.ts:1 node'));
  test('package', () => has(mutate([['src/ui/anchors.ts', '', `import * as THREE from 'three';\nexport const three = THREE;\n`]]), 'src/ui/anchors.ts:1 package'));
  test('browser, in tools/ and reached from tools/', () => {
    has(mutate([['tools/bench/png.ts', '', `export const title = (): string => document.title;\n`]]), 'tools/bench/png.ts:1 browser');
    has(mutate([['tools/pack.ts', '', `import { createGpu } from '../src/gpu/gpu.ts';\nexport const gpu = createGpu;\n`]]), 'tools/pack.ts:1 browser');
  });
  test('lazy: an opt-in module that a WebGPU or WebGL 2 start loads statically', () => {
    has(mutate([['src/render/webgpu-backend.ts', '', `import { createLineSet } from './line-pass.ts';\nexport const lineSetFn = createLineSet;\n`]]), 'src/render/webgpu-backend.ts:1 lazy');
    has(mutate([['src/engine.ts', '', `import { pickMeshes } from './scene/mesh-picking.ts';\nexport const pickFn = pickMeshes;\n`]]), 'src/engine.ts:1 lazy');
    has(mutate([['src/render/gl/renderer.ts', '', `import { createGlLineRenderer } from './line-draw.ts';\nexport const lineRendererFn = createGlLineRenderer;\n`]]), 'src/render/gl/renderer.ts:1 lazy');
    // The WebGPU device's start: the engine's entry asks for the adapter only (gpu/backend.ts).
    const device = mutate([['src/gpu/backend.ts', '', `import { destroyGpu } from './gpu.ts';\nexport const destroyFn = destroyGpu;\n`]]).filter(x => x.rule === 'lazy');
    assert.ok(device.some(x => x.file === 'src/engine.ts' && x.message.includes('loads src/gpu/backend.ts → src/gpu/gpu.ts through static imports')), brief(device).join('\n'));
  });
  test("lazy: an export of the package's main entry that reaches an opt-in module, or WebGPU's own device code", () => {
    const main = (JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8')) as { exports: Record<string, string> }).exports['.'];
    assert.equal(main, './src/index.ts', 'the main entry the plants below go into');
    // An export whose module reaches the edit ledger through another, as createSceneStreamTarget's did before 0.7.2.
    const ledger = mutate([
      ['src/scene/ledger-view.ts', '', `import { ledgerFromContent } from './edit-ledger.ts';\nexport const ledgerView = ledgerFromContent;\n`],
      ['src/index.ts', '', `export { ledgerView } from './scene/ledger-view.ts';\n`],
    ]).filter(x => x.rule === 'lazy');
    assert.deepEqual(brief(ledger), ['src/index.ts:1 lazy']);
    assert.match(ledger[0].message, /loads src\/scene\/ledger-view\.ts → src\/scene\/edit-ledger\.ts through static imports \(scene edits \(RFC 22\)/);
    // The entry loads before a backend is chosen, so the WebGPU device stays out of it as it stays out of engine.ts.
    // gpu.ts brings WebGPU's resources with it, a second module of that backend's own.
    const device = mutate([['src/index.ts', '', `export { destroyGpu } from './gpu/gpu.ts';\n`]]).filter(x => x.rule === 'lazy');
    assert.deepEqual(device.map(x => `${x.file}:${x.line} ${x.message.split(' through')[0]}`), [
      'src/index.ts:1 loads src/gpu/gpu.ts', 'src/index.ts:1 loads src/gpu/gpu.ts → src/gpu/resources-webgpu.ts',
    ]);
    assert.match(device[0].message, /\(the WebGPU device's start loads only where that backend starts/);
  });
  test('backend: a 2D backend that loads the other backend\'s shading language', () => {
    has(mutate([['src/2d/webgpu.ts', '', `import { SHAPE_GL_VERTEX } from './shape-gl-shaders.ts';\nexport const shapeVertex = SHAPE_GL_VERTEX;\n`]]), 'src/2d/webgpu.ts:1 backend');
    has(mutate([['src/2d/webgl2.ts', '', `import { SHAPE_WGSL } from './shape-webgpu-shaders.ts';\nexport const shapeWgsl = SHAPE_WGSL;\n`]]), 'src/2d/webgl2.ts:1 backend');
  });
  test('backend: WGSL loaded by WebGL 2 code, and by a package entry', () => {
    has(mutate([['src/render/gl/tables.ts', '', `import { DEPTH_FORMAT } from '../forward-pipelines.ts';\nexport const depthFormat = DEPTH_FORMAT;\n`]]), 'src/render/gl/tables.ts:1 backend');
    has(mutate([['src/index.ts', '', `import { initAmbientPass } from './render/ambient-pass.ts';\nexport const ambientPass = initAmbientPass;\n`]]), 'src/index.ts:1 backend');
  });
  test('erasable', () => has(mutate([['src/core/handle.ts', '', `export enum Kind { A }\n`]]), 'src/core/handle.ts:1 erasable'));
  test('extension', () => has(mutate([['src/core/pool.ts', '', `import { fail } from './assert';\nexport const poolFail = fail;\n`]]), 'src/core/pool.ts:1 extension'));
  test('determinism, in the pack format and in a physics module', () => {
    const v = mutate([
      ['src/asset/pack-format.ts', '', `export const wobble = (x: number): number => Math.sin(x);\n`],
      ['src/physics/step.ts', '', `export const energy = (v: number): number => v ** 2;\n`],
    ]);
    has(v, 'src/asset/pack-format.ts:1 determinism');
    has(v, 'src/physics/step.ts:1 determinism');
  });
});
