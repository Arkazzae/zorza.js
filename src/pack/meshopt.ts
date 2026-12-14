// Decoder for glTF buffer views compressed with EXT_meshopt_compression or
// KHR_meshopt_compression, written from the two Khronos extension texts. It
// runs in the packer only: a decoded view is handed to the GLB reader as if
// the file had stored it uncompressed.
//
// Modes: ATTRIBUTES (version 0, header 0xa0; and version 1, header 0xa1, for
// KHR only), TRIANGLES (0xe1) and INDICES (0xd1). Filters after ATTRIBUTES:
// NONE, OCTAHEDRAL, QUATERNION, EXPONENTIAL, and COLOR for KHR only. A mode,
// filter or attribute version that the view's own extension does not define
// is refused.
//
// Every input is untrusted. count, byteStride, the mode's and the filter's
// stride rules, the parent view's length and the encoded length (between the
// least and the most a stream of that many elements can take) are checked
// before the output is allocated; the output is exactly count × byteStride
// bytes and at most MAX_DECODED_BYTES. Every read is bounded by the start of
// the stream's tail, every loop by count, byteStride or a constant, and a
// stream must end exactly at its tail. Failures call `fail`, which the GLB
// reader turns into a GlbError naming the file and the buffer view.
//
// Details the texts leave open, and how each was settled. "Vectors" are the
// black-box reference streams in test/pack/meshopt-vectors.ts: the public
// meshoptimizer npm package, version 1.3.0, run through its exported encoder
// and decoder functions on our own geometry; its source was not read.
//  1. The literal run (version 1, control mode 3) of a block whose element
//     count is not a multiple of 16 holds one byte per element of the block
//     (blockElements bytes), not one per element of its rounded-up groups.
//     Settled by vectors: 33 literal runs in partial blocks (of 21, 37, 63
//     and 91 elements) decode only this way.
//  2. Version 1 channel mode 2 (XOR): the texts give rotate(v, r), a left
//     rotation, as applied when the deltas are computed, and leave open which
//     way the decoder turns. The decoder rotates the stored delta right by r
//     and XORs it with the previous value. Settled by vectors with rotations
//     1 and 4 (a left turn misdecodes both).
//  3. Where the tail padding sits. EXT says the baseline is "padded to 32
//     bytes"; KHR puts the zero padding before the tail block, so the tail
//     block (baseline, then channel modes in version 1) ends the stream.
//     Taken from KHR for both, as KHR calls version 0 identical to EXT.
//     Confirmed by vectors with 4-, 8-, 12-, 16- and 64-byte strides.
//  4. EXT writes the 4-bit packing as (delta1 << 0) | (delta1 << 4); KHR and
//     the worked example in both texts put delta0 in the high nibble.
//  5. Bytes left between the last block, triangle or index and the tail: KHR
//     calls the stream invalid, EXT says nothing. Refused for both. A
//     varint longer than 5 bytes, and a triangle that reads an edge or vertex
//     FIFO entry never written, are refused for both on the same grounds
//     (KHR states them; EXT leaves the FIFO's first contents undefined).
//  6. ATTRIBUTES byteStride: KHR requires 4 to 256; EXT says divisible by 4
//     and at most 256, which would admit 0. 4 to 256 for both.
//  7. The parent view's byteStride must match the extension's in EXT; KHR
//     dropped that rule. Checked for EXT only.
//  8. Arithmetic follows the pseudocode's types read as C. OCTAHEDRAL and
//     COLOR compute in 32-bit floats throughout (Math.fround after every
//     operation, which double arithmetic followed by rounding reproduces
//     exactly for +, −, ×, ÷ and sqrt). QUATERNION does too, except its
//     final `x * 32767.0`, a float times a double literal, which C forms in
//     doubles; the 1.3.0 decoder, run as a black box on 20,000 random valid
//     inputs, agrees with that reading more often (40 against 70 of 80,000
//     values off by one). `round` rounds halves away from zero, as KHR states
//     and as C's round does. The texts allow one unit in the last place for
//     these three filters, and the 1.3.0 reference uses it: on the same kind
//     of inputs at most one 16-bit value in a thousand differs from ours by
//     one, where ours is the pseudocode evaluated exactly; 8-bit outputs
//     agree. One vector shows such a value (test/pack/meshopt.test.ts lists
//     it). EXPONENTIAL is
//     exact, as KHR requires: 2^e × m is formed in doubles and fits a
//     float32 for every e in the valid range [−100, 100].
//  9. Filter inputs whose result the texts leave unspecified (a zero "one",
//     a colour with alpha 0, values past ±max) decode without throwing:
//     results saturate to the output type and a NaN becomes 0.

/** The two extensions this module decodes. */
export const MESHOPT_EXTENSIONS = ['EXT_meshopt_compression', 'KHR_meshopt_compression'] as const;
export type MeshoptExtension = (typeof MESHOPT_EXTENSIONS)[number];

/** One compressed buffer view as the GLB reader finds it. Fields are as in the JSON and are checked here. */
export interface MeshoptView {
  /** Which extension compressed the view. EXT defines attribute version 0 and four filters; KHR adds version 1 and COLOR. */
  extension: MeshoptExtension;
  /** The compressed bytes: the extension's buffer, byteOffset and byteLength. */
  data: Uint8Array;
  count: unknown;
  byteStride: unknown;
  mode: unknown;
  /** undefined means NONE. */
  filter: unknown;
  /** The parent bufferView's byteLength, which must be count × byteStride. */
  viewByteLength: unknown;
  /** The parent bufferView's byteStride, undefined when it has none. */
  viewByteStride: unknown;
}

/** The most bytes one view may decode to: an accessor of 2^26 elements (the reader's limit) of 16 bytes. */
export const MAX_DECODED_BYTES = 1 << 30;

const separator = ' or ';
const MODES = ['ATTRIBUTES', 'TRIANGLES', 'INDICES'];
const FILTERS: Record<MeshoptExtension, readonly string[]> = {
  EXT_meshopt_compression: ['NONE', 'OCTAHEDRAL', 'QUATERNION', 'EXPONENTIAL'],
  KHR_meshopt_compression: ['NONE', 'OCTAHEDRAL', 'QUATERNION', 'EXPONENTIAL', 'COLOR'],
};
/** byteStride values each filter allows (EXPONENTIAL: any ATTRIBUTES stride, all multiples of 4). */
const FILTER_STRIDES: Record<string, readonly number[] | null> = {
  NONE: null, EXPONENTIAL: null, OCTAHEDRAL: [4, 8], QUATERNION: [8], COLOR: [4, 8],
};

const ATTRIBUTES_V0 = 0xa0;
const ATTRIBUTES_V1 = 0xa1;
const TRIANGLES_HEADER = 0xe1;
const INDICES_HEADER = 0xd1;
const TRIANGLES_TAIL = 16;
const INDICES_TAIL = 4;

type Fail = (message: string) => never;

const hex = (b: number): string => `0x${b.toString(16).padStart(2, '0')}`;
const show = (v: unknown): string => (typeof v === 'string' ? `'${v}'` : String(v));

/**
 * Checks a compressed view against the extension's rules and decodes it to count × byteStride bytes, filters
 * applied. Throws through `fail` (which must not return) on anything the specification does not allow.
 */
export function decodeMeshopt(view: MeshoptView, fail: Fail): Uint8Array {
  const { extension, data } = view;
  const mode = view.mode;
  if (typeof mode !== 'string' || !MODES.includes(mode)) fail(`mode ${show(mode)} is not ATTRIBUTES, TRIANGLES or INDICES`);
  const filter = view.filter === undefined ? 'NONE' : view.filter;
  const filters = FILTERS[extension];
  if (typeof filter !== 'string' || !filters.includes(filter)) {
    fail(`filter ${show(filter)} is not one that ${extension} defines (${filters.join(', ')})`);
  }
  const count = view.count, stride = view.byteStride;
  if (!Number.isSafeInteger(count) || (count as number) < 0) fail(`count ${show(count)} is not a non-negative integer`);
  if (!Number.isSafeInteger(stride) || (stride as number) < 1) fail(`byteStride ${show(stride)} is not a positive integer`);
  const n = count as number, s = stride as number;
  if (mode === 'ATTRIBUTES') {
    if (s % 4 !== 0 || s > 256) fail(`byteStride ${s} is not a multiple of 4 from 4 to 256, as ATTRIBUTES requires`);
  } else {
    if (s !== 2 && s !== 4) fail(`byteStride ${s} is not 2 or 4, as ${mode} requires`);
    if (filter !== 'NONE') fail(`filter ${filter} is not allowed with mode ${mode} (only NONE)`);
    if (mode === 'TRIANGLES' && n % 3 !== 0) fail(`count ${n} is not a multiple of 3, as TRIANGLES requires`);
  }
  const strides = FILTER_STRIDES[filter as string];
  if (strides && !strides.includes(s)) fail(`filter ${filter} needs byteStride ${strides.join(separator)}, not ${s}`);
  if (extension === 'EXT_meshopt_compression' && view.viewByteStride !== undefined && view.viewByteStride !== s) {
    fail(`byteStride ${s} differs from the bufferView's byteStride ${show(view.viewByteStride)}`);
  }
  const size = n * s;
  if (view.viewByteLength !== size) fail(`count ${n} × byteStride ${s} is ${size} bytes, but the bufferView's byteLength is ${show(view.viewByteLength)}`);
  if (size > MAX_DECODED_BYTES) fail(`decodes to ${size} bytes, more than the packer reads from one view (${MAX_DECODED_BYTES})`);
  if (data.length === 0) fail('has no compressed bytes (byteLength 0)');

  const header = data[0];
  let version = 0;
  let bounds: [number, number];
  if (mode === 'ATTRIBUTES') {
    if (header === ATTRIBUTES_V1 && extension === 'EXT_meshopt_compression') {
      fail('uses attribute stream version 1 (header byte 0xa1), which only KHR_meshopt_compression defines');
    }
    if (header !== ATTRIBUTES_V0 && header !== ATTRIBUTES_V1) {
      fail(`attribute stream header byte ${hex(header)} is not ${extension === 'EXT_meshopt_compression' ? '0xa0' : '0xa0 or 0xa1'}`);
    }
    version = header === ATTRIBUTES_V1 ? 1 : 0;
    bounds = attributeBounds(n, s, version);
  } else if (mode === 'TRIANGLES') {
    if (header !== TRIANGLES_HEADER) fail(`triangle stream header byte ${hex(header)} is not 0xe1`);
    const t = n / 3;
    bounds = [1 + t + TRIANGLES_TAIL, 1 + t * 17 + TRIANGLES_TAIL];
  } else {
    if (header !== INDICES_HEADER) fail(`index stream header byte ${hex(header)} is not 0xd1`);
    bounds = [1 + n + INDICES_TAIL, 1 + n * 5 + INDICES_TAIL];
  }
  if (data.length < bounds[0]) {
    fail(`${data.length} compressed bytes cannot hold ${n} elements of ${s} bytes in mode ${mode} (it takes at least ${bounds[0]})`);
  }
  if (data.length > bounds[1]) {
    fail(`${data.length} compressed bytes are more than ${n} elements of ${s} bytes can take in mode ${mode} (at most ${bounds[1]})`);
  }

  const out = new Uint8Array(size);
  if (mode === 'ATTRIBUTES') {
    decodeAttributes(data, n, s, version, out, fail);
    const dv = new DataView(out.buffer);
    if (filter === 'OCTAHEDRAL') octahedral(dv, n, s);
    else if (filter === 'QUATERNION') quaternion(dv, n);
    else if (filter === 'EXPONENTIAL') exponential(dv, size);
    else if (filter === 'COLOR') color(dv, n, s);
  } else if (mode === 'TRIANGLES') {
    decodeTriangles(data, n, s, out, fail);
  } else {
    decodeIndices(data, n, s, out, fail);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Mode 0: attributes

function maxBlockElements(stride: number): number {
  return Math.min(Math.floor(8192 / stride) & ~15, 256);
}

function attributeTail(stride: number, version: number): { block: number; size: number } {
  const block = stride + (version === 1 ? stride / 4 : 0);
  return { block, size: Math.max(block, version === 1 ? 24 : 32) };
}

/** The least and the most bytes an attribute stream of `count` elements can take. */
function attributeBounds(count: number, stride: number, version: number): [number, number] {
  const perBlock = (elements: number): [number, number] => {
    if (elements === 0) return [0, 0];
    const groups = Math.ceil(elements / 16);
    const headers = Math.ceil(groups / 4);
    // Most: every byte with group headers and 4-bit deltas that are all sentinels (8 + 16 bytes a group).
    const most = stride * (headers + groups * 24);
    // Least: version 0 needs the group headers of every byte; version 1 can mark every byte all-zero.
    return version === 1 ? [stride / 4, stride / 4 + most] : [stride * headers, most];
  };
  const per = maxBlockElements(stride);
  const full = Math.floor(count / per);
  const [fullMin, fullMax] = perBlock(per);
  const [restMin, restMax] = perBlock(count - full * per);
  const tail = attributeTail(stride, version).size;
  return [1 + full * fullMin + restMin + tail, 1 + full * fullMax + restMax + tail];
}

/** Bit widths of the four group header values: version 0, then version 1 control modes 0 and 1. */
const BITS_V0 = [0, 2, 4, 8];
const BITS_V1 = [[0, 1, 2, 4], [1, 2, 4, 8]];

function decodeAttributes(data: Uint8Array, count: number, stride: number, version: number, out: Uint8Array, fail: Fail): void {
  const channels = stride / 4;
  const tail = attributeTail(stride, version);
  // Blocks may read up to `end`; the tail block closes the stream.
  const end = data.length - tail.size;
  const tailAt = data.length - tail.block;
  const last = data.slice(tailAt, tailAt + stride);
  const channelModes = new Uint8Array(channels);
  if (version === 1) {
    for (let c = 0; c < channels; c++) {
      const m = data[tailAt + stride + c];
      const kind = m & 15;
      if (kind > 2) fail(`channel ${c} has mode ${kind}; version 1 defines modes 0, 1 and 2`);
      if (kind < 2 && m >> 4 !== 0) fail(`channel ${c} has mode ${kind} with rotation ${m >> 4}; only mode 2 rotates`);
      channelModes[c] = m;
    }
  }
  const per = maxBlockElements(stride);
  // deltas[k * per + i]: the delta byte of byte k of element i of the block (whole groups of 16).
  const deltas = new Uint8Array(per * stride);
  let pos = 1;
  const truncated = (block: number, k: number): never =>
    fail(`attribute stream ends early: block ${block}, byte ${k} of the element reads past byte ${end}, where the tail starts`);
  for (let start = 0, block = 0; start < count; start += per, block++) {
    const elements = Math.min(count - start, per);
    const groups = (elements + 15) >> 4;
    const control = pos;
    if (version === 1) {
      pos += channels;
      if (pos > end) truncated(block, 0);
    }
    for (let k = 0; k < stride; k++) {
      const row = k * per;
      const cm = version === 1 ? (data[control + (k >> 2)] >> ((k & 3) << 1)) & 3 : -1;
      if (cm === 2) {
        deltas.fill(0, row, row + groups * 16);
        continue;
      }
      if (cm === 3) {
        // A literal run: one delta byte per element of the block, the last group not rounded up (note 1).
        if (pos + elements > end) truncated(block, k);
        deltas.set(data.subarray(pos, pos + elements), row);
        pos += elements;
        continue;
      }
      const bits = cm < 0 ? BITS_V0 : BITS_V1[cm];
      const headers = pos;
      pos += (groups + 3) >> 2;
      if (pos > end) truncated(block, k);
      for (let g = 0; g < groups; g++) {
        const width = bits[(data[headers + (g >> 2)] >> ((g & 3) << 1)) & 3];
        const at = row + g * 16;
        if (width === 0) {
          deltas.fill(0, at, at + 16);
        } else if (width === 8) {
          if (pos + 16 > end) truncated(block, k);
          deltas.set(data.subarray(pos, pos + 16), at);
          pos += 16;
        } else {
          // 16 packed deltas, then one whole byte for each that has all its bits set (the sentinel).
          const packed = width * 2;
          if (pos + packed > end) truncated(block, k);
          const sentinel = (1 << width) - 1;
          let extra = pos + packed;
          for (let i = 0; i < 16; i++) {
            let v: number;
            if (width === 1) v = (data[pos + (i >> 3)] >> (i & 7)) & 1;
            else if (width === 2) v = (data[pos + (i >> 2)] >> (6 - ((i & 3) << 1))) & 3;
            else v = (data[pos + (i >> 1)] >> (4 - ((i & 1) << 2))) & 15;
            if (v === sentinel) {
              if (extra >= end) truncated(block, k);
              v = data[extra++];
            }
            deltas[at + i] = v;
          }
          pos = extra;
        }
      }
    }
    // Add the deltas channel by channel: bytes (mode 0), 16-bit values (mode 1) or 32-bit XOR (mode 2).
    for (let c = 0; c < channels; c++) {
      const kind = channelModes[c] & 15;
      const k = c * 4;
      const r0 = k * per, r1 = r0 + per, r2 = r1 + per, r3 = r2 + per;
      for (let i = 0; i < elements; i++) {
        if (kind === 0) {
          last[k] += unzigzag8(deltas[r0 + i]);
          last[k + 1] += unzigzag8(deltas[r1 + i]);
          last[k + 2] += unzigzag8(deltas[r2 + i]);
          last[k + 3] += unzigzag8(deltas[r3 + i]);
        } else if (kind === 1) {
          const lo = (last[k] | (last[k + 1] << 8)) + unzigzag16(deltas[r0 + i] | (deltas[r1 + i] << 8));
          const hi = (last[k + 2] | (last[k + 3] << 8)) + unzigzag16(deltas[r2 + i] | (deltas[r3 + i] << 8));
          last[k] = lo;
          last[k + 1] = lo >> 8;
          last[k + 2] = hi;
          last[k + 3] = hi >> 8;
        } else {
          const d = deltas[r0 + i] | (deltas[r1 + i] << 8) | (deltas[r2 + i] << 16) | (deltas[r3 + i] << 24);
          const x = (last[k] | (last[k + 1] << 8) | (last[k + 2] << 16) | (last[k + 3] << 24)) ^ rotateRight(d, channelModes[c] >> 4);
          last[k] = x;
          last[k + 1] = x >> 8;
          last[k + 2] = x >> 16;
          last[k + 3] = x >> 24;
        }
        const o = (start + i) * stride + k;
        out[o] = last[k];
        out[o + 1] = last[k + 1];
        out[o + 2] = last[k + 2];
        out[o + 3] = last[k + 3];
      }
    }
  }
  if (pos !== end) fail(`attribute stream has ${end - pos} unread bytes before its tail`);
}

/** Zigzag decoding of a byte delta; the caller's Uint8Array store wraps the sum. */
function unzigzag8(v: number): number {
  return (v >> 1) ^ -(v & 1);
}

function unzigzag16(v: number): number {
  return (v >>> 1) ^ -(v & 1);
}

/** Undoes the KHR text's rotate(v, r), a left rotation of a 32-bit value (note 2). */
function rotateRight(v: number, r: number): number {
  return (v >>> r) | (v << ((32 - r) & 31));
}

// ---------------------------------------------------------------------------
// Mode 1: triangles, mode 2: indices

/** Reads an unsigned LEB128 value of 1 to 5 bytes from data[pos.at] below `end`; bits past 32 are dropped. */
function varint(data: Uint8Array, pos: { at: number }, end: number, what: string, fail: Fail): number {
  let v = 0;
  for (let shift = 0; shift < 35; shift += 7) {
    if (pos.at >= end) fail(`${what} stream ends early: a varint runs into the tail at byte ${end}`);
    const b = data[pos.at++];
    v |= (b & 0x7f) << shift;
    if (b < 0x80) return v >>> 0;
  }
  return fail(`${what} stream has a varint longer than 5 bytes ending at byte ${pos.at}`);
}

function decodeTriangles(data: Uint8Array, count: number, stride: number, out: Uint8Array, fail: Fail): void {
  const triangles = count / 3;
  const tail = data.length - TRIANGLES_TAIL;
  for (let i = 0; i < TRIANGLES_TAIL; i++) {
    const b = data[tail + i];
    if ((b & 15) === 15 || b >> 4 === 15 || (i >= 14 && b !== 0)) {
      fail(`triangle stream code table (its last 16 bytes) has ${hex(b)} at ${i}; it must end in two zeros and hold no nibble 0xf`);
    }
  }
  const dv = new DataView(out.buffer);
  const write = stride === 2
    ? (i: number, v: number) => dv.setUint16(i * 2, v, true)
    : (i: number, v: number) => dv.setUint32(i * 4, v, true);
  const edges = new Uint32Array(32);
  const vertices = new Uint32Array(16);
  let edgeCount = 0, vertexCount = 0;
  let next = 0, last = 0;
  const pos = { at: 1 + triangles };
  let t = 0;
  const edge = (x: number): number => {
    if (x >= Math.min(edgeCount, 16)) fail(`triangle ${t} reads entry ${x} of the edge FIFO, which holds ${Math.min(edgeCount, 16)}`);
    return ((edgeCount - 1 - x) & 15) * 2;
  };
  const vertex = (y: number): number => {
    if (y >= Math.min(vertexCount, 16)) fail(`triangle ${t} reads entry ${y} of the vertex FIFO, which holds ${Math.min(vertexCount, 16)}`);
    return vertices[(vertexCount - 1 - y) & 15];
  };
  const pushEdge = (a: number, b: number): void => {
    const e = (edgeCount++ & 15) * 2;
    edges[e] = a;
    edges[e + 1] = b;
  };
  const pushVertex = (v: number): void => {
    vertices[vertexCount++ & 15] = v;
  };
  const index = (): number => {
    const v = varint(data, pos, tail, 'triangle', fail);
    last = (last + ((v >>> 1) ^ -(v & 1))) >>> 0;
    return last;
  };
  for (; t < triangles; t++) {
    const code = data[1 + t];
    const hi = code >> 4, lo = code & 15;
    let a: number, b: number, c: number;
    if (hi < 15) {
      // A recent edge and a third vertex: the next new one, a recent one, one beside `last` or an explicit one.
      const e = edge(hi);
      a = edges[e];
      b = edges[e + 1];
      if (lo === 0) {
        c = next;
        next = (next + 1) >>> 0;
        pushVertex(c);
      } else if (lo < 13) {
        c = vertex(lo);
      } else if (lo < 15) {
        c = last = (lo === 13 ? last - 1 : last + 1) >>> 0;
        pushVertex(c);
      } else {
        c = index();
        pushVertex(c);
      }
      pushEdge(c, b);
      pushEdge(a, c);
    } else {
      let zw: number;
      if (lo < 14) {
        zw = data[tail + lo];
      } else {
        if (pos.at >= tail) fail(`triangle stream ends early: triangle ${t} reads past byte ${tail}, where the tail starts`);
        zw = data[pos.at++];
        if (zw === 0) next = 0;
      }
      const z = zw >> 4, w = zw & 15;
      if (lo === 15) {
        a = index();
      } else {
        a = next;
        next = (next + 1) >>> 0;
      }
      if (z === 0) {
        b = next;
        next = (next + 1) >>> 0;
      } else {
        b = z < 15 ? vertex(z - 1) : index();
      }
      if (w === 0) {
        c = next;
        next = (next + 1) >>> 0;
      } else {
        c = w < 15 ? vertex(w - 1) : index();
      }
      pushEdge(b, a);
      pushEdge(c, b);
      pushEdge(a, c);
      pushVertex(a);
      if (z === 0 || z === 15) pushVertex(b);
      if (w === 0 || w === 15) pushVertex(c);
    }
    write(t * 3, a);
    write(t * 3 + 1, b);
    write(t * 3 + 2, c);
  }
  if (pos.at !== tail) fail(`triangle stream has ${tail - pos.at} unread bytes of extra data before its tail`);
}

function decodeIndices(data: Uint8Array, count: number, stride: number, out: Uint8Array, fail: Fail): void {
  const tail = data.length - INDICES_TAIL;
  const dv = new DataView(out.buffer);
  const base = [0, 0];
  const pos = { at: 1 };
  for (let i = 0; i < count; i++) {
    const v = varint(data, pos, tail, 'index', fail);
    const b = v & 1;
    base[b] = (base[b] + ((v >>> 2) ^ -((v >>> 1) & 1))) >>> 0;
    if (stride === 2) dv.setUint16(i * 2, base[b], true);
    else dv.setUint32(i * 4, base[b], true);
  }
  if (pos.at !== tail) fail(`index stream has ${tail - pos.at} unread bytes before its tail`);
}

// ---------------------------------------------------------------------------
// Filters, applied in place after the attribute decoder

const f32 = Math.fround;

/** Rounds halves away from zero (Math.round rounds them up). */
function round(v: number): number {
  return v < 0 ? -Math.round(-v) : Math.round(v);
}

/** Saturates to [lo, hi]; a NaN passes and is stored as 0 by the typed array. */
function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** |t| with the sign of x, sign of zero included (C99 copysign). */
function copysign(t: number, x: number): number {
  return x < 0 || Object.is(x, -0) ? -Math.abs(t) : Math.abs(t);
}

function octahedral(dv: DataView, count: number, stride: number): void {
  const wide = stride === 8;
  const max = wide ? 32767 : 127;
  const get = wide ? (p: number) => dv.getInt16(p, true) : (p: number) => dv.getInt8(p);
  const set = wide ? (p: number, v: number) => dv.setInt16(p, v, true) : (p: number, v: number) => dv.setInt8(p, v);
  const c = stride / 4;
  for (let i = 0; i < count; i++) {
    const p = i * stride;
    const one = get(p + 2 * c);
    let x = f32(get(p) / one);
    let y = f32(get(p + c) / one);
    let z = f32(f32(1 - Math.abs(x)) - Math.abs(y));
    const t = Math.min(z, 0);
    x = f32(x - copysign(t, x));
    y = f32(y - copysign(t, y));
    const len = f32(Math.sqrt(f32(f32(f32(x * x) + f32(y * y)) + f32(z * z))));
    x = f32(x / len);
    y = f32(y / len);
    z = f32(z / len);
    set(p, clamp(round(f32(x * max)), -max, max));
    set(p + c, clamp(round(f32(y * max)), -max, max));
    set(p + 2 * c, clamp(round(f32(z * max)), -max, max));
  }
}

function quaternion(dv: DataView, count: number): void {
  const range = f32(1 / Math.sqrt(2));
  for (let i = 0; i < count; i++) {
    const p = i * 8;
    const last = dv.getInt16(p + 6, true);
    const one = last | 3;
    const x = f32(f32(dv.getInt16(p, true) / one) * range);
    const y = f32(f32(dv.getInt16(p + 2, true) / one) * range);
    const z = f32(f32(dv.getInt16(p + 4, true) / one) * range);
    const w = f32(Math.sqrt(Math.max(0, f32(f32(f32(1 - f32(x * x)) - f32(y * y)) - f32(z * z)))));
    const m = last & 3;
    // `round(x * 32767.0)`: a float times a double literal, formed in doubles (note 8).
    dv.setInt16(p + ((m + 1) & 3) * 2, clamp(round(x * 32767), -32767, 32767), true);
    dv.setInt16(p + ((m + 2) & 3) * 2, clamp(round(y * 32767), -32767, 32767), true);
    dv.setInt16(p + ((m + 3) & 3) * 2, clamp(round(z * 32767), -32767, 32767), true);
    dv.setInt16(p + m * 2, clamp(round(w * 32767), -32767, 32767), true);
  }
}

function exponential(dv: DataView, size: number): void {
  for (let p = 0; p < size; p += 4) {
    const v = dv.getInt32(p, true);
    dv.setFloat32(p, Math.pow(2, v >> 24) * ((v << 8) >> 8), true);
  }
}

function color(dv: DataView, count: number, stride: number): void {
  const wide = stride === 8;
  const max = wide ? 65535 : 255;
  const get = wide ? (p: number) => dv.getUint16(p, true) : (p: number) => dv.getUint8(p);
  const getSigned = wide ? (p: number) => dv.getInt16(p, true) : (p: number) => dv.getInt8(p);
  const set = wide ? (p: number, v: number) => dv.setUint16(p, v, true) : (p: number, v: number) => dv.setUint8(p, v);
  const c = stride / 4;
  for (let i = 0; i < count; i++) {
    const p = i * stride;
    const alpha = get(p + 3 * c);
    // The alpha component's top set bit gives K: `as` is 2^K − 1.
    const as = alpha === 0 ? 0 : 2 ** (32 - Math.clz32(alpha)) - 1;
    const y = get(p), co = getSigned(p + c), cg = getSigned(p + 2 * c);
    const r = y + co - cg;
    const g = y + cg;
    const b = y - co - cg;
    let a = alpha & (as >> 1);
    a = (a << 1) | (a & 1);
    const ss = f32(max / as);
    set(p, clamp(round(f32(r * ss)), 0, max));
    set(p + c, clamp(round(f32(g * ss)), 0, max));
    set(p + 2 * c, clamp(round(f32(b * ss)), 0, max));
    set(p + 3 * c, clamp(round(f32(a * ss)), 0, max));
  }
}
