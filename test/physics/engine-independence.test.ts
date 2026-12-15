// Physics results must not depend on which JavaScript engine runs them (V8, SpiderMonkey,
// JavaScriptCore). ECMA-262 leaves some results to the engine: approximated Math functions,
// NaN bit patterns in typed arrays, and the order Array.prototype.sort gives with an
// inconsistent comparator. These tests keep the physics code away from all of them.
import { after, before, describe, test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { determinismIssue } from '../../tools/check-architecture.ts';
import { findImports, lineOf, parseSource, walkSource } from '../../tools/typescript-source.ts';
import assert from 'node:assert/strict';
import { EngineError } from '../../src/core/assert.ts';
import { triangleMesh } from '../../src/physics/index.ts';

test('triangleMesh refuses a non-finite vertex before its BVH sorts triangles by centroid', () => {
  // Two triangles; the BVH compares centroids by subtraction, and NaN − x is NaN.
  const vertices = [0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 1];
  const indices = [0, 2, 1, 1, 2, 3];
  assert.doesNotThrow(() => triangleMesh(vertices, indices));
  for (const bad of [NaN, Infinity, -Infinity]) {
    for (const at of [0, 4, 11]) {
      const v = vertices.slice();
      v[at] = bad;
      assert.throws(() => triangleMesh(v, indices), (e: unknown) => e instanceof EngineError && e.message === `physics: mesh vertex component ${at} is not finite`);
    }
  }
});

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Where a replay starts: both package entries, the fixed-rate stepper and the replay inputs. */
const ENTRIES = ['src/physics/index.ts', 'src/physics2d/index.ts', 'src/core/stepper.ts', 'tools/replay/scenes.ts'];

/**
 * Every sort in the closure, by file and the text of its call, with why its comparator is consistent.
 * An inconsistent comparator leaves the order to the engine (ECMA-262 SortIndexedProperties).
 */
const SORTS: readonly { file: string; call: string; why: string }[] = [
  {
    file: 'src/core/triangle-bvh.ts',
    call: '.sort((p, q) => cent[3 * p + axis] - cent[3 * q + axis] || p - q)',
    why: 'a total order on centroids that are not NaN, ties by triangle index; triangleMesh refuses non-finite vertices, and finite vertices give no NaN centroid',
  },
];

/** Globals whose results depend on the engine, the host or the garbage collector. */
const REFUSED_GLOBALS: ReadonlyMap<string, string> = new Map([
  ['Intl', 'locale data differs between engines and hosts'],
  ['WeakRef', 'results depend on garbage collection'],
  ['FinalizationRegistry', 'results depend on garbage collection'],
  ['parseFloat', 'more than 20 significant digits may be rounded either way (ECMA-262 StringToNumber)'],
]);
const REFUSED_MEMBERS: ReadonlyMap<string, string> = new Map(
  ['localeCompare', 'toLocaleString', 'toLocaleUpperCase', 'toLocaleLowerCase', 'toLocaleDateString', 'toLocaleTimeString']
    .map(m => [m, 'locale data differs between engines and hosts']),
);

/** The files a module loads at run time, transitively: static and dynamic imports and re-exports, not `import type`. */
function runtimeClosure(root: string, entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const stack = entries.map(e => resolve(root, e));
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const ref of findImports(parseSource(readFileSync(file, 'utf8')))) {
      if (ref.typeOnly || ref.form === 'url' || !ref.specifier.startsWith('.')) continue;
      stack.push(resolve(dirname(file), ref.specifier));
    }
  }
  return [...seen].map(f => relative(root, f).split(sep).join('/')).sort();
}

/**
 * The three values ECMA-262 lets an engine give a decimal literal with more than 20 significant
 * digits (RoundMVResult): the exact rounding, and the rounding of the literal cut after the 20th
 * digit, without and with that digit incremented.
 */
function literalReadings(text: string): number[] {
  const literal = text.replace(/_/g, '');
  const match = /^(\d*)(?:\.(\d*))?(?:[eE]([-+]?\d+))?$/.exec(literal);
  if (!match) return [Number(literal)];
  const whole = match[1], fraction = match[2] ?? '', exponent = Number(match[3] ?? 0);
  const all = whole + fraction;
  const lead = all.search(/[1-9]/);
  if (lead < 0 || all.length - lead <= 20) return [Number(literal)];
  // digits × 10^scale: the first 20 significant digits and the power of ten of the last one kept.
  const scale = exponent - fraction.length + (all.length - lead - 20);
  const cut = BigInt(all.slice(lead, lead + 20));
  return [Number(literal), Number(`${cut}e${scale}`), Number(`${cut + 1n}e${scale}`)];
}

/** What in the runtime closure of `entries` could give a different result on another JavaScript engine. */
function engineDependence(root: string, entries: readonly string[], sorts = SORTS): string[] {
  const found: string[] = [];
  for (const file of runtimeClosure(root, entries)) {
    const runtime = parseSource(stripTypeScriptTypes(readFileSync(join(root, file), 'utf8'), { mode: 'strip' }));
    const at = (node: ts.Node, what: string): void => { found.push(`${file}:${lineOf(node)}: ${what}`); };
    walkSource(runtime, node => {
      const issue = determinismIssue(node);
      if (issue) at(node, issue);
      if (ts.isForInStatement(node)) at(node, 'for…in (the enumeration order of for-in is not fully specified)');
      if (ts.isIdentifier(node) && REFUSED_GLOBALS.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        at(node, `${node.text} (${REFUSED_GLOBALS.get(node.text)})`);
      }
      if (ts.isPropertyAccessExpression(node) && REFUSED_MEMBERS.has(node.name.text)) at(node, `.${node.name.text} (${REFUSED_MEMBERS.get(node.name.text)})`);
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
        const name = node.argumentExpression.text;
        if (REFUSED_MEMBERS.has(name) || name === 'sort' || name === 'toSorted') at(node, `unchecked bracket access to ${name}`);
      }
      if (ts.isNumericLiteral(node)) {
        const readings = literalReadings(node.getText());
        if (readings.some(r => !Object.is(r, readings[0]))) at(node, `${node.getText()} (more than 20 significant digits, and ECMA-262 lets engines read it as ${readings.join(' or ')})`);
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(sort|toSorted)$/.test(node.expression.name.text)) {
        const call = `.${node.expression.name.text}(${node.arguments.map(a => a.getText()).join(', ')})`;
        if (!sorts.some(s => s.file === file && s.call === call)) at(node, `${call} is not in SORTS (list it with why its comparator is consistent)`);
      }
    });
  }
  return found;
}

test('the physics closure reaches core modules outside src/physics and src/physics2d', () => {
  const files = runtimeClosure(ROOT, ENTRIES);
  for (const f of ['src/core/assert.ts', 'src/core/handle.ts', 'src/core/triangle-bvh.ts', 'src/core/math/deterministic-angle.ts', 'src/core/stepper.ts']) {
    assert.ok(files.includes(f), `${f} is in the closure`);
  }
  assert.ok(files.every(f => !f.startsWith('src/render/') && !f.startsWith('src/gpu/')), files.join(', '));
});

test('nothing the physics modules run depends on the JavaScript engine', () => {
  assert.deepEqual(engineDependence(ROOT, ENTRIES), []);
});

test('every listed sort is still in the code', () => {
  const files = runtimeClosure(ROOT, ENTRIES);
  for (const s of SORTS) {
    assert.ok(files.includes(s.file), `${s.file} left the closure`);
    assert.ok(readFileSync(join(ROOT, s.file), 'utf8').includes(s.call), `${s.file} no longer calls ${s.call}`);
  }
});

test('the long fdlibm constants read the same under every reading ECMA-262 allows', () => {
  // deterministic-angle.ts writes π/2 in parts with 21 significant digits.
  for (const text of ['1.57079632673412561417e+00', '6.07710050630396597660e-11', '2.02226624879595063154e-21', '6.36619772367581382433e-01']) {
    const readings = literalReadings(text);
    assert.equal(readings.length, 3, text);
    assert.ok(readings.every(r => r === readings[0]), `${text}: ${readings.join(', ')}`);
  }
  // 2⁵³ + 1 lies halfway between two doubles: the 21-digit literal just above it rounds up,
  // its 20-digit cut ties to even and rounds down.
  const readings = literalReadings('9007199254740993.00001');
  assert.deepEqual(readings, [9007199254740994, 9007199254740992, 9007199254740994]);
});

describe('the guard finds what an engine could read differently', () => {
  let root = '';
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'zorza-engine-'));
    mkdirSync(join(root, 'src/physics'), { recursive: true });
    mkdirSync(join(root, 'src/core'), { recursive: true });
    writeFileSync(join(root, 'src/physics/index.ts'), [
      "import { wave } from '../core/helper.ts';",
      "import type { Unused } from '../core/types-only.ts';",
      'function step(x: number): number { return wave(x); }',
      "export const lazy = () => import('./later.ts');",
    ].join('\n'));
    writeFileSync(join(root, 'src/core/types-only.ts'), 'export type Unused = number; export const t = Math.cos(1);');
    writeFileSync(join(root, 'src/physics/later.ts'), 'export const later = (o: Record<string, number>) => { let s = 0; for (const k in o) s += o[k]; return s; };');
    writeFileSync(join(root, 'src/core/helper.ts'), [
      'function wave(x: number): number { return Math.sin(x) + x ** 2; }',
      'export const half = 9007199254740993.00001;',
      'export const exact = 1.57079632673412561417e+00;',
      'export const label = (x: number) => x.toLocaleString();',
      'export const order = (a: number[]) => a.sort((p, q) => p < q ? -1 : 1);',
      'export const t0 = Date.now();',
      "export const indirect = (a: number[]) => a['sort']();",
      "export const localized = (x: number) => x['toLocaleString']();",
    ].join('\n'));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test('in a module the entry imports from outside src/physics, and in a dynamic import', () => {
    const found = engineDependence(root, ['src/physics/index.ts'], []);
    const has = (file: string, line: number, text: string): boolean => found.some(f => f.startsWith(`${file}:${line}: `) && f.includes(text));
    assert.ok(has('src/core/helper.ts', 1, 'Math.sin'), found.join('\n'));
    assert.ok(has('src/core/helper.ts', 1, '**'), found.join('\n'));
    assert.ok(has('src/core/helper.ts', 2, '9007199254740993.00001'), found.join('\n'));
    assert.ok(has('src/core/helper.ts', 4, 'toLocaleString'), found.join('\n'));
    assert.ok(has('src/core/helper.ts', 5, 'not in SORTS'), found.join('\n'));
    assert.ok(has('src/core/helper.ts', 6, 'Date'), found.join('\n'));
    assert.ok(has('src/core/helper.ts', 7, 'bracket access to sort'), found.join('\n'));
    assert.ok(has('src/core/helper.ts', 8, 'bracket access to toLocaleString'), found.join('\n'));
    assert.ok(has('src/physics/later.ts', 1, 'for…in'), found.join('\n'));
    // The 21-digit constant reads the same every way; a type-only import never runs.
    assert.ok(!found.some(f => f.startsWith('src/core/helper.ts:3:')), found.join('\n'));
    assert.ok(!found.some(f => f.startsWith('src/core/types-only.ts')), found.join('\n'));
    assert.equal(found.length, 9, found.join('\n'));
  });

  test('a listed sort passes', () => {
    const found = engineDependence(root, ['src/physics/index.ts'], [{ file: 'src/core/helper.ts', call: '.sort((p, q) => p < q ? -1 : 1)', why: 'fixture' }]);
    assert.ok(!found.some(f => f.includes('not in SORTS')), found.join('\n'));
  });
});
