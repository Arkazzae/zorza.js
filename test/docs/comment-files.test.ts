// The files that comments in the engine's code name are in the repository: a comment that points to a module which was
// joined with another sends its reader nowhere.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../..');
const under = (folder: string): string[] => readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
  .filter((name) => /\.(ts|md)$/.test(name) && !/(^|\/)(node_modules|\.vendor|\.models|\.runs)\//.test(name));
const files = ['src', 'shaders', 'tools', 'test', 'examples', 'bench', 'docs'].flatMap(under).concat('README.md', 'ARCHITECTURE.md', 'CHANGELOG.md');
const names = new Set(files.map((name) => basename(name)));

/** The TypeScript and Markdown files a line's comment names, alone (sort.ts) or with folders (render/sort.ts). */
function named(line: string): string[] {
  const comment = /(?:\/\/|\/\*|^\s*\*)(.*)$/.exec(line)?.[1] ?? '';
  return [...comment.matchAll(/(?<![\w./-])((?:[\w-]+\/)*[\w-]+(?:\.(?:wgsl|glsl|test))?\.(?:ts|md))\b/g)].map((m) => m[1]);
}
const known = (name: string): boolean => (name.includes('/') ? files.some((file) => file === name || file.endsWith(`/${name}`)) : names.has(name));

/** Lines of a shader's own text, whose hashes test/render/shader-hashes.test.ts records: the constants are in material-layout.ts now. */
const IN_A_SHADER = 'shaders/pbr.wgsl.ts src/render/brdf.ts';

test('comments in src and shaders name files that exist', () => {
  let read = 0;
  const gone: string[] = [];
  for (const file of files) {
    if (!/^(src|shaders)\/.*\.ts$/.test(file)) continue;
    readFileSync(join(root, file), 'utf8').split('\n').forEach((line, at) => {
      for (const name of named(line)) {
        read++;
        if (!known(name) && `${file} ${name}` !== IN_A_SHADER) gone.push(`${file}:${at + 1} ${name}`);
      }
    });
  }
  assert.deepEqual(gone, []);
  assert.ok(read > 500, `only ${read} names were read`);
});

test('the names are read from comments only, with and without folders', () => {
  assert.deepEqual(named("import { a } from './gone.ts'; // as render/sort.ts and gone.wgsl.ts do"), ['render/sort.ts', 'gone.wgsl.ts']);
  assert.deepEqual(named("const file = 'gone.ts';"), []);
  assert.deepEqual([known('render/sort.ts'), known('sort.ts'), known('render/gone.ts'), known('gone.ts')], [true, true, false, false]);
});
