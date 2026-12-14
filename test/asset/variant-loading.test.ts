// The pack reader loads the block-format table of texture variants (src/asset/texture-variant-formats.ts and
// src/gpu/block-formats.ts) only for a pack whose TOC has variants, before it validates the TOC: opening and loading a
// pack without variants loads neither module. The TOC validator refuses a TOC with variants it is given no table for,
// and the reader's choice of variant, on a texture of no opened pack, says to open its pack first.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackError, validatePackToc } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { foliageGlb, foliagePacks } from '../../bench/gen/compressed-pack.ts';

/** The table modules a fresh process loads to open the foliage pack (with or without its BC variants) and load its content. */
function tableModulesLoaded(variants: boolean): string[] {
  const root = new URL('../../', import.meta.url).href;
  // Packed here, so the process that reads it loads only what the reader does (the packer carries the table itself).
  const { fallback } = foliagePacks();
  const bytes = variants ? fallback.bytes : buildPack([{ file: 'foliage.glb', bytes: foliageGlb() }], { codecs: nodeCodecs }).bytes;
  const dir = mkdtempSync(join(tmpdir(), 'zorza-variant-loading-')), file = join(dir, 'pack.bin');
  writeFileSync(file, bytes);
  const script = `
    import { registerHooks } from 'node:module';
    import { readFileSync } from 'node:fs';
    const loaded = new Set();
    registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context); } });
    const { openPack } = await import('${root}src/asset/pack-reader.ts');
    const pack = await openPack(new Uint8Array(readFileSync(${JSON.stringify(file)})));
    const content = await pack.content(undefined, { compression: { bc: true } });
    console.log(JSON.stringify({ loaded: [...loaded].map((u) => u.slice('${root}'.length)), formats: content.textures.map((t) => t.compressed?.format ?? t.mime) }));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(run.status, 0, run.stderr);
  const { loaded, formats } = JSON.parse(run.stdout.trim().split('\n').at(-1)!) as { loaded: string[]; formats: string[] };
  assert.deepEqual(formats, variants ? ['bc7-rgba-unorm-srgb', 'bc5-rg-unorm'] : ['image/png', 'image/png']);
  return ['src/asset/texture-variant-formats.ts', 'src/gpu/block-formats.ts'].filter((m) => loaded.includes(m));
}

test('a pack without variants opens and loads without the block-format table; one with variants loads it', () => {
  assert.deepEqual(tableModulesLoaded(false), []);
  assert.deepEqual(tableModulesLoaded(true), ['src/asset/texture-variant-formats.ts', 'src/gpu/block-formats.ts']);
});

test('the TOC validator takes the table for variants; the reader\'s choice needs a pack with variants opened, or the table', () => {
  const { fallback } = foliagePacks();
  const toc = JSON.parse(JSON.stringify(fallback.toc));
  assert.throws(() => validatePackToc(toc, fallback.toc.sections[0].offset), (e: unknown) => e instanceof PackError
    && /^pack: TOC textures\[0\]\.variants: are block-compressed variants, which are validated with the block-format table \(texture-variant-formats\.ts\); none was given$/.test(e.message));
  // Without variants the table is not needed.
  for (const t of toc.textures) delete t.variants;
  assert.doesNotThrow(() => validatePackToc(toc, fallback.toc.sections[0].offset));
  // The choice, in a process that opened no pack with variants.
  const root = new URL('../../', import.meta.url).href;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { chooseTextureVariant } = await import('${root}src/asset/pack-reader.ts');
    const texture = { name: 'leaf', variants: [{ format: 'bc7-rgba-unorm-srgb', section: 0, width: 4, height: 4, levels: [{ offset: 0, length: 16 }] }] };
    console.log(chooseTextureVariant({ name: 'plain' }, 'srgb', { bc: true }));
    try { chooseTextureVariant(texture, 'srgb', { bc: true }); } catch (e) { console.log(e.message); }
    const formats = await import('${root}src/asset/texture-variant-formats.ts');
    console.log(chooseTextureVariant(texture, 'srgb', { bc: true }, formats).format);
  `], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split('\n'), [
    'null',
    "pack: texture 'leaf' has variants, and their formats load with the first pack opened that has some; open its pack first",
    'bc7-rgba-unorm-srgb',
  ]);
});
