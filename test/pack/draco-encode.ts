// Test-side writers for the Draco entropy layer (src/pack/draco-entropy.ts), made by
// inverting the decoding steps of the Draco bitstream specification: LEB128, the
// least-significant-bit-first bit buffer, rANS symbols (raw and tagged schemes) and
// binary rANS (RabsDescRead). They build valid streams for round trips and broken
// ones for the hostile-input tests.

export function leb128(value: number): number[] {
  const out: number[] = [];
  let v = value;
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return out;
}

/** Bits written least significant first, as BitReader reads them. */
export class BitWriter {
  private readonly bytes: number[] = [];
  private bit = 0;

  write(value: number, n: number): void {
    for (let i = 0; i < n; i++) {
      if ((this.bit & 7) === 0) this.bytes.push(0);
      if (Math.floor(value / 2 ** i) % 2 === 1) this.bytes[this.bytes.length - 1] |= 1 << (this.bit & 7);
      this.bit++;
    }
  }

  finish(): number[] {
    return this.bytes.slice();
  }
}

/** The final state of an rANS coder, state − base in 1 to 4 bytes, the last byte's top two bits giving the count. */
function writeState(out: number[], state: number, base: number): void {
  const x = state - base;
  if (x < 1 << 6) out.push(x);
  else if (x < 1 << 14) out.push(x & 255, (x >> 8) | 0x40);
  else if (x < 1 << 22) out.push(x & 255, (x >> 8) & 255, (x >> 16) | 0x80);
  else out.push(x & 255, (x >> 8) & 255, (x >> 16) & 255, ((x >>> 24) & 0x3f) | 0xc0);
}

/** Frequencies scaled to sum to `precision`, every used symbol at least 1. */
export function scaleFrequencies(counts: number[], precision: number): number[] {
  const total = counts.reduce((a, b) => a + b, 0);
  const probs = counts.map((c) => (c === 0 ? 0 : Math.max(1, Math.floor((c * precision) / total))));
  let sum = probs.reduce((a, b) => a + b, 0);
  // Settle the rounding on the largest entries.
  const order = probs.map((_, i) => i).sort((a, b) => probs[b] - probs[a]);
  for (let k = 0; sum !== precision; k = (k + 1) % order.length) {
    const i = order[k];
    if (sum < precision) {
      probs[i]++;
      sum++;
    } else if (probs[i] > 1) {
      probs[i]--;
      sum--;
    }
  }
  return probs;
}

/** BuildSymbolTables' input: each probability in 1 to 3 bytes, runs of zeros (up to 64) in one. */
export function writeSymbolTable(probs: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < probs.length; i++) {
    const p = probs[i];
    if (p === 0) {
      let run = 1;
      while (run < 64 && i + run < probs.length && probs[i + run] === 0) run++;
      out.push(((run - 1) << 2) | 3);
      i += run - 1;
    } else if (p < 1 << 6) {
      out.push(p << 2);
    } else if (p < 1 << 14) {
      out.push(((p & 0x3f) << 2) | 1, p >> 6);
    } else {
      out.push(((p & 0x3f) << 2) | 2, (p >> 6) & 255, p >> 14);
    }
  }
  return out;
}

/** rANS encoding of `symbols` against `probs` (precision 2^k), as RansRead decodes it with base 4 × precision. */
export function ransEncode(symbols: ArrayLike<number>, probs: number[], precision: number, base: number): number[] {
  const cum: number[] = [];
  let c = 0;
  for (const p of probs) {
    cum.push(c);
    c += p;
  }
  const bytes: number[] = [];
  let state = base;
  for (let i = symbols.length - 1; i >= 0; i--) {
    const s = symbols[i];
    const p = probs[s];
    // Keep the state below where one decode step would leave it above base × 256.
    const limit = (base / precision) * 256 * p;
    while (state >= limit) {
      bytes.push(state & 255);
      state = Math.floor(state / 256);
    }
    state = Math.floor(state / p) * precision + (state % p) + cum[s];
  }
  writeState(bytes, state, base);
  return bytes;
}

/** DecodeSymbols input for the raw scheme (1): bit length, table, encoded data. */
export function encodeRawSymbols(values: ArrayLike<number>, options: { maxBits?: number; extraSymbols?: number } = {}): number[] {
  let max = 0;
  for (let i = 0; i < values.length; i++) max = Math.max(max, values[i]);
  const bits = options.maxBits ?? Math.max(1, 32 - Math.clz32(max));
  const precisionBits = Math.min(20, Math.max(12, Math.floor((3 * bits) / 2)));
  const precision = 2 ** precisionBits;
  const count = max + 1 + (options.extraSymbols ?? 0);
  const counts = new Array<number>(count).fill(0);
  for (let i = 0; i < values.length; i++) counts[values[i]]++;
  if (values.length === 0) counts[0] = 1;
  const probs = scaleFrequencies(counts, precision);
  const data = ransEncode(values, probs, precision, precision * 4);
  return [1, bits, ...leb128(count), ...writeSymbolTable(probs), ...leb128(data.length), ...data];
}

/** DecodeSymbols input for the tagged scheme (0): bit lengths by rANS, then the values' bits. */
export function encodeTaggedSymbols(values: ArrayLike<number>, components: number): number[] {
  const lengths: number[] = [];
  for (let i = 0; i < values.length; i += components) {
    let m = 0;
    for (let c = 0; c < components; c++) m = Math.max(m, values[i + c]);
    lengths.push(m === 0 ? 0 : 32 - Math.clz32(m));
  }
  const counts = new Array<number>(33).fill(0);
  for (const n of lengths) counts[n]++;
  if (lengths.length === 0) counts[0] = 1;
  const probs = scaleFrequencies(counts, 4096);
  const data = ransEncode(lengths, probs, 4096, 16384);
  const bits = new BitWriter();
  lengths.forEach((n, k) => {
    for (let c = 0; c < components; c++) bits.write(values[k * components + c], n);
  });
  return [0, ...leb128(33), ...writeSymbolTable(probs), ...leb128(data.length), ...data, ...bits.finish()];
}

/** Bits for RabsDescRead with P(0) = probZero / 256. */
export function encodeRabs(bits: readonly boolean[], probZero: number): number[] {
  const p1 = 256 - probZero;
  const bytes: number[] = [];
  let state = 4096;
  for (let i = bits.length - 1; i >= 0; i--) {
    const q = bits[i] ? p1 : probZero;
    if (q === 0) throw new Error(`bit ${i} has probability 0`);
    if (state >= 4096 * q) {
      bytes.push(state & 255);
      state = Math.floor(state / 256);
    }
    state = bits[i] ? Math.floor(state / p1) * 256 + (state % p1) : Math.floor(state / probZero) * 256 + (state % probZero) + p1;
  }
  writeState(bytes, state, 4096);
  return bytes;
}
