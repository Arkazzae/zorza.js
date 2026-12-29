// buildPack in three parts (src/pack/build.ts): preparePack up to the texture encode jobs, the encoding, and finishPack
// from the blocks. The packs below are pinned to the bytes buildPack gave before it was split, so the split moves no
// byte; the parts run by hand give the same pack; an encode runner still sees one call a texture, with its jobs.
//
// Pinned: size, SHA-256 and warnings of five packs of texture-glb.ts's GLB, built with the packer's own codecs:
// recorded from buildPack at 6577142c (before the split) and the same under Homebrew's Node 26.13.0 (zlib 1.2.12,
// arm64) and the official Node 26.13.1 builds (Chromium's zlib, darwin-arm64 and darwin-x64). Not pinned: a pack
// compressed with Node's zlib (tools/pack/node-codecs.ts), whose bytes depend on the zlib build: the same three-format
// pack is 99,330 bytes under zlib 1.2.12 and 99,738 under Chromium's. The parts and the encode runner check it
// against buildPack in the same process.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildPack, encodeTexture, finishPack, preparePack, textureJobs, type BuildOptions } from '../../src/pack/build.ts';
import { encodeInThread, type EncodeJob } from '../../src/pack/texture-variants.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { textureGlb } from './texture-glb.ts';

const GLB = textureGlb();
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const ASTC_6 = "image 'data': 64 × 100 is not a whole number of 6 × 6 blocks; its ASTC variants use 4 × 4 blocks";
const ASTC_8 = "image 'data': 64 × 100 is not a whole number of 8 × 8 blocks; its ASTC variants use 4 × 4 blocks";

// Digests, sizes and warnings recorded from buildPack at 6577142c, before the split and before 0.9.0 stored large tables
// of contents compressed, so without that.
const PINNED: [string, BuildOptions, string, number, string[]][] = [
  ['bc, astc 6×6, etc2', { compressToc: false, compress: ['bc', 'astc', 'etc2'], astcBlock: [6, 6] },
    'f0e9242b09a235f69153903a545064cd58c7d5aa9ef3311a8b4d2a23f4302d17', 99298, [ASTC_6]],
  ['bc', { compressToc: false, compress: ['bc'] }, 'c87a2e3de2d24c94464437547c8114f1f669e198316c479fb896f44382d5afe4', 77566, []],
  ['etc2', { compressToc: false, compress: ['etc2'] }, 'b5ef438381be3a4e7e1a47fa871819cf4d4acaad131a8d8246d1dc4391b2b0af', 78130, []],
  ['astc 4×4', { compressToc: false, compress: ['astc'] }, '19d8466862c095d48206f3b89e69ae7ac137f93e82791a621158829a633443a7', 78308, []],
  ['astc 8×8', { compressToc: false, compress: ['astc'], astcBlock: [8, 8] }, 'dd99af3eb5535d28b5e8f8938fa832b8ffa5fc0c97e49806204384b6dc7bbc43', 73916, [ASTC_8]],
];

/** The three formats with Node's zlib as the codecs: checked against buildPack in the same process only. */
const NODE_CODECS: [string, BuildOptions] = ['bc, astc 6×6, etc2, node codecs', { ...PINNED[0][1], codecs: nodeCodecs }];

test('buildPack gives the bytes and warnings it gave before it was split around encoding', () => {
  const differ: string[] = [];
  for (const [name, options, digest, size, warnings] of PINNED) {
    const r = buildPack([{ file: 'm.glb', bytes: GLB }], options);
    const got = { size: r.bytes.length, digest: sha(r.bytes), warnings: r.warnings };
    try {
      assert.deepEqual(got, { size, digest, warnings });
    } catch {
      differ.push(`${name}: ${got.size} bytes, ${got.digest}, warnings ${JSON.stringify(got.warnings)}`);
    }
  }
  assert.deepEqual(differ, []);
});

test('the three parts run by hand give buildPack\'s pack, warnings and stats', () => {
  for (const [name, options] of [...PINNED, NODE_CODECS]) {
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
  for (const [name, options] of [PINNED[0], NODE_CODECS]) {
    const calls: EncodeJob[][] = [];
    const r = buildPack([{ file: 'm.glb', bytes: GLB }], { ...options, encode: (jobs) => { calls.push([...jobs]); return encodeInThread(jobs); } });
    assert.equal(sha(r.bytes), sha(buildPack([{ file: 'm.glb', bytes: GLB }], options).bytes), name);
    assert.deepEqual(calls.map((jobs) => jobs.length), [21, 21, 21], name);
    assert.deepEqual(calls.map((jobs) => `${jobs[0].width}×${jobs[0].height}`), ['96×72', '72×72', '64×100'], name);
  }
});
