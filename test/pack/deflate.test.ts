// The packer's own compressor (src/pack/deflate.ts): Node's zlib inflates everything it writes back exactly, at every
// level and memory level, on random, structured, text and PNG data and at the size limits of the format (nothing, one
// byte, the largest stored block, a match of the longest length at the largest distance, more than one window); its
// blocks take the cheapest form; its codes keep to the format's 15-bit limit where the counts of a block need a deeper
// code, for literals and lengths and for distances (inputs from test/pack/deep-codes.ts); and a pack made with it is
// within 3 % of one made with Node's zlib.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { buildPack, type PackInput } from '../../src/pack/build.ts';
import { deflateRaw } from '../../src/pack/deflate.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { inflateRaw } from '../../src/pack/inflate.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { foliageGlb, leafSheet } from '../../bench/gen/compressed-pack.ts';
import { buildGlassAssets } from '../../bench/gen/glass-glb.ts';
import { roomGlb } from '../../bench/gen/rooms-check.ts';
import { deepDistanceCodes, deepLengthCodes, huffmanDepth, readDeflateBlocks, type DeflateBlock } from './deep-codes.ts';
import { mulberry32 } from './fixtures.ts';

const ours = { deflateRaw, inflate: nodeCodecs.inflate };

let made: [string, Uint8Array][] | null = null;

function datasets(): [string, Uint8Array][] {
  return made ??= make();
}

function make(): [string, Uint8Array][] {
  const rand = mulberry32(3);
  const random = new Uint8Array(60_000).map(() => Math.floor(rand() * 256));
  const floats = new Float32Array(20_000);
  for (let i = 0; i < floats.length; i += 4) { const a = (i / 4) * 0.02; floats.set([Math.cos(a), Math.sin(a), Math.round(a) * 0.25, 1], i); }
  const text = new TextEncoder().encode('a pack made in a browser has its sections compressed and its impostor atlases encoded. '.repeat(400));
  const png = new Uint8Array(encodePng({ width: 256, height: 256, rgba: leafSheet(256) }));
  return [['random', random], ['floats', new Uint8Array(floats.buffer)], ['text', text], ['PNG file', png], ['zeros', new Uint8Array(40_000)]];
}

/** Both Node's inflate and the packer's give `data` back from `raw`. */
function roundTrips(raw: Uint8Array, data: Uint8Array, what: string): void {
  assert.deepEqual(new Uint8Array(zlib.inflateRawSync(raw)), data, `${what}: Node's inflate`);
  assert.deepEqual(inflateRaw(raw, data.length), data, `${what}: the packer's inflate`);
}

test('Node inflates what it writes back exactly, at every level and memory level', () => {
  for (const [name, data] of datasets()) {
    for (let level = 0; level <= 9; level++) {
      // The packer's two settings (6/8 for atlases, 9/9 for sections) at the smallest memory level too.
      for (const memLevel of level === 6 || level === 9 ? [1, 8, 9] : [8]) roundTrips(deflateRaw(data, { level, memLevel }), data, `${name}, ${level}/${memLevel}`);
    }
  }
});

test('the size limits of the format: nothing, one byte, stored blocks, the longest match at the largest distance, more than one window', () => {
  for (const level of [0, 1, 6, 9]) {
    for (const data of [new Uint8Array(0), new Uint8Array([200]), new Uint8Array([7, 7]), new Uint8Array([1, 2, 3])]) {
      roundTrips(deflateRaw(data, { level, memLevel: 8 }), data, `${data.length} bytes at level ${level}`);
    }
  }
  // An empty final block of fixed codes, and an empty stored block.
  assert.deepEqual(deflateRaw(new Uint8Array(0), { level: 9, memLevel: 9 }), Uint8Array.of(3, 0));
  assert.deepEqual(deflateRaw(new Uint8Array(0), { level: 0, memLevel: 9 }), Uint8Array.of(1, 0, 0, 0xff, 0xff));

  // Incompressible data around the largest stored block: stored, five bytes of header per block. Level 0 fills each
  // block; a compressing level writes one block per symbol buffer (2^(memLevel + 6) symbols) at most.
  const rand = mulberry32(17);
  for (const n of [65_535, 65_536, 200_000]) {
    const data = new Uint8Array(n).map(() => Math.floor(rand() * 256));
    for (const [level, block] of [[0, 65_535], [9, 32_768]]) {
      const raw = deflateRaw(data, { level, memLevel: 9 });
      roundTrips(raw, data, `${n} random bytes at level ${level}`);
      assert.equal((raw[0] >> 1) & 3, 0, 'stored');
      assert.ok(raw.length <= n + 5 * Math.ceil(n / block), `${raw.length} bytes for ${n} at level ${level}`);
    }
  }

  // 258 bytes, 32,510 others, the same 258 again: only a match at distance 32,768 of length 258 shortens it.
  const block = new Uint8Array(258).map(() => Math.floor(rand() * 256));
  const filler = new Uint8Array(32_768 - 258).map(() => Math.floor(rand() * 256));
  const far = new Uint8Array([...block, ...filler, ...block]);
  const unlike = new Uint8Array([...block, ...filler, ...block.map((b) => b ^ 0x55)]);
  const [withMatch, without] = [far, unlike].map((d) => deflateRaw(d, { level: 9, memLevel: 9 }));
  roundTrips(withMatch, far, 'distance 32,768');
  // The match replaces 258 literals; what is left of the saving after the block's codes is above 200 bytes.
  assert.ok(without.length - withMatch.length > 200, `the match saves ${without.length - withMatch.length} bytes`);
  // One byte further and the window no longer reaches it.
  const beyond = new Uint8Array([...block, 0, ...filler, ...block]);
  assert.ok(deflateRaw(beyond, { level: 9, memLevel: 9 }).length - withMatch.length > 200, 'distance 32,769 is out of reach');

  // Three windows of text that repeats every 40,000 bytes, beyond the window, and every 37 within it.
  const long = new Uint8Array(120_000).map((_, i) => ((i % 40_000) * 31 + (i % 37)) & 255);
  roundTrips(deflateRaw(long, { level: 9, memLevel: 9 }), long, 'longer than one window');
});

test('each block takes the cheapest form: stored for noise, fixed codes for a few bytes, its own codes for structure', () => {
  const blockType = (raw: Uint8Array): number => (raw[0] >> 1) & 3;
  const [, random] = datasets()[0], [, floats] = datasets()[1];
  assert.equal(blockType(deflateRaw(random, { level: 9, memLevel: 9 })), 0);
  assert.equal(blockType(deflateRaw(new TextEncoder().encode('zorza zorza'), { level: 9, memLevel: 9 })), 1);
  assert.equal(blockType(deflateRaw(floats, { level: 9, memLevel: 9 })), 2);
  // Noise then structure: blocks of each form, within a few blocks' headers of the two halves compressed on their own,
  // and no larger than Node's zlib makes it.
  const mixed = new Uint8Array([...random.subarray(0, 40_000), ...floats.subarray(0, 40_000)]);
  const both = deflateRaw(mixed, { level: 9, memLevel: 9 });
  roundTrips(both, mixed, 'noise then structure');
  const halves = deflateRaw(random.subarray(0, 40_000), { level: 9, memLevel: 9 }).length + deflateRaw(floats.subarray(0, 40_000), { level: 9, memLevel: 9 }).length;
  assert.ok(both.length < halves + 200, `${both.length} bytes, the halves ${halves}`);
  assert.ok(both.length <= zlib.deflateRawSync(mixed, { level: 9, memLevel: 9 }).length);
});

/**
 * Compresses `data` at the packer's section settings and checks the 15-bit limit on one code of the blocks: Node and
 * the packer inflate the output exactly, no block declares a longer code, and at least one block codes counts whose
 * optimal code without a limit is deeper than 15 bits and declares a 15-bit code for them.
 */
function holdsLimit(data: Uint8Array, code: (b: DeflateBlock) => { lengths: number[]; counts: number[] }, what: string): void {
  const raw = deflateRaw(data, { level: 9, memLevel: 9 });
  roundTrips(raw, data, what);
  const blocks = readDeflateBlocks(raw);
  for (const b of blocks) assert.ok(Math.max(...code(b).lengths) <= 15, `${what}: a block declares a code longer than 15 bits`);
  const deep = blocks.filter((b) => huffmanDepth(code(b).counts) > 15);
  assert.ok(deep.length > 0, `${what}: no block needs a code deeper than 15 bits (depths ${blocks.map((b) => huffmanDepth(code(b).counts)).join(', ')})`);
  for (const b of deep) assert.equal(Math.max(...code(b).lengths), 15, `${what}: a block that needs ${huffmanDepth(code(b).counts)} bits`);
}

test('a block whose literal/length counts need a code deeper than 15 bits gets one of 15, which Node reads', () => {
  holdsLimit(deepLengthCodes(), (b) => ({ lengths: b.literalLengths, counts: b.literals }), 'length codes');
});

test('a block whose distance counts need a code deeper than 15 bits gets one of 15, which Node reads', () => {
  holdsLimit(deepDistanceCodes(), (b) => ({ lengths: b.distanceLengths, counts: b.distances }), 'distance codes');
});

test('the same bytes and settings give the same output; settings outside zlib\'s ranges are refused', () => {
  const [, text] = datasets()[2];
  assert.deepEqual(deflateRaw(text, { level: 6, memLevel: 8 }), deflateRaw(text.slice(), { level: 6, memLevel: 8 }));
  for (const settings of [{ level: 10, memLevel: 8 }, { level: -1, memLevel: 8 }, { level: 6, memLevel: 0 }, { level: 6, memLevel: 10 }, { level: 1.5, memLevel: 8 }]) {
    assert.throws(() => deflateRaw(text, settings), (e: unknown) => e instanceof GlbError && /^deflate: (level|memLevel) /.test(e.message), JSON.stringify(settings));
  }
});

test('packs made with it are within 3 % of packs made with Node\'s zlib, and read the same', () => {
  const glass = buildGlassAssets(1, true, encodePng);
  const cases: [string, PackInput[]][] = [
    ['foliage', [{ file: 'foliage.glb', bytes: foliageGlb() }]],
    ['rooms', [0, 1, 2].map((k) => ({ file: `room${k}.glb`, bytes: roomGlb(k) }))],
    ['glass', [{ file: 'room.glb', bytes: glass.room }, { file: 'objects.glb', bytes: glass.objects }]],
  ];
  for (const [name, inputs] of cases) {
    const node = buildPack(inputs, { codecs: nodeCodecs }), own = buildPack(inputs, { codecs: ours });
    const deflated = (r: typeof node): number => r.stats.sections.reduce((n, s) => n + (s.codec === 'deflate-raw' ? s.length : 0), 0);
    assert.ok(deflated(own) <= deflated(node) * 1.03, `${name}: ${deflated(own)} bytes against ${deflated(node)}`);
    assert.ok(own.bytes.length <= node.bytes.length * 1.03, `${name}: pack ${own.bytes.length} bytes against ${node.bytes.length}`);
    assert.deepEqual(own.stats.sections.map((s) => s.rawLength), node.stats.sections.map((s) => s.rawLength), name);
    for (const s of own.toc.sections) {
      if (s.codec !== 'deflate-raw') continue;
      const stored = own.bytes.subarray(s.offset, s.offset + s.length);
      assert.equal(zlib.inflateRawSync(stored).length, s.rawLength, `${name}: ${s.name}`);
    }
  }
});
