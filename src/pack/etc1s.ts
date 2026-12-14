// BasisLZ/ETC1S (KHR_DF_MODEL_ETC1S with supercompression scheme 1), written from the KTX 2.0 specification's
// appendices "BasisLZ Global Data" and "BasisLZ/ETC1S Bitstream Specification", and the ETC1S section of the Khronos
// Data Format Specification. The global data holds the endpoint and selector codebooks, the four Huffman tables slices
// are decoded with, and one image description per level; each slice gives, block by block, an index into each
// codebook (decodeEtc1sSlice). An ETC1S block is an ETC1 block in the differential mode with no colour difference, one
// intensity table for both subblocks and flip 0 (etc1sBlock writes it); its texels (etc1sTexels) are the base colour,
// widened from 5 bits, plus the modifier the selector picks from the intensity table, clamped.
//
// Bit streams are read from the least significant bit of each byte up. A fixed field of n bits, b(n), is read least
// significant bit first; a Huffman code, as in Deflate (RFC 1951), most significant bit first, its codes canonical
// from their lengths, at most 16 bits long.
//
// Everything in the global data and the slices is untrusted. Codebook and table sizes are checked against the bytes
// that hold them before anything is allocated (a codebook entry takes at least one bit, a Huffman table's code lengths
// at least one bit each); Huffman tables whose lengths over-subscribe their code are refused; a code no symbol has, an
// index past its codebook, a prediction from a block that does not exist and a read past the end of a slice are
// refused. P-frames (texture video) are refused: KHR_texture_basisu takes a single image.

/** ETC1 intensity modifier tables (KDFS "Intensity modifier sets for ETC1"): selector 0 to 3 is −b, −a, +a, +b. */
const MODIFIERS = [[-8, -2, 2, 8], [-17, -5, 5, 17], [-29, -9, 9, 29], [-42, -13, 13, 42], [-60, -18, 18, 60], [-80, -24, 24, 80],
  [-106, -33, 33, 106], [-183, -47, 47, 183]];
/** The order the code length code's lengths are sent in. */
const CODE_LENGTH_ORDER = [17, 18, 19, 20, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15, 16];
const MAX_CODE_BITS = 16;
/** An image description's isPFrame flag. */
const P_FRAME = 2;

const ENDPOINT_PRED_REPEAT_LAST_SYMBOL = 256;
const ENDPOINT_PRED_MIN_REPEAT_COUNT = 3;
const SELECTOR_HISTORY_RLE_COUNT_THRESHOLD = 3;
const SELECTOR_HISTORY_RLE_COUNT_TOTAL = 64;

type Fail = (message: string) => never;

/** A forward bit stream at src[start .. end): fixed fields and Huffman codes, never past `end`. */
class Bits {
  private readonly src: Uint8Array;
  private readonly end: number;
  /** The next byte to load, and the bits loaded but not read (the lowest first). */
  private pos: number;
  private acc = 0;
  private count = 0;
  /** Bits of zeros loaded past the end: reads may look ahead into them, never consume them. */
  private past = 0;
  private readonly fail: Fail;
  private readonly what: string;

  constructor(src: Uint8Array, start: number, end: number, what: string, fail: Fail) {
    this.src = src;
    this.pos = start;
    this.end = end;
    this.what = what;
    this.fail = fail;
  }

  /** Loads bytes until at least `n` (≤ 24) bits are buffered, zeros past the end. */
  private fill(n: number): void {
    while (this.count < n) {
      if (this.pos < this.end) this.acc |= this.src[this.pos++] << this.count;
      else this.past += 8;
      this.count += 8;
    }
  }

  private consume(n: number): void {
    this.acc >>>= n;
    this.count -= n;
    if (this.past > this.count) this.fail(`${this.what} ends early`);
  }

  /** b(n): n ≤ 24 bits, least significant first. */
  read(n: number): number {
    if (n === 0) return 0;
    this.fill(n);
    const v = this.acc & ((1 << n) - 1);
    this.consume(n);
    return v;
  }

  /** The next symbol of `table`. */
  decode(table: HuffmanTable): number {
    if (table.bits === 0) this.fail(`${this.what} reads a Huffman table that has no codes`);
    this.fill(table.bits);
    const entry = table.entries[this.acc & ((1 << table.bits) - 1)];
    // A code cut short by the end of the stream ends it; one no symbol has is malformed.
    if (entry === 0) this.fail(this.past > 0 ? `${this.what} ends early` : `${this.what} holds a Huffman code that no symbol has`);
    this.consume(entry & 31);
    return entry >>> 5;
  }
}

/** A Huffman decoding table indexed by the next `bits` bits: (symbol << 5) | code length, 0 for no code. */
export interface HuffmanTable {
  readonly bits: number;
  readonly entries: Uint32Array;
  /** The number of symbols it describes. */
  readonly symbols: number;
}

/**
 * The decoding table of the canonical code with `lengths` (RFC 1951 § 3.2.2): codes of each length in symbol order.
 * Lengths that over-subscribe the code are refused; a code that leaves part of the code space unused is taken (an
 * encoder may send a single symbol with a one-bit code), and reading an unused code is refused when it happens.
 */
function huffmanTable(lengths: Uint8Array, what: string, fail: Fail): HuffmanTable {
  const count = new Uint32Array(MAX_CODE_BITS + 1);
  let bits = 0;
  for (const n of lengths) if (n > 0) { count[n]++; if (n > bits) bits = n; }
  let space = 0;
  for (let n = 1; n <= MAX_CODE_BITS; n++) space += count[n] * 2 ** (MAX_CODE_BITS - n);
  if (space > 2 ** MAX_CODE_BITS) fail(`the ${what} Huffman table's code lengths over-subscribe the code (not a prefix code)`);
  const next = new Uint32Array(MAX_CODE_BITS + 2);
  for (let n = 1, code = 0; n <= MAX_CODE_BITS; n++) { code = (code + count[n - 1]) << 1; next[n] = code; }
  const entries = new Uint32Array(bits === 0 ? 0 : 1 << bits);
  for (let s = 0; s < lengths.length; s++) {
    const n = lengths[s];
    if (n === 0) continue;
    // The code read least significant bit first is its bits reversed.
    let code = next[n]++, reversed = 0;
    for (let i = 0; i < n; i++) { reversed = (reversed << 1) | (code & 1); code >>= 1; }
    for (let i = reversed; i < entries.length; i += 1 << n) entries[i] = (s << 5) | n;
  }
  return { bits, entries, symbols: lengths.length };
}

/** read_huffman_table(): a table's code lengths, themselves Huffman-coded with run lengths, like Deflate's. */
function readHuffmanTable(b: Bits, what: string, fail: Fail, bytesLeft: number): HuffmanTable {
  const symbols = b.read(14), codes = b.read(5);
  if (symbols === 0) fail(`the ${what} Huffman table has no symbols`);
  // Each length takes at least one bit: a count the bytes cannot hold is refused before it is allocated.
  if (symbols > bytesLeft * 8) fail(`the ${what} Huffman table has ${symbols} symbols, more than its ${bytesLeft} bytes can describe`);
  if (codes < 1 || codes > 21) fail(`the ${what} Huffman table sends ${codes} code length codes, not 1 to 21`);
  const codeLengths = new Uint8Array(21);
  for (let i = 0; i < codes; i++) codeLengths[CODE_LENGTH_ORDER[i]] = b.read(3);
  const lengthsTable = huffmanTable(codeLengths, `${what} code length`, fail);
  const lengths = new Uint8Array(symbols);
  for (let i = 0; i < symbols;) {
    const s = b.decode(lengthsTable);
    if (s <= 16) { lengths[i++] = s; continue; }
    let run: number, value = 0;
    if (s === 17) run = 3 + b.read(3);
    else if (s === 18) run = 11 + b.read(7);
    else {
      if (i === 0 || lengths[i - 1] === 0) fail(`the ${what} Huffman table repeats a code length with no nonzero length before it`);
      value = lengths[i - 1];
      run = s === 19 ? 3 + b.read(2) : 7 + b.read(7);
    }
    if (i + run > symbols) fail(`the ${what} Huffman table's code lengths run past its ${symbols} symbols`);
    lengths.fill(value, i, i + run);
    i += run;
  }
  return huffmanTable(lengths, what, fail);
}

/** What one level's image description says (BasisLZ global data, ImageDesc). */
export interface Etc1sImage {
  readonly flags: number;
  readonly rgbOffset: number;
  readonly rgbLength: number;
  readonly alphaOffset: number;
  readonly alphaLength: number;
}

/** The decoded global data: codebooks, slice tables, image descriptions. */
export interface Etc1sGlobal {
  readonly endpointCount: number;
  readonly selectorCount: number;
  /** Per endpoint: intensity table (0 to 7), then R, G and B (5 bits each). */
  readonly endpoints: Uint8Array;
  /** Per selector: its four rows, each four 2-bit selectors from the least significant bits (x = 0 first). */
  readonly selectors: Uint8Array;
  readonly endpointPred: HuffmanTable;
  readonly endpointDelta: HuffmanTable;
  readonly selector: HuffmanTable;
  readonly selectorHistoryRle: HuffmanTable;
  readonly selectorHistorySize: number;
  readonly images: readonly Etc1sImage[];
}

/** Reads the BasisLZ global data of a file with `imageCount` images (one per level for a 2D texture). */
export function readEtc1sGlobal(sgd: Uint8Array, imageCount: number, fail: Fail): Etc1sGlobal {
  if (sgd.length < 20) fail(`its BasisLZ global data is ${sgd.length} bytes, shorter than its header`);
  const dv = new DataView(sgd.buffer, sgd.byteOffset, sgd.byteLength);
  const endpointCount = dv.getUint16(0, true), selectorCount = dv.getUint16(2, true);
  const endpointsLength = dv.getUint32(4, true), selectorsLength = dv.getUint32(8, true), tablesLength = dv.getUint32(12, true), extendedLength = dv.getUint32(16, true);
  const want = 20 + 20 * imageCount + endpointsLength + selectorsLength + tablesLength + extendedLength;
  if (want !== sgd.length) fail(`its BasisLZ global data is ${sgd.length} bytes; its header and ${imageCount} image descriptions say ${want}`);
  if (extendedLength !== 0) fail(`its BasisLZ global data has ${extendedLength} bytes of extended data, which ETC1S does not use`);
  if (endpointCount === 0 || selectorCount === 0) fail(`its BasisLZ codebooks hold ${endpointCount} endpoints and ${selectorCount} selectors; a slice needs at least one of each`);
  const images: Etc1sImage[] = [];
  for (let i = 0; i < imageCount; i++) {
    const o = 20 + i * 20;
    images.push({
      flags: dv.getUint32(o, true), rgbOffset: dv.getUint32(o + 4, true), rgbLength: dv.getUint32(o + 8, true),
      alphaOffset: dv.getUint32(o + 12, true), alphaLength: dv.getUint32(o + 16, true),
    });
  }
  let at = 20 + 20 * imageCount;
  const section = (length: number, what: string): Bits => {
    const b = new Bits(sgd, at, at + length, `its ${what}`, fail);
    at += length;
    return b;
  };

  // Endpoint codebook: four Huffman tables, a grayscale flag, then each endpoint as deltas from the one before.
  const eLength = endpointsLength, e = section(eLength, 'endpoint codebook');
  // Each endpoint takes at least two bits (an intensity delta and one colour delta): a count its bytes cannot hold is refused.
  if (endpointCount * 2 > eLength * 8) fail(`its endpoint codebook of ${eLength} bytes cannot hold ${endpointCount} endpoints`);
  const colourModels = [0, 1, 2].map((k) => readHuffmanTable(e, `endpoint colour delta ${k}`, fail, eLength));
  const intensityModel = readHuffmanTable(e, 'endpoint intensity delta', fail, eLength);
  const grayscale = e.read(1);
  const endpoints = new Uint8Array(endpointCount * 4);
  const modelOf = (prev: number): HuffmanTable => colourModels[prev <= 9 ? 0 : prev <= 21 ? 1 : 2];
  let inten = 0, r = 16, g = 16, bl = 16;
  for (let i = 0; i < endpointCount; i++) {
    inten = (inten + e.decode(intensityModel)) & 7;
    if (grayscale) { r = (r + e.decode(modelOf(r))) & 31; g = r; bl = r; }
    else {
      r = (r + e.decode(modelOf(r))) & 31;
      g = (g + e.decode(modelOf(g))) & 31;
      bl = (bl + e.decode(modelOf(bl))) & 31;
    }
    endpoints.set([inten, r, g, bl], i * 4);
  }

  // Selector codebook: two zero bits, a raw flag, then each selector raw or as an XOR delta from the one before.
  const sLength = selectorsLength, s = section(sLength, 'selector codebook');
  if (s.read(2) !== 0) fail('its selector codebook\'s first two bits, which must be zero, are not');
  const raw = s.read(1);
  // A raw selector takes 32 bits, a coded one at least 4.
  if (selectorCount * (raw ? 32 : 4) > sLength * 8 + (raw ? 0 : 32)) fail(`its selector codebook of ${sLength} bytes cannot hold ${selectorCount} selectors`);
  const selectors = new Uint8Array(selectorCount * 4);
  if (raw) for (let i = 0; i < selectorCount * 4; i++) selectors[i] = s.read(8);
  else {
    const deltaModel = readHuffmanTable(s, 'selector delta', fail, sLength);
    for (let j = 0; j < 4; j++) selectors[j] = s.read(8);
    for (let i = 4; i < selectorCount * 4; i++) selectors[i] = s.decode(deltaModel) ^ selectors[i - 4];
  }

  // The slices' tables.
  const t = section(tablesLength, 'slice Huffman tables');
  const endpointPred = readHuffmanTable(t, 'endpoint prediction', fail, tablesLength);
  const endpointDelta = readHuffmanTable(t, 'endpoint delta', fail, tablesLength);
  const selector = readHuffmanTable(t, 'selector', fail, tablesLength);
  const selectorHistoryRle = readHuffmanTable(t, 'selector history run', fail, tablesLength);
  const selectorHistorySize = t.read(13);
  return { endpointCount, selectorCount, endpoints, selectors, endpointPred, endpointDelta, selector, selectorHistoryRle, selectorHistorySize, images };
}

/** decode_vlc4 and decode_vlc7: chunks of 5 or 8 bits, 4 or 7 of value each, while the top bit is set. */
function vlc(b: Bits, chunk: number, fail: Fail): number {
  const valueBits = chunk - 1;
  let v = 0;
  for (let shift = 0; ; shift += valueBits) {
    if (shift >= 32) fail('a slice holds a run length of more than 32 bits');
    const s = b.read(chunk);
    v += (s & ((1 << valueBits) - 1)) * 2 ** shift;
    if ((s >> valueBits) === 0) return v;
  }
}

/**
 * The codebook indices of the blocks of one slice (src[start .. end)), `blocksX` × `blocksY` blocks in raster order:
 * endpoint index << 16 | selector index, per block. Follows the appendix's block decoding procedure.
 */
export function decodeEtc1sSlice(g: Etc1sGlobal, src: Uint8Array, start: number, end: number, blocksX: number, blocksY: number, fail: Fail): Uint32Array {
  const b = new Bits(src, start, end, 'a slice', fail);
  const out = new Uint32Array(blocksX * blocksY);
  const preds = [new Uint16Array(blocksX), new Uint16Array(blocksX)];
  const predBits = new Uint8Array((blocksX + 1) >> 1);
  const historySize = g.selectorHistorySize, rleSymbol = historySize + g.selectorCount;
  // The approximate move-to-front history of selector indices.
  const history = new Uint32Array(Math.max(1, historySize));
  let rover = historySize >> 1;
  let selectorRun = 0, currentPred = 0, previousPredSymbol = 0, predRepeat = 0, previousEndpoint = 0;
  for (let y = 0; y < blocksY; y++) {
    const row = preds[y & 1], above = preds[(y & 1) ^ 1];
    for (let x = 0; x < blocksX; x++) {
      if ((x & 1) === 0) {
        if ((y & 1) === 0) {
          // A 2 × 2 group's prediction symbol: 2 bits per block, the lower row's 4 kept for the next row.
          if (predRepeat > 0) { predRepeat--; currentPred = previousPredSymbol; }
          else {
            currentPred = b.decode(g.endpointPred);
            if (currentPred === ENDPOINT_PRED_REPEAT_LAST_SYMBOL) {
              predRepeat = vlc(b, 5, fail) + ENDPOINT_PRED_MIN_REPEAT_COUNT - 1;
              currentPred = previousPredSymbol;
            } else if (currentPred > ENDPOINT_PRED_REPEAT_LAST_SYMBOL) {
              fail(`a slice holds endpoint prediction symbol ${currentPred}, past the last (${ENDPOINT_PRED_REPEAT_LAST_SYMBOL})`);
            } else previousPredSymbol = currentPred;
          }
          predBits[x >> 1] = currentPred >> 4;
        } else currentPred = predBits[x >> 1];
      }
      const pred = currentPred & 3;
      currentPred >>= 2;
      let endpoint: number;
      if (pred === 0) {
        if (x === 0) fail(`block (0, ${y}) of a slice takes its endpoints from the block to its left, which does not exist`);
        endpoint = previousEndpoint;
      } else if (pred === 1) {
        if (y === 0) fail(`block (${x}, 0) of a slice takes its endpoints from the block above, which does not exist`);
        endpoint = above[x];
      } else if (pred === 2) {
        if (x === 0 || y === 0) fail(`block (${x}, ${y}) of a slice takes its endpoints from the block above to the left, which does not exist`);
        endpoint = above[x - 1];
      } else {
        endpoint = previousEndpoint + b.decode(g.endpointDelta);
        if (endpoint >= g.endpointCount) endpoint -= g.endpointCount;
        if (endpoint >= g.endpointCount) fail(`a slice refers to endpoint ${endpoint} of ${g.endpointCount}`);
      }
      row[x] = endpoint;
      previousEndpoint = endpoint;

      // The selector index: from the codebook, from the history, or a run of the history's first entry.
      let symbol: number;
      if (selectorRun > 0) { selectorRun--; symbol = g.selectorCount; }
      else {
        symbol = b.decode(g.selector);
        if (symbol === rleSymbol) {
          const run = b.decode(g.selectorHistoryRle);
          selectorRun = (run === SELECTOR_HISTORY_RLE_COUNT_TOTAL - 1 ? vlc(b, 8, fail) : run) + SELECTOR_HISTORY_RLE_COUNT_THRESHOLD;
          symbol = g.selectorCount;
          selectorRun--;
        }
      }
      let selector: number;
      if (symbol >= g.selectorCount) {
        const index = symbol - g.selectorCount;
        if (index >= historySize) fail(`a slice refers to entry ${index} of a selector history of ${historySize}`);
        selector = history[index];
        if (index > 0) { const half = history[index >> 1]; history[index >> 1] = selector; history[index] = half; }
      } else {
        selector = symbol;
        if (historySize > 0) {
          history[rover++] = selector;
          if (rover === historySize) rover = historySize >> 1;
        }
      }
      if (selector >= g.selectorCount) fail(`a slice refers to selector ${selector} of ${g.selectorCount}`);
      out[y * blocksX + x] = (endpoint << 16) | selector;
    }
  }
  return out;
}

/** The ETC1 block (8 bytes, big-endian bit order as ETC1 stores it) of an endpoint and a selector. */
export function etc1sBlock(g: Etc1sGlobal, endpoint: number, selector: number): Uint8Array {
  const e = endpoint * 4, inten = g.endpoints[e];
  // Differential mode (diff bit 1), colour differences 0, one table for both subblocks, flip 0.
  const hi = ((g.endpoints[e + 1] << 27) | (g.endpoints[e + 2] << 19) | (g.endpoints[e + 3] << 11) | (inten << 5) | (inten << 2) | 2) >>> 0;
  // Pixel index bits: MSB of texel (x, y) at bit 16 + 4x + y, LSB at bit 4x + y; selector 0 to 3 is index 11, 10, 00, 01.
  let lo = 0;
  for (let y = 0; y < 4; y++) {
    const rowBits = g.selectors[selector * 4 + y];
    for (let x = 0; x < 4; x++) {
      const s = (rowBits >> (x * 2)) & 3, msb = s < 2 ? 1 : 0, lsb = s === 0 || s === 3 ? 1 : 0;
      lo |= (msb << (16 + x * 4 + y)) | (lsb << (x * 4 + y));
    }
  }
  lo >>>= 0;
  return Uint8Array.of(hi >>> 24, hi >>> 16, hi >>> 8, hi, lo >>> 24, lo >>> 16, lo >>> 8, lo);
}

/**
 * The texels of a slice's blocks (decodeEtc1sSlice) into a width × height RGBA8 image: R, G and B of each texel, or,
 * with `alpha`, its green into the alpha channel. A second slice (AAA or GGG) holds one value: the KTX specification's
 * channel table puts it in "the slice's r component", and the Data Format Specification calls it "replicated across
 * all three channels". The slices share one endpoint codebook, though, and the reference tool's files have alpha
 * blocks whose endpoints differ between red and green (by up to 33 of 255): its encoder fits them on green and its
 * transcoder reads green. There the KTX text and the tool disagree; the packer follows the tool and reads green, which
 * is the same value wherever a file replicates it as both texts expect.
 */
export function etc1sTexels(g: Etc1sGlobal, indices: Uint32Array, blocksX: number, width: number, height: number, out: Uint8Array, alpha: boolean): void {
  // Each endpoint's four colours, by selector.
  const palette = new Uint8Array(g.endpointCount * 16);
  const clamp = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let i = 0; i < g.endpointCount; i++) {
    const m = MODIFIERS[g.endpoints[i * 4]];
    for (let c = 0; c < 3; c++) {
      const v = g.endpoints[i * 4 + 1 + c], base = (v << 3) | (v >> 2);
      for (let s = 0; s < 4; s++) palette[i * 16 + s * 4 + c] = clamp(base + m[s]);
    }
  }
  for (let y = 0; y < height; y++) {
    const by = y >> 2, row = y & 3;
    for (let x = 0; x < width; x++) {
      const block = indices[by * blocksX + (x >> 2)];
      const s = (g.selectors[(block & 0xffff) * 4 + row] >> ((x & 3) * 2)) & 3, p = (block >>> 16) * 16 + s * 4, o = (y * width + x) * 4;
      if (alpha) out[o + 3] = palette[p + 1];
      else { out[o] = palette[p]; out[o + 1] = palette[p + 1]; out[o + 2] = palette[p + 2]; }
    }
  }
}

/**
 * Level `level` (width × height texels) of an ETC1S texture from its bytes: RGB from its first slice, and, when
 * `slices` is 2, the second slice's value (its green, see etc1sTexels) in alpha, else alpha 255. RGBA8, rows top to
 * bottom.
 */
export function decodeEtc1s(g: Etc1sGlobal, levelBytes: Uint8Array, level: number, width: number, height: number, slices: number, fail: Fail): Uint8Array {
  const image = g.images[level];
  if (image.flags & P_FRAME) fail(`level ${level} is a P-frame of a texture video; KHR_texture_basisu takes a single image`);
  const blocksX = Math.ceil(width / 4), blocksY = Math.ceil(height / 4);
  const slice = (offset: number, length: number, which: string): Uint32Array => {
    if (length === 0) fail(`level ${level}'s ${which} slice is empty`);
    if (offset + length > levelBytes.length) fail(`level ${level}'s ${which} slice (${length} bytes at ${offset}) runs past the level's ${levelBytes.length} bytes`);
    return decodeEtc1sSlice(g, levelBytes, offset, offset + length, blocksX, blocksY, (m) => fail(`level ${level}'s ${which} slice: ${m}`));
  };
  // The slices are read before the texels are allocated: a damaged one fails first.
  const rgb = slice(image.rgbOffset, image.rgbLength, 'first');
  const alpha = slices === 2 ? slice(image.alphaOffset, image.alphaLength, 'second') : null;
  const out = new Uint8Array(width * height * 4);
  etc1sTexels(g, rgb, blocksX, width, height, out, false);
  if (alpha !== null) etc1sTexels(g, alpha, blocksX, width, height, out, true);
  else for (let i = 3; i < out.length; i += 4) out[i] = 255;
  return out;
}
