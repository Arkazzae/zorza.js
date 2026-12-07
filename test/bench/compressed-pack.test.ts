// The compressed-texture example pack (bench/gen/compressed-pack.ts): a masked sRGB leaf sheet and a normal map, each
// on quads that halve in size, packed with BC variants beside the images and without them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseTextureVariant, openPack } from '../../src/asset/pack-reader.ts';
import { FOLIAGE_QUADS, FOLIAGE_SIZE, foliagePacks, leafSheet, normalMap } from '../../bench/gen/compressed-pack.ts';

test('the leaf sheet is cut out (alpha 0 and 255 with a rim between) and the normal map holds unit normals', () => {
  const leaf = leafSheet(), n = FOLIAGE_SIZE * FOLIAGE_SIZE;
  const alphas = new Set<number>();
  for (let i = 0; i < n; i++) alphas.add(leaf[i * 4 + 3]);
  assert.ok(alphas.has(0) && alphas.has(255) && alphas.size > 2, `${alphas.size} alpha values`);
  const normal = normalMap();
  for (let i = 0; i < n; i += 97) {
    const [x, y, z] = [0, 1, 2].map((c) => normal[i * 4 + c] / 127.5 - 1);
    assert.ok(Math.abs(Math.hypot(x, y, z) - 1) < 0.02 && z > 0, `texel ${i}`);
  }
});

test('with fallback, each texture has its variant and its image; lean, the variants alone', async () => {
  const { fallback, lean } = foliagePacks();
  assert.deepEqual(fallback.warnings, []);
  const levels = Math.log2(FOLIAGE_SIZE) + 1;
  for (const r of [fallback, lean]) {
    assert.deepEqual(r.toc.textures.map((t) => [t.name, t.variants?.map((v) => [v.format, v.levels.length])]), [
      ['leaf_sheet', [['bc7-rgba-unorm-srgb', levels]]], ['bark_normal', [['bc5-rg-unorm', levels]]],
    ]);
  }
  assert.ok(fallback.toc.textures.every((t) => t.section >= 0));
  assert.ok(lean.toc.textures.every((t) => t.section === -1));
  // Two rows of quads, one per material, sized to sample mips 0 and on.
  assert.equal(fallback.toc.meshes.reduce((n, m) => n + m.indexCount / 6, 0), 2 * FOLIAGE_QUADS.length);
  const pack = await openPack(fallback.bytes);
  for (const t of pack.toc.textures) {
    assert.ok(chooseTextureVariant(t, t.usages.includes('normal') ? 'normal' : 'srgb', { bc: true }));
    assert.equal(chooseTextureVariant(t, t.usages.includes('normal') ? 'normal' : 'srgb', {}), null);
  }
});
