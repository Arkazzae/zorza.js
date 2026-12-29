// A file that a message or a comment of src/ and shaders/ names is there: a reader, or a user with an error, can open it.

import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (['node_modules', '.git', '.claude', 'dist'].includes(e.name)) return [];
    const at = join(dir, e.name);
    return e.isDirectory() ? files(at) : e.name.endsWith('.ts') ? [relative(root, at)] : [];
  });
}

// Not files: a property of that shape. And two comments inside a WGSL text, which is hashed and stays as it is.
const KNOWN = ['src/render/post-chain.ts chain.ts', 'shaders/pbr.wgsl.ts src/render/brdf.ts'];

test('every .ts file named in src/ and shaders/ exists', () => {
  const paths = files(root), names = new Set(paths.map((p) => p.slice(p.lastIndexOf('/') + 1)));
  const gone: string[] = [];
  for (const path of paths.filter((p) => p.startsWith('src/') || p.startsWith('shaders/'))) {
    for (const [, named] of readFileSync(join(root, path), 'utf8').matchAll(/(?<![\w.*${}])((?:[\w.-]+\/)*[A-Za-z0-9_][\w-]*(?:\.[\w-]+)*\.ts)\b/g)) {
      const wanted = named.replace(/^(\.\.?\/)+/, '');
      const there = named.includes('/') ? paths.some((p) => p === wanted || p.endsWith(`/${wanted}`)) : names.has(named);
      if (!there && !KNOWN.includes(`${path} ${named}`)) gone.push(`${path} names ${named}`);
    }
  }
  assert.deepEqual(gone, []);
});
