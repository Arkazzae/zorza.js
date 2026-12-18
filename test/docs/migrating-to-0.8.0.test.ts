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
import { formatNames, missingRows, MODULES, NAMES_FILE, nameOf, PAGE_FILE, pageRows, parseNames, publicNames } from './migration-names.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const old = parseNames(readFileSync(NAMES_FILE, 'utf8'));
const now = publicNames(ROOT);
const rows = pageRows(readFileSync(PAGE_FILE, 'utf8'));

test('the list of v0.7.2 covers every module of the page', () => {
  assert.deepEqual([...old.keys()].sort(), Object.keys(MODULES).sort());
  for (const [entry, names] of old) assert.ok(names.size > 0, entry);
});

test('every name of v0.7.2 that changed or went has a row on the migration page', () => {
  for (const [entry, names] of old) {
    const section = rows.get(entry);
    assert.deepEqual(missingRows(names, now.get(entry), section), [], `${entry}: names that changed or went, without a row`);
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

test('public declarations stay independent of the checkout and include namespace members', () => {
  for (const entries of [old, now]) {
    const location = formatNames(entries).match(/import\(["'](?:\/|[A-Za-z]:[\\/])[^"']*/);
    assert.equal(location?.[0], undefined);
    assert.ok(entries.get('zorzajs/core')?.has('vec3.add'));
  }
});

test('missing rows detect changed and removed members and ignore wrapping', () => {
  const before = new Map([['A.old', 'number'], ['x', 'one | two'], ['y', 'boolean']]);
  const after = new Map([['x', 'one\n | two'], ['y', 'number']]);
  assert.deepEqual(missingRows(before, after, []), ['A.old', 'y']);
  assert.deepEqual(missingRows(before, after, [['A.old', 'A']]), ['y']);
  assert.equal(nameOf(new Map([['A', 'interface']]), ['A.typo', 'A']), null);
  assert.equal(nameOf(new Map([['Key', '{ readonly KeyW: number }']]), ['Key.KeyW', 'Key']), 'Key');
  assert.throws(() => pageRows('## `zorzajs`\n## `zorzajs`'), /duplicate/);
});
