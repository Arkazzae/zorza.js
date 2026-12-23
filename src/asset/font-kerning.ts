// Pair kerning of a TrueType font, written from the OpenType specification: the pair adjustments of GPOS lookups under
// the `kern` feature (lookup type 2, both formats, also behind extension type 9), else the `kern` table's format 0.
// Only the first glyph's horizontal advance adjustment is read. Reads go through the font's DataView, which throws a
// RangeError past its end; font.ts turns that into its own error.

import { fail } from '../core/assert.ts';

// Offsets in these tables may name the same bytes any number of times, so what a small file claims is bounded here.
// The heaviest fonts split their class kerning into a few hundred pair subtables, behind `kern` features that list a
// handful of lookups and are shared by every script; the `kern` table of a large font holds some tens of thousands of
// pairs. Each limit leaves more than an order of magnitude above that, and bounds a load to a few megabytes and a
// kerned pair to 16384 coverage searches.
const MAX_LOOKUP_INDICES = 65536;
const MAX_SUBTABLES = 16384;
const MAX_PAIRS = 1 << 19;

/** The adjustment of the advance between two glyphs, in font units. */
export type Kerning = (left: number, right: number) => number;

/** The index of `glyph` in a coverage table, or -1. */
function coverage(view: DataView, at: number, glyph: number): number {
  const format = view.getUint16(at), count = view.getUint16(at + 2);
  if (format !== 1 && format !== 2) return -1;
  const size = format === 1 ? 2 : 6;
  for (let low = 0, high = count - 1; low <= high;) {
    const mid = (low + high) >> 1, record = at + 4 + mid * size;
    const first = view.getUint16(record), last = format === 1 ? first : view.getUint16(record + 2);
    if (glyph < first) high = mid - 1;
    else if (glyph > last) low = mid + 1;
    else return format === 1 ? mid : view.getUint16(record + 4) + glyph - first;
  }
  return -1;
}

function classOf(view: DataView, at: number, glyph: number): number {
  const format = view.getUint16(at);
  if (format === 1) {
    const i = glyph - view.getUint16(at + 2);
    return i >= 0 && i < view.getUint16(at + 4) ? view.getUint16(at + 6 + i * 2) : 0;
  }
  if (format !== 2) return 0;
  for (let low = 0, high = view.getUint16(at + 2) - 1; low <= high;) {
    const mid = (low + high) >> 1, record = at + 4 + mid * 6;
    if (glyph < view.getUint16(record)) high = mid - 1;
    else if (glyph > view.getUint16(record + 2)) low = mid + 1;
    else return view.getUint16(record + 4);
  }
  return 0;
}

const bits = (v: number): number => {
  let n = 0;
  for (; v > 0; v >>= 1) n += v & 1;
  return n;
};

/** The advance adjustment of one PairPos subtable, or null where it does not apply to the pair. */
function pairValue(view: DataView, at: number, left: number, right: number): number | null {
  const format = view.getUint16(at), first = coverage(view, at + view.getUint16(at + 2), left);
  if (first < 0) return null;
  const format1 = view.getUint16(at + 4), format2 = view.getUint16(at + 6);
  const size1 = bits(format1 & 0xff) * 2, size2 = bits(format2 & 0xff) * 2;
  // XAdvance is bit 2 of the value format, after XPlacement and YPlacement.
  const advance = (record: number): number => (format1 & 4 ? view.getInt16(record + bits(format1 & 3) * 2) : 0);
  if (format === 1) {
    if (first >= view.getUint16(at + 8)) return null;
    const set = at + view.getUint16(at + 10 + first * 2), size = 2 + size1 + size2;
    for (let low = 0, high = view.getUint16(set) - 1; low <= high;) {
      const mid = (low + high) >> 1, record = set + 2 + mid * size, second = view.getUint16(record);
      if (right < second) high = mid - 1;
      else if (right > second) low = mid + 1;
      else return advance(record + 2);
    }
    return null;
  }
  if (format !== 2) return null;
  const class1 = classOf(view, at + view.getUint16(at + 8), left), class2 = classOf(view, at + view.getUint16(at + 10), right);
  const count1 = view.getUint16(at + 12), count2 = view.getUint16(at + 14);
  if (class1 >= count1 || class2 >= count2) return null;
  return advance(at + 16 + (class1 * count2 + class2) * (size1 + size2));
}

/** The pair subtables of each lookup the `kern` features name, in lookup order. */
function gposLookups(view: DataView, at: number): number[][] {
  const features = at + view.getUint16(at + 6), lookups = at + view.getUint16(at + 8);
  const wanted = new Set<number>(), featuresRead = new Set<number>();
  let indices = 0;
  for (let i = 0, n = view.getUint16(features); i < n; i++) {
    const record = features + 2 + i * 6;
    if (view.getUint32(record) !== 0x6b65726e) continue; // 'kern'
    const feature = features + view.getUint16(record + 4);
    if (featuresRead.has(feature)) continue;
    featuresRead.add(feature);
    const m = view.getUint16(feature + 2);
    indices += m;
    if (indices > MAX_LOOKUP_INDICES) fail(`font: GPOS kern features hold more than ${MAX_LOOKUP_INDICES} lookup indices`);
    for (let k = 0; k < m; k++) wanted.add(view.getUint16(feature + 4 + k * 2));
  }
  const out: number[][] = [];
  const count = view.getUint16(lookups);
  const lookupsRead = new Set<number>();
  let held = 0;
  for (const index of [...wanted].sort((a, b) => a - b)) {
    if (index >= count) continue;
    const lookup = lookups + view.getUint16(lookups + 2 + index * 2);
    if (lookupsRead.has(lookup)) continue;
    lookupsRead.add(lookup);
    const type = view.getUint16(lookup), subtables: number[] = [], m = view.getUint16(lookup + 4);
    if (type !== 2 && type !== 9) continue;
    held += m;
    if (held > MAX_SUBTABLES) fail(`font: GPOS kern lookups hold more than ${MAX_SUBTABLES} pair subtables`);
    for (let k = 0; k < m; k++) {
      let sub = lookup + view.getUint16(lookup + 6 + k * 2);
      if (type === 9) {
        if (view.getUint16(sub + 2) !== 2) continue;
        sub += view.getUint32(sub + 4);
      } else if (type !== 2) continue;
      subtables.push(sub);
    }
    if (subtables.length > 0) out.push(subtables);
  }
  return out;
}

/** The kern table's horizontal format 0 subtables: sorted pairs. */
function kernPairs(view: DataView, at: number, end: number): Map<number, number> {
  const pairs = new Map<number, number>();
  if (view.getUint16(at) !== 0) return pairs; // Apple's version 1.0 table is not read.
  let sub = at + 4, held = 0;
  for (let i = 0, n = view.getUint16(at + 2); i < n && sub + 6 <= end; i++) {
    const length = view.getUint16(sub + 2), flags = view.getUint16(sub + 4);
    // Format 0, horizontal, neither minimum values nor cross-stream.
    if (flags >> 8 === 0 && (flags & 7) === 1) {
      const count = view.getUint16(sub + 6);
      // The 16-bit length of one large subtable overflows, so the last one is bounded by the table instead, as
      // other readers do; any other has its pairs inside its own length, which the next subtable starts after.
      const limit = i === n - 1 ? end : Math.min(end, sub + length);
      if (sub + 14 + count * 6 > limit) fail(`font: kern subtable ${i} holds ${count} pairs, which run past its end`);
      held += count;
      if (held > MAX_PAIRS) fail(`font: kern table holds more than ${MAX_PAIRS} pairs`);
      for (let k = 0; k < count; k++) {
        const record = sub + 14 + k * 6, key = view.getUint32(record), value = view.getInt16(record + 4);
        // Subtables add up, unless one says it overrides.
        pairs.set(key, flags & 8 ? value : (pairs.get(key) ?? 0) + value);
      }
    }
    if (length === 0) break;
    sub += length;
  }
  return pairs;
}

/** The font's kerning from GPOS where it has a `kern` feature with pair lookups, else from its `kern` table. */
export function readKerning(view: DataView, gpos: number | null, kern: { offset: number; length: number } | null): Kerning {
  const lookups = gpos === null ? [] : gposLookups(view, gpos);
  if (lookups.length > 0) {
    return (left, right) => {
      let sum = 0;
      for (const subtables of lookups) {
        for (const at of subtables) {
          const value = pairValue(view, at, left, right);
          if (value === null) continue;
          sum += value;
          break;
        }
      }
      return sum;
    };
  }
  const pairs = kern === null ? new Map<number, number>() : kernPairs(view, kern.offset, kern.offset + kern.length);
  return (left, right) => pairs.get(left * 65536 + right) ?? 0;
}
