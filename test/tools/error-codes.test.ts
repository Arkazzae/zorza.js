// tools/error-codes.ts: the production build's error codes. A message written in place becomes its code and values
// with the file's lines (and, where the code fits, columns) kept; anything else stays; codes are stable and unique.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ERRORS_DOC, PACKER, errorCode, errorSites, errorTable, errorsDoc, transformErrorClass, transformErrors, transformErrorsLink, transformWarningLink } from '../../tools/error-codes.ts';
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

test('a TOC refusal keeps its path and codes its message, including the list of supported texture formats', () => {
  const file = 'src/asset/pack-format.ts';
  const src = "fail('textures[0].format', 'expected a block format (bc7-rgba-unorm-srgb, etc2-rgba8unorm)');";
  const { code, sites } = transformErrors(src, file);
  assert.deepEqual(sites.map((s) => s.template), ['expected a block format (bc7-rgba-unorm-srgb, etc2-rgba8unorm)']);
  assert.match(code, /^fail\('textures\[0\]\.format', `ZE[A-Z0-9]{5}`/);
  assert.doesNotMatch(code, /bc7-rgba|etc2-rgba/);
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

test('a transformed module is transformed again to itself; both error classes link a coded message through one constant', () => {
  const once = transformErrors(SOURCE, 'src/x.ts').code;
  assert.equal(transformErrors(once, 'src/x.ts').code, once);
  const read = (file: string): string => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  const index = { anchors: [], outside: [] };
  const link = productionModule(read('src/core/errors-link.ts'), 'src/core/errors-link.ts', index, '0.7.0');
  assert.ok(link.includes("export const ERRORS_LINK = 'https://github.com/Arkazzae/zorza.js/blob/v0.7.0/docs/reference/errors.md';"));
  assert.ok(transformErrorsLink(read('src/core/errors-link.ts'), '0.8.0-dev').includes('/blob/main/docs/reference/errors.md'));
  assert.equal(link.split('\n').length, read('src/core/errors-link.ts').split('\n').length);
  for (const file of ['src/core/assert.ts', 'src/asset/pack-format.ts']) {
    const source = read(file), built = productionModule(source, file, index, '0.7.0');
    assert.ok(built.includes('super(/^ZE[0-9A-Z]{5}( |$)/.test(message) ? `${message} ${ERRORS_LINK}#${message.slice(0, 7).toLowerCase()}` : message);'), file);
    assert.ok(!built.includes(ERRORS_DOC), `${file} holds no link of its own`);
    assert.equal(built.split('\n').length, source.split('\n').length, file);
  }
  assert.throws(() => transformErrorClass('class EngineError { constructor(m) { super(m); } }'), /no longer reads/);
  assert.throws(() => transformErrorsLink('export const ERRORS_LINK = "x";\n'), /no longer reads/);
});

const PACKER_SOURCE = `import { GlbError } from './glb.ts';
export function p(glb: Glb, file: string, n: number, r: { fail(m: string): never }, warn: (m: string) => void, warnings: string[], codecs: PackCodecs, ok: boolean, msg: string): void {
  const fail = (msg: string): never => { throw new GlbError(\`\${file}: \${msg}\`); };
  if (n < 1) fail(\`only \${n} bytes\`);
  if (n < 2) glbFail(glb, \`count \${n} is wrong\`);
  if (n < 3) r.fail('the stream ends early');
  if (n < 4) warn(\`\${file}: \${n} parts \${ok ? 'are kept' : 'are left out'}\`);
  if (n < 5) warnings.push(\`\${file}: ignores \${n}\`);
  if (n < 6) requireCodec(codecs, 'zstd', \`the indices of mesh \${n}\`);
  if (n < 7) fail(ok ? 'too big' : \`too small: \${n}\`);
  const where = \`node '\${n}'\`, path = \`meshes[\${n}]\`;
  if (n < 8) fail(msg);
  fail(\`\${where} and \${path}\`);
}
`;

test("in the packer's modules the transform also knows GlbError, its fail helpers and callbacks, warnings, phrases and conditionals", () => {
  assert.deepEqual(PACKER, ['src/pack/']);
  const sites = errorSites(PACKER_SOURCE, 'src/pack/p.ts').map(({ site }) => [site.template, site.kind]);
  assert.deepEqual(sites, [
    ['{0}: {1}', 'error'],
    ['only {0} bytes', 'error'],
    ['count {0} is wrong', 'error'],
    ['the stream ends early', 'error'],
    ['{0}: {1} parts {2}', 'warning'],
    ['are kept', 'phrase'],
    ['are left out', 'phrase'],
    ['{0}: ignores {1}', 'warning'],
    ['the indices of mesh {0}', 'phrase'],
    ['too big', 'error'],
    ['too small: {0}', 'error'],
    // A phrase is coded where it has text; the glTF path in `path` stays a value.
    ["node '{0}'", 'phrase'],
    ['{0} and {1}', 'error'],
  ]);
  // Elsewhere only the engine's forms are sites: fail(m), no GlbError and no conditional.
  assert.deepEqual(errorSites(PACKER_SOURCE, 'src/asset/p.ts').map(({ site }) => site.template), ['only {0} bytes', '{0} and {1}']);
  const once = transformErrors(PACKER_SOURCE, 'src/pack/p.ts').code;
  assert.equal(transformErrors(once, 'src/pack/p.ts').code, once);
  assert.equal(once.split('\n').length, PACKER_SOURCE.split('\n').length);
  assert.ok(once.includes('fail(msg)'));
});

test('a packer message evaluates to its code and values, a phrase in a value to its own code, a prefix around them', () => {
  const src = "export function f(file, n, ok) {\n  const fail = (msg) => { throw new GlbError(`${file}: ${msg}`); };\n  fail(`holds a ${ok ? '3D texture' : 'cube map'} of ${n} levels`);\n}\n";
  const code = transformErrors(src, 'src/pack/k.js').code.replace('export ', '');
  class GlbError extends Error {}
  const run = (ok: boolean): string => {
    try { new Function('GlbError', `${code}; f('x.ktx2', 5, ${ok});`)(GlbError); } catch (e) { return (e as Error).message; }
    return '';
  };
  const c = (t: string): string => errorCode(t);
  assert.equal(run(true), `${c('{0}: {1}')} x.ktx2|${c('holds a {0} of {1} levels')} ${c('3D texture')}|5`);
  assert.equal(run(false), `${c('{0}: {1}')} x.ktx2|${c('holds a {0} of {1} levels')} ${c('cube map')}|5`);
});

test("buildPack's warn adds the link to a coded warning on its own line; the rest of the module stays", () => {
  const build = 'export function buildPack() {\n  const warnings = [];\n  const warn = (m) => {\n    if (!warnings.includes(m)) warnings.push(m);\n  };\n  warn(`ZEABCDE x.glb|3`);\n  warn(`not coded`);\n  return {\n    warnings,\n  }.warnings;\n}\n';
  const linked = transformWarningLink(build, '0.7.2');
  assert.equal(linked.split('\n').length, build.split('\n').length);
  assert.deepEqual(new Function(`${linked.replace('export ', '')}; return buildPack();`)(), [
    'ZEABCDE x.glb|3 https://github.com/Arkazzae/zorza.js/blob/v0.7.2/docs/reference/errors.md#zeabcde', 'not coded',
  ]);
  assert.throws(() => transformWarningLink(build.replace('    warnings,', '    warnings: [],')), /no longer reads/);
  assert.equal(productionModule(build, 'src/pack/build.ts', { anchors: [], outside: [] }, '0.7.2'), transformWarningLink(transformErrors(build, 'src/pack/build.ts').code, '0.7.2'));
});

test('the errors page lists warnings and phrases under their own headings, and says where a value holds a message', () => {
  const table = new Map<string, ReturnType<typeof errorSites>[number]['site'][]>();
  for (const { site } of errorSites(PACKER_SOURCE, 'src/pack/p.ts')) table.set(site.code, [...(table.get(site.code) ?? []), site]);
  const doc = errorsDoc(table);
  const section = (heading: string): string => doc.split(`\n## ${heading}\n`)[1].split('\n## ')[0];
  assert.ok(section('Warnings').includes(errorCode('{0}: ignores {1}')) && !section('Warnings').includes(errorCode('only {0} bytes')));
  assert.ok(section('Phrases').includes(errorCode('the indices of mesh {0}')) && section('Phrases').includes(errorCode("node '{0}'")));
  assert.ok(doc.split('\n## Warnings\n')[0].includes(errorCode('only {0} bytes')));
  assert.match(doc, /\| \{0\}: \{1\} \(if the last value starts with a code, it is the message: look that code up\) \|/);
});

test('a development-only region holds no message: its warn is no packer warning, and an unbalanced marker throws', () => {
  const code = [
    "warn('kept');",
    '// development only {',
    "console.warn('[zorza] a development hint');",
    "warn('in the region');",
    '// } development only',
    "fail('after it');",
  ].join('\n');
  const sites = errorSites(code, 'src/pack/p.ts').map(({ site }) => [site.template, site.kind, site.line]);
  assert.deepEqual(sites, [['kept', 'warning', 1], ['after it', 'error', 6]]);
  // Positions are those of the source: the transform replaces the messages outside the region, and only those.
  const out = transformErrors(code, 'src/pack/p.ts').code;
  assert.match(out, /console\.warn\('\[zorza\] a development hint'\);\nwarn\('in the region'\);/);
  assert.doesNotMatch(out, /'kept'|'after it'/);
  // The same markers as the production form, refused the same way.
  assert.throws(() => errorSites("// development only {\nwarn('x');\n", 'src/pack/p.ts'), /without its own/);
  assert.throws(() => errorSites("warn('x');\n// } development only\n", 'src/pack/p.ts'), /with no/);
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
