// docs/guides/migrating-to-0.8.0.md has one table for each module, the old call and the new one. Every export of the
// module's entry in v0.7.2 and every member of its public types (the committed list migrating-to-0.8.0.names.tsv) has
// a row there, unless the name still exists with the same declaration; a row that names a type covers its members.
// The first cell of a row names the old calls in code
// spans, written as the list has them (`ActionMap.pressed(action)`, `CLAIM_ALL`): a span counts by its leading
// `Type.member` or, when the list has no such member (`Key.KeyW`), by its leading name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MODULES, NAMES_FILE, parseNames, publicNames } from './migration-names.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PAGE = new URL('../../docs/guides/migrating-to-0.8.0.md', import.meta.url);

/** Entry → the leading names of the code spans in the first cell of its rows: [`Type.member` or null, `Type`]. */
function pageRows(markdown: string): Map<string, [string | null, string][]> {
  const out = new Map<string, [string | null, string][]>();
  let section: [string | null, string][] | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const h = /^## `([^`]+)`/.exec(line);
    if (h) { section = []; out.set(h[1]!, section); continue; }
    if (/^#{1,2} /.test(line)) { section = null; continue; }
    if (!section || !line.startsWith('|') || /^\|\s*-/.test(line)) continue;
    const first = line.split('|')[1] ?? '';
    for (const span of first.matchAll(/`([^`]+)`/g)) {
      const m = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?/.exec(span[1]!);
      if (m) section.push([m[2] ? `${m[1]}.${m[2]}` : null, m[1]!]);
    }
  }
  return out;
}

/** The v0.7.2 name a span names, or null. */
const nameOf = (names: Map<string, string>, [member, type]: [string | null, string]): string | null =>
  member !== null && names.has(member) ? member : names.has(type) ? type : null;

const old = parseNames(readFileSync(NAMES_FILE, 'utf8'));
const now = publicNames(ROOT);
const rows = pageRows(readFileSync(PAGE, 'utf8'));

test('the list of v0.7.2 covers every module of the page', () => {
  assert.deepEqual([...old.keys()].sort(), Object.keys(MODULES).sort());
  for (const [entry, names] of old) assert.ok(names.size > 0, entry);
});

test('every name of v0.7.2 that changed or went has a row on the migration page', () => {
  for (const [entry, names] of old) {
    const section = rows.get(entry);
    assert.ok(section, `the page has no section ## \`${entry}\``);
    const current = now.get(entry)!;
    const covered = new Set(section.map(span => nameOf(names, span)));
    // A row that names a type covers its members: the type moved or went as a whole.
    const isCovered = (name: string): boolean => covered.has(name) || covered.has(name.split('.')[0]!);
    const missing = [...names].filter(([name, type]) => current.get(name) !== type && !isCovered(name)).map(([name]) => name);
    assert.deepEqual(missing, [], `${entry}: names that changed or went, without a row`);
  }
});

test('every old name in a row is a name of v0.7.2', () => {
  for (const [entry, section] of rows) {
    const names = old.get(entry);
    assert.ok(names, `the page has a section for ${entry}, which the list does not cover`);
    const stray = section.filter(span => nameOf(names, span) === null).map(([member, type]) => member ?? type);
    assert.deepEqual(stray, [], `${entry}: rows that name no v0.7.2 name`);
  }
});
