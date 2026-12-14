// Test-side writer for the meshopt bitstreams, written from the
// EXT_meshopt_compression and KHR_meshopt_compression texts (version 0
// attribute streams, triangle and index streams, and the four filters' inputs)
// independently of src/pack/meshopt.ts, so round trips check the decoder
// against the specification rather than against itself. Also rewrites a GLB so
// chosen buffer views are stored compressed behind a fallback buffer.

/** Elements per attribute block for a stride (the texts' maxBlockElements). */
export function blockElements(stride: number): number {
  return Math.min(Math.floor(8192 / stride) & ~15, 256);
}

/** Zigzag code of a signed 8-bit difference. */
function zigzag8(d: number): number {
  const s = (d << 24) >> 24;
  return ((s << 1) ^ (s >> 7)) & 255;
}

export interface AttributeOptions {
  /** Header value (0 zero, 1 two-bit, 2 four-bit, 3 bytes) for group g of byte k of block b; the smallest when undefined or unable. */
  choose?: (b: number, k: number, g: number) => number | undefined;
  /** The tail's baseline element; the first element by default (zeros when there is none). */
  baseline?: Uint8Array;
}

/** A version 0 attribute stream (header 0xa0) of `count` elements of `stride` bytes. */
export function encodeAttributes(src: Uint8Array, count: number, stride: number, options: AttributeOptions = {}): Uint8Array {
  if (stride % 4 !== 0 || stride < 4 || stride > 256 || src.length < count * stride) throw new Error('bad attribute layout');
  const out: number[] = [0xa0];
  const baseline = options.baseline ?? (count > 0 ? src.slice(0, stride) : new Uint8Array(stride));
  const prev = baseline.slice();
  const per = blockElements(stride);
  for (let start = 0, b = 0; start < count; start += per, b++) {
    const n = Math.min(count - start, per);
    const groups = Math.ceil(n / 16);
    for (let k = 0; k < stride; k++) {
      const deltas = new Uint8Array(groups * 16);
      let p = prev[k];
      for (let i = 0; i < n; i++) {
        const v = src[(start + i) * stride + k];
        deltas[i] = zigzag8(v - p);
        p = v;
      }
      const headerAt = out.length;
      for (let h = 0; h < Math.ceil(groups / 4); h++) out.push(0);
      for (let g = 0; g < groups; g++) {
        const d = deltas.subarray(g * 16, g * 16 + 16);
        const zero = d.every((v) => v === 0);
        const sizes = [zero ? 0 : Infinity, 4 + d.filter((v) => v >= 3).length, 8 + d.filter((v) => v >= 15).length, 16];
        let mode = sizes.indexOf(Math.min(...sizes));
        const forced = options.choose?.(b, k, g);
        if (forced !== undefined && sizes[forced] !== Infinity) mode = forced;
        out[headerAt + (g >> 2)] |= mode << ((g & 3) * 2);
        if (mode === 3) out.push(...d);
        else if (mode !== 0) {
          const bits = mode === 1 ? 2 : 4, sentinel = (1 << bits) - 1, extra: number[] = [];
          for (let j = 0; j < (16 * bits) / 8; j++) {
            let byte = 0;
            for (let t = 0; t < 8 / bits; t++) {
              const v = d[j * (8 / bits) + t];
              const code = v >= sentinel ? sentinel : v;
              if (code === sentinel) extra.push(v);
              byte |= code << (8 - bits * (t + 1));
            }
            out.push(byte);
          }
          out.push(...extra);
        }
      }
    }
    prev.set(src.subarray((start + n - 1) * stride, (start + n) * stride));
  }
  for (let i = stride; i < 32; i++) out.push(0);
  out.push(...baseline);
  return Uint8Array.from(out);
}

function leb128(out: number[], v: number): void {
  v >>>= 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

/** The code table used unless a test gives its own: (Z, W) pairs, no 0xf nibble, two zero bytes at the end. */
export const CODE_TABLE = Uint8Array.from([0x00, 0x01, 0x10, 0x02, 0x20, 0x11, 0x12, 0x21, 0x03, 0x30, 0x13, 0x31, 0x22, 0x23, 0, 0]);

export interface TriangleOptions {
  /** Let triangles turn (abc, bca, cab) to reuse an edge; the decoded list then holds the turned triangles. */
  rotate?: boolean;
  codeTable?: Uint8Array;
  /** Never use these codes' families: 'edge' (0xX?), 'table' (0xfY), so the others get exercised. */
  avoid?: ('edge' | 'table')[];
}

/** A triangle stream (header 0xe1) and the index list it decodes to (equal to the input unless triangles turned). */
export function encodeTriangles(indices: ArrayLike<number>, options: TriangleOptions = {}): { data: Uint8Array; decoded: Uint32Array } {
  const table = options.codeTable ?? CODE_TABLE;
  const codes: number[] = [], extra: number[] = [];
  const decoded = new Uint32Array(indices.length);
  const edges: [number, number][] = [], vertices: number[] = [];
  let next = 0, last = 0;
  const pushEdge = (a: number, b: number) => { edges.unshift([a, b]); edges.length = Math.min(edges.length, 16); };
  const pushVertex = (v: number) => { vertices.unshift(v); vertices.length = Math.min(vertices.length, 16); };
  const index = (v: number) => {
    const d = (v - last) | 0;
    leb128(extra, ((d << 1) ^ (d >> 31)) >>> 0);
    last = v >>> 0;
  };
  for (let t = 0; t < indices.length / 3; t++) {
    const tri = [indices[t * 3] >>> 0, indices[t * 3 + 1] >>> 0, indices[t * 3 + 2] >>> 0];
    const turns = options.rotate ? [0, 1, 2] : [0];
    let done = false;
    // A recent edge and a third vertex.
    if (!options.avoid?.includes('edge')) {
      for (const r of turns) {
        const [a, b, c] = [tri[r], tri[(r + 1) % 3], tri[(r + 2) % 3]];
        const x = edges.findIndex((e) => e[0] === a && e[1] === b);
        if (x < 0 || x > 14) continue;
        const y = vertices.indexOf(c, 1);
        if (c === next) {
          codes.push(x << 4);
          next = (next + 1) >>> 0;
          pushVertex(c);
        } else if (y >= 1 && y <= 12) {
          codes.push((x << 4) | y);
        } else if (c === ((last - 1) >>> 0) || c === ((last + 1) >>> 0)) {
          codes.push((x << 4) | (c === ((last - 1) >>> 0) ? 13 : 14));
          last = c;
          pushVertex(c);
        } else {
          codes.push((x << 4) | 15);
          index(c);
          pushVertex(c);
        }
        pushEdge(c, b);
        pushEdge(a, c);
        decoded.set([a, b, c], t * 3);
        done = true;
        break;
      }
    }
    if (done) continue;
    // Three vertices from the code table: a is next, b and c next or recent.
    if (!options.avoid?.includes('table')) {
      for (const r of turns) {
        const [a, b, c] = [tri[r], tri[(r + 1) % 3], tri[(r + 2) % 3]];
        if (a !== next) continue;
        let n = (next + 1) >>> 0;
        const zb = b === n ? 0 : vertices.indexOf(b) + 1;
        if (zb === 0 && b !== n) continue;
        if (zb === 0) n = (n + 1) >>> 0;
        const wc = c === n ? 0 : vertices.indexOf(c) + 1;
        if (wc === 0 && c !== n) continue;
        const y = Array.from(table.subarray(0, 14)).indexOf((zb << 4) | wc);
        if (zb > 14 || wc > 14 || y < 0) continue;
        codes.push(0xf0 | y);
        next = wc === 0 ? (n + 1) >>> 0 : n;
        pushEdge(b, a);
        pushEdge(c, b);
        pushEdge(a, c);
        pushVertex(a);
        if (zb === 0) pushVertex(b);
        if (wc === 0) pushVertex(c);
        decoded.set([a, b, c], t * 3);
        done = true;
        break;
      }
    }
    if (done) continue;
    // Explicit: 0xfe when a is next, else 0xff; b and c next, recent (Z, W < 15) or explicit (15).
    const [a, b, c] = tri;
    const restart = a === 0 && b === 1 && c === 2 && next !== 0;
    if (restart) next = 0;
    const fe = a === next;
    let n = fe ? (next + 1) >>> 0 : next;
    let z = b === n ? 0 : vertices.indexOf(b) + 1;
    if (z === 0 && b !== n) z = 15;
    if (z > 14 && z !== 15) z = 15;
    if (z === 0) n = (n + 1) >>> 0;
    let w = c === n ? 0 : vertices.indexOf(c) + 1;
    if (w === 0 && c !== n) w = 15;
    if (w > 14 && w !== 15) w = 15;
    // ZW = 0 means "restart next at 0"; outside a restart write c explicitly instead.
    if (z === 0 && w === 0 && !restart && next !== 0) w = 15;
    codes.push(fe ? 0xfe : 0xff);
    extra.push((z << 4) | w);
    if (fe) next = (next + 1) >>> 0;
    else index(a);
    if (z === 0) next = (next + 1) >>> 0;
    else if (z === 15) index(b);
    if (w === 0) next = (next + 1) >>> 0;
    else if (w === 15) index(c);
    pushEdge(b, a);
    pushEdge(c, b);
    pushEdge(a, c);
    pushVertex(a);
    if (z === 0 || z === 15) pushVertex(b);
    if (w === 0 || w === 15) pushVertex(c);
    decoded.set([a, b, c], t * 3);
  }
  return { data: Uint8Array.from([0xe1, ...codes, ...extra, ...table]), decoded };
}

/** An index stream (header 0xd1). With `bimodal`, each index picks the baseline it is closer to. */
export function encodeIndices(indices: ArrayLike<number>, bimodal = false): Uint8Array {
  const out: number[] = [0xd1];
  const base = [0, 0];
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i] >>> 0;
    const d0 = (v - base[0]) | 0, d1 = (v - base[1]) | 0;
    const b = bimodal && Math.abs(d1) < Math.abs(d0) ? 1 : 0;
    const d = b ? d1 : d0;
    if (d < -(2 ** 30) || d >= 2 ** 30) throw new Error(`index delta ${d} does not fit`);
    leb128(out, ((((d << 1) ^ (d >> 31)) << 1) | b) >>> 0);
    base[b] = v;
  }
  out.push(0, 0, 0, 0);
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------
// Filter inputs (what the encoder stores before the attribute codec)

const roundAway = (v: number): number => Math.sign(v) * Math.round(Math.abs(v));

/** OCTAHEDRAL: unit vectors (x, y, z, w per element) as K-bit octahedral components in 8- or 16-bit fields. */
export function octahedralInput(vectors: ArrayLike<number>, count: number, stride: 4 | 8, bits: number): Uint8Array {
  const out = new Uint8Array(count * stride), dv = new DataView(out.buffer);
  const max = (1 << (bits - 1)) - 1, full = stride === 4 ? 127 : 32767;
  for (let i = 0; i < count; i++) {
    const [x, y, z, w] = [0, 1, 2, 3].map((c) => vectors[i * 4 + c]);
    const s = Math.abs(x) + Math.abs(y) + Math.abs(z);
    let u = x / s, v = y / s;
    if (z < 0) [u, v] = [(1 - Math.abs(v)) * (u < 0 ? -1 : 1), (1 - Math.abs(u)) * (v < 0 ? -1 : 1)];
    const q = [roundAway(u * max), roundAway(v * max), max, roundAway(Math.max(-1, Math.min(1, w)) * full)];
    q.forEach((c, k) => (stride === 4 ? dv.setInt8(i * 4 + k, c) : dv.setInt16(i * 8 + k * 2, c, true)));
  }
  return out;
}

/** QUATERNION: unit quaternions (x, y, z, w) as the three smallest components, K-bit, and the largest's index. */
export function quaternionInput(quats: ArrayLike<number>, count: number, bits: number): Uint8Array {
  const out = new Uint8Array(count * 8), dv = new DataView(out.buffer);
  const max = (1 << (bits - 1)) - 1;
  for (let i = 0; i < count; i++) {
    const q = [0, 1, 2, 3].map((c) => quats[i * 4 + c]);
    const l = Math.hypot(...q);
    let m = 0;
    for (let c = 1; c < 4; c++) if (Math.abs(q[c]) > Math.abs(q[m])) m = c;
    const sign = q[m] < 0 ? -1 : 1;
    for (let k = 1; k < 4; k++) dv.setInt16(i * 8 + (k - 1) * 2, roundAway((q[(m + k) & 3] / l) * sign * Math.SQRT2 * max), true);
    dv.setInt16(i * 8 + 6, (max & ~3) | m, true);
  }
  return out;
}

/** EXPONENTIAL: each float as 2^e × m with a signed mantissa of `bits` + 1 bits (bits at most 23), e clamped to [−100, 100]. */
export function exponentialInput(values: ArrayLike<number>, bits: number): Uint8Array {
  const out = new Uint8Array(values.length * 4), dv = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    let e = 0, m = 0;
    if (v !== 0) {
      let top = Math.floor(Math.log2(Math.abs(v)));
      while (Math.abs(v) >= 2 ** (top + 1)) top++;
      while (Math.abs(v) < 2 ** top) top--;
      e = Math.max(-100, Math.min(100, top + 1 - bits));
      m = roundAway(v / 2 ** e);
      if (Math.abs(m) >= 2 ** bits && e < 100) {
        e++;
        m = roundAway(v / 2 ** e);
      }
    }
    dv.setInt32(i * 4, (e << 24) | (m & 0xffffff), true);
  }
  return out;
}

/** COLOR: RGBA in [0, 1] as K-bit YCoCg and a K−1-bit alpha with bit K−1 set, in 8- or 16-bit fields. */
export function colorInput(rgba: ArrayLike<number>, count: number, stride: 4 | 8, bits: number): Uint8Array {
  const out = new Uint8Array(count * stride), dv = new DataView(out.buffer);
  const top = (1 << bits) - 1, smax = (1 << (bits - 1)) - 1;
  for (let i = 0; i < count; i++) {
    const [r, g, b] = [0, 1, 2].map((c) => Math.round(Math.max(0, Math.min(1, rgba[i * 4 + c])) * top));
    let best: number[] = [], err = Infinity;
    // Integer YCoCg with g exact; pick the neighbour whose red and blue come back closest and in range.
    for (const dco of [-1, 0, 1]) for (const dcg of [-1, 0, 1]) {
      const co = Math.max(-smax, Math.min(smax, Math.round((r - b) / 2) + dco));
      const cg = Math.max(-smax, Math.min(smax, Math.round((2 * g - r - b) / 4) + dcg));
      const y = g - cg;
      const rr = y + co - cg, bb = y - co - cg;
      if (y < 0 || y > top || rr < 0 || rr > top || bb < 0 || bb > top) continue;
      const e = Math.abs(rr - r) + Math.abs(bb - b);
      if (e < err) [best, err] = [[y, co, cg], e];
    }
    const alpha = Math.round(Math.max(0, Math.min(1, rgba[i * 4 + 3])) * ((1 << (bits - 1)) - 1)) | (1 << (bits - 1));
    const q = [...best, alpha];
    q.forEach((c, k) => (stride === 4 ? dv.setUint8(i * 4 + k, c & 255) : dv.setUint16(i * 8 + k * 2, c & 0xffff, true)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// GLB rewriting

export function readGlb(glb: Uint8Array): { json: any; bin: Uint8Array } {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLength = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength)));
  const at = 20 + jsonLength;
  const bin = at < glb.length ? glb.slice(at + 8, at + 8 + dv.getUint32(at, true)) : new Uint8Array(0);
  return { json, bin };
}

export function writeGlb(json: any, bin: Uint8Array): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = Math.ceil(text.length / 4) * 4, binLength = Math.ceil(bin.length / 4) * 4;
  const total = 20 + jsonLength + (bin.length ? 8 + binLength : 0);
  const out = new Uint8Array(total), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLength, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonLength);
  out.set(text, 20);
  if (bin.length) {
    dv.setUint32(20 + jsonLength, binLength, true);
    dv.setUint32(24 + jsonLength, 0x004e4942, true);
    out.set(bin, 28 + jsonLength);
  }
  return out;
}

export interface ViewPlan {
  view: number;
  mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
  byteStride: number;
  filter?: string;
  /** The filter's input, encoded in place of the view's own bytes (which a lossless filter would reproduce). */
  source?: Uint8Array;
}

/**
 * The same model with the planned views compressed: compressed streams and the other views in buffer 0 (the BIN
 * chunk), the planned views' parents in buffer 1, a placeholder without bytes as long as the old BIN chunk.
 */
export function meshoptGlb(glb: Uint8Array, extension: 'EXT_meshopt_compression' | 'KHR_meshopt_compression', plans: ViewPlan[], fallback: 'tagged' | 'untagged' = 'tagged'): Uint8Array {
  const { json, bin } = readGlb(glb);
  const parts: Uint8Array[] = [];
  let length = 0;
  const append = (bytes: Uint8Array): number => {
    const at = Math.ceil(length / 4) * 4;
    if (at > length) parts.push(new Uint8Array(at - length));
    parts.push(bytes);
    length = at + bytes.length;
    return at;
  };
  json.bufferViews.forEach((v: any, i: number) => {
    const own = bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
    const plan = plans.find((p) => p.view === i);
    if (!plan) {
      v.byteOffset = append(own);
      return;
    }
    const count = v.byteLength / plan.byteStride;
    const source = plan.source ?? own;
    const data = plan.mode === 'ATTRIBUTES' ? encodeAttributes(source, count, plan.byteStride)
      : plan.mode === 'TRIANGLES' ? encodeTriangles(readIndices(source, plan.byteStride)).data
        : encodeIndices(readIndices(source, plan.byteStride));
    const ext: any = { buffer: 0, byteOffset: append(data), byteLength: data.length, byteStride: plan.byteStride, count, mode: plan.mode };
    if (plan.filter) ext.filter = plan.filter;
    v.buffer = 1;
    v.extensions = { ...(v.extensions ?? {}), [extension]: ext };
  });
  const out = new Uint8Array(Math.ceil(length / 4) * 4);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  const placeholder: any = { byteLength: bin.length };
  if (fallback === 'tagged') placeholder.extensions = { [extension]: { fallback: true } };
  json.buffers = [{ byteLength: out.length }, placeholder];
  json.extensionsUsed = [...new Set([...(json.extensionsUsed ?? []), extension])];
  json.extensionsRequired = [...new Set([...(json.extensionsRequired ?? []), extension])];
  return writeGlb(json, out);
}

/** The model with one view's bytes replaced (same length), as an uncompressed file would store a decoded view. */
export function replaceView(glb: Uint8Array, view: number, bytes: Uint8Array): Uint8Array {
  const { json, bin } = readGlb(glb);
  const v = json.bufferViews[view];
  if (bytes.length !== v.byteLength) throw new Error('replacement has another length');
  bin.set(bytes, v.byteOffset ?? 0);
  return writeGlb(json, bin);
}

function readIndices(bytes: Uint8Array, stride: number): Uint32Array {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Uint32Array.from({ length: bytes.length / stride }, (_, i) => (stride === 2 ? dv.getUint16(i * 2, true) : dv.getUint32(i * 4, true)));
}
