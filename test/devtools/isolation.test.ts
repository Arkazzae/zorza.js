import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findImports, parseSource } from '../../tools/typescript-source.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const imports = (path: string) => findImports(parseSource(path, readFileSync(root + path, 'utf8')));
const sources = () => readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })
  .filter(p => p.endsWith('.ts')).map(p => relative(root, join(root, 'src', p)));

test('no engine module imports devtools, and collection reaches the overlay only by dynamic import', () => {
  const outside = sources().filter(p => !p.includes('devtools/'));
  assert.ok(outside.length > 100);
  for (const path of outside) {
    for (const i of imports(path)) assert.ok(!i.specifier.includes('devtools'), `${path} imports ${i.specifier}`);
  }
  for (const i of imports('src/devtools/index.ts')) {
    if (i.specifier === './ui.ts') assert.ok(i.typeOnly || i.form === 'dynamic', `${i.line}: the overlay loads on its own`);
  }
});
