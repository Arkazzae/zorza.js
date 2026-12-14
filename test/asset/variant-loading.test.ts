// The pack reader needs no table of block formats and makes no dynamic import: a pack with texture variants opens from
// a stream, its geometry sections are read and its content loads its variants with nothing loaded after the reader
// module itself; and the reader's choice of variant works on any TOC texture, as it did in 0.7.1, without a pack
// opened first.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { foliagePacks } from '../../bench/gen/compressed-pack.ts';

/** Runs `script` in a fresh process with a module hook that records every module loaded; returns its last line, parsed. */
function inFreshProcess(script: string): unknown {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
    ${script}
  `], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').at(-1)!);
}

test('a pack with variants opens from a stream and its geometry and content load with no module loaded after the reader', () => {
  const root = new URL('../../', import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), 'zorza-variant-loading-')), file = join(dir, 'pack.bin');
  writeFileSync(file, foliagePacks().fallback.bytes);
  try {
    const result = inFreshProcess(`
      const { readFileSync } = await import('node:fs');
      const { openPackStream } = await import('${root}src/asset/pack-reader.ts');
      const before = loaded.length;
      // The pack as a stream of small chunks, as a fetch body arrives.
      const bytes = new Uint8Array(readFileSync(${JSON.stringify(file)}));
      const stream = new ReadableStream({ start(c) { for (let o = 0; o < bytes.length; o += 4096) c.enqueue(bytes.slice(o, o + 4096)); c.close(); } });
      const pack = await openPackStream(stream);
      const variants = pack.toc.textures.map((t) => (t.variants ?? []).map((v) => v.format));
      const mesh = await pack.mesh(0);
      const content = await pack.content(undefined, { compression: { bc: true } });
      await pack.done;
      console.log(JSON.stringify({
        after: loaded.slice(before).map((u) => u.slice('${root}'.length)), variants, vertices: mesh.vertexCount,
        formats: content.textures.map((t) => t.compressed?.format ?? t.mime),
      }));
    `) as { after: string[]; variants: string[][]; vertices: number; formats: string[] };
    assert.deepEqual(result.after, [], 'no module loaded once the reader was');
    assert.deepEqual(result.variants, [['bc7-rgba-unorm-srgb'], ['bc5-rg-unorm']]);
    assert.ok(result.vertices > 0);
    assert.deepEqual(result.formats, ['bc7-rgba-unorm-srgb', 'bc5-rg-unorm']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the reader\'s choice of variant works on any TOC texture, with no pack opened first, as in 0.7.1', () => {
  const root = new URL('../../', import.meta.url).href;
  const result = inFreshProcess(`
    const { chooseTextureVariant } = await import('${root}src/asset/pack-reader.ts');
    const level = [{ offset: 0, length: 16 }];
    const texture = { name: 'leaf', variants: [
      { format: 'etc2-rgba8unorm-srgb', section: 0, width: 4, height: 4, levels: level },
      { format: 'astc-6x6-unorm-srgb', section: 0, width: 6, height: 6, levels: level },
      { format: 'bc7-rgba-unorm-srgb', section: 0, width: 4, height: 4, levels: level },
    ] };
    console.log(JSON.stringify([
      chooseTextureVariant(texture, 'srgb', { bc: true, astc: true, etc2: true })?.format,
      chooseTextureVariant(texture, 'srgb', { astc: true, etc2: true })?.format,
      chooseTextureVariant(texture, 'srgb', { etc2: true })?.format,
      chooseTextureVariant(texture, 'linear', { bc: true }),
      chooseTextureVariant({ name: 'plain' }, 'srgb', { bc: true }),
    ]));
  `);
  assert.deepEqual(result, ['bc7-rgba-unorm-srgb', 'astc-6x6-unorm-srgb', 'etc2-rgba8unorm-srgb', null, null]);
});
