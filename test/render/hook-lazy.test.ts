// The portable hooks' checking, composition and translation load on demand (src/render/forward-variants.ts): a page that
// starts either backend fetches none of it until a scene uses hooks. Read from esbuild's metafile of a split build of
// the engine (as the bundle census builds it, tools/bench/bundles.ts splitFetches), and on the fake WebGPU engine.

import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { splitFetches, type SplitMeta } from '../../tools/bench/bundles.ts';
import { usesGeometryHooks, usesScreenHook } from '../../src/render/forward-variants.ts';

/** The modules that load only for a scene that uses hooks (the words WGSL and GLSL reserve also for one with instance fields). */
const LAZY = [
  'src/render/hooks.ts', 'src/gpu/hooks/wgsl-subset.ts', 'src/render/screen-hooks.ts', 'src/render/line-hooks.ts', 'src/render/material-shaders.ts',
  'src/render/gl/hooks.ts', 'src/render/gl/screen-hooks.ts', 'src/gpu/hooks/wgsl-glsl.ts', 'src/render/hook-engine-names.ts',
  'src/gpu/hooks/glsl-reserved.ts', 'src/gpu/hooks/wgsl-reserved.ts', 'src/render/screen-depth-pass.ts', 'src/render/gl/screen-depth-pass.ts',
  'src/gpu/hooks/wgsl-types.ts', 'src/gpu/hooks/wgsl-lex.ts', 'src/gpu/hooks/wgsl-builtins.ts',
];

// The bench's vendored esbuild (sh bench/fetch-vendors.sh), as the bundle census uses it.
const ESBUILD = join('bench', '.vendor', 'node_modules', 'esbuild', 'lib', 'main.js');

test('a page that starts either backend fetches none of the hook modules; they sit in chunks of their own', { skip: !existsSync(ESBUILD) && 'bench/.vendor has no esbuild (sh bench/fetch-vendors.sh)' }, async () => {
  const { build } = await import(pathToFileURL(ESBUILD).href) as {
    build(options: Record<string, unknown>): Promise<{ metafile: unknown }>;
  };
  const out = await mkdtemp(join(tmpdir(), 'zorza-lazy-'));
  try {
    const r = await build({
      entryPoints: ['src/engine.ts'], bundle: true, splitting: true, format: 'esm', platform: 'browser', write: false, metafile: true,
      outdir: out, logLevel: 'silent',
    });
    const meta = r.metafile as unknown as SplitMeta;
    const inputsOf = (files: readonly string[]): Set<string> => {
      const set = new Set<string>();
      for (const f of files) for (const i of Object.keys(meta.outputs[f].inputs ?? {})) set.add(i);
      return set;
    };
    for (const [start, dynamic] of [['the entry', []], ['a WebGPU start', ['src/render/webgpu-backend.ts']], ['a WebGL 2 start', ['src/render/gl/renderer.ts']]] as const) {
      const fetched = inputsOf(splitFetches(meta, 'src/engine.ts', dynamic));
      assert.ok(fetched.has('src/engine.ts') && fetched.size > 20, `${start}: the census reads the build`);
      for (const m of LAZY) assert.ok(!fetched.has(m), `${start} fetches ${m}`);
      // The light part stays: types, constants and the helpers drawing code without hooks reaches.
      assert.ok(fetched.has('src/render/hook-core.ts') || start === 'the entry', `${start}: hook-core.ts`);
    }
    // Every lazy module is in the build, behind a dynamic import.
    const all = inputsOf(Object.keys(meta.outputs));
    for (const m of LAZY) assert.ok(all.has(m), `${m} is built`);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('a scene loads the hook modules when its options or materials use hooks, and only then', () => {
  assert.equal(usesGeometryHooks({}, [{ name: 'm' }]), false);
  assert.equal(usesGeometryHooks({}, undefined), false);
  for (const o of [{ hooks: [] }, { lineHooks: [] }, { shaders: [] }, { hooks: 'not an array' }]) {
    assert.equal(usesGeometryHooks(o, []), true, JSON.stringify(o));
    assert.equal(usesScreenHook(o), false);
  }
  for (const o of [{ screen: {} }, { screenParams: {} }]) {
    assert.equal(usesScreenHook(o), true);
    assert.equal(usesGeometryHooks(o, []), false);
    assert.equal(usesGeometryHooks(o, [{ name: 'm', hook: 'sway' } as never]), true);
  }
  assert.equal(usesGeometryHooks({}, [{ name: 'm', hook: 'sway' } as never]), true);
  assert.equal(usesGeometryHooks({}, [null as never, { name: 'm', shader: 'toon' } as never]), true);
});
