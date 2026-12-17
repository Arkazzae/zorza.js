// The engine's GPU structs (struct-layout.ts defineStruct) take their field names from the engine's own constants, so
// defineStruct does not check them against the words WGSL reserves at run time and no start loads that list: this test
// does, for every struct the engine and its examples define, those of optional features included. A field named like
// one would fail every shader that declares the struct. Names a game gives are checked where it gives them (hook-core.ts
// packNamedFloats and the hook modules, with gpu/hooks/glsl-reserved.ts RESERVED_WORDS).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WGSL_RESERVED } from '../../src/gpu/hooks/wgsl-reserved.ts';
import type { StructLayout } from '../../src/render/struct-layout.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules' && !e.name.startsWith('.')) sources(p, out); } else if (/\.ts$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/** Every file that defines a struct, with the names of the constants that hold them. */
function definitions(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of ['src', 'shaders', 'examples'].flatMap((d) => sources(d))) {
    if (file === join('src', 'render', 'struct-layout.ts')) continue;
    const text = readFileSync(join(ROOT, file), 'utf8');
    const calls = text.match(/\bdefineStruct\(/g)?.length ?? 0;
    if (calls === 0) continue;
    const names = [...text.matchAll(/^export const (\w+) = defineStruct\(/gm)].map((m) => m[1]);
    // A struct the test cannot reach by name (built in a function, or kept private) would escape the check.
    assert.equal(names.length, calls, `${file}: every defineStruct call is an exported constant (export const X = defineStruct(…))`);
    found.set(file, names);
  }
  return found;
}

test('no field of a struct the engine defines is a word WGSL reserves', async () => {
  const found = definitions();
  let structs = 0;
  for (const [file, names] of found) {
    const module = await import(pathToFileURL(join(ROOT, file)).href) as Record<string, StructLayout>;
    for (const name of names) {
      const layout = module[name];
      assert.ok(layout && typeof layout.wgsl === 'string', `${file}: ${name} is a struct`);
      for (const [field] of layout.fields) {
        assert.ok(!WGSL_RESERVED.has(field), `struct ${layout.name}: field name ${field} is reserved in WGSL (${relative(ROOT, join(ROOT, file))} ${name})`);
      }
      structs++;
    }
  }
  // The census reads the tree: the frame, light, material, instance, particle, TAA, volume, post and line structs.
  assert.ok(found.has(join('src', 'render', 'frame-uniforms.ts')) && found.has(join('src', 'render', 'particle-layout.ts')), 'the census finds the engine structs');
  assert.ok(structs >= 20, `${structs} structs`);
});
