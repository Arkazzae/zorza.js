// The expectations examples/compressed-check reads (bench/gen/compressed-check.ts): one entry per level of each of the
// example pack's two variants, each with the reference decoder's texels and the source level they were encoded from.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compressedCheckFiles, type CheckIndex } from '../../bench/gen/compressed-check.ts';
import { FOLIAGE_SIZE } from '../../bench/gen/compressed-pack.ts';

test('the compressed-check expectations: every level of both variants, decoded next to its source', async () => {
  const { pack, expected } = await compressedCheckFiles();
  assert.ok(pack.length > 0);
  const n = new DataView(expected.buffer, expected.byteOffset).getUint32(0, true);
  const index = JSON.parse(new TextDecoder().decode(expected.subarray(4, 4 + n))) as CheckIndex;
  const data = expected.subarray(4 + n + ((4 - (n % 4)) % 4));
  assert.deepEqual(index.textures.map((t) => [t.name, t.format, t.levels.length]), [['leaf_sheet', 'bc7-rgba-unorm-srgb', 10], ['bark_normal', 'bc5-rg-unorm', 10]]);
  for (const t of index.textures) {
    const channels = t.format === 'bc5-rg-unorm' ? 2 : 4;
    t.levels.forEach((l, i) => {
      assert.deepEqual([l.width, l.height], [FOLIAGE_SIZE >> i, FOLIAGE_SIZE >> i]);
      assert.equal(l.decoded[1], l.width * l.height * channels);
      assert.equal(l.source[1], l.width * l.height * 4);
      assert.ok(l.decoded[0] + l.decoded[1] <= data.length && l.source[0] + l.source[1] <= data.length);
    });
    // The normal map's blocks decode within a few steps of its source at every level (the page reports these).
    if (channels === 2) {
      for (const l of t.levels) {
        const d = data.subarray(l.decoded[0], l.decoded[0] + l.decoded[1]), s = data.subarray(l.source[0], l.source[0] + l.source[1]);
        let max = 0;
        for (let k = 0; k < l.width * l.height; k++) for (let c = 0; c < 2; c++) max = Math.max(max, Math.abs(d[k * 2 + c] - s[k * 4 + c]));
        assert.ok(max <= 4, `${l.width}: ${max}`);
      }
    }
  }
});
