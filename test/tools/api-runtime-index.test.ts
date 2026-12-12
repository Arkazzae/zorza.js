import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runtimeIndexFile, runtimeIndexMarkdown } from './api-runtime-index.ts';

test('runtime export index covers every published entry and has no stale symbols', async () => {
  const [documented, observed] = await Promise.all([readFile(runtimeIndexFile, 'utf8'), runtimeIndexMarkdown()]);
  assert.equal(documented, observed, 'Regenerate with node test/tools/api-runtime-index.ts --write');
});
