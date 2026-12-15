// buildPack in three parts (src/pack/build.ts): preparePack up to the texture encode jobs, the encoding, and finishPack
// from the blocks. The packs below are pinned to the bytes buildPack gave before it was split, so the split moves no
// byte; the parts run by hand give the same pack; an encode runner still sees one call a texture, with its jobs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildPack, encodeTexture, finishPack, preparePack, textureJobs, type BuildOptions } from '../../src/pack/build.ts';
import { encodeInThread, type EncodeJob } from '../../src/pack/texture-variants.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { textureGlb } from './texture-glb.ts';

const GLB = textureGlb();
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

// Digests, sizes and warnings recorded from buildPack at 6577142c, before the split.
const PINNED: [string, BuildOptions, string, number, string[]][] = [
  ['bc, astc 6×6, etc2, node codecs', { compress: ['bc', 'astc', 'etc2'], astcBlock: [6, 6], codecs: nodeCodecs },
    '1e0d5aadc6611687ce8a390b0dd58b2fae46a1ee6cc010a5a91e0604767ee109', 54602,
    ["image 'data': 64 × 100 is not a whole number of 6 × 6 blocks; its ASTC variants use 4 × 4 blocks"]],
  ['bc', { compress: ['bc'] }, 'fcf44f96b9ea1de1d185fa8b2142e49952cf2556c8ad00d6424b841d25ce42fb', 32830, []],
  ['etc2', { compress: ['etc2'] }, 'e0bdf2e2005613fd4c9a8e3a460961aa3871f372f82b9926ea67aa1fd7d31bfd', 33394, []],
  ['astc 4×4', { compress: ['astc'] }, '364b656825aa12d1e32bcc8a73e52d3a624d06b3f3580e8b3f2a68b0f9aeee24', 33572, []],
  ['astc 8×8', { compress: ['astc'], astcBlock: [8, 8] }, '915b162ca1dd4f2195a285cae4417f3e632f1e2421b25d870b5ea0a5fe22335a', 29188,
    ["image 'data': 64 × 100 is not a whole number of 8 × 8 blocks; its ASTC variants use 4 × 4 blocks"]],
];

test('buildPack gives the bytes and warnings it gave before it was split around encoding', () => {
  for (const [name, options, digest, size, warnings] of PINNED) {
    const r = buildPack([{ file: 'm.glb', bytes: GLB }], options);
    assert.equal(r.bytes.length, size, name);
    assert.equal(sha(r.bytes), digest, name);
    assert.deepEqual(r.warnings, warnings, name);
  }
});

test('the three parts run by hand give buildPack\'s pack, warnings and stats', () => {
  for (const [name, options] of PINNED) {
    const inputs = [{ file: 'm.glb', bytes: GLB }];
    const whole = buildPack(inputs, options);
    const prepared = preparePack(inputs, options);
    assert.equal(prepared.textures.length, 3, name);
    const parts = finishPack(prepared, prepared.textures.map((_, k) => {
      const { jobs, layout } = textureJobs(prepared, k);
      // Every job is a level of a variant the layout lists, in its order.
      assert.equal(jobs.length, layout.variants.reduce((n, v) => n + v.levels, 0), name);
      return { layout, blocks: encodeTexture(prepared, k, jobs, encodeInThread) };
    }));
    assert.equal(sha(parts.bytes), sha(whole.bytes), name);
    assert.deepEqual(parts.warnings, whole.warnings, name);
    assert.deepEqual(parts.toc, whole.toc, name);
    assert.deepEqual(parts.stats, whole.stats, name);
  }
});

test('an encode runner sees one call a texture, each with that texture\'s whole mip chains', () => {
  const calls: EncodeJob[][] = [];
  const r = buildPack([{ file: 'm.glb', bytes: GLB }], { ...PINNED[0][1], encode: (jobs) => { calls.push([...jobs]); return encodeInThread(jobs); } });
  assert.equal(sha(r.bytes), PINNED[0][2]);
  assert.deepEqual(calls.map((jobs) => jobs.length), [21, 21, 21]);
  assert.deepEqual(calls.map((jobs) => `${jobs[0].width}×${jobs[0].height}`), ['96×72', '72×72', '64×100']);
});
