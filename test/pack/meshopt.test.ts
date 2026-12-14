import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GlbError } from '../../src/pack/glb.ts';
import { MAX_DECODED_BYTES, decodeMeshopt } from '../../src/pack/meshopt.ts';
import type { MeshoptExtension, MeshoptView } from '../../src/pack/meshopt.ts';
import { mulberry32, randomUnit } from './fixtures.ts';
import {
  blockElements, colorInput, encodeAttributes, encodeIndices, encodeTriangles, exponentialInput, octahedralInput, quaternionInput,
} from './meshopt-encode.ts';
import { VECTORS } from './meshopt-vectors.ts';

const EXT: MeshoptExtension = 'EXT_meshopt_compression';
const KHR: MeshoptExtension = 'KHR_meshopt_compression';
const unhex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const fail = (message: string): never => {
  throw new GlbError(message);
};

function decode(extension: MeshoptExtension, data: Uint8Array, count: number, stride: number, mode: string, filter = 'NONE', more: Partial<MeshoptView> = {}): Uint8Array {
  return decodeMeshopt({ extension, data, count, byteStride: stride, mode, filter, viewByteLength: count * stride, viewByteStride: undefined, ...more }, fail);
}

/** Signed or unsigned 8- or 16-bit components of a filter's output. */
function components(bytes: Uint8Array, wide: boolean, signed: boolean): number[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.length / (wide ? 2 : 1) }, (_, i) =>
    wide ? (signed ? dv.getInt16(i * 2, true) : dv.getUint16(i * 2, true)) : (signed ? dv.getInt8(i) : dv.getUint8(i)));
}

test('the worked example of both texts decodes to its sixteen deltas, in version 0 and version 1', () => {
  const example = [0x17, 0x5f, 0xf0, 0xbc, 0x77, 0xa9, 0x21, 0x00, 0x34, 0xb5];
  const deltas = [-1, -4, -3, 26, -91, 0, -6, 6, -4, -4, 5, -5, 1, -1, 0, 0];
  const want = new Uint8Array(64);
  let v = 0;
  deltas.forEach((d, i) => (want[i * 4] = v = (v + d) & 255));
  // Version 0: byte 0 has one group in 4-bit mode (header 2), bytes 1 to 3 one all-zero group; 28 zeros, then a zero baseline.
  const v0 = Uint8Array.from([0xa0, 0x02, ...example, 0, 0, 0, ...new Array(32).fill(0)]);
  assert.deepEqual(decode(EXT, v0, 16, 4, 'ATTRIBUTES'), want);
  // Version 1: control byte 0xa8 (byte 0 in control mode 0, bytes 1 to 3 all zero), header 3 = 4-bit; the tail block
  // (baseline and one channel mode) padded to 24 bytes.
  const v1 = Uint8Array.from([0xa1, 0xa8, 0x03, ...example, ...new Array(24).fill(0)]);
  assert.deepEqual(decode(KHR, v1, 16, 4, 'ATTRIBUTES'), want);
});

// Values that differ by one from the 1.3.0 reference, which the texts allow for these filters ("one unit in the last
// place"). Ours evaluate the pseudocode exactly; every other vector, EXPONENTIAL included, must match byte for byte.
const OFF_BY_ONE: Record<string, number> = { 'rotation track quat12': 1 };

test('reference streams from meshoptimizer 1.3.0 decode as its decoder does', () => {
  let streams = 0;
  for (const v of VECTORS) {
    const want = unhex(v.decoded);
    for (const s of v.streams) {
      const data = unhex(s.data);
      const label = `${v.name} v${s.version}`;
      const extensions: MeshoptExtension[] = s.version === 0 && v.filter !== 'COLOR' ? [EXT, KHR] : [KHR];
      for (const ext of extensions) {
        if (v.unfiltered) assert.deepEqual(decode(ext, data, v.count, v.stride, v.mode), unhex(v.unfiltered), `${label} ${ext}: attribute codec`);
        const got = decode(ext, data, v.count, v.stride, v.mode, v.filter);
        if (v.filter === 'NONE' || v.filter === 'EXPONENTIAL') {
          assert.deepEqual(got, want, `${label} ${ext}`);
          continue;
        }
        const wide = v.stride === 8, signed = v.filter !== 'COLOR';
        const a = components(got, wide, signed), b = components(want, wide, signed);
        const off = a.filter((x, i) => x !== b[i]);
        assert.ok(a.every((x, i) => Math.abs(x - b[i]) <= 1), `${label} ${ext}: within one unit`);
        assert.equal(off.length, OFF_BY_ONE[v.name] ?? 0, `${label} ${ext}: values off by one`);
      }
      streams++;
      if (s.version === 1) {
        assert.throws(() => decode(EXT, data, v.count, v.stride, v.mode, v.filter === 'COLOR' ? 'NONE' : v.filter),
          (e: Error) => e instanceof GlbError && /version 1 \(header byte 0xa1\), which only KHR_meshopt_compression defines/.test(e.message));
      }
      if (v.filter === 'COLOR') {
        assert.throws(() => decode(EXT, data, v.count, v.stride, v.mode, 'COLOR'), /filter 'COLOR' is not one that EXT_meshopt_compression defines/);
      }
    }
  }
  assert.equal(streams, 37);
});

test('the reference streams exercise the details the texts leave open', () => {
  const stream = (name: string, version: number) => unhex(VECTORS.find((v) => v.name === name)!.streams.find((s) => s.version === version)!.data);
  // A single partial block (37 elements) with every byte in control mode 3: its literal runs are 37 bytes, not the
  // 48 of three whole groups, as the stream's length shows (header, control bytes, runs, 24-byte tail).
  const noise = stream('noise', 1);
  assert.deepEqual([...noise.subarray(1, 5)], [0xff, 0xff, 0xff, 0xff]);
  assert.equal(noise.length, 1 + 4 + 16 * 37 + 24);
  // XOR channels (mode 2) with rotations 4 and 1 in the channel mode bytes that end the stream.
  assert.equal(stream('high bits u32', 1).at(-1), 0x42);
  assert.deepEqual([...stream('large floats f32', 1).subarray(-2)], [0x12, 0x12]);
  // Version 0 with a 12-byte stride: 20 zero bytes of padding, then the baseline (the first element) ends the stream.
  const positions = stream('sphere positions f32', 0);
  const first = unhex(VECTORS[0].decoded).subarray(0, 12);
  assert.deepEqual(positions.subarray(-32, -12), new Uint8Array(20));
  assert.deepEqual(positions.subarray(-12), first);
  // A 64-byte stride: 16 control bytes a block, and tail blocks past the minimum, so no padding: version 0 ends in the
  // baseline, version 1 in the baseline and 16 channel mode bytes (modes 0 and 1 here).
  const vertex = unhex(VECTORS.find((v) => v.name === 'sphere vertices 64 bytes')!.decoded).subarray(0, 64);
  assert.deepEqual(stream('sphere vertices 64 bytes', 0).subarray(-64), vertex);
  const wide = stream('sphere vertices 64 bytes', 1);
  assert.deepEqual(wide.subarray(-80, -16), vertex);
  assert.ok(wide.subarray(-16).every((m) => m === 0 || m === 1) && wide.subarray(-16).includes(1));
  assert.ok([...wide.subarray(1, 17)].some((c) => c !== 0x55), 'control modes other than 1 in the header');
});

test('version 0 attribute streams round trip for every stride, block boundary and group mode', () => {
  const rand = mulberry32(72);
  let checked = 0;
  for (let stride = 4; stride <= 256; stride += 4) {
    const per = blockElements(stride);
    for (const count of [0, 1, 15, 16, 17, per - 1, per, per + 1, 2 * per + 5]) {
      const smooth = rand() < 0.5;
      const src = Uint8Array.from({ length: count * stride }, (_, i) => (smooth ? (i % stride) * 9 + Math.floor(i / stride) : Math.floor(rand() * 256)));
      const baseline = rand() < 0.5 ? Uint8Array.from({ length: stride }, () => Math.floor(rand() * 256)) : undefined;
      const data = encodeAttributes(src, count, stride, { baseline, choose: (b, k, g) => (b + k + g + count) % 4 });
      assert.deepEqual(decode(EXT, data, count, stride, 'ATTRIBUTES'), src, `stride ${stride}, count ${count}`);
      assert.deepEqual(decode(KHR, data, count, stride, 'ATTRIBUTES'), src, `stride ${stride}, count ${count}`);
      checked++;
    }
  }
  assert.equal(checked, 64 * 9);
});

/** Code families in a triangle stream: 0xX0, 0xXY, 0xXd/e, 0xXf, 0xfY, 0xfe, 0xff, and explicit restarts. */
function families(data: Uint8Array, triangles: number, seen: Set<string>): void {
  let extra = 1 + triangles;
  for (let t = 0; t < triangles; t++) {
    const c = data[1 + t], hi = c >> 4, lo = c & 15;
    seen.add(hi < 15 ? (lo === 0 ? 'X0' : lo < 13 ? 'XY' : lo < 15 ? 'Xd/e' : 'Xf') : lo < 14 ? 'fY' : lo === 14 ? 'fe' : 'ff');
    // Count extra bytes only far enough to spot a restart (an explicit code whose first extra byte is 0).
    if (hi < 15 && lo === 15) while (data[extra++] >= 0x80);
    if (hi === 15 && lo >= 14) {
      const zw = data[extra++];
      if (zw === 0 && t > 0) seen.add('restart');
      for (const varint of [lo === 15, zw >> 4 === 15, (zw & 15) === 15]) if (varint) while (data[extra++] >= 0x80);
    }
  }
}

test('triangle streams round trip with every code, both index sizes and wraparound', () => {
  const rand = mulberry32(5);
  const seen = new Set<string>();
  const check = (indices: number[], options: Parameters<typeof encodeTriangles>[1], label: string) => {
    const { data, decoded } = encodeTriangles(indices, options);
    families(data, indices.length / 3, seen);
    const want32 = new Uint8Array(decoded.buffer.slice(0));
    const want16 = new Uint8Array(Uint16Array.from(decoded).buffer);
    assert.deepEqual(decode(KHR, data, indices.length, 4, 'TRIANGLES'), want32, label);
    assert.deepEqual(decode(EXT, data, indices.length, 2, 'TRIANGLES'), want16, `${label} (16-bit, wrapping)`);
    if (!options?.rotate) assert.deepEqual([...decoded], indices.map((v) => v >>> 0), label);
  };
  // A grid in first-use order: recent edges with new and recent vertices.
  const grid: number[] = [];
  for (let j = 0; j < 6; j++) for (let i = 0; i < 6; i++) {
    const a = j * 7 + i;
    grid.push(a, a + 7, a + 1, a + 1, a + 7, a + 8);
  }
  const order = new Map<number, number>();
  const firstUse = grid.map((v) => order.get(v) ?? order.set(v, order.size).size - 1);
  check(firstUse, {}, 'grid');
  check(firstUse, { rotate: true }, 'grid, turned');
  check(firstUse, { avoid: ['edge'] }, 'grid, table codes');
  check(firstUse, { avoid: ['edge', 'table'] }, 'grid, explicit codes');
  // Fans around a vertex next to `last`, random soups, two meshes concatenated (a restart), indices past 2^32 − 1.
  const fan: number[] = [];
  for (let i = 0; i < 20; i++) fan.push(100, 100 + i + 1, 100 + i + 2);
  check(fan, { rotate: true }, 'fan');
  const soup = Array.from({ length: 300 }, () => Math.floor(rand() * 80));
  // A strip whose apexes jump: each triangle reuses the last edge, its third vertex written explicitly.
  const jumps = [0, 1, 2];
  for (let t = 1; t < 30; t++) jumps.push(jumps[t * 3 - 1], jumps[t * 3 - 2], 1000 + Math.floor(rand() * 100000));
  check(jumps, {}, 'jumping strip');
  check(soup, { rotate: true }, 'soup');
  check(soup.map((v) => v + 4294967200), {}, 'soup near 2^32');
  check([...firstUse, 0, 1, 2, 2, 1, 3, 0, 2, 4], {}, 'restart');
  check([], {}, 'empty');
  for (const family of ['X0', 'XY', 'Xd/e', 'Xf', 'fY', 'fe', 'ff', 'restart']) assert.ok(seen.has(family), `no ${family} code`);
});

test('index streams round trip with one or two baselines, 16 and 32 bits', () => {
  const rand = mulberry32(9);
  const strip = Array.from({ length: 200 }, (_, i) => (i % 2 ? 5000 + (i >> 1) : i >> 1));
  const wide = Array.from({ length: 100 }, (_, i) => (4294967000 + i * 37) >>> 0);
  const random = Array.from({ length: 500 }, () => Math.floor(rand() * 65536));
  for (const [list, label] of [[strip, 'strip'], [wide, 'past 2^32'], [random, 'random'], [[], 'empty']] as const) {
    for (const bimodal of [false, true]) {
      const data = encodeIndices(list, bimodal);
      assert.deepEqual(decode(KHR, data, list.length, 4, 'INDICES'), new Uint8Array(Uint32Array.from(list).buffer), label);
      assert.deepEqual(decode(EXT, data, list.length, 2, 'INDICES'), new Uint8Array(Uint16Array.from(list).buffer), `${label} (16-bit)`);
    }
  }
});

test('filters give back what they encode, within stated bounds', () => {
  const rand = mulberry32(31);
  const n = 400;
  const angle = (a: number[], b: number[]) => {
    const la = Math.hypot(...a), lb = Math.hypot(...b);
    return (Math.acos(Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb))) * 180) / Math.PI;
  };
  // OCTAHEDRAL: unit vectors come back within 2.5 steps of the K-bit grid, 2.5 / (2^(K−1) − 1) radians: 1.13° for
  // 8 bits in 4 bytes, 0.07° and 0.0044° for 12 and 16 bits in 8 (400 random vectors measured 1.09°, 0.054°, 0.0036°).
  for (const [stride, bits] of [[4, 8], [8, 12], [8, 16]] as const) {
    const bound = (2.5 / ((1 << (bits - 1)) - 1)) * (180 / Math.PI);
    const vectors: number[] = [];
    for (let i = 0; i < n; i++) vectors.push(...randomUnit(rand), rand() < 0.5 ? 1 : -1);
    const out = components(decode(KHR, encodeAttributes(octahedralInput(vectors, n, stride, bits), n, stride), n, stride, 'ATTRIBUTES', 'OCTAHEDRAL'), stride === 8, true);
    const max = stride === 8 ? 32767 : 127;
    let worst = 0;
    for (let i = 0; i < n; i++) {
      worst = Math.max(worst, angle(out.slice(i * 4, i * 4 + 3).map((c) => c / max), vectors.slice(i * 4, i * 4 + 3)));
      assert.equal(out[i * 4 + 3], vectors[i * 4 + 3] * max, 'the fourth component passes through');
    }
    assert.ok(worst <= bound, `octahedral ${bits} bits: ${worst}°`);
  }
  // QUATERNION: each component within 1.5 units of 1/(√2 · (2^(K−1) − 1)) + 1/32767, up to sign (q and −q are one
  // rotation); measured at most 1.03 units for K = 4, 12 and 16.
  for (const bits of [4, 12, 16]) {
    const quats: number[] = [];
    for (let i = 0; i < n; i++) {
      const [x, y, z] = randomUnit(rand), h = rand() * Math.PI;
      quats.push(x * Math.sin(h), y * Math.sin(h), z * Math.sin(h), Math.cos(h));
    }
    const out = components(decode(EXT, encodeAttributes(quaternionInput(quats, n, bits), n, 8), n, 8, 'ATTRIBUTES', 'QUATERNION'), true, true);
    const bound = 1 / (Math.SQRT2 * ((1 << (bits - 1)) - 1)) + 1 / 32767;
    for (let i = 0; i < n; i++) {
      const q = quats.slice(i * 4, i * 4 + 4), d = out.slice(i * 4, i * 4 + 4).map((c) => c / 32767);
      const s = Math.sign(q[0] * d[0] + q[1] * d[1] + q[2] * d[2] + q[3] * d[3]) || 1;
      for (let c = 0; c < 4; c++) assert.ok(Math.abs(d[c] * s - q[c]) <= bound * 1.5, `quaternion ${bits} bits, ${i}.${c}`);
    }
  }
  // EXPONENTIAL: exact where the mantissa holds the value, relative error at most 2^−bits elsewhere.
  const values = Float32Array.from({ length: n }, (_, i) => (i % 3 === 0 ? (i - 200) / 8 : (rand() - 0.5) * 10 ** Math.floor(rand() * 12 - 6)));
  for (const bits of [8, 15, 23]) {
    const out: Float32Array = new Float32Array(decode(KHR, encodeAttributes(exponentialInput(values, bits), n, 4), n, 4, 'ATTRIBUTES', 'EXPONENTIAL').buffer);
    for (let i = 0; i < n; i++) {
      if (i % 3 === 0) assert.equal(out[i], values[i], 'exact multiples of 1/8');
      else assert.ok(Math.abs(out[i] - values[i]) <= Math.abs(values[i]) * 2 ** -bits, `exponential ${bits} bits at ${i}`);
    }
  }
  // COLOR: each channel within 3 units of K bits: the test writer's integer YCoCg (up to 2 units in red or blue), the
  // input's rounding to K bits and the output's to 8 or 16 bits (half a unit each); measured at most 2.54.
  for (const [stride, bits] of [[4, 8], [4, 5], [8, 12], [8, 16]] as const) {
    const rgba = Array.from({ length: n * 4 }, () => rand());
    const out = components(decode(KHR, encodeAttributes(colorInput(rgba, n, stride, bits), n, stride), n, stride, 'ATTRIBUTES', 'COLOR'), stride === 8, false);
    const max = stride === 8 ? 65535 : 255;
    for (let i = 0; i < n * 4; i++) {
      assert.ok(Math.abs(out[i] / max - rgba[i]) <= 3 / ((1 << bits) - 1), `color ${bits} bits at ${i}: ${out[i] / max} vs ${rgba[i]}`);
    }
  }
});

test('filters round halves away from zero and survive inputs the texts leave unspecified', () => {
  // 16-bit OCTAHEDRAL with K = 6: x × 32767 is exactly −15269.5 and 15269.5 here; Math.round would give −15269.
  const oct = new Uint8Array(16), dv = new DataView(oct.buffer);
  [-25, -22, 31, 0, -22, 25, 31, 7].forEach((v, i) => dv.setInt16(i * 2, v, true));
  const out = components(decode(KHR, encodeAttributes(oct, 2, 8), 2, 8, 'ATTRIBUTES', 'OCTAHEDRAL'), true, true);
  assert.equal(out[0], -15270);
  assert.equal(out[5], 15270);
  assert.equal(out[7], 7);
  // A zero "one", an alpha of 0, a huge quaternion component, an exponent past the valid range: no throw; results
  // saturate and NaN is stored as 0.
  const odd = (bytes: number[], stride: number, filter: string) =>
    decode(KHR, encodeAttributes(Uint8Array.from(bytes), bytes.length / stride, stride), bytes.length / stride, stride, 'ATTRIBUTES', filter);
  assert.deepEqual([...odd([10, 20, 0, 5], 4, 'OCTAHEDRAL')], [0, 0, 0, 5]);
  assert.deepEqual([...odd([10, 20, 30, 0], 4, 'COLOR')], [0, 255, 0, 0]);
  assert.deepEqual(components(odd([0xff, 0x7f, 0, 0, 0, 0, 3, 0], 8, 'QUATERNION'), true, true), [32767, 0, 0, 0]);
  const big = new Float32Array(odd([0xff, 0xff, 0x7f, 0x7f], 4, 'EXPONENTIAL').buffer);
  assert.equal(big[0], Infinity);
});

/** Valid streams of each kind, to cut, extend and corrupt. */
function samples(): { name: string; data: Uint8Array; count: number; stride: number; mode: string; filter: string; ext: MeshoptExtension }[] {
  const list = VECTORS.flatMap((v) => v.streams.map((s) => ({
    name: `${v.name} v${s.version}`, data: unhex(s.data), count: v.count, stride: v.stride, mode: v.mode, filter: v.filter, ext: KHR,
  })));
  const rand = mulberry32(3);
  const src = Uint8Array.from({ length: 40 * 20 }, () => Math.floor(rand() * 16));
  list.push({ name: 'ours, attributes', data: encodeAttributes(src, 40, 20), count: 40, stride: 20, mode: 'ATTRIBUTES', filter: 'NONE', ext: EXT });
  const tris = Array.from({ length: 90 }, () => Math.floor(rand() * 40));
  list.push({ name: 'ours, triangles', data: encodeTriangles(tris, { rotate: true }).data, count: 90, stride: 4, mode: 'TRIANGLES', filter: 'NONE', ext: EXT });
  list.push({ name: 'ours, indices', data: encodeIndices(tris, true), count: 90, stride: 2, mode: 'INDICES', filter: 'NONE', ext: EXT });
  return list;
}

const refused = (re: RegExp) => (e: unknown) => e instanceof GlbError && re.test(e.message);

test('cut, extended or corrupted streams fail with GlbError and nothing else', () => {
  for (const s of samples()) {
    for (let length = 0; length < s.data.length; length++) {
      assert.throws(() => decode(s.ext, s.data.subarray(0, length), s.count, s.stride, s.mode, s.filter), GlbError, `${s.name} cut to ${length}`);
    }
    const longer = Uint8Array.from([...s.data, 0]);
    assert.throws(() => decode(s.ext, longer, s.count, s.stride, s.mode, s.filter), GlbError, `${s.name} with a byte more`);
  }
  // Random corruption: every outcome is a full-size result or a GlbError.
  const rand = mulberry32(17);
  const all = samples();
  let decoded = 0, failed = 0;
  for (let i = 0; i < 3000; i++) {
    const s = all[Math.floor(rand() * all.length)];
    const data = s.data.slice();
    for (let k = 1 + Math.floor(rand() * 3); k > 0; k--) data[Math.floor(rand() * data.length)] ^= 1 << Math.floor(rand() * 8);
    try {
      assert.equal(decode(s.ext, data, s.count, s.stride, s.mode, s.filter).length, s.count * s.stride);
      decoded++;
    } catch (e) {
      assert.ok(e instanceof GlbError, `${s.name}: ${(e as Error).stack}`);
      failed++;
    }
  }
  assert.ok(decoded > 0 && failed > 0);
});

test('hostile streams and layouts are refused before anything is read or allocated', () => {
  const attr = encodeAttributes(new Uint8Array(64), 16, 4);
  const tri = encodeTriangles([0, 1, 2]).data;
  const idx = encodeIndices([0, 1]);
  const bad = (re: RegExp, fn: () => unknown) => assert.throws(fn, refused(re));
  // Header bytes.
  bad(/attribute stream header byte 0xa2 is not 0xa0$/, () => decode(EXT, Uint8Array.from([0xa2, ...attr.subarray(1)]), 16, 4, 'ATTRIBUTES'));
  bad(/attribute stream header byte 0xe1 is not 0xa0 or 0xa1/, () => decode(KHR, tri, 3, 4, 'ATTRIBUTES'));
  bad(/triangle stream header byte 0xd1 is not 0xe1/, () => decode(KHR, idx, 3, 4, 'TRIANGLES'));
  bad(/index stream header byte 0xa0 is not 0xd1/, () => decode(KHR, attr, 2, 4, 'INDICES'));
  bad(/has no compressed bytes/, () => decode(KHR, new Uint8Array(0), 0, 4, 'ATTRIBUTES'));
  // Modes, filters and strides the texts do not define.
  bad(/mode 'POINTS' is not ATTRIBUTES, TRIANGLES or INDICES/, () => decode(KHR, attr, 16, 4, 'POINTS'));
  bad(/mode undefined is not/, () => decodeMeshopt({ extension: KHR, data: attr, count: 16, byteStride: 4, mode: undefined, filter: undefined, viewByteLength: 64, viewByteStride: undefined }, fail));
  bad(/filter 'NORMAL' is not one that KHR_meshopt_compression defines \(NONE, OCTAHEDRAL, QUATERNION, EXPONENTIAL, COLOR\)/, () => decode(KHR, attr, 16, 4, 'ATTRIBUTES', 'NORMAL'));
  bad(/byteStride 6 is not a multiple of 4 from 4 to 256/, () => decode(KHR, attr, 16, 6, 'ATTRIBUTES'));
  bad(/byteStride 260 is not a multiple of 4 from 4 to 256/, () => decode(KHR, attr, 16, 260, 'ATTRIBUTES'));
  bad(/byteStride 0 is not a positive integer/, () => decode(KHR, attr, 16, 0, 'ATTRIBUTES'));
  bad(/byteStride 8 is not 2 or 4, as TRIANGLES requires/, () => decode(KHR, tri, 3, 8, 'TRIANGLES'));
  bad(/count 4 is not a multiple of 3, as TRIANGLES requires/, () => decode(KHR, tri, 4, 4, 'TRIANGLES'));
  bad(/filter OCTAHEDRAL is not allowed with mode INDICES/, () => decode(KHR, idx, 2, 4, 'INDICES', 'OCTAHEDRAL'));
  bad(/filter OCTAHEDRAL needs byteStride 4 or 8, not 12/, () => decode(KHR, attr, 16, 12, 'ATTRIBUTES', 'OCTAHEDRAL'));
  bad(/filter QUATERNION needs byteStride 8, not 4/, () => decode(EXT, attr, 16, 4, 'ATTRIBUTES', 'QUATERNION'));
  bad(/filter COLOR needs byteStride 4 or 8, not 16/, () => decode(KHR, attr, 4, 16, 'ATTRIBUTES', 'COLOR'));
  // Counts and sizes, checked before the output is allocated.
  for (const count of [-1, 1.5, '16', Number.NaN, 2 ** 53]) bad(/count .* is not a non-negative integer/, () => decode(KHR, attr, count as number, 4, 'ATTRIBUTES'));
  bad(/count 16 × byteStride 4 is 64 bytes, but the bufferView's byteLength is 60/, () => decode(KHR, attr, 16, 4, 'ATTRIBUTES', 'NONE', { viewByteLength: 60 }));
  bad(/decodes to 1073741828 bytes, more than the packer reads from one view \(1073741824\)/, () => decode(KHR, attr, 2 ** 28 + 1, 4, 'ATTRIBUTES'));
  bad(/byteStride 4 differs from the bufferView's byteStride 8/, () => decode(EXT, attr, 16, 4, 'ATTRIBUTES', 'NONE', { viewByteStride: 8 }));
  assert.equal(decode(KHR, attr, 16, 4, 'ATTRIBUTES', 'NONE', { viewByteStride: 8 }).length, 64, 'KHR dropped the byteStride rule');
  const before = process.memoryUsage().arrayBuffers;
  bad(/43 compressed bytes cannot hold 268435456 elements of 4 bytes in mode ATTRIBUTES \(it takes at least 1048601\)/,
    () => decode(KHR, Uint8Array.from([0xa1, ...new Array(42).fill(0)]), 2 ** 28, 4, 'ATTRIBUTES'));
  bad(/cannot hold 99999 elements of 4 bytes in mode TRIANGLES \(it takes at least 33350\)/, () => decode(KHR, tri, 99999, 4, 'TRIANGLES'));
  bad(/cannot hold 100000 elements of 2 bytes in mode INDICES \(it takes at least 100005\)/, () => decode(KHR, idx, 100000, 2, 'INDICES'));
  assert.ok(process.memoryUsage().arrayBuffers - before < 64 << 20, 'no output was allocated for a stream too short for its count');
  bad(/are more than 2 elements of 4 bytes can take in mode INDICES \(at most 15\)/, () => decode(KHR, Uint8Array.from([...idx, ...new Array(10).fill(0)]), 2, 4, 'INDICES'));
  // Version 1 channel modes.
  const channel = (mode: number) => Uint8Array.from([0xa1, 0xaa, ...new Array(23).fill(0), mode]);
  assert.deepEqual(decode(KHR, channel(0x52), 16, 4, 'ATTRIBUTES'), new Uint8Array(64), 'all-zero blocks, an XOR channel turned by 5');
  bad(/channel 0 has mode 3; version 1 defines modes 0, 1 and 2/, () => decode(KHR, channel(3), 16, 4, 'ATTRIBUTES'));
  bad(/channel 0 has mode 1 with rotation 2; only mode 2 rotates/, () => decode(KHR, channel(0x21), 16, 4, 'ATTRIBUTES'));
  // Triangle codes that read FIFO entries never written (the codec's "vertices beyond count"), a bad code table,
  // extra data, and a varint longer than 5 bytes.
  const table = new Array(16).fill(0);
  bad(/triangle 0 reads entry 1 of the edge FIFO, which holds 0/, () => decode(KHR, Uint8Array.from([0xe1, 0x10, ...table]), 3, 4, 'TRIANGLES'));
  bad(/triangle 1 reads entry 5 of the vertex FIFO, which holds 3/, () => decode(EXT, Uint8Array.from([0xe1, 0xfe, 0x05, 0x00, ...table]), 6, 4, 'TRIANGLES'));
  bad(/code table \(its last 16 bytes\) has 0x0f at 3/, () => decode(KHR, Uint8Array.from([0xe1, 0xf0, 0, 0, 0, 0x0f, ...new Array(12).fill(0)]), 3, 4, 'TRIANGLES'));
  bad(/code table .* has 0x01 at 15/, () => decode(KHR, Uint8Array.from([0xe1, 0xf0, ...new Array(15).fill(0), 1]), 3, 4, 'TRIANGLES'));
  bad(/triangle stream has 1 unread bytes of extra data before its tail/, () => decode(KHR, Uint8Array.from([0xe1, 0xf0, 0x55, ...table]), 3, 4, 'TRIANGLES'));
  bad(/index stream has a varint longer than 5 bytes ending at byte 6/, () => decode(KHR, Uint8Array.from([0xd1, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0, 0, 0, 0, 0]), 2, 4, 'INDICES'));
  bad(/attribute stream has 1 unread bytes before its tail/, () => decode(KHR, Uint8Array.from([0xa1, 0xaa, 0x00, ...new Array(24).fill(0)]), 16, 4, 'ATTRIBUTES'));
  assert.deepEqual(decode(KHR, Uint8Array.from([0xa1, ...new Array(24).fill(0)]), 0, 4, 'ATTRIBUTES'), new Uint8Array(0), 'an empty view');
});
