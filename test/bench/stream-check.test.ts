// The tiles examples/stream-check streams (bench/gen/stream-check.ts): each tile its own pack, whose level holds the
// ground and three posts of one mesh, two materials, and a BC7 border every tile shares by key next to an image of
// its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tilePacks } from '../../bench/gen/stream-check.ts';
import { openPack, packLevel } from '../../src/asset/pack-reader.ts';

test('the stream-check tiles: a level each, the border shared by key across tiles, the rest their own', async () => {
  const packs = await Promise.all(tilePacks(2).map((bytes) => openPack(bytes)));
  const levels = await Promise.all(packs.map((p, k) => packLevel(p, [{ model: `tile${k}`, position: [(k % 2) * 20, 0, Math.floor(k / 2) * 20] }], { compression: { bc: true } })));
  levels.forEach((l, k) => {
    assert.deepEqual(l.materials.map((m) => m.name).sort(), [`ground${k}`, 'post']);
    assert.deepEqual(l.textures.map((t) => t.name).sort(), ['border', `own${k}`]);
  });
  const border = levels.map((l) => l.textureKeys[l.textures.findIndex((t) => t.name === 'border')]);
  assert.equal(new Set(border).size, 1, 'one key for the border in every tile');
  assert.match(border[0], /bc7-rgba-unorm-srgb/);
  const own = levels.map((l) => l.textureKeys[l.textures.findIndex((t) => t.name !== 'border')]);
  assert.equal(new Set(own).size, 4, 'a key of its own for each tile\'s image');
});
