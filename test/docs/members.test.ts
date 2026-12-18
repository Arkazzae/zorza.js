// Tables marked `<!-- members: <entry> <TypeName> -->` in the pages under docs/start, docs/guides and
// docs/reference/api match their TypeScript type: every row names a member, every member has a row (or is omitted),
// `required` agrees with `?`, and a default value equals the runtime default or the `@default` tag. The counts of
// unmarked Default tables and of unchecked defaults are in members-allowances.json per page and can only fall; a page
// marked inFlight in readability-allowances.json has its counts reported, not enforced.
// See test/docs/members.ts for the marker and the rules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkMemberAllowances, checkPage, checkTree, formatValue, inFlightPages, isComparable, normalizeDefault, packageEntries,
  parseMarker, parseTables, rowNames, TypeIndex, type MemberAllowances, type PageCounts, type PageResult,
} from './members.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const allowances = JSON.parse(readFileSync(join(ROOT, 'test/docs/members-allowances.json'), 'utf8')) as MemberAllowances;
const readability = JSON.parse(readFileSync(join(ROOT, 'test/docs/readability-allowances.json'), 'utf8')) as Parameters<typeof inFlightPages>[0];

const SRC = `
export * from './types.ts';
export { Renamed as Public } from './other.ts';
import type { Imported } from './other.ts';
export type { Imported };
`;
const TYPES = `
import type { Base } from './other.ts';
export interface Opts<C> extends Base {
  /** Required. */
  readonly name: string;
  /** Count, 1 or more. @default 4 */
  count?: number;
  /**
   * Ratio.
   * @default 0.8 (about 46°)
   */
  ratio?: number;
  label?: string;
  tags?: readonly string[];
  /** @internal */
  secret?: number;
  step(dt: number): C;
}
export type Literal = { a: number; b?: boolean };
export type Both = Literal & { c: string };
export type Variants = { kind: 'index'; count: number } | { kind: 'range'; min: number; count: number };
export type Shared = { common: number } & ({ index: number } | { range: number; min?: number });
export type Part = Partial<Literal>;
export type Mapped = { [K in 'x' | 'y']: number };
export interface Quoted { 'a-b': number }
export class Thing {
  readonly size: number;
  private hidden = 1;
  #own = 2;
  static make(): Thing { return new Thing(); }
  constructor() { this.size = 1; }
  grow(by?: number): void {}
  get area(): number { return 1; }
}
export interface Ticks { /** @default 1/60 */ step?: number; /** @default the world's value */ sleep?: number }
export interface Indexed { [k: string]: number }
export interface Broken extends Nowhere { x: number }
export interface Capacity {
  /** @default twice the limit (min(5, n)) */
  size?: number;
}
`;
const OTHER = `
export interface Base { base: number }
export interface Renamed { r?: number }
export interface Imported { i: number }
`;
const FILES: Record<string, string> = { 'src/index.ts': SRC, 'src/types.ts': TYPES, 'src/other.ts': OTHER };
const index = (): TypeIndex => new TypeIndex((p) => FILES[p], { pkg: 'src/index.ts' });
const run = (md: string, defaults = new Map<string, Record<string, unknown> | string>()): PageResult =>
  checkPage('docs/p.md', md, index(), defaults);
const fails = (md: string, defaults?: Map<string, Record<string, unknown> | string>): string[] => run(md, defaults).failures;
const memberNames = (type: string): string => {
  const r = index().members('pkg', type);
  return 'error' in r ? `error: ${r.error}` : [...r.members.values()].map((m) => `${m.name}${m.optional ? '?' : ''}`).join(' ');
};
const table = (marker: string, ...rows: string[]): string =>
  `# Page\n\n<!-- members: ${marker} -->\n\n| Field | Default | Meaning |\n| --- | --- | --- |\n${rows.map((r) => `${r}\n`).join('')}`;
const OPTS_ROWS = ['| `base` | required | b |', '| `name` | required | n |', '| `count` | `4` | c |', '| `ratio` | `0.8` | r |',
  '| `label` | none | l |', '| `tags` | — | t |', '| `step(dt)` | | s |'];

test('a marker gives the entry, the type, the omitted members and the defaults module', () => {
  const m = parseMarker('<!-- members: zorzajs/pack PackContent; omit: `a`, b; defaults: src/x.ts createX -->');
  assert.ok(typeof m !== 'string');
  assert.equal(`${m.entry}|${m.type}|${m.omit.join(',')}|${m.defaults?.path}|${m.defaults?.name}`, 'zorzajs/pack|PackContent|a,b|src/x.ts|createX');
  assert.equal(parseMarker('<!-- members: zorzajs -->'), 'the marker reads "members: zorzajs"; expected "members: <entry> <TypeName>"');
  assert.match(String(parseMarker('<!-- members: zorzajs X; skip: a -->')), /^unknown marker part "skip: a"/);
});

test('a marker sits on the lines just above a table, may span lines, and is ignored inside fenced code', () => {
  const md = '<!-- members: pkg\n  Literal -->\n\n\n| F | D |\n| --- | --- |\n| `a` | |\n\n```md\n<!-- members: pkg X -->\n| a | b |\n| - | - |\n```\n';
  const { tables, stray } = parseTables(md);
  assert.equal(tables.length, 1);
  assert.equal(tables[0]!.marker?.line, 1);
  assert.equal(tables[0]!.rows[0]!.line, 7);
  assert.equal(stray.length, 0);
  assert.equal(fails('<!-- members: pkg Literal -->\n\nText.\n\n| F |\n| --- |\n| `a` |\n').join('\n'),
    'docs/p.md:1: a members marker with no table below it: <!-- members: pkg Literal -->');
});

test('a row may name several members, a call, or a name with ? or ()', () => {
  assert.equal(rowNames('`min`, `max`').join(' '), 'min max');
  assert.equal(rowNames('`step(dt)`').join(' '), 'step');
  assert.equal(rowNames('`createBody(def?)`').join(' '), 'createBody');
  assert.equal(rowNames('`label?`, `grow()`').join(' '), 'label grow');
});

test('a correct table passes, with inherited members, methods and an @internal member left out', () => {
  const r = run(table('pkg Opts', ...OPTS_ROWS));
  assert.equal(r.failures.join('\n'), '');
  assert.equal(r.unmarked.length, 0);
  assert.equal(r.unchecked.length, 0);
});

test('rule 1: a row that names no member fails, naming the page line and the members left without a row', () => {
  const rows = OPTS_ROWS.map((r) => r.replace('`ratio`', '`ratios`'));
  assert.equal(fails(table('pkg Opts', ...rows)).join('\n'),
    'docs/p.md:10: `ratios` is not a member of Opts; members without a row: `ratio` (src/types.ts:12)');
  assert.equal(fails(table('pkg Literal', '| `a` | | |', '| `b` | | |', '| `z` | | |')).join('\n'),
    'docs/p.md:9: `z` is not a member of Literal; members are a, b');
});

test('rule 2: a member without a row fails with its declaration; omit covers it, and a stale omit fails', () => {
  const rows = OPTS_ROWS.filter((r) => !r.includes('`label`'));
  assert.equal(fails(table('pkg Opts', ...rows)).join('\n'),
    'docs/p.md:3: Opts.label (src/types.ts:13) has no row in a table of Opts on this page; add one or list it in omit');
  assert.equal(fails(table('pkg Opts; omit: label', ...rows)).join('\n'), '');
  assert.equal(fails(table('pkg Opts; omit: label, gone', ...rows)).join('\n'),
    'docs/p.md:3: omit names gone, which is not a member of Opts; remove it');
});

test('rule 2: coverage counts every table of the type on the page', () => {
  const md = `${table('pkg Literal', '| `a` | | |')}\n${table('pkg Literal', '| `b` | `false` | |')}`;
  const r = run(md);
  assert.equal(r.failures.join('\n'), '');
  assert.equal(r.unchecked.join('\n'), 'docs/p.md:15: Literal.b = `false`');
});

test('rule 3: required on an optional member fails', () => {
  const rows = OPTS_ROWS.map((r) => r.replace('| `label` | none |', '| `label` | required |'));
  assert.equal(fails(table('pkg Opts', ...rows)).join('\n'),
    'docs/p.md:11: Opts.label (src/types.ts:13): the Default cell says required, but the member is optional (it has ?)');
});

test('rule 3: a required member with a value or none fails; required, empty and — pass', () => {
  const value = OPTS_ROWS.map((r) => r.replace('| `name` | required |', '| `name` | `\'x\'` |'));
  assert.equal(fails(table('pkg Opts', ...value)).join('\n'),
    "docs/p.md:8: Opts.name (src/types.ts:5): the member is required (no ?), but the Default cell gives `'x'`; write required");
  const none = OPTS_ROWS.map((r) => r.replace('| `name` | required |', '| `name` | none |'));
  assert.equal(fails(table('pkg Opts', ...none)).join('\n'),
    'docs/p.md:8: Opts.name (src/types.ts:5): the member is required, but the Default cell says none; write required');
  assert.equal(fails(table('pkg Literal', '| `a` | — | |', '| `b` | | |')).join('\n'), '');
});

test('rule 3: a table without a Default column checks members only', () => {
  assert.equal(fails('<!-- members: pkg Literal -->\n| Field | Meaning |\n| --- | --- |\n| `a` | x |\n| `b` | y |\n').join('\n'), '');
});

test('rule 4: a default that differs from the @default tag fails; a trailing parenthesis is a comment', () => {
  const rows = OPTS_ROWS.map((r) => r.replace('| `count` | `4` |', '| `count` | `5` |').replace('`0.8`', '`0.80 (46°)`'));
  assert.equal(fails(table('pkg Opts', ...rows)).join('\n'),
    'docs/p.md:9: Opts.count (src/types.ts:7): the Default cell gives `5` (5), but @default 4 is 4');
});

test('rule 4: with defaults:, a value is compared with the runtime default, and a required member may carry it', () => {
  const defaults = new Map([['src/d.ts createLiteral', { a: 2, b: true }]]);
  const marker = 'pkg Literal; defaults: src/d.ts createLiteral';
  assert.equal(fails(table(marker, '| `a` | `2` | |', '| `b` | `true` | |'), defaults).join('\n'), '');
  assert.equal(fails(table(marker, '| `a` | `3` | |', '| `b` | `true` | |'), defaults).join('\n'),
    'docs/p.md:7: Literal.a (src/types.ts:19): the Default cell gives `3` (3), but the runtime default is 2');
  assert.equal(fails(table(marker, '| `a` | | |', '| `b` | | |'), new Map([['src/d.ts createLiteral', 'src/d.ts: boom']])).join('\n'),
    'docs/p.md:3: defaults: src/d.ts: boom');
});

test('rule 4: a default with no source, or written as a sentence, is unchecked and does not fail', () => {
  const rows = OPTS_ROWS.map((r) => r.replace('| `label` | none |', "| `label` | `'a'` |").replace('| `count` | `4` |', '| `count` | 2 × the other, at most 8 |'));
  const r = run(table('pkg Opts', ...rows));
  assert.equal(r.failures.join('\n'), '');
  assert.equal(r.unchecked.join('\n'), "docs/p.md:9: Opts.count = 2 × the other, at most 8\ndocs/p.md:11: Opts.label = `'a'`");
});

test('formula defaults must agree with the whole tag, including the final parentheses', () => {
  const capacity = (value: string) => run(table('pkg Capacity', '| `size` | ' + value + ' | x |'));
  const match = capacity('twice the `limit` (min(5, n))');
  assert.deepEqual(match.failures, []);
  assert.deepEqual(match.unchecked, []);
  assert.equal(capacity('twice the limit (min(6, n))').unchecked.length, 1);
  assert.equal(capacity('twice the limit').unchecked.length, 1);
});

test('defaults are normalized before comparing', () => {
  assert.equal(normalizeDefault('`0xffffffff`'), '4294967295');
  assert.equal(normalizeDefault('`1 / 60`'), normalizeDefault('1/60'));
  assert.equal(normalizeDefault('−4'), '-4');
  assert.equal(normalizeDefault('524,280'), '524280');
  assert.equal(normalizeDefault('0.8 (about 46°)'), '0.8');
  assert.equal(normalizeDefault('() => performance.now()'), '()=>performance.now()');
  assert.equal(normalizeDefault('"hdr"'), "'hdr'");
  assert.equal(normalizeDefault('0.50'), '0.5');
  assert.equal(normalizeDefault('[0, 0, 1]'), normalizeDefault(formatValue([0, 0, 1])!));
  assert.equal(formatValue('neutral'), "'neutral'");
  assert.equal(formatValue(new Float64Array([1, 0.5])), '[1, 0.5]');
  assert.equal(formatValue({}), undefined);
  assert.ok(isComparable('-Infinity') && isComparable("'a'") && isComparable('sleepThreshold') && isComparable('[1,2]'));
  assert.ok(!isComparable('1/60') && !isComparable("the world's sleepThreshold") && !isComparable('()=>performance.now()'));
  assert.ok(isComparable('1/60', true) && isComparable('2*1024', true) && !isComparable('()=>performance.now()', true));
});

test('types: export *, renamed and re-exported imports, generics and extends are followed', () => {
  assert.equal(memberNames('Opts'), 'base name count? ratio? label? tags? step');
  assert.equal(memberNames('Public'), 'r?');
  assert.equal(memberNames('Imported'), 'i');
  assert.equal(memberNames('Missing'), 'error: pkg does not export Missing (followed from src/index.ts)');
});

test('types: an intersection requires what any part requires; a union only what every variant requires', () => {
  assert.equal(memberNames('Both'), 'a b? c');
  assert.equal(memberNames('Variants'), 'kind count min?');
  assert.equal(memberNames('Shared'), 'common index? range? min?');
});

test('types: a class gives its public instance members', () => {
  assert.equal(memberNames('Thing'), 'size grow area');
});

test('types: utility, mapped and quoted shapes fail with a message naming the shape', () => {
  assert.equal(memberNames('Part'), 'error: src/types.ts:23: Partial<…> is a utility type; mark a plain interface or type literal');
  assert.equal(memberNames('Mapped'), 'error: src/types.ts:24: a mapped type is not supported; mark a plain interface or type literal');
  assert.equal(memberNames('Quoted'), "error: src/types.ts:25: the member 'a-b' has a quoted or computed name, which is not supported");
  assert.equal(fails(table('pkg Part', '| `a` | | |')).join('\n'),
    'docs/p.md:3: Part: src/types.ts:23: Partial<…> is a utility type; mark a plain interface or type literal');
});

test('package entries map export names to repo paths', () => {
  const e = packageEntries({ name: 'zorzajs', exports: { '.': './src/index.ts', './pack': './src/pack/index.ts', './package.json': './package.json' } });
  assert.equal(Object.entries(e).map(([k, v]) => `${k}=${v}`).join(' '), 'zorzajs=src/index.ts zorzajs/pack=src/pack/index.ts');
});

test('unmarked Default tables are listed by their header line', () => {
  assert.equal(run('| A | Default |\n| --- | --- |\n| x | 1 |\n\n| A | B |\n| --- | --- |\n| x | 1 |\n').unmarked.join(' '), 'docs/p.md:1');
});

const result = (unmarked: number, unchecked: number, page = 'docs/a.md'): PageResult => ({
  failures: [],
  unmarked: Array.from({ length: unmarked }, (_, i) => `${page}:${10 * (i + 1)}`),
  unchecked: Array.from({ length: unchecked }, (_, i) => `${page}:${i + 1}: T.m = x`),
});
const allow = (results: [string, PageResult][], allowances: MemberAllowances, inFlight: [string, string][] = []): { failures: string; notes: string } => {
  const r = checkMemberAllowances(new Map(results), allowances, new Map(inFlight));
  return { failures: r.failures.join('\n'), notes: r.notes.join('\n') };
};

test('allowances: each page matches its counts; more fails with the list, fewer with the change to make', () => {
  const entry = { 'docs/a.md': { unmarked: 2, unchecked: 1 } };
  assert.equal(allow([['docs/a.md', result(2, 1)], ['docs/b.md', result(0, 0)]], entry).failures, '');
  assert.equal(allow([['docs/a.md', result(1, 2)]], entry).failures,
    'lower docs/a.md "unmarked" from 2 to 1\ndocs/a.md: 2 unchecked defaults, 1 allowed; give the members @default tags, or a defaults: module:\n  docs/a.md:1: T.m = x\n  docs/a.md:2: T.m = x');
  assert.equal(allow([['docs/a.md', result(3, 0)]], entry).failures,
    'docs/a.md: 3 Default tables without a members marker, 2 allowed; mark the table (docs/development/writing-docs.md, "A reference page"):\n  docs/a.md:10\n  docs/a.md:20\n  docs/a.md:30\nlower docs/a.md "unchecked" from 1 to 0 (remove the key, and the page when no key is left)');
});

test('allowances: an unlisted page with counts, a zero or unknown key, an empty entry and a missing page fail', () => {
  assert.equal(allow([['docs/b.md', result(1, 0, 'docs/b.md')]], {}).failures,
    'docs/b.md: 1 Default tables without a members marker, 0 allowed; mark the table (docs/development/writing-docs.md, "A reference page"):\n  docs/b.md:10');
  assert.equal(allow([['docs/a.md', result(1, 0)]], { 'docs/a.md': { unmarked: 1, unchecked: 0 } }).failures,
    'docs/a.md: "unchecked" is 0; a count is a positive integer, and 0 is written by removing the key');
  assert.equal(allow([['docs/a.md', result(0, 0)]], { 'docs/a.md': JSON.parse('{"tables":1}') as PageCounts }).failures,
    'docs/a.md: unknown key "tables"; the keys are unmarked and unchecked');
  assert.equal(allow([['docs/a.md', result(0, 0)]], { 'docs/a.md': {} }).failures, 'docs/a.md: the entry allows nothing; remove it');
  assert.equal(allow([], { 'docs/gone.md': { unmarked: 1 } }).failures, 'docs/gone.md is not a page in scope, or it has moved; remove its entry');
});

test('allowances: a page in flight is reported, not enforced, above or below its counts, and may not exist yet', () => {
  const r = allow([['docs/a.md', result(4, 0)], ['docs/c.md', result(1, 0, 'docs/c.md')]],
    { 'docs/a.md': { unmarked: 2, unchecked: 1 }, 'docs/new.md': { unmarked: 1 } },
    [['docs/a.md', 'claude/lane'], ['docs/c.md', 'claude/lane'], ['docs/new.md', 'claude/other']]);
  assert.equal(r.failures, '');
  assert.equal(r.notes, 'docs/a.md (in flight on claude/lane): unmarked 4 (base 2), unchecked 0 (base 1)\n'
    + 'docs/c.md (in flight on claude/lane): unmarked 1 (base 0), unchecked 0 (base 0)\n'
    + 'docs/new.md (in flight on claude/other): not in the tree');
  assert.equal(inFlightPages({ pages: { 'docs/a.md': { inFlight: 'x' }, 'docs/b.md': {} } }).size, 1);
});

test('checkPage knows no lanes: a wrong member fails on any page, in flight or not', () => {
  assert.equal(fails(table('pkg Literal', '| `a` | | |', '| `b` | | |', '| `z` | | |')).length, 1);
});

test('every marked table in the docs matches its type, and the counts match members-allowances.json', async (t) => {
  const results = await checkTree(ROOT);
  const failures = [...results.values()].flatMap((r) => r.failures);
  const counts = checkMemberAllowances(results, allowances, inFlightPages(readability));
  failures.push(...counts.failures);
  for (const note of counts.notes) t.diagnostic(note);
  const unmarked = [...results.values()].reduce((n, r) => n + r.unmarked.length, 0);
  t.diagnostic(`tables with a Default column and no members marker: ${unmarked}`);
  for (const [page, r] of results) {
    if (r.unchecked.length) t.diagnostic(`${page}: ${r.unchecked.length} unchecked defaults:\n  ${r.unchecked.join('\n  ')}`);
  }
  assert.ok(failures.length === 0, `\n${failures.length} failure(s):\n${failures.join('\n')}\nSee test/docs/members.ts.`);
});

test('rule 4: against a @default tag, arithmetic on numbers is compared as written, and a sentence is unchecked', () => {
  const r = run(table('pkg Ticks', '| `step` | `1 / 60` | |', '| `sleep` | `0.5` | |'));
  assert.equal(r.failures.join('\n'), '');
  assert.equal(r.unchecked.join('\n'), 'docs/p.md:8: Ticks.sleep = `0.5`');
  assert.equal(fails(table('pkg Ticks', '| `step` | `1/30` | |', '| `sleep` | | |')).join('\n'),
    'docs/p.md:7: Ticks.step (src/types.ts:35): the Default cell gives `1/30` (1/30), but @default 1/60 is 1/60');
});

test('failures: an entry not in exports, a row naming nothing, an index signature and an unresolved extends', () => {
  assert.equal(fails(table('nopkg Literal', '| `a` | | |')).join('\n'), 'docs/p.md:3: Literal: "nopkg" is not an entry of package.json "exports"');
  assert.equal(fails(table('pkg Literal', '| `a` | | |', '| `b` | | |', '|  | | |')).join('\n'), 'docs/p.md:9: the first cell names no member of Literal');
  assert.equal(memberNames('Indexed'), 'error: src/types.ts:36: an index signature is not supported');
  assert.equal(memberNames('Broken'), 'error: src/types.ts:37: cannot find the declaration of Nowhere');
});
