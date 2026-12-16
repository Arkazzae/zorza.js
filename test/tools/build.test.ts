// Specifier rewriting and the build's refusal of non-erasable syntax.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, BuildError, BuildFailure, checkModuleSyntax, rewriteSpecifiers, stripFile } from '../../tools/build.ts';

const BUILD_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'build.ts');

test('importing and running the builder leaves Node warning delivery intact', () => {
  const script = `
    const original = process.emitWarning;
    const seen = [];
    process.on('warning', warning => {
      if (warning.code === 'BUILD_PROBE') seen.push(warning.message);
    });
    const { stripFile } = await import(${JSON.stringify(new URL('../../tools/build.ts', import.meta.url).href)});
    stripFile('const x: number = 1;', 'x.ts');
    process.emitWarning('caller uses stripTypeScriptTypes', { code: 'BUILD_PROBE' });
    process.emitWarning(Object.assign(new Error('stripTypeScriptTypes failed elsewhere'), { code: 'BUILD_PROBE' }));
    await new Promise(resolve => setImmediate(resolve));
    console.log(JSON.stringify({ unchanged: original === process.emitWarning, seen }));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    unchanged: true, seen: ['caller uses stripTypeScriptTypes', 'stripTypeScriptTypes failed elsewhere'],
  });
});

describe('rewriteSpecifiers', () => {
  const cases: [string, string, string][] = [
    ['named import', `import { a } from './a.ts';`, `import { a } from './a.js';`],
    ['default import, double quotes', `import a from "../lib/a.ts";`, `import a from "../lib/a.js";`],
    ['namespace import', `import * as m from './m.ts';`, `import * as m from './m.js';`],
    ['side-effect import', `import './setup.ts';`, `import './setup.js';`],
    ['export star', `export * from './x.ts';`, `export * from './x.js';`],
    ['export star as', `export * as x from './x.ts';`, `export * as x from './x.js';`],
    ['named re-export', `export { a, b as c } from '../y.ts';`, `export { a, b as c } from '../y.js';`],
    ['multi-line import', `import {\n  a,\n  b,\n} from\n  './multi.ts';`, `import {\n  a,\n  b,\n} from\n  './multi.js';`],
    ['dynamic import', `const m = await import('./lazy.ts');`, `const m = await import('./lazy.js');`],
    ['dynamic import with options', `import("./data.ts", { with: {} })`, `import("./data.js", { with: {} })`],
    ['new URL with import.meta.url', `new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })`, `new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })`],
    ['new URL, parent dir, spaced', `new URL ( "../shaders/s.wgsl.ts" , import.meta.url )`, `new URL ( "../shaders/s.wgsl.js" , import.meta.url )`],
    ['several on one line', `import { a } from './a.ts'; import { b } from './b.ts';`, `import { a } from './a.js'; import { b } from './b.js';`],
  ];
  for (const [name, input, expected] of cases) {
    test(`rewrites ${name}`, () => assert.equal(rewriteSpecifiers(input), expected));
  }

  const untouched: [string, string][] = [
    ['bare specifier', `import fs from 'node:fs';`],
    ['absolute URL', `import x from 'https://cdn.example/x.ts';`],
    ['root-relative path', `import x from '/x.ts';`],
    ['already .js', `import { a } from './a.js';`],
    ['non-module extension', `import data from './data.json' with { type: 'json' };`],
    ['.ts not at the end', `import x from './x.ts.bin';`],
    ['declaration file', `import './types.d.ts';`],
    ['dynamic import of a variable', `await import(name);`],
    ['dynamic import of a template literal', 'await import(`./${name}.ts`);'],
    ['new URL without import.meta.url', `new URL('./x.ts', base);`],
    ['plain string that names a .ts file', `const label = './x.ts';`],
    ['identifier ending in from', `const datafrom = './x.ts';`],
    ['line comment with import', `// import { a } from './a.ts';\nconst x = 1;`],
    ['block comment with import', `/* export * from './b.ts'; */\nconst x = 1;`],
    ['string literal containing import', `const msg = "import './c.ts';";`],
    ['template literal containing import', 'const msg = `import { a } from \'./d.ts\';`;'],
    ['property access import call', `obj.import('./e.ts');`],
    ['property access from', `const x = { from: './f.ts' };`],
  ];
  for (const [name, input] of untouched) {
    test(`leaves ${name} alone`, () => assert.equal(rewriteSpecifiers(input), input));
  }

  test('rewrites real import after regex literal and inside template expression', () => {
    const src = `const re = /['"]/; const s = \`\${await import('./a.ts')}\`; // import './b.ts';`;
    const found: string[] = [];
    assert.equal(rewriteSpecifiers(src, found), `const re = /['"]/; const s = \`\${await import('./a.js')}\`; // import './b.ts';`);
    assert.deepEqual(found, ['./a.ts']);
  });

  test('disambiguates regex literals after control headers, blocks, declarations, export default, and ${', () => {
    const cases: [string, string, string][] = [
      [
        'if (...) /re/',
        `if (a && (b || c)) /"import '\\.\\.\\/fake\\.ts'/.test(s); await import('./real.ts');`,
        `if (a && (b || c)) /"import '\\.\\.\\/fake\\.ts'/.test(s); await import('./real.js');`,
      ],
      [
        'while / for / for await /re/',
        `while (ok) /'/.test(s); for (;;) /"/.test(s); for await (const x of xs) /'/.test(x); import './real.ts';`,
        `while (ok) /'/.test(s); for (;;) /"/.test(s); for await (const x of xs) /'/.test(x); import './real.js';`,
      ],
      [
        'statement block and arrow body } /re/',
        `if (ok) { run(); }\n/"/.test(s);\nconst f = () => {}\n/'/.test(s);\nimport './real.ts';`,
        `if (ok) { run(); }\n/"/.test(s);\nconst f = () => {}\n/'/.test(s);\nimport './real.js';`,
      ],
      [
        'function and class declarations } /re/',
        `export default async function f({ a = {} }) {}\n/"/.test(s);\nclass C { m() {} }\n/'/.test(s);\nimport './real.ts';`,
        `export default async function f({ a = {} }) {}\n/"/.test(s);\nclass C { m() {} }\n/'/.test(s);\nimport './real.js';`,
      ],
      [
        'export default /re/ and template ${/re/}',
        `const t = \`\${/"/.test(a)}\${/'/.test(b)} \${await import('./a.ts')}\`;\nexport default /"import '\\/fake\\.ts'/;\nimport './b.ts';`,
        `const t = \`\${/"/.test(a)}\${/'/.test(b)} \${await import('./a.js')}\`;\nexport default /"import '\\/fake\\.ts'/;\nimport './b.js';`,
      ],
    ];
    for (const [label, src, expected] of cases) {
      assert.equal(rewriteSpecifiers(src), expected, label);
    }
  });

  test('does not mistake division after member keywords, call/group parens, or expression braces for a regex', () => {
    const src = [
      `const a = obj.return / 2; const m1 = await import('./a.ts'); const b = 4 / 2;`,
      `const c = obj.if(x) / 2; const m2 = await import('./b.ts'); const d = (x + 1) / 2;`,
      `const e = { v: 1 } / 2; const h = ok ? { a: 1 } : { b: 2 } / 2; const f = function() {} / 2; const m3 = await import('./c.ts'); const g = 8 / 2;`,
    ].join('\n');
    const expected = [
      `const a = obj.return / 2; const m1 = await import('./a.js'); const b = 4 / 2;`,
      `const c = obj.if(x) / 2; const m2 = await import('./b.js'); const d = (x + 1) / 2;`,
      `const e = { v: 1 } / 2; const h = ok ? { a: 1 } : { b: 2 } / 2; const f = function() {} / 2; const m3 = await import('./c.js'); const g = 8 / 2;`,
    ].join('\n');
    assert.equal(rewriteSpecifiers(src), expected);
  });

  // Each line divides, and a `/` taken for a regex would run to the `/` of the template on the same line, so the
  // template's closing backtick would open a template that swallows the import on the next line.
  for (const [name, line] of [
    ['a non-ASCII identifier', 'const π = 1, h = π / 2, s = `a/b`;'],
    ['an identifier that ends in a \\u{} escape', 'const b\\u{61} = 1, h = b\\u{61} / 2, s = `a/b`;'],
    ['an identifier after a non-ASCII space', 'const h = x\u00a0/ 2, s = `a/b`;'],
    ['a variable named of', 'const of = 4, h = of / 2, s = `a/b`;'],
    ['a keyword-named property after ?.', 'const h = a?.default / 2, s = `a/b`;'],
    ['a keyword-named private field', 'class A { #in = 1; f() { return this.#in / 2 + `a/b`.length; } }'],
  ] as const) {
    test(`takes / after ${name} for division`, () => {
      const src = `${line}\nconst m = await import('./x.ts');\nconst u = \`c\`;`;
      const found: string[] = [];
      assert.equal(rewriteSpecifiers(src, found), src.replace("'./x.ts'", "'./x.js'"));
      assert.deepEqual(found, ['./x.ts']);
    });
  }

  test('ends a line comment at U+2028 and U+2029', () => {
    for (const end of ['\u2028', '\u2029']) {
      const src = `// a comment${end}import('./x.ts');`;
      assert.equal(rewriteSpecifiers(src), src.replace("'./x.ts'", "'./x.js'"));
    }
  });

  test('still takes / after of in a for header for a regex', () => {
    const src = `for (const m of /'.\\/y.ts'/g[Symbol.matchAll]('a')) {}\nimport('./x.ts');`;
    assert.equal(rewriteSpecifiers(src), src.replace("'./x.ts'", "'./x.js'"));
  });

  test('reports every rewritten specifier in its .ts form', () => {
    const found: string[] = [];
    rewriteSpecifiers(`import a from './a.ts';\nexport * from '../b.ts';\nimport('./c.ts');\nnew URL('./d.ts', import.meta.url);`, found);
    assert.deepEqual(found.sort(), ['../b.ts', './a.ts', './c.ts', './d.ts']);
  });
});

describe('stripFile', () => {
  test('erases types and keeps line and column positions', () => {
    const src = `import type { T } from './t.ts';\nexport const n: number = 1;\nexport function f<A>(a: A): A { return a as A; }\n`;
    const out = stripFile(src, 'src/ok.ts');
    assert.equal(out.length, src.length);
    assert.equal(out.split('\n').length, src.split('\n').length);
    assert.doesNotMatch(out, /: number|<A>|as A|import type/);
    assert.match(out, /export const n {9}= 1;/);
  });

  test('preserves JavaScript token positions when erasing Unicode types', () => {
    const src = 'type T = { /* ±→💨 */ x: number }; export const ok = 1;\nexport const same: T | null = null;\n';
    const out = stripFile(src, 'src/gain.ts');
    const before = src.split('\n');
    const after = out.split('\n');
    assert.deepEqual(after.map(line => line.length), before.map(line => line.length));
    assert.equal(after[0].indexOf('export'), before[0].indexOf('export'));
    assert.equal(after[1].indexOf('= null'), before[1].indexOf('= null'));
    assert.doesNotMatch(out, /type T|number|: T/);
    assert.deepEqual(checkModuleSyntax([{ file: 'src/gain.ts', code: out }]), []);
  });

  const nonErasable: [string, string, number][] = [
    ['enum', `const a = 1;\nexport enum Mode { A, B }\n`, 2],
    ['const enum', `export const enum Mode { A }\n`, 1],
    ['namespace', `\n\nnamespace N { export const a = 1; }\n`, 3],
    ['parameter property', `export class K {\n  constructor(private readonly x: number) {}\n}\n`, 2],
    ['angle-bracket assertion', `let y = 1;\nlet x = <number>y;\n`, 2],
    ['import equals', `import fs = require('fs');\n`, 1],
  ];
  for (const [name, src, line] of nonErasable) {
    test(`rejects ${name} with the file and line`, () => {
      assert.throws(() => stripFile(src, 'src/bad.ts'), (error: unknown) => {
        assert.ok(error instanceof BuildError);
        assert.equal(error.file, 'src/bad.ts');
        assert.equal(error.line, line);
        assert.match(error.message, new RegExp(`^src/bad\\.ts:${line}: non-erasable TypeScript syntax \\(only erasable TypeScript is allowed`));
        return true;
      });
    });
  }
});

describe('checkModuleSyntax', () => {
  test('rejects decorators, which strip mode lets through', () => {
    const code = stripFile(`function dec(c: unknown) { return c; }\n@dec\nexport class A {}\n`, 'src/deco.ts');
    const [error, ...rest] = checkModuleSyntax([{ file: 'src/deco.ts', code }, { file: 'src/ok.ts', code: 'export const a = 1;\n' }]);
    assert.equal(rest.length, 0);
    assert.ok(error instanceof BuildError);
    assert.equal(error.file, 'src/deco.ts');
    assert.equal(error.line, 2);
    assert.match(error.message, /decorators are not allowed/);
  });

  test('decodes Unicode whitespace across pipe reads', () => {
    // These are valid JavaScript whitespace outside a string or comment. The
    // 2.5 MB run crosses many reads, including inside UTF-8 code points. A
    // replacement character in this position makes the module invalid.
    const code = `export const ok = ${'\u00a0\u2002'.repeat(500_000)}1;\n`;
    assert.deepEqual(checkModuleSyntax([{ file: 'src/gain.ts', code }, { file: 'src/ok.ts', code: 'export const a = 1;\n' }]), []);
  });
});

describe('build', () => {
  let root = '';
  const write = async (rel: string, content: string | Buffer): Promise<void> => {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  };
  const read = (rel: string): Promise<string> => readFile(join(root, rel), 'utf8');
  const exists = (rel: string): Promise<boolean> => stat(join(root, rel)).then(() => true, () => false);

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'zorza-build-test-'));
    await write('src/math.ts', `export const scale = (v: number, s: number): number => v * s;\n`);
    await write('src/index.ts', `import { scale } from './math.ts';\nimport type { Shader } from '../shaders/types.ts';\nexport { scale };\nexport * from './math.ts';\n`);
    await write('shaders/types.ts', `export type Shader = string;\n`);
    await write('shaders/basic.wgsl.ts', `export default /* wgsl */ \`@fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }\`;\n`);
    await write('examples/viewer/main.ts', [
      `import { scale } from '../../src/index.ts';`,
      `import shader from '../../shaders/basic.wgsl.ts';`,
      `const lazy = await import('../../src/math.ts');`,
      `const worker = new URL('./worker.ts', import.meta.url);`,
      `export const out: number = scale(2, 3) + lazy.scale(1, 1) + shader.length + worker.href.length;`,
      ``,
    ].join('\n'));
    await write('examples/viewer/worker.ts', `self.onmessage = (e: MessageEvent<number>): void => { self.postMessage(e.data * 2); };\n`);
    await write('examples/viewer/index.html', `<!doctype html><script type="module" src="./main.js"></script>\n`);
    await write('examples/assets/scene.sep', Buffer.from([0x53, 0x45, 0x50, 0x31, 0, 1, 2, 255]));
    await write('src/ambient.d.ts', `declare const X: number;\n`);
    await write('dist/stale/old.js', `// left over from an earlier build\n`);
  });
  after(() => rm(root, { recursive: true, force: true }));

  test('strips, rewrites, copies and prunes', async () => {
    const result = await build({ root });
    assert.equal(result.stripped, 6);
    assert.equal(result.copied, 2);
    assert.deepEqual(result.warnings, []);

    const main = await read('dist/examples/viewer/main.js');
    assert.match(main, /from '\.\.\/\.\.\/src\/index\.js'/);
    assert.match(main, /from '\.\.\/\.\.\/shaders\/basic\.wgsl\.js'/);
    assert.match(main, /import\('\.\.\/\.\.\/src\/math\.js'\)/);
    assert.match(main, /new URL\('\.\/worker\.js', import\.meta\.url\)/);
    assert.doesNotMatch(main, /\.ts'|: number/);
    assert.doesNotMatch(await read('dist/src/index.js'), /import type|\.ts'/);
    assert.ok(await exists('dist/examples/viewer/worker.js'));
    assert.ok(await exists('dist/shaders/basic.wgsl.js'));

    assert.equal(await read('dist/examples/viewer/index.html'), await read('examples/viewer/index.html'));
    assert.deepEqual(await readFile(join(root, 'dist/examples/assets/scene.sep')), await readFile(join(root, 'examples/assets/scene.sep')));
    assert.equal(await exists('dist/src/ambient.d.ts'), false);
    assert.equal(await exists('dist/stale/old.js'), false);
  });

  test('warns about a relative import that does not exist', async () => {
    await write('src/dangling.ts', `import { nothing } from './nowhere.ts';\nexport const x = nothing;\n`);
    try {
      const result = await build({ root });
      assert.deepEqual(result.warnings, [`src/dangling.ts: './nowhere.ts' does not exist`]);
    } finally {
      await rm(join(root, 'src/dangling.ts'));
    }
  });

  test('fails on non-erasable syntax, names every bad file, and leaves no stale output', async () => {
    await build({ root });
    assert.ok(await exists('dist/src/math.js'));
    await write('src/math.ts', `export enum Unit { Metre, Second }\nexport const scale = (v: number, s: number): number => v * s;\n`);
    await write('src/legacy.ts', `export class P {\n  constructor(public x: number) {}\n}\n`);
    try {
      await assert.rejects(build({ root }), (error: unknown) => {
        assert.ok(error instanceof BuildFailure);
        assert.deepEqual(error.errors.map(e => `${e.file}:${e.line}`).sort(), ['src/legacy.ts:2', 'src/math.ts:1']);
        assert.match(error.message, /src\/math\.ts:1: non-erasable TypeScript syntax \(.*\): TypeScript enum is not supported/);
        return true;
      });
      assert.equal(await exists('dist/src/math.js'), false);
      assert.equal(await exists('dist/src/legacy.js'), false);
      assert.ok(await exists('dist/src/index.js'), 'the other files are still built');
    } finally {
      await write('src/math.ts', `export const scale = (v: number, s: number): number => v * s;\n`);
      await rm(join(root, 'src/legacy.ts'));
    }
  });

  test('the command exits non-zero and prints the file and line', async () => {
    await write('examples/viewer/bad.ts', `\nnamespace Old { export const a = 1; }\n`);
    try {
      const run = spawnSync(process.execPath, [BUILD_SCRIPT, '--root', root], { encoding: 'utf8' });
      assert.equal(run.status, 1);
      assert.match(run.stderr, /build: FAILED \(1 file\)/);
      assert.match(run.stderr, /examples\/viewer\/bad\.ts:2: non-erasable TypeScript syntax \(.*\): TypeScript namespace declaration is not supported/);
    } finally {
      await rm(join(root, 'examples/viewer/bad.ts'));
    }
  });
});
