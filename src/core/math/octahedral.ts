// Octahedral unit-vector encoding (Cigolle et al. 2014) used by the vertex
// layouts: a unit normal or tangent maps to two components in [−1, 1], stored
// as snorm16. The WGSL decoder lives in shaders/common.wgsl.ts and must match
// decode() here.

const signNotZero = (v: number): number => (v >= 0 ? 1 : -1);

/** Writes the encoding of unit vector (x, y, z) to out[o], out[o + 1]. */
export function encode(out: ArrayLike<number> & { [i: number]: number }, o: number, x: number, y: number, z: number): void {
  const l1 = Math.abs(x) + Math.abs(y) + Math.abs(z);
  let u = l1 > 0 ? x / l1 : 0;
  let v = l1 > 0 ? y / l1 : 0;
  if (z < 0) {
    const pu = u, pv = v;
    u = (1 - Math.abs(pv)) * signNotZero(pu);
    v = (1 - Math.abs(pu)) * signNotZero(pv);
  }
  out[o] = u;
  out[o + 1] = v;
}

/** Writes the normalised unit vector for encoding (u, v) to out[0..3). */
export function decode(out: ArrayLike<number> & { [i: number]: number }, u: number, v: number): void {
  let x = u, y = v;
  const z = 1 - Math.abs(u) - Math.abs(v);
  const t = Math.max(-z, 0);
  x += x >= 0 ? -t : t;
  y += y >= 0 ? -t : t;
  const l = Math.sqrt(x * x + y * y + z * z) || 1;
  out[0] = x / l; out[1] = y / l; out[2] = z / l;
}

/** snorm16 quantisation as WebGPU's 'snorm16x4' vertex format reads it back. */
export function toSnorm16(v: number): number {
  return Math.round(Math.max(-1, Math.min(1, v)) * 32767);
}

export function fromSnorm16(i: number): number {
  return Math.max(i / 32767, -1);
}

/**
 * Encodes and quantises to snorm16, then picks the best of the four
 * neighbouring codes by angular error. Load-time / tool-time only.
 */
export function encodeSnorm16(out: Int16Array, o: number, x: number, y: number, z: number): void {
  const tmp = scratch;
  encode(tmp, 0, x, y, z);
  const bu = Math.floor(Math.max(-1, Math.min(1, tmp[0])) * 32767);
  const bv = Math.floor(Math.max(-1, Math.min(1, tmp[1])) * 32767);
  let best = -2, bestU = 0, bestV = 0;
  for (let du = 0; du < 2; du++) {
    for (let dv = 0; dv < 2; dv++) {
      const cu = Math.min(32767, bu + du), cv = Math.min(32767, bv + dv);
      decode(tmp, fromSnorm16(cu), fromSnorm16(cv));
      const d = tmp[0] * x + tmp[1] * y + tmp[2] * z;
      if (d > best) { best = d; bestU = cu; bestV = cv; }
    }
  }
  out[o] = bestU;
  out[o + 1] = bestV;
}

const scratch = new Float64Array(3);
