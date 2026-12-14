// ASTC block classes (src/pack/astc-decode.ts astcBlockClass): every test vector is classed as the kind it names, and
// our encoder writes valid LDR blocks only, in every footprint, both colour spaces and both channel sets.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leafSheet, normalMap } from '../../bench/gen/compressed-pack.ts';
import { encodeAstc } from '../../src/pack/astc.ts';
import { astcBlockClass } from '../../src/pack/astc-decode.ts';
import { ASTC_VECTORS } from './astc-vectors.ts';

const FOOTPRINTS: [number, number][] = [[4, 4], [5, 4], [5, 5], [6, 5], [6, 6], [8, 5], [8, 6], [8, 8], [10, 5], [10, 6], [10, 8], [10, 10], [12, 10], [12, 12]];

test('every ASTC vector is classed as the kind it names: valid LDR, HDR or illegal', () => {
  assert.deepEqual(ASTC_VECTORS.map((v) => `${v.name}: ${astcBlockClass(v.block, 0, v.footprint[0], v.footprint[1])}`), ASTC_VECTORS.map((v) => `${v.name}: ${v.kind}`));
  assert.deepEqual(['ldr', 'hdr', 'illegal'].map((k) => ASTC_VECTORS.filter((v) => v.kind === k).length), [55, 3, 10]);
});

test('our encoder writes LDR blocks only', () => {
  const size = 24;
  let noise = 7;
  const random = (): number => { noise ^= noise << 13; noise >>>= 0; noise ^= noise >>> 17; noise ^= noise << 5; noise >>>= 0; return noise & 255; };
  const images = [leafSheet(size), normalMap(size), Uint8Array.from({ length: size * size * 4 }, random)];
  for (const [bw, bh] of FOOTPRINTS) {
    for (const [i, rgba] of images.entries()) {
      for (const options of [{ srgb: true }, { srgb: false }, { srgb: false, channels: 'rg' as const }]) {
        const blocks = encodeAstc(rgba, size, size, { block: [bw, bh], ...options });
        for (let o = 0; o < blocks.length; o += 16) {
          const kind = astcBlockClass(blocks, o, bw, bh);
          if (kind !== 'ldr') assert.fail(`${bw}x${bh}, image ${i}, ${JSON.stringify(options)}: block ${o / 16} is ${kind}`);
        }
      }
    }
  }
});
