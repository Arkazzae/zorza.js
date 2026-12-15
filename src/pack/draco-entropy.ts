// Byte, bit and entropy decoding for the Draco reader (draco.ts): a bounded
// little-endian reader with LEB128, the bit reader behind f[n], the rANS
// symbol decoder (DecodeSymbols: tagged and raw schemes) and the binary rANS
// decoder of RabsDescRead, written from the Draco bitstream specification
// (version 2.2), "Core Functions" and "Rans Decoding", and the meter through
// which the whole decoder allocates.
//
// Every read checks the end of its buffer first, every loop is bounded by the
// bytes it consumes or by a count the caller has checked, every array is
// charged to the file's budget before it is allocated, and failures go to
// `fail`, which the GLB reader turns into a GlbError naming the primitive.

export type Fail = (message: string) => never;

/**
 * The file's budget (glb.ts: chargeBytes, chargeSteps), which fails past its limits: `bytes` is charged before an
 * array is allocated, `steps` before a loop runs.
 */
export interface DracoBudget {
  bytes(n: number, what: string): void;
  steps(n: number, what: string): void;
}

/** No limits: for a reader that is not decoding a file's stream (tests, scripts). */
const UNLIMITED: DracoBudget = { bytes() {}, steps() {} };

/** Walk steps charged to the file's budget at a time. */
const WALK_BLOCK = 4096;

/**
 * The decoder's only way to allocate: every array is charged to the file's budget before it exists, and every loop
 * whose length the stream gives is charged before it runs. Walks around vertices, whose lengths the stream does not
 * give, are capped at 2^20 steps plus 256 per corner in one decode (a valid mesh takes a few per corner) and charged
 * in blocks of WALK_BLOCK.
 */
export class Meter {
  private readonly budget: DracoBudget;
  private readonly fail: Fail;
  private walksLeft = 1 << 20;
  private block = 0;

  constructor(budget: DracoBudget, fail: Fail) {
    this.budget = budget;
    this.fail = fail;
  }

  i32(n: number, what: string): Int32Array {
    return this.make(Int32Array, n, what);
  }

  u32(n: number, what: string): Uint32Array {
    return this.make(Uint32Array, n, what);
  }

  u8(n: number, what: string): Uint8Array {
    return this.make(Uint8Array, n, what);
  }

  f32(n: number, what: string): Float32Array {
    return this.make(Float32Array, n, what);
  }

  f64(n: number, what: string): Float64Array {
    return this.make(Float64Array, n, what);
  }

  /** Charges a loop of `n` steps before it runs. */
  steps(n: number, what: string): void {
    this.budget.steps(n, what);
  }

  /** Caps the walks of a decode of `corners` corners. */
  limitWalks(corners: number): void {
    this.walksLeft = (1 << 20) + 256 * corners;
  }

  /** One step of a walk around a vertex. */
  walk(): void {
    if (--this.walksLeft < 0) this.fail('walks around vertices take more steps than a mesh of this size can need (broken connectivity, or a vertex shared by too many faces)');
    if (--this.block < 0) {
      this.budget.steps(WALK_BLOCK, 'walks around vertices');
      this.block = WALK_BLOCK - 1;
    }
  }

  private make<T>(Kind: { new (n: number): T; BYTES_PER_ELEMENT: number }, n: number, what: string): T {
    this.budget.bytes(n * Kind.BYTES_PER_ELEMENT, what);
    try {
      return new Kind(n);
    } catch {
      return this.fail(`${what} takes ${n * Kind.BYTES_PER_ELEMENT} bytes, more than can be allocated`);
    }
  }
}

/** A stack of integers that doubles when full, each larger array charged to the budget before it is allocated. */
export class IntStack {
  private data: Int32Array;
  private readonly meter: Meter;
  private readonly what: string;
  length = 0;

  constructor(meter: Meter, what: string) {
    this.meter = meter;
    this.what = what;
    this.data = meter.i32(16, what);
  }

  push(v: number): void {
    if (this.length === this.data.length) {
      const grown = this.meter.i32(this.data.length * 2, this.what);
      grown.set(this.data);
      this.data = grown;
    }
    this.data[this.length++] = v;
  }

  pop(): number {
    return this.data[--this.length];
  }

  /** The last value; the stack must not be empty. */
  top(): number {
    return this.data[this.length - 1];
  }

  setTop(v: number): void {
    this.data[this.length - 1] = v;
  }

  /** The values pushed and not popped, bottom first, as a view. */
  values(): Int32Array {
    return this.data.subarray(0, this.length);
  }
}

/** A bounded reader over data[pos, end). */
export class DracoReader {
  readonly data: Uint8Array;
  readonly end: number;
  readonly fail: Fail;
  pos: number;
  /** Records each bitstream feature the stream uses (draco.ts: DracoMesh.features). */
  readonly features: Set<string>;
  /** Every array the decoder allocates and every loop the stream sizes, charged to the file's budget. */
  readonly meter: Meter;

  constructor(data: Uint8Array, fail: Fail, pos = 0, end = data.length, features = new Set<string>(), budget = UNLIMITED) {
    this.data = data;
    this.fail = fail;
    this.pos = pos;
    this.end = end;
    this.features = features;
    this.meter = new Meter(budget, fail);
  }

  /** Fails unless `n` more bytes are left for `what`. */
  need(n: number, what: string): void {
    if (n > this.end - this.pos) {
      this.fail(`the stream ends at byte ${this.end} while reading ${what} (${n} bytes from byte ${this.pos})`);
    }
  }

  u8(what: string): number {
    this.need(1, what);
    return this.data[this.pos++];
  }

  u16(what: string): number {
    this.need(2, what);
    const d = this.data, p = this.pos;
    this.pos += 2;
    return d[p] | (d[p + 1] << 8);
  }

  u32(what: string): number {
    this.need(4, what);
    const d = this.data, p = this.pos;
    this.pos += 4;
    return (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) >>> 0;
  }

  i8(what: string): number {
    return (this.u8(what) << 24) >> 24;
  }

  i32(what: string): number {
    return this.u32(what) | 0;
  }

  f32(what: string): number {
    this.need(4, what);
    const v = new DataView(this.data.buffer, this.data.byteOffset + this.pos, 4).getFloat32(0, true);
    this.pos += 4;
    return v;
  }

  /** varUI32: LEB128 of at most 5 bytes whose value fits 32 bits. */
  varU32(what: string): number {
    let v = 0;
    // Digit weights by multiplication, exact in doubles: the language may approximate `**`.
    for (let shift = 0, weight = 1; shift < 35; shift += 7, weight *= 128) {
      const b = this.u8(what);
      v += (b & 0x7f) * weight;
      if (b < 0x80) {
        if (v > 0xffffffff) this.fail(`${what} (${v}) does not fit the 32 bits of a varUI32`);
        return v;
      }
    }
    return this.fail(`${what} is a varUI32 longer than 5 bytes, ending at byte ${this.pos}`);
  }

  /**
   * varUI64: LEB128 of at most 10 bytes. Every varUI64 in the format is a byte count, so a value past the
   * buffer is refused by its reader; values past 2^53 are refused here, where a number would lose them.
   */
  varU64(what: string): number {
    let v = 0;
    for (let shift = 0, weight = 1; shift < 70; shift += 7, weight *= 128) {
      const b = this.u8(what);
      v += (b & 0x7f) * weight;
      if (b < 0x80) {
        if (!Number.isSafeInteger(v)) this.fail(`${what} (a varUI64 of about ${v}) is larger than any buffer`);
        return v;
      }
    }
    return this.fail(`${what} is a varUI64 longer than 10 bytes, ending at byte ${this.pos}`);
  }

  /** `n` bytes as a view into the data. */
  bytes(n: number, what: string): Uint8Array {
    this.need(n, what);
    const out = this.data.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

/**
 * Bits of a byte range, f[n] in the specification: the first bit of a byte is its least significant one, and a
 * value of n bits is assembled from its least significant bit up (draco.ts, note 2). `end()` pads to a byte.
 */
export class BitReader {
  readonly data: Uint8Array;
  readonly fail: Fail;
  readonly what: string;
  /** Bit position from data's start. */
  private bit: number;
  private readonly endBit: number;

  constructor(data: Uint8Array, fail: Fail, what: string, startByte = 0, endByte = data.length) {
    this.data = data;
    this.fail = fail;
    this.what = what;
    this.bit = startByte * 8;
    this.endBit = endByte * 8;
  }

  /** Reads an n-bit unsigned value, 0 ≤ n ≤ 32. */
  read(n: number): number {
    if (n > this.endBit - this.bit) this.fail(`${this.what} ends after ${this.endBit >> 3} bytes, before its last bits`);
    let v = 0;
    for (let i = 0, weight = 1; i < n; i++, weight *= 2) {
      const b = this.bit++;
      v += ((this.data[b >> 3] >> (b & 7)) & 1) * weight;
    }
    return v;
  }

  /** The byte after the last bit read (ResetBitReader). */
  endByte(): number {
    return (this.bit + 7) >> 3;
  }
}

// ---------------------------------------------------------------------------
// rANS symbols

const TAGGED_SYMBOLS = 0;
const RAW_SYMBOLS = 1;
const TAGGED_RANS_BASE = 16384;
const TAGGED_RANS_PRECISION = 4096;
const IO_BASE = 256;
/** A raw scheme's symbols are values of at most this many bits: the decoded values are 32-bit. */
const MAX_BIT_LENGTH = 32;

/** A symbol's table: the symbols of non-zero probability, in order, with their probabilities and cumulative sums. */
interface SymbolTable {
  value: Uint32Array;
  prob: Uint32Array;
  cum: Uint32Array;
  /** Entries in use. */
  used: number;
  /** lut[rem]: the entry whose slot rem falls in; null when each symbol searches cum instead. */
  lut: Uint32Array | null;
}

/**
 * A look-up table of `precision` entries is built only for at least precision / LUT_SYMBOLS symbols to decode, so
 * that its size is paid for by the output it serves; fewer symbols search the cumulative sums.
 */
const LUT_SYMBOLS = 4;

/**
 * BuildSymbolTables and rans_build_look_up_table: `count` symbols' probabilities, of which zero runs take one
 * byte, so the loop is bounded by the bytes it reads. The probabilities must sum to `precision` exactly. `decode`
 * is the number of symbols the table will serve, which decides whether a look-up table is worth its size.
 */
function readSymbolTable(r: DracoReader, count: number, precision: number, decode: number, what: string): SymbolTable {
  const left = r.end - r.pos;
  // A byte holds one probability, or a run of at most 64 zero probabilities.
  if (count > 64 * left) r.fail(`${what} probability table has ${count} symbols, more than its ${left} remaining bytes can hold`);
  // Each non-zero probability takes a byte and at least one slot of the precision.
  const room = Math.min(count, precision, left);
  const value = r.meter.u32(room, `${what} symbol table`);
  const prob = r.meter.u32(room, `${what} symbol table`);
  const cum = r.meter.u32(room, `${what} symbol table`);
  let used = 0, total = 0;
  for (let i = 0; i < count; i++) {
    const head = r.u8(`${what} probability table`);
    const token = head & 3;
    if (token === 3) {
      const run = head >> 2;
      if (i + run >= count) r.fail(`${what} probability table has a run of ${run + 1} zeros at symbol ${i} of ${count}`);
      i += run;
      continue;
    }
    let p = head >> 2;
    // The extra bytes continue the six bits of the first: weights 2^6 and 2^14.
    for (let j = 0; j < token; j++) p += r.u8(`${what} probability table`) * (j === 0 ? 64 : 16384);
    if (p === 0) continue;
    if (total + p > precision) r.fail(`${what} probabilities sum past the precision ${precision} at symbol ${i}`);
    value[used] = i;
    prob[used] = p;
    cum[used] = total;
    total += p;
    used++;
  }
  if (total !== precision) r.fail(`${what} probabilities sum to ${total}, not to the precision ${precision}`);
  let lut: Uint32Array | null = null;
  if (precision <= LUT_SYMBOLS * decode) {
    lut = r.meter.u32(precision, `${what} symbol look-up table`);
    r.meter.steps(precision, `${what} symbol look-up table`);
    for (let k = 0; k < used; k++) lut.fill(k, cum[k], cum[k] + prob[k]);
  }
  return { value, prob, cum, used, lut };
}

/** The steps of decoding one symbol: a look-up, or a search of the cumulative sums. */
function searchSteps(table: SymbolTable): number {
  return table.lut ? 1 : 32 - Math.clz32(table.used);
}

/** RansInitDecoder: the state from the last 1 to 4 bytes of buf[0, size), the 2-bit prefix of its last byte giving the count. */
function ransInit(buf: Uint8Array, base: number, fail: Fail, what: string): { state: number; offset: number } {
  const size = buf.length;
  if (size === 0) return fail(`${what} is empty`);
  const x = buf[size - 1] >> 6;
  if (size < x + 1) fail(`${what} has ${size} bytes, too few for its ${x + 1}-byte state`);
  let state: number;
  if (x === 0) state = buf[size - 1] & 0x3f;
  else if (x === 1) state = (buf[size - 2] | (buf[size - 1] << 8)) & 0x3fff;
  else if (x === 2) state = (buf[size - 3] | (buf[size - 2] << 8) | (buf[size - 1] << 16)) & 0x3fffff;
  else state = ((buf[size - 4] | (buf[size - 3] << 8) | (buf[size - 2] << 16) | (buf[size - 1] << 24)) & 0x3fffffff) >>> 0;
  state += base;
  if (state >= base * IO_BASE) fail(`${what} starts in state ${state}, past the largest valid one (${base * IO_BASE - 1})`);
  return { state, offset: size - x - 1 };
}

/** RansRead over `count` symbols into out[0, count): the entry of each slot from the look-up table, or by search. */
function ransSymbols(
  buf: Uint8Array, base: number, precision: number, table: SymbolTable, out: Uint32Array, count: number, fail: Fail, what: string,
): void {
  let { state, offset } = ransInit(buf, base, fail, what);
  const { lut, value, prob, cum, used } = table;
  for (let i = 0; i < count; i++) {
    while (state < base && offset > 0) state = state * IO_BASE + buf[--offset];
    const quo = Math.floor(state / precision);
    const rem = state - quo * precision;
    let k: number;
    if (lut) {
      k = lut[rem];
    } else {
      // The last entry whose cumulative sum is at most rem.
      let lo = 0, hi = used - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cum[mid] <= rem) lo = mid;
        else hi = mid - 1;
      }
      k = lo;
    }
    state = quo * prob[k] + rem - cum[k];
    out[i] = value[k];
  }
}

/**
 * DecodeSymbols: `count` unsigned symbols of `components` per value into a new array. Tagged symbols are bit
 * lengths, each followed by that many raw bits per component (draco.ts, note 3).
 */
export function decodeSymbols(r: DracoReader, count: number, components: number, what: string): Uint32Array {
  const scheme = r.u8(`${what} symbol scheme`);
  if (scheme === TAGGED_SYMBOLS) {
    r.features.add('tagged symbols');
    if (count % components !== 0) r.fail(`${what} has ${count} symbols, not a multiple of its ${components} components`);
    const symbols = r.varU32(`${what} symbol count`);
    const table = readSymbolTable(r, symbols, TAGGED_RANS_PRECISION, count / components, what);
    const size = r.varU64(`${what} encoded size`);
    const data = r.bytes(size, `${what} encoded data`);
    const values = count / components;
    const lengths = r.meter.u32(values, `${what} bit lengths`);
    const out = r.meter.u32(count, `${what} symbols`);
    r.meter.steps(values * searchSteps(table) + count, `${what} symbols`);
    if (values > 0) ransSymbols(data, TAGGED_RANS_BASE, TAGGED_RANS_PRECISION, table, lengths, values, r.fail, `${what} rANS data`);
    const bits = new BitReader(r.data, r.fail, `${what} raw bits`, r.pos, r.end);
    for (let i = 0, o = 0; i < values; i++) {
      const n = lengths[i];
      if (n > 32) r.fail(`${what} value ${i} has ${n} bits; values are at most 32`);
      for (let c = 0; c < components; c++) out[o++] = bits.read(n);
    }
    r.pos = bits.endByte();
    return out;
  }
  if (scheme !== RAW_SYMBOLS) r.fail(`${what} has symbol scheme ${scheme}; the specification defines 0 (tagged) and 1 (raw)`);
  r.features.add('raw symbols');
  const maxBits = r.u8(`${what} bit length`);
  if (maxBits > MAX_BIT_LENGTH) r.fail(`${what} has symbols of ${maxBits} bits; values are at most ${MAX_BIT_LENGTH}`);
  const symbols = r.varU32(`${what} symbol count`);
  const precisionBits = Math.min(20, Math.max(12, Math.floor((3 * maxBits) / 2)));
  const precision = 1 << precisionBits;
  const table = readSymbolTable(r, symbols, precision, count, what);
  const size = r.varU64(`${what} encoded size`);
  const data = r.bytes(size, `${what} encoded data`);
  const out = r.meter.u32(count, `${what} symbols`);
  r.meter.steps(count * searchSteps(table), `${what} symbols`);
  if (count > 0) ransSymbols(data, precision * 4, precision, table, out, count, r.fail, `${what} rANS data`);
  return out;
}

// ---------------------------------------------------------------------------
// Binary rANS (RabsDescRead)

const RABS_PRECISION = 256;
const L_RANS_BASE = 4096;

/** Bits of probability p0/256 of being zero, read with RabsDescRead from one buffer. */
export class RabsReader {
  private readonly buf: Uint8Array;
  private readonly p: number;
  private readonly fail: Fail;
  private readonly what: string;
  private state = 0;
  private offset = 0;
  private started = false;

  /** `probZero` is the UI8 the format stores before the buffer. An empty buffer fails only when a bit is read. */
  constructor(buf: Uint8Array, probZero: number, fail: Fail, what: string) {
    this.buf = buf;
    this.p = RABS_PRECISION - probZero;
    this.fail = fail;
    this.what = what;
  }

  read(): boolean {
    if (!this.started) {
      ({ state: this.state, offset: this.offset } = ransInit(this.buf, L_RANS_BASE, this.fail, this.what));
      this.started = true;
    }
    if (this.state < L_RANS_BASE) {
      if (this.offset === 0) this.fail(`${this.what} ends before its last bit`);
      this.state = this.state * IO_BASE + this.buf[--this.offset];
    }
    const x = this.state, p = this.p;
    const quot = x >>> 8;
    const rem = x & 255;
    const xn = quot * p;
    if (rem < p) {
      this.state = xn + rem;
      return true;
    }
    this.state = x - xn - p;
    return false;
  }
}
