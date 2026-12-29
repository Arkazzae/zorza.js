// The integration check pages (door-check, two-rooms-check, additions-check) are built as a game is: from the package's
// public entries only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const exported = new Set(Object.values(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).exports as Record<string, unknown>)
  .map(target => typeof target === 'string' ? target : (target as { default?: string; import?: string }).default ?? (target as { import: string }).import)
  .map(target => join(root, target)));

test('the integration pages and the door scene import public entries of the engine only', () => {
  const folders = ['examples/door-check', 'examples/two-rooms-check', 'examples/additions-check', 'examples/support/door'];
  let engine = 0;
  for (const folder of folders) {
    for (const name of readdirSync(join(root, folder)).filter(n => n.endsWith('.ts'))) {
      const file = join(root, folder, name);
      for (const [, specifier] of readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*'(\.[^']+)'/g)) {
        const target = resolve(file, '..', specifier);
        if (!relative(root, target).startsWith('src')) continue;
        engine++;
        assert.ok(exported.has(target), `${folder}/${name} imports ${specifier}, which is not a package entry`);
      }
    }
  }
  assert.ok(engine > 20, `only ${engine} engine imports were read`);
});
