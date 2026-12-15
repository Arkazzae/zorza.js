import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GlbError } from '../../src/pack/glb.ts';
import { BitReader, DracoReader, RabsReader, decodeSymbols } from '../../src/pack/draco-entropy.ts';
import { mulberry32 } from './fixtures.ts';
import {
  BitWriter, encodeRabs, encodeRawSymbols, encodeTaggedSymbols, leb128, ransEncode, scaleFrequencies, writeSymbolTable,
} from './draco-encode.ts';

const fail = (message: string): never => {
  throw new GlbError(message);
};
const reader = (bytes: number[]): DracoReader => new DracoReader(Uint8Array.from(bytes), fail);
const refuses = (f: () => unknown, re: RegExp): void => {
  assert.throws(f, (e: unknown) => e instanceof GlbError && re.test(e.message));
};

test('LEB128 values: one to five bytes for varUI32, up to 2^53 for varUI64, longer or larger ones refused', () => {
  for (const v of [0, 1, 127, 128, 300, 2 ** 21, 0x10000000, 0xffffffff]) assert.equal(reader(leb128(v)).varU32('v'), v);
  assert.equal(reader(leb128(0x10000000)).varU32('v'), 0x10000000);
  assert.equal(leb128(0x10000000).length, 5, 'the specification: 0x10000000 takes 5 bytes');
  assert.equal(reader(leb128(2 ** 40 + 3)).varU64('v'), 2 ** 40 + 3);
  refuses(() => reader(leb128(2 ** 32)).varU32('num_faces'), /num_faces \(4294967296\) does not fit the 32 bits of a varUI32/);
  refuses(() => reader([0x80, 0x80, 0x80, 0x80, 0x80, 0x01]).varU32('num_points'), /num_points is a varUI32 longer than 5 bytes/);
  refuses(() => reader([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]).varU64('a size'), /a size \(a varUI64 of about .*\) is larger than any buffer/);
  refuses(() => reader([0x80, 0x80]).varU32('num_faces'), /the stream ends at byte 2 while reading num_faces/);
  const r = reader([1, 2, 3, 4, 0, 0, 0x80, 0x3f]);
  assert.equal(r.u32('x'), 0x04030201);
  assert.equal(r.f32('y'), 1);
  refuses(() => r.u8('z'), /ends at byte 8 while reading z \(1 bytes from byte 8\)/);
});

test('f[n] reads bits from the least significant bit of each byte up, and values from their low bit', () => {
  const w = new BitWriter();
  const values = [[1, 1], [0, 1], [5, 3], [0x2a5, 10], [0xdeadbeef, 32], [3, 2]];
  for (const [v, n] of values) w.write(v, n);
  const bytes = Uint8Array.from(w.finish());
  assert.deepEqual([...bytes.subarray(0, 2)], [0b10110101, 0b11010100], 'first bit is bit 0 of byte 0');
  const r = new BitReader(bytes, fail, 'bits');
  for (const [v, n] of values) assert.equal(r.read(n), v);
  assert.equal(r.endByte(), bytes.length);
  refuses(() => r.read(9), /bits ends after \d+ bytes, before its last bits/);
});

test('raw rANS symbols decode at every precision the bit length gives (12 to 20 bits)', () => {
  const rand = mulberry32(5);
  for (const bits of [1, 4, 8, 9, 12, 13, 16, 20, 24]) {
    const max = 2 ** Math.min(bits, 12) - 1;
    const values = Uint32Array.from({ length: 700 }, () => Math.floor(rand() ** 3 * (max + 1)));
    const stream = encodeRawSymbols(values, { maxBits: bits, extraSymbols: bits > 12 ? 70 : 0 });
    const r = reader([...stream, 0xaa]);
    assert.deepEqual(decodeSymbols(r, values.length, 1, 'test'), values, `${bits} bits`);
    assert.equal(r.pos, stream.length, 'the reader stops at the end of the encoded data');
  }
  // A one-symbol alphabet costs no data bits at all.
  assert.deepEqual(decodeSymbols(reader(encodeRawSymbols(new Uint32Array(50))), 50, 1, 'test'), new Uint32Array(50));
});

test('a look-up table serves many symbols; a few search the cumulative sums, to the same values', () => {
  const rand = mulberry32(11);
  const values = Uint32Array.from({ length: 3000 }, () => Math.floor(rand() ** 2 * 300));
  // 9 bits: precision 2^13, which 3,000 symbols pay for (at least one symbol per four slots) and 5 do not.
  const stream = Uint8Array.from(encodeRawSymbols(values, { maxBits: 9 }));
  const decode = (count: number): { out: Uint32Array; log: string[] } => {
    const log: string[] = [];
    const r = new DracoReader(stream, fail, 0, stream.length, new Set(), {
      bytes: (n, what) => log.push(`${what}: ${n} bytes`),
      steps: (n, what) => log.push(`${what}: ${n} steps`),
    });
    return { out: decodeSymbols(r, count, 1, 'x'), log };
  };
  const all = decode(3000), few = decode(5);
  assert.deepEqual(all.out, values);
  assert.deepEqual(few.out, values.subarray(0, 5));
  assert.ok(all.log.includes('x symbol look-up table: 32768 bytes') && all.log.includes('x symbol look-up table: 8192 steps'), all.log.join('; '));
  assert.ok(!few.log.some((line) => line.includes('look-up')), few.log.join('; '));
  assert.ok(few.log.some((line) => /^x symbol table: \d+ bytes$/.test(line)), few.log.join('; '));
});

test('tagged symbols: rANS bit lengths, then each value\'s bits, read until the last value', () => {
  const rand = mulberry32(9);
  for (const components of [1, 2, 3]) {
    const values = Uint32Array.from({ length: 90 * components }, () => (rand() < 0.1 ? 0 : Math.floor(rand() * 2 ** Math.floor(rand() * 31))));
    const stream = encodeTaggedSymbols(values, components);
    const r = reader([...stream, 7]);
    assert.deepEqual(decodeSymbols(r, values.length, components, 'test'), values, `${components} components`);
    assert.equal(r.pos, stream.length);
    assert.equal(r.u8('after'), 7);
  }
});

test('binary rANS bits decode at every zero probability', () => {
  const rand = mulberry32(3);
  for (const probZero of [1, 30, 128, 200, 255]) {
    const bits = Array.from({ length: 500 }, () => rand() * 256 >= probZero);
    const r = new RabsReader(Uint8Array.from(encodeRabs(bits, probZero)), probZero, fail, 'bits');
    assert.deepEqual(bits.map(() => r.read()), bits, `P(0) = ${probZero}/256`);
  }
  // P(0) = 0: every bit is 1, and a one-byte stream holds any number of them.
  const ones = new RabsReader(Uint8Array.from(encodeRabs(new Array(40).fill(true), 0)), 0, fail, 'ones');
  for (let i = 0; i < 40; i++) assert.equal(ones.read(), true);
});

test('broken symbol and bit streams fail with GlbError', () => {
  // Probabilities that do not sum to the precision (4096 for a bit length up to 8).
  const short = [1, 4, ...leb128(2), ...writeSymbolTable([2000, 2000]), 1, 0];
  refuses(() => decodeSymbols(reader(short), 3, 1, 'the indices'), /the indices probabilities sum to 4000, not to the precision 4096/);
  const over = [1, 4, ...leb128(2), ...writeSymbolTable([4000, 200]), 1, 0];
  refuses(() => decodeSymbols(reader(over), 3, 1, 'x'), /x probabilities sum past the precision 4096 at symbol 1/);
  // A zero run past the table's end.
  refuses(() => decodeSymbols(reader([1, 4, ...leb128(3), (5 << 2) | 3]), 1, 1, 'x'), /x probability table has a run of 6 zeros at symbol 0 of 3/);
  // Unknown scheme, a bit length past 32, a table cut short, data past the buffer.
  refuses(() => decodeSymbols(reader([2]), 1, 1, 'x'), /x has symbol scheme 2; the specification defines 0 \(tagged\) and 1 \(raw\)/);
  refuses(() => decodeSymbols(reader([1, 33]), 1, 1, 'x'), /x has symbols of 33 bits; values are at most 32/);
  refuses(() => decodeSymbols(reader([1, 4, ...leb128(300)]), 1, 1, 'x'), /x probability table has 300 symbols, more than its 0 remaining bytes can hold/);
  refuses(() => decodeSymbols(reader([1, 4, ...leb128(64), (31 << 2) | 3]), 1, 1, 'x'), /the stream ends at byte 4 while reading x probability table/);
  const good = encodeRawSymbols(Uint32Array.from([1, 2, 3, 2, 1]));
  refuses(() => decodeSymbols(reader(good.slice(0, -1)), 5, 1, 'x'), /the stream ends at byte \d+ while reading x encoded data/);
  // An encoded state past the largest valid one: 4 bytes of state with 30 bits set.
  const bad = [1, 4, ...leb128(1), ...writeSymbolTable([4096]), 4, 0xff, 0xff, 0xff, 0xff];
  refuses(() => decodeSymbols(reader(bad), 1, 1, 'x'), /x rANS data starts in state \d+, past the largest valid one/);
  // Tagged: a value of 33 bits, and bits running past the stream.
  const probs = scaleFrequencies([...new Array(33).fill(0), 1], 4096);
  const tagged33 = [0, ...leb128(34), ...writeSymbolTable(probs), ...leb128(1), ...ransEncode([33], probs, 4096, 16384)];
  refuses(() => decodeSymbols(reader(tagged33), 1, 1, 'x'), /x value 0 has 33 bits; values are at most 32/);
  const tagged = encodeTaggedSymbols(Uint32Array.from([0xffffff, 0xffffff]), 1);
  refuses(() => decodeSymbols(reader(tagged.slice(0, -1)), 2, 1, 'x'), /x raw bits ends after \d+ bytes, before its last bits/);
  // Binary rANS: an empty buffer, a buffer read past its first byte, a state too large.
  refuses(() => new RabsReader(new Uint8Array(0), 128, fail, 'the seams').read(), /the seams is empty/);
  const once = new RabsReader(Uint8Array.from([0x00]), 128, fail, 'the start faces');
  refuses(() => {
    for (let i = 0; i < 64; i++) once.read();
  }, /the start faces ends before its last bit/);
  refuses(() => new RabsReader(Uint8Array.from([0xff, 0xff, 0xff, 0xff]), 1, fail, 'x').read(), /x starts in state \d+, past the largest valid one \(1048575\)/);
  refuses(() => new RabsReader(Uint8Array.from([0x00, 0xc0]), 1, fail, 'x').read(), /x has 2 bytes, too few for its 4-byte state/);
});
