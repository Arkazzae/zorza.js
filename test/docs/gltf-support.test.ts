import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AUTHORED_EXTENSIONS, REJECTED_EXTENSIONS, SUPPORTED_EXTENSIONS } from '../../src/pack/glb.ts';

const PAGE = new URL('../../docs/reference/gltf-support.md', import.meta.url);
const ROW = /^\| `([A-Z]+_\w+)` \| (Supported(?: with limits)?|Opt-in|Rejected|Planned) \| (.+) \|$/gm;

test('the glTF support table matches the packer extension lists', () => {
  const page = readFileSync(PAGE, 'utf8');
  const rows = new Map<string, { status: string; detail: string }>();
  for (const [, name, status, detail] of page.matchAll(ROW)) {
    assert.ok(!rows.has(name), `duplicate glTF extension row: ${name}`);
    rows.set(name, { status, detail });
  }
  const documented = (status: string) => [...rows]
    .filter(([, row]) => row.status.startsWith(status))
    .map(([name]) => name).sort();
  assert.deepEqual(documented('Supported'), [...SUPPORTED_EXTENSIONS].sort());
  assert.deepEqual(documented('Opt-in'), [...AUTHORED_EXTENSIONS].sort());
  assert.deepEqual(documented('Rejected'), Object.keys(REJECTED_EXTENSIONS).sort());
  for (const [name, reason] of Object.entries(REJECTED_EXTENSIONS)) {
    assert.ok(rows.get(name)?.detail.includes(reason), `${name}: the table must explain the rejection`);
  }
});
