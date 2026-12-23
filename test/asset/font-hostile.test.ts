// Kerning tables of a hostile font: what they name must not multiply into memory or time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFont } from '../../src/asset/font.ts';
import { FONT_GPOS } from '../../examples/text-3d-check/font-fixture.ts';

const base = new Uint8Array(Buffer.from(FONT_GPOS, 'base64'));

/** The fixture with table `tag` replaced or added, and the tables of `drop` left out. */
function withTable(tag: string, data: Uint8Array, drop: string[] = []): Uint8Array {
  const view = new DataView(base.buffer, base.byteOffset, base.byteLength);
  const list: [string, Uint8Array][] = [];
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + i * 16, name = String.fromCharCode(...base.subarray(at, at + 4)), offset = view.getUint32(at + 8);
    if (name !== tag && !drop.includes(name)) list.push([name, base.subarray(offset, offset + view.getUint32(at + 12))]);
  }
  list.push([tag, data]);
  let at = 12 + list.length * 16;
  const out = new Uint8Array(at + list.reduce((sum, [, d]) => sum + ((d.length + 3) & ~3), 0)), o = new DataView(out.buffer);
  out.set(base.subarray(0, 4));
  o.setUint16(4, list.length);
  list.forEach(([name, d], i) => {
    const record = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[record + k] = name.charCodeAt(k);
    o.setUint32(record + 8, at);
    o.setUint32(record + 12, d.length);
    out.set(d, at);
    at += (d.length + 3) & ~3;
  });
  return out;
}

/**
 * A GPOS table whose `kern` feature names `lookups` lookups. Lookup i sits at `step` times i bytes past the first, and
 * each claims `subtables` pair subtables at offset 0 (the lookup itself).
 */
function gpos(lookups: number, subtables: number, step: number): Uint8Array {
  const features = 10, feature = 18, list = feature + 4 + lookups * 2, first = list + 2 + lookups * 2;
  const data = new Uint8Array(first + step * lookups + 6 + subtables * 2), v = new DataView(data.buffer);
  v.setUint32(0, 0x10000);
  v.setUint16(6, features);
  v.setUint16(8, list);
  v.setUint16(features, 1);
  v.setUint32(features + 2, 0x6b65726e);
  v.setUint16(features + 6, feature - features);
  v.setUint16(feature + 2, lookups);
  v.setUint16(list, lookups);
  for (let i = 0; i < lookups; i++) {
    v.setUint16(feature + 4 + i * 2, i);
    v.setUint16(list + 2 + i * 2, first - list + step * i);
    v.setUint16(first + step * i, 2);
    v.setUint16(first + step * i + 4, subtables);
  }
  return data;
}

test('GPOS: lookups named many times at one offset are read once', () => {
  // Without the check, 1000 lookups of 65535 subtables hold 65 million offsets (about 290 MiB).
  const font = parseFont(withTable('GPOS', gpos(1000, 4, 0)));
  const before = process.memoryUsage().heapUsed;
  parseFont(withTable('GPOS', gpos(1000, 16000, 0)));
  assert.ok(process.memoryUsage().heapUsed - before < 64 * 2 ** 20);
  assert.equal(font.kerning(1, 2), 0);
});

test('GPOS: more pair subtables than any font needs are refused by name', () => {
  assert.throws(() => parseFont(withTable('GPOS', gpos(8, 16000, 6))), /EngineError.*GPOS kern.*more than 16384 pair subtables/);
});

test('GPOS: features naming long lookup lists over and over are refused, not walked', () => {
  // 3000 'kern' records, each naming a feature of its own (the table is shifted by two bytes each) of 30000 indices.
  const records = 3000, indices = 30000, features = 10, feature = 2 + records * 6;
  const data = new Uint8Array(features + feature + records * 2 + 4 + indices * 2 + 8), v = new DataView(data.buffer);
  v.setUint32(0, 0x10000);
  v.setUint16(6, features);
  v.setUint16(8, data.length - 4);
  v.setUint16(features, records);
  for (let i = 0; i < records; i++) {
    v.setUint32(features + 2 + i * 6, 0x6b65726e);
    v.setUint16(features + 6 + i * 6, feature + i * 2);
  }
  for (let at = features + feature + 2; at < features + feature + records * 2 + 4; at += 2) v.setUint16(at, indices);
  assert.throws(() => parseFont(withTable('GPOS', data)), /EngineError.*GPOS kern.*lookup indices/);
});

/** A version 0 kern table: subtables given as [declared length, pair count], then `pairs` pairs of value -5. */
function kern(subtables: readonly (readonly [number, number])[], pairs: number): Uint8Array {
  const data = new Uint8Array(4 + subtables.length * 14 + pairs * 6), v = new DataView(data.buffer);
  v.setUint16(2, subtables.length);
  let at = 4;
  for (const [length, count] of subtables) {
    v.setUint16(at + 2, length);
    v.setUint16(at + 4, 1);
    v.setUint16(at + 6, count);
    at += 14;
  }
  for (let i = 0; i < pairs; i++, at += 6) {
    v.setUint32(at, i + 1);
    v.setInt16(at + 4, -5);
  }
  return data;
}

const withKern = (data: Uint8Array) => parseFont(withTable('kern', data, ['GPOS']));

test('kern: one large subtable whose 16-bit length overflowed still reads every pair', () => {
  const count = 20000, font = withKern(kern([[(14 + count * 6) & 0xffff, count]], count));
  assert.equal(font.kerning(0, 1), -5);
  // The last pair's key is 20000, far past what the declared length covers.
  assert.equal(font.kerning(0, 10), -5);
  assert.equal(withKern(kern([[14 + 2 * 6, 2]], 2)).kerning(0, 2), -5);
});

test('kern: pairs outside their subtable or table, or past the pair budget, are refused by name', () => {
  // Every subtable says 6 bytes long and 65535 pairs: the same pairs read over and over.
  const data = new Uint8Array(4 + 6 * 2000 + 14 + 65535 * 6), v = new DataView(data.buffer);
  v.setUint16(2, 2000);
  for (let i = 0; i <= 2000; i++) {
    v.setUint16(4 + i * 6, 0xffff);
    v.setUint16(6 + i * 6, 6);
    v.setUint16(8 + i * 6, 1);
  }
  assert.throws(() => withKern(data), /EngineError.*kern subtable 0 .*65535 pairs/);
  assert.throws(() => withKern(kern([[20, 100]], 1)), /EngineError.*kern subtable 0 .*100 pairs/);
  // Subtables of 8192 pairs each, every one inside its own length, 65 of them: past 2^19.
  const size = 14 + 8192 * 6, many = new Uint8Array(4 + 65 * size), m = new DataView(many.buffer);
  m.setUint16(2, 65);
  for (let i = 0; i < 65; i++) {
    m.setUint16(4 + i * size + 2, size);
    m.setUint16(4 + i * size + 4, 1);
    m.setUint16(4 + i * size + 6, 8192);
  }
  assert.throws(() => withKern(many), /EngineError.*kern.*more than 524288 pairs/);
});
