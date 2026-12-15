import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';
import { parseSource } from '../../tools/typescript-source.ts';
import { runtimeIndexFile, runtimeIndexMarkdown } from './api-runtime-index.ts';

test('runtime export index covers every published entry and has no stale symbols', async () => {
  const [documented, observed] = await Promise.all([readFile(runtimeIndexFile, 'utf8'), runtimeIndexMarkdown()]);
  assert.equal(documented, observed, 'Regenerate with node test/tools/api-runtime-index.ts --write');
});

test('animation and input explicitly select the values and types they re-export', async () => {
  for (const name of ['anim', 'input']) {
    const file = new URL(`../../src/${name}/index.ts`, import.meta.url);
    const source = parseSource(await readFile(file, 'utf8'));
    for (const item of source.statements) {
      if (ts.isExportDeclaration(item)) assert.ok(item.exportClause && ts.isNamedExports(item.exportClause), item.getText());
    }
  }
});
