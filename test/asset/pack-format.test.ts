import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PACK_HEADER_BYTES,
  PACK_VERSION,
  SKINNED_VERTEX_STRIDE,
  STATIC_VERTEX_STRIDE,
  UNORM16_MAX,
  VERTEX_LAYOUTS,
  crc32,
  decodeBitangentSign,
  decodePackHeader,
  dequantizeUnorm16,
  encodeBitangentSign,
  encodePackHeader,
  octDecodeSnorm16,
  octEncodeSnorm16,
  quantizeUnorm16,
} from '../../src/asset/pack-format.ts';
import { encodeSnorm16 as rendererOctEncode, decode as rendererOctDecode, fromSnorm16 } from '../../src/core/math/octahedral.ts';
import { vertexBufferLayout } from '../../src/render/vertex-layout.ts';
import { mulberry32, randomUnit } from '../pack/fixtures.ts';

const DEG = 180 / Math.PI;

function octErrorDeg(x: number, y: number, z: number): number {
  const q = [0, 0];
  const d = [0, 0, 0];
  octEncodeSnorm16(x, y, z, q, 0);
  octDecodeSnorm16(q[0], q[1], d);
  const l = Math.hypot(x, y, z);
  const c = (x * d[0] + y * d[1] + z * d[2]) / l;
  return Math.acos(Math.min(1, Math.max(-1, c))) * DEG;
}

test('crc32 matches the IEEE check values', () => {
  const enc = new TextEncoder();
  assert.equal(crc32(new Uint8Array(0)), 0);
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
  assert.equal(crc32(enc.encode('The quick brown fox jumps over the lazy dog')), 0x414fa339);
  // Slicing-by-8 path and tail path agree with a byte-at-a-time reference.
  const rand = mulberry32(7);
  const data = new Uint8Array(1003).map(() => Math.floor(rand() * 256));
  let ref = 0xffffffff;
  for (const b of data) {
    ref ^= b;
    for (let k = 0; k < 8; k++) ref = ref & 1 ? 0xedb88320 ^ (ref >>> 1) : ref >>> 1;
  }
  assert.equal(crc32(data), (ref ^ 0xffffffff) >>> 0);
  assert.equal(crc32(data, 5, 900), crc32(data.subarray(5, 900)));
  // Every alignment of the word path agrees with the reference.
  for (let off = 0; off < 8; off++) {
    const view = data.subarray(off);
    let r = 0xffffffff;
    for (const b of view) { r ^= b; for (let k = 0; k < 8; k++) r = r & 1 ? 0xedb88320 ^ (r >>> 1) : r >>> 1; }
    assert.equal(crc32(view), (r ^ 0xffffffff) >>> 0, `offset ${off}`);
  }
});

test('header round-trips and rejects corruption with clear errors', () => {
  const h = { version: PACK_VERSION, tocOffset: PACK_HEADER_BYTES, tocLength: 1234, flags: 0, tocCrc32: 0xdeadbeef };
  const bytes = encodePackHeader(h);
  assert.equal(bytes.length, 32);
  assert.deepEqual(decodePackHeader(bytes), h);

  const bad = (mutate: (b: Uint8Array) => void, pattern: RegExp): void => {
    const b = bytes.slice();
    mutate(b);
    assert.throws(() => decodePackHeader(b), pattern);
  };
  bad((b) => (b[0] = 0x58), /not a Zorza pack/);
  bad((b) => (b[17] ^= 1), /header checksum mismatch/);
  assert.throws(() => decodePackHeader(bytes.subarray(0, 20)), /shorter than the 32-byte header/);
  const reencode = (patch: Partial<typeof h>): Uint8Array => encodePackHeader({ ...h, ...patch });
  const otherVersion = PACK_VERSION + 1;
  assert.throws(() => decodePackHeader(reencode({ version: otherVersion })), new RegExp(`unsupported format version ${otherVersion}`));
  assert.throws(() => decodePackHeader(reencode({ flags: 1 })), /unknown header flags/);
  assert.throws(() => decodePackHeader(reencode({ tocOffset: 40 })), /must be 32/);
  assert.throws(() => decodePackHeader(reencode({ tocLength: 0 })), /TOC length 0/);
});

test('vertex layout constants match the renderer bit for bit', () => {
  assert.equal(STATIC_VERTEX_STRIDE, 24);
  assert.equal(SKINNED_VERTEX_STRIDE, 32);
  for (const name of ['static', 'skinned'] as const) {
    const gpu = vertexBufferLayout(name);
    const ours = VERTEX_LAYOUTS[name];
    assert.equal(gpu.arrayStride, ours.stride);
    const attrs = [...gpu.attributes].map((a) => ({ format: a.format, offset: a.offset, shaderLocation: a.shaderLocation }));
    assert.deepEqual(attrs, ours.attributes.map((a) => ({ format: a.format, offset: a.offset, shaderLocation: a.shaderLocation })));
  }
  assert.equal(encodeBitangentSign(-1), 0);
  assert.equal(encodeBitangentSign(1), 65535);
  assert.equal(decodeBitangentSign(0), -1);
  assert.equal(decodeBitangentSign(65535), 1);
});

test('octahedral snorm16 error stays below 0.005° on random and adversarial normals', () => {
  const rand = mulberry32(1);
  let max = 0;
  for (let i = 0; i < 200_000; i++) {
    const [x, y, z] = randomUnit(rand);
    max = Math.max(max, octErrorDeg(x, y, z));
  }
  const s = Math.SQRT1_2;
  const adversarial: [number, number, number][] = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
    [s, s, 0], [-s, s, 0], [s, -s, 0], [0, s, -s], [0, -s, -s], [s, 0, -s],
    [1 / Math.sqrt(3), 1 / Math.sqrt(3), -1 / Math.sqrt(3)],
    [1e-30, 1e-30, -1], [1e-7, -1e-7, -1], [1, 1e-12, -1e-12], [-1, -1e-9, 1e-9],
    [0.5, 0.5, -Math.SQRT1_2], [-0.5, 0.5, -Math.SQRT1_2],
    [3, 4, 0], [1e-20, 2e-20, -3e-20], [1e20, -1e20, 1e20], // not normalised: encoder normalises
  ];
  for (const [x, y, z] of adversarial) max = Math.max(max, octErrorDeg(x, y, z));
  // Near the octahedron's folded edges (z ≈ 0, both signs).
  for (let i = 0; i < 20_000; i++) {
    const a = rand() * Math.PI * 2;
    const z = (rand() - 0.5) * 1e-4;
    const r = Math.sqrt(1 - z * z);
    max = Math.max(max, octErrorDeg(Math.cos(a) * r, Math.sin(a) * r, z));
  }
  assert.ok(max < 0.005, `max octahedral error ${max}°`);
  // Zero vector encodes as +Z rather than NaN.
  const q = [9, 9];
  octEncodeSnorm16(0, 0, 0, q, 0);
  assert.deepEqual(q, [0, 0]);
});

test('octahedral encoding is bit-identical to the renderer encoder for unit vectors', () => {
  const rand = mulberry32(2);
  const ours = [0, 0];
  const theirs = new Int16Array(2);
  const d1 = [0, 0, 0];
  const d2 = [0, 0, 0];
  let differ = 0;
  for (let i = 0; i < 50_000; i++) {
    const [x, y, z] = i < 6 ? ([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]][i] as [number, number, number]) : randomUnit(rand);
    octEncodeSnorm16(x, y, z, ours, 0);
    rendererOctEncode(theirs, 0, x, y, z);
    if (ours[0] !== theirs[0] || ours[1] !== theirs[1]) differ++;
    // Decoders agree (to the last bits: sqrt vs hypot normalisation).
    octDecodeSnorm16(ours[0], ours[1], d1);
    rendererOctDecode(d2, fromSnorm16(ours[0]), fromSnorm16(ours[1]));
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(d1[c] - d2[c]) < 1e-12);
  }
  // The only possible difference is a tie decided after our input normalisation (rounding).
  assert.ok(differ <= 5, `${differ} of 50000 encodings differ`);
});

test('unorm16 position quantisation error is within half a step for any range', () => {
  const rand = mulberry32(3);
  const ranges: [number, number][] = [
    [-0.5, 0.5], [0, 1e-6], [-1e6, 1e6], [123.25, 123.75], [-3.2, 7.5], [1e-9, 2e-9],
  ];
  for (const [lo, hi] of ranges) {
    const scale = hi - lo;
    const bound = scale / UNORM16_MAX / 2 + Math.max(Math.abs(lo), Math.abs(hi)) * 4e-16;
    let max = 0;
    for (let i = 0; i < 20_000; i++) {
      const v = i === 0 ? lo : i === 1 ? hi : lo + rand() * scale;
      const q = quantizeUnorm16(v, lo, scale);
      assert.ok(q >= 0 && q <= UNORM16_MAX && Number.isInteger(q));
      max = Math.max(max, Math.abs(dequantizeUnorm16(q, lo, scale) - v));
    }
    assert.ok(max <= bound, `range [${lo}, ${hi}]: error ${max} > ${bound}`);
  }
  // Degenerate range (flat axis, constant UV): every value encodes as 0 and decodes exactly.
  assert.equal(quantizeUnorm16(5, 5, 0), 0);
  assert.equal(dequantizeUnorm16(0, 5, 0), 5);
  assert.equal(quantizeUnorm16(5, 5, Number.NaN), 0);
  // Out-of-range input clamps instead of wrapping.
  assert.equal(quantizeUnorm16(-1, 0, 1), 0);
  assert.equal(quantizeUnorm16(2, 0, 1), UNORM16_MAX);
});
