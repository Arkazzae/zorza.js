// src/pack/png-write.ts: the impostor atlases' PNG files, the previous encoder's bytes with Node's zlib as the codec.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { mulberry32 } from './fixtures.ts';

test('with Node\'s zlib it writes what tools/bench/png.ts writes, and the file decodes to its texels', () => {
  const rand = mulberry32(11);
  for (const [w, h] of [[1, 1], [4, 4], [33, 7], [64, 64], [256, 128]]) {
    for (const kind of ['noise', 'smooth', 'flat']) {
      const rgba = new Uint8Array(w * h * 4).map((_, i) => (kind === 'noise' ? Math.floor(rand() * 256) : kind === 'smooth' ? (i * 3 + (i >> 9)) & 255 : 9));
      const png = encodeRgbaPng(w, h, rgba, nodeCodecs.deflateRaw);
      assert.deepEqual(png, new Uint8Array(encodePng({ width: w, height: h, rgba })), `${w} × ${h} ${kind}`);
      const back = decodePngPixels(png, nodeCodecs.inflate);
      assert.deepEqual([back.width, back.height], [w, h]);
      assert.deepEqual(back.rgba, rgba);
    }
  }
  assert.throws(() => encodeRgbaPng(2, 2, new Uint8Array(15), nodeCodecs.deflateRaw), /png: 15 bytes for 2x2/);
});
