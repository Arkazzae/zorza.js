// Hand-built Draco streams for the hostile-input and boundary tests: the layout of each section follows the Draco
// bitstream specification, with the test-side writers of draco-encode.ts for the entropy-coded parts.
import { encodeRabs, leb128 } from './draco-encode.ts';

/** The 11-byte header of a triangular mesh of bitstream 2.2: method 0 sequential, 1 EdgeBreaker. */
export function header(method: number, flags = 0): number[] {
  return [...new TextEncoder().encode('DRACO'), 2, 2, 1, method, flags & 255, flags >> 8];
}

export function i32(v: number): number[] {
  return [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
}

export function f32(v: number): number[] {
  return Array.from(new Uint8Array(new Float32Array([v]).buffer));
}

/**
 * Raw-scheme DecodeSymbols input whose every symbol is `symbol`: a table where it alone has the whole precision, so
 * the rANS state never changes and any count of symbols costs no data at all.
 */
export function constantSymbols(symbol: number, maxBits = 1): number[] {
  const precisionBits = Math.min(20, Math.max(12, Math.floor((3 * maxBits) / 2)));
  const precision = 1 << precisionBits;
  const table: number[] = [];
  for (let left = symbol; left > 0;) {
    const run = Math.min(64, left);
    table.push(((run - 1) << 2) | 3);
    left -= run;
  }
  if (precision < 1 << 14) table.push(((precision & 0x3f) << 2) | 1, precision >> 6);
  else table.push(((precision & 0x3f) << 2) | 2, (precision >> 6) & 255, precision >> 14);
  return [1, maxBits, ...leb128(symbol + 1), ...table, 1, 0];
}

/**
 * A valence EdgeBreaker stream of `faces` separate triangles (every symbol E, all from one context at no cost), no
 * interior faces, `seams` empty seam buffers, then `attributes`: the attribute section as given.
 */
export function separateTriangles(faces: number, seams: number, attributes: number[]): Uint8Array {
  const out: number[] = [...header(1)];
  out.push(2, ...leb128(3 * faces), ...leb128(faces), seams, ...leb128(faces), ...leb128(0));
  out.push(...leb128(0));
  const start = encodeRabs(new Array<boolean>(faces).fill(false), 255);
  out.push(255, ...leb128(start.length), ...start);
  for (let i = 0; i < seams; i++) out.push(0, 0);
  out.push(...leb128(faces - 1));
  if (faces > 1) out.push(...constantSymbols(4));
  for (let i = 1; i < 6; i++) out.push(0);
  out.push(...attributes);
  return Uint8Array.from(out);
}

/**
 * A sequential stream of one triangle and `attributes` one-component uint8 attributes in one decoder, each value 0,
 * each attribute's three symbols coded with a one-symbol raw table of `maxBits` (14 bits: precision 2^20), so each
 * table costs 8 bytes of input.
 */
export function manyTables(attributes: number, maxBits: number): Uint8Array {
  const out: number[] = [...header(0)];
  out.push(1, 3, 1, 0, 1, 2); // 1 face, 3 points, uncompressed indices 0 1 2
  out.push(1, ...leb128(attributes));
  for (let i = 0; i < attributes; i++) out.push(4, 2, 1, 0, ...leb128(i)); // generic type, uint8, 1 component, id i
  for (let i = 0; i < attributes; i++) out.push(1); // integer encoder
  // Difference prediction, wrap transform, compressed; the symbols; the wrap range [0, 0].
  for (let i = 0; i < attributes; i++) out.push(0, 1, 1, ...constantSymbols(0, maxBits), ...i32(0), ...i32(0));
  return Uint8Array.from(out);
}
