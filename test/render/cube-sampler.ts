// A CPU model of sampling a cube texture as WebGPU does, for tests of the cubes of ARCHITECTURE §23: the engine's face
// convention (cubeDirection in src/render/environment.ts) and its inverse, and seamless bilinear filtering of one level
// (across faces; a corner texel the mean of the three that meet there, as D3D11 specifies). From the prototype of §23.

import { cubeDirection } from '../../src/render/environment.ts';

/** One level: size² × 6 RGB triples, face-major, rows top to bottom. */
export interface CubeLevel { readonly size: number; readonly data: Float64Array }

/** Face and (sc, tc) in [−1, 1] of a direction: the inverse of cubeDirection. */
export function dirToFace(d: ArrayLike<number>, out: Float64Array): number {
  const x = d[0], y = d[1], z = d[2];
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (ax >= ay && ax >= az) {
    if (x > 0) { out[0] = -z / ax; out[1] = -y / ax; return 0; }
    out[0] = z / ax; out[1] = -y / ax; return 1;
  }
  if (ay >= az) {
    if (y > 0) { out[0] = x / ay; out[1] = z / ay; return 2; }
    out[0] = x / ay; out[1] = -z / ay; return 3;
  }
  if (z > 0) { out[0] = x / az; out[1] = -y / az; return 4; }
  out[0] = -x / az; out[1] = -y / az; return 5;
}

const fd = new Float64Array(3), fst = new Float64Array(2);

/** Texel (x, y) of face f, possibly off the face: mapped onto the neighbouring face; a corner averages three texels. */
function fetch(level: CubeLevel, f: number, x: number, y: number, out: Float64Array): void {
  const S = level.size;
  const inX = x >= 0 && x < S, inY = y >= 0 && y < S;
  if (inX && inY) {
    const o = ((f * S + y) * S + x) * 3;
    out[0] = level.data[o]; out[1] = level.data[o + 1]; out[2] = level.data[o + 2];
    return;
  }
  if (!inX && !inY) {
    const xc = Math.min(Math.max(x, 0), S - 1), yc = Math.min(Math.max(y, 0), S - 1);
    const a = new Float64Array(3), b = new Float64Array(3), c = new Float64Array(3);
    fetch(level, f, xc, yc, a); fetch(level, f, x, yc, b); fetch(level, f, xc, y, c);
    for (let k = 0; k < 3; k++) out[k] = (a[k] + b[k] + c[k]) / 3;
    return;
  }
  // One coordinate off the face: the texel centre on the face's extended plane, projected onto the neighbour.
  cubeDirection(fd, f, ((x + 0.5) / S) * 2 - 1, ((y + 0.5) / S) * 2 - 1);
  const g = dirToFace(fd, fst);
  const xx = Math.min(Math.max(Math.floor(((fst[0] + 1) / 2) * S), 0), S - 1);
  const yy = Math.min(Math.max(Math.floor(((fst[1] + 1) / 2) * S), 0), S - 1);
  const o = ((g * S + yy) * S + xx) * 3;
  out[0] = level.data[o]; out[1] = level.data[o + 1]; out[2] = level.data[o + 2];
}

const st = new Float64Array(2), t0 = new Float64Array(3), t1 = new Float64Array(3), t2 = new Float64Array(3), t3 = new Float64Array(3);

/** Seamless bilinear sample of one level along d (need not be unit). */
export function sampleCube(level: CubeLevel, d: ArrayLike<number>, out: Float64Array): Float64Array {
  const f = dirToFace(d, st), S = level.size;
  const u = ((st[0] + 1) / 2) * S - 0.5, v = ((st[1] + 1) / 2) * S - 0.5;
  const x0 = Math.floor(u), y0 = Math.floor(v), fx = u - x0, fy = v - y0;
  fetch(level, f, x0, y0, t0); fetch(level, f, x0 + 1, y0, t1); fetch(level, f, x0, y0 + 1, t2); fetch(level, f, x0 + 1, y0 + 1, t3);
  for (let c = 0; c < 3; c++) out[c] = (t0[c] * (1 - fx) + t1[c] * fx) * (1 - fy) + (t2[c] * (1 - fx) + t3[c] * fx) * fy;
  return out;
}

/** n unit directions spread evenly over the sphere (Fibonacci). */
export function fibonacci(n: number): Float64Array {
  const out = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n, r = Math.sqrt(1 - y * y), phi = i * 2.399963229728653;
    out[i * 3] = Math.cos(phi) * r; out[i * 3 + 1] = y; out[i * 3 + 2] = Math.sin(phi) * r;
  }
  return out;
}

/** The value of an IEEE 754 binary16. */
export function fromHalf(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}
