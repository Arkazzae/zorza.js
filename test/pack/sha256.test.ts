// src/pack/sha256.ts against FIPS 180-4's examples and Node's SHA-256, and the image hash a pack keeps.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildPack } from '../../src/pack/build.ts';
import { sha256Hex } from '../../src/pack/sha256.ts';
import { roomGlb } from '../../bench/gen/rooms-check.ts';
import { mulberry32 } from './fixtures.ts';

const node = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

test('the digests of the FIPS 180-4 examples', () => {
  const text = (s: string): Uint8Array => new TextEncoder().encode(s);
  assert.equal(sha256Hex(text('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(text('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  assert.equal(sha256Hex(new Uint8Array(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('equals Node\'s SHA-256 for every length around the block and padding boundaries, and on a few MiB', () => {
  const rand = mulberry32(3);
  const bytes = (n: number): Uint8Array => new Uint8Array(n).map(() => Math.floor(rand() * 256));
  for (let n = 0; n <= 200; n++) {
    const b = bytes(n);
    assert.equal(sha256Hex(b), node(b), `${n} bytes`);
  }
  for (const n of [1 << 20, 3 * (1 << 20) + 57]) {
    const b = bytes(n);
    assert.equal(sha256Hex(b), node(b), `${n} bytes`);
  }
  // A view into a larger buffer hashes its own bytes only.
  const whole = bytes(300);
  assert.equal(sha256Hex(whole.subarray(17, 250)), node(whole.subarray(17, 250)));
});

test('a pack keeps the first 16 hex digits of each image\'s SHA-256, made without Node', async () => {
  const r = buildPack([{ file: 'room.glb', bytes: roomGlb(0) }]);
  assert.ok(r.toc.textures.length > 0);
  for (const t of r.toc.textures) {
    const s = r.toc.sections[t.section];
    assert.equal(t.hash, node(r.bytes.subarray(s.offset, s.offset + s.length)).slice(0, 16), t.name);
  }
});
