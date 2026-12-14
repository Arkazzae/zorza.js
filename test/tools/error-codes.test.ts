// tools/error-codes.ts: the production build's error codes. A message written in place becomes its code and values
// with the file's lines (and, where the code fits, columns) kept; anything else stays; codes are stable and unique.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ERRORS_DOC, UNCODED, errorCode, errorSites, errorTable, errorsDoc, transformErrorClass, transformErrors } from '../../tools/error-codes.ts';
import { productionModule } from '../../tools/production.ts';

const SOURCE = `import { assert, EngineError, fail } from '../core/assert.ts';
export function f(i: number, m: { name: string }, a: number, b: number, msg: string): void {
  if (i < 0) fail(\`material \${i} (\${m.name}): needs a base colour\`);
  if (i > 9) fail('too many materials');
  assert(i !== 5, \`material \${i} is five\`);
  if (i === 6) throw new EngineError(m.name + ': is six');
  if (i === 7) fail('seven: ' + a + b);
  if (i === 8) fail(a + b + ': eight');
  if (i === 9) fail(msg);
  if (i === 10) fail(i > 3 ? 'big' : 'small');
  if (i === 11) fail(
    \`a long message about material \${i}
that spans two lines\`);
}
`;

test('a message written in place becomes its code and its values, in order; the rest stays', () => {
  const sites = errorSites(SOURCE, 'src/x.ts').map((s) => s.site);
  assert.deepEqual(sites.map((s) => [s.template, s.values]), [
    ['material {0} ({1}): needs a base colour', ['i', 'm.name']],
    ['too many materials', []],
    ['material {0} is five', ['i']],
    ['{0}: is six', ['m.name']],
    ['seven: {0}{1}', ['a', 'b']],
    ['a long message about material {0}\nthat spans two lines', ['i']],
  ]);
  assert.ok(sites.every((s) => /^ZE[0-9A-Z]{5}$/.test(s.code) && s.code === errorCode(s.template)));
  const { code } = transformErrors(SOURCE, 'src/x.ts');
  const c = (t: string): string => errorCode(t);
  assert.ok(code.includes(`fail(\`${c('material {0} ({1}): needs a base colour')} \${i}|\${m.name}\``));
  assert.ok(code.includes(`fail(\`${c('too many materials')}\``));
  assert.ok(code.includes(`assert(i !== 5, \`${c('material {0} is five')} \${i}\``));
  assert.ok(code.includes(`new EngineError(\`${c('{0}: is six')} \${m.name}\``));
  // `a + b + ': eight'` adds a and b first, a variable is no text, a conditional is kept: all three stay.
  assert.ok(code.includes("fail(a + b + ': eight')") && code.includes('fail(msg)') && code.includes("fail(i > 3 ? 'big' : 'small')"));
  // Lines stay; on lines where the code fits, so does every column. `'seven: ' + a + b` is shorter than its code and
  // values, and the two-line template ends a line early: their lines move.
  assert.equal(code.split('\n').length, SOURCE.split('\n').length);
  const before = SOURCE.split('\n'), after = code.split('\n');
  const moved = (line: string): boolean => /seven|a long message|spans/.test(line);
  for (let k = 0; k < before.length; k++) if (!moved(before[k])) assert.equal(after[k].length, before[k].length, `line ${k + 1}`);
  assert.ok(before.some((l, k) => moved(l) && after[k].length !== l.length));
});

test('the coded message evaluates to the code and the values; braces in the text are kept apart from placeholders', () => {
  const src = "import { fail } from './a.ts';\nexport function g(n: number): void { fail(`{x} is ${n}`); }\n";
  const sites = errorSites(src, 'src/g.ts');
  assert.equal(sites[0].site.template, '{{x}} is {0}');
  const out = transformErrors(src, 'src/g.ts').code;
  const message = out.match(/fail\((`[^`]*`)/)![1];
  assert.equal(new Function('n', `return ${message};`)(3), `${sites[0].site.code} 3`);
});

test('a parenthesized `+` on the right is one value: the message prints the sum, as the source does', () => {
  const src = "import { fail } from './a.ts';\nexport function h(i: number): void { fail('index ' + (i + 1) + ' of ' + i); }\n";
  const [{ site }] = errorSites(src, 'src/h.ts');
  assert.deepEqual([site.template, site.values], ['index {0} of {1}', ['(i + 1)', 'i']]);
  const message = transformErrors(src, 'src/h.ts').code.match(/fail\((`[^`]*`)/)![1];
  assert.equal(new Function('i', `return ${message};`)(3), `${site.code} 4|3`);
});

test('a transformed module is transformed again to itself; EngineError links a coded message to the table', () => {
  const once = transformErrors(SOURCE, 'src/x.ts').code;
  assert.equal(transformErrors(once, 'src/x.ts').code, once);
  const assertTs = "export class EngineError extends Error {\n  constructor(message: string) {\n    super(message);\n    this.name = 'EngineError';\n  }\n}\n";
  const linked = transformErrorClass(assertTs, '0.7.0');
  assert.ok(linked.includes('/blob/v0.7.0/docs/reference/errors.md'));
  assert.ok(transformErrorClass(assertTs, '0.8.0-dev').includes('/blob/main/docs/reference/errors.md'));
  assert.ok(linked.includes('${message} https://github.com/Arkazzae/zorza.js/blob/v0.7.0/docs/reference/errors.md#${message.slice(0, 7).toLowerCase()}'));
  assert.throws(() => transformErrorClass('class EngineError { constructor(m) { super(m); } }'), /no longer reads/);
  assert.equal(productionModule(assertTs, 'src/core/assert.ts', { anchors: [], outside: [] }, '0.7.0'), linked);
});

test('the packer keeps its messages: its modules have no sites, the same text elsewhere has a code, and the table has none of them', () => {
  const text = "import { fail } from '../core/assert.ts';\nexport function f(file: string): never { return fail(`${file}: not a GLB`); }\n";
  assert.deepEqual(UNCODED, ['src/pack/']);
  assert.deepEqual(errorSites(text, 'src/pack/glb.ts'), []);
  assert.equal(productionModule(text, 'src/pack/glb.ts', { anchors: [], outside: [] }, '0.7.1'), text);
  assert.equal(errorSites(text, 'src/asset/glb.ts').length, 1);
  for (const sites of errorTable().values()) for (const site of sites) assert.ok(!site.file.startsWith('src/pack/'), site.file);
});

test('moving an error keeps its code and earlier release codes remain resolvable', () => {
  const prior = '2D camera: expected a finite center and positive zoom';
  const text = `fail('${prior}')`;
  const [{ site: original }] = errorSites(text, 'src/2d/camera.ts');
  const [{ site: moved }] = errorSites(text, 'src/2d/moved/camera.ts');
  assert.equal(original.code, 'ZEBUN5A');
  assert.equal(moved.code, original.code);
  assert.equal(errorSites("fail('new message')", 'src/a.ts')[0].site.code, errorSites("fail('new message')", 'src/b.ts')[0].site.code);
});

test('every message of the sources has a code no other text shares, and the table documents them all', () => {
  const table = errorTable();
  assert.ok(table.size > 1000, `${table.size} codes`);
  const doc = errorsDoc(table);
  for (const code of table.keys()) assert.ok(doc.includes(`<a id="${code.toLowerCase()}"></a>\`${code}\``), code);
  // The committed table is the one a shipped EngineError links to: a moved or edited message must be in it.
  const committed = readFileSync(new URL(`../../${ERRORS_DOC}`, import.meta.url), 'utf8');
  assert.ok(committed === doc, `${ERRORS_DOC} is out of date: run node tools/error-codes.ts --docs`);
});

test('the table reads the working tree: a new module is in it before git add, a deleted one is not, an ignored one never', () => {
  const root = mkdtempSync(join(tmpdir(), 'zorza-error-codes-'));
  try {
    mkdirSync(join(root, 'src'));
    const module = (text: string): string => `import { fail } from './assert.ts';\nexport function f(): void { fail('${text}'); }\n`;
    writeFileSync(join(root, '.gitignore'), 'src/scratch.ts\n');
    writeFileSync(join(root, 'src', 'tracked.ts'), module('tracked'));
    writeFileSync(join(root, 'src', 'deleted.ts'), module('deleted'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.gitignore', 'src'], { cwd: root });
    rmSync(join(root, 'src', 'deleted.ts'));
    writeFileSync(join(root, 'src', 'new.ts'), module('new'));
    writeFileSync(join(root, 'src', 'scratch.ts'), module('scratch'));
    const templates = [...errorTable(root).values()].flat().map((s) => `${s.file}: ${s.template}`).sort();
    assert.deepEqual(templates, ['src/new.ts: new', 'src/tracked.ts: tracked']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
