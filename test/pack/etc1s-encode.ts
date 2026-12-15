// A BasisLZ/ETC1S writer for tests of src/pack/etc1s.ts, written from the KTX 2.0 specification's BasisLZ appendices:
// global data (codebooks, slice Huffman tables, image descriptions) and slices built operation by operation, so a test
// can reach every feature of the bitstream, and the malformed ones a decoder must refuse.

/** Bits least significant first; Huffman codes most significant bit first, as Deflate packs them. */
export class LsbWriter {
  readonly bits: number[] = [];

  put(value: number, n: number): this {
    for (let i = 0; i < n; i++) this.bits.push(Math.floor(value / 2 ** i) & 1);
    return this;
  }

  code(code: number, length: number): this {
    for (let i = length - 1; i >= 0; i--) this.bits.push((code >> i) & 1);
    return this;
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((b, i) => (out[i >> 3] |= b << (i & 7)));
    return out;
  }
}

/** Canonical codes of `lengths` (RFC 1951 § 3.2.2); 0 for a symbol without a code. */
export function canonicalCodes(lengths: number[]): number[] {
  const count = new Array(17).fill(0), next = new Array(18).fill(0);
  for (const n of lengths) if (n > 0) count[n]++;
  for (let n = 1, code = 0; n <= 16; n++) { code = (code + count[n - 1]) << 1; next[n] = code; }
  return lengths.map((n) => (n > 0 ? next[n]++ : 0));
}

/** A Huffman table: its lengths and their codes; `write` sends a symbol. */
export class Table {
  readonly lengths: number[];
  readonly codes: number[];
  constructor(lengths: number[]) {
    this.lengths = lengths;
    this.codes = canonicalCodes(lengths);
  }
  write(w: LsbWriter, symbol: number): void {
    if (!(this.lengths[symbol] > 0)) throw new Error(`symbol ${symbol} has no code`);
    w.code(this.codes[symbol], this.lengths[symbol]);
  }
  /** read_huffman_table(): every code length sent as a 5-bit code of the code length code (all 21 of length 5). */
  describe(w: LsbWriter): void {
    w.put(this.lengths.length, 14).put(21, 5);
    for (let i = 0; i < 21; i++) w.put(5, 3);
    for (const n of this.lengths) w.code(n, 5);
  }
}

/** Every one of `symbols` with a code of the same length. */
export const flat = (symbols: number): Table => new Table(new Array(symbols).fill(Math.max(1, Math.ceil(Math.log2(symbols)))));

export interface TestEtc1sGlobal {
  /** [intensity table, R, G, B] (5 bits each). */
  endpoints: [number, number, number, number][];
  /** Four bytes per selector, a row each. */
  selectors: number[][];
  grayscale?: boolean;
  rawSelectors?: boolean;
  historySize: number;
  /** One per level: [rgbOffset, rgbLength, alphaOffset, alphaLength, flags]. */
  images: [number, number, number, number, number?][];
  /** Symbols of the slice tables, to send what the codebooks do not hold (default: what they hold). */
  symbols?: { pred?: number; delta?: number; selector?: number };
}

/** The slice tables a test writes with: prediction, delta, selector and selector history run. */
export function sliceTables(endpointCount: number, selectorCount: number, historySize: number, symbols: TestEtc1sGlobal['symbols'] = {}): { pred: Table; delta: Table; selector: Table; run: Table } {
  return { pred: flat(symbols.pred ?? 257), delta: flat(symbols.delta ?? endpointCount), selector: flat(symbols.selector ?? selectorCount + historySize + 1), run: flat(64) };
}

/** The BasisLZ global data. The three colour delta tables differ, so a decoder that picks the wrong one misreads. */
export function encodeEtc1sGlobal(t: TestEtc1sGlobal): Uint8Array {
  const colour = [new Table(new Array(32).fill(5)), new Table([...new Array(16).fill(5), ...new Array(16).fill(6)]), new Table([...new Array(8).fill(4), ...new Array(24).fill(6)])];
  const intensity = new Table(new Array(8).fill(3));
  const e = new LsbWriter();
  for (const c of colour) c.describe(e);
  intensity.describe(e);
  e.put(t.grayscale ? 1 : 0, 1);
  let inten = 0;
  const prev = [16, 16, 16];
  for (const [i, r, g, b] of t.endpoints) {
    intensity.write(e, (i - inten) & 7);
    inten = i;
    for (const [c, v] of (t.grayscale ? [[0, r]] : [[0, r], [1, g], [2, b]]) as [number, number][]) {
      colour[prev[c] <= 9 ? 0 : prev[c] <= 21 ? 1 : 2].write(e, (v - prev[c]) & 31);
      prev[c] = v;
    }
  }
  const s = new LsbWriter().put(0, 2).put(t.rawSelectors ? 1 : 0, 1);
  if (t.rawSelectors) for (const sel of t.selectors) for (const row of sel) s.put(row, 8);
  else {
    const delta = flat(256);
    delta.describe(s);
    for (const row of t.selectors[0]) s.put(row, 8);
    for (let i = 1; i < t.selectors.length; i++) for (let j = 0; j < 4; j++) delta.write(s, t.selectors[i][j] ^ t.selectors[i - 1][j]);
  }
  const tables = sliceTables(t.endpoints.length, t.selectors.length, t.historySize, t.symbols), tw = new LsbWriter();
  tables.pred.describe(tw); tables.delta.describe(tw); tables.selector.describe(tw); tables.run.describe(tw);
  tw.put(t.historySize, 13);
  const [eb, sb, tb] = [e.bytes(), s.bytes(), tw.bytes()];
  const out = new Uint8Array(20 + 20 * t.images.length + eb.length + sb.length + tb.length), dv = new DataView(out.buffer);
  dv.setUint16(0, t.endpoints.length, true); dv.setUint16(2, t.selectors.length, true);
  dv.setUint32(4, eb.length, true); dv.setUint32(8, sb.length, true); dv.setUint32(12, tb.length, true); dv.setUint32(16, 0, true);
  t.images.forEach(([ro, rl, ao, al, flags], i) => [flags ?? 0, ro, rl, ao, al].forEach((v, k) => dv.setUint32(20 + i * 20 + k * 4, v, true)));
  out.set(eb, 20 + 20 * t.images.length);
  out.set(sb, 20 + 20 * t.images.length + eb.length);
  out.set(tb, 20 + 20 * t.images.length + eb.length + sb.length);
  return out;
}

/** A slice, operation by operation, with the global data's slice tables. */
export class SliceWriter {
  readonly w = new LsbWriter();
  private readonly t: ReturnType<typeof sliceTables>;
  private readonly selectorCount: number;
  private readonly historySize: number;
  constructor(endpointCount: number, selectorCount: number, historySize: number, symbols?: TestEtc1sGlobal['symbols']) {
    this.t = sliceTables(endpointCount, selectorCount, historySize, symbols);
    this.selectorCount = selectorCount;
    this.historySize = historySize;
  }
  /** A 2 × 2 group's prediction symbol: block (x, y)'s 2 bits at 2 · (2 · (y & 1) + (x & 1)). */
  pred(symbol: number): this { this.t.pred.write(this.w, symbol); return this; }
  /** The last prediction symbol again for `groups` groups (this one and the next; at least 3), with decode_vlc4. */
  predRepeat(groups: number): this { this.t.pred.write(this.w, 256); return this.vlc(groups - 3, 4); }
  delta(d: number): this { this.t.delta.write(this.w, d); return this; }
  /** A selector index (below the codebook size) or history entry `selectorCount + i`. */
  selector(symbol: number): this { this.t.selector.write(this.w, symbol); return this; }
  history(i: number): this { return this.selector(this.selectorCount + i); }
  /** A run of `blocks` blocks (3 or more) taking the history's first entry: a run symbol, or 63 and decode_vlc7. */
  run(blocks: number): this {
    this.t.selector.write(this.w, this.selectorCount + this.historySize);
    if (blocks - 3 < 63) { this.t.run.write(this.w, blocks - 3); return this; }
    this.t.run.write(this.w, 63);
    return this.vlc(blocks - 3, 7);
  }
  private vlc(v: number, bits: number): this {
    do {
      const more = v >= 2 ** bits ? 1 : 0;
      this.w.put((v % 2 ** bits) | (more << bits), bits + 1);
      v = Math.floor(v / 2 ** bits);
    } while (v > 0);
    return this;
  }
  bytes(): Uint8Array { return this.w.bytes(); }
}
