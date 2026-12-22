// The float formats a view target is read back in (zorzajs/readback), as 4 floats a pixel. Written from the formats'
// definitions: IEEE 754 binary16, and WebGPU's rg11b10ufloat (unsigned, 5 exponent bits, 6, 6 and 5 mantissa bits).

/** An unsigned float of 5 exponent bits and `mantissa` mantissa bits. */
function small(bits: number, mantissa: number): number {
  const scale = 1 << mantissa, exponent = bits >>> mantissa, fraction = (bits & (scale - 1)) / scale;
  if (exponent === 0) return fraction * 2 ** -14;
  if (exponent === 31) return fraction === 0 ? Infinity : NaN;
  return (1 + fraction) * 2 ** (exponent - 15);
}

/** `bytes` of tightly packed texels of `format`, as RGBA floats; a format without alpha gives 1. */
export function decodeFloats(bytes: Uint8Array, format: 'rgba16float' | 'rg11b10ufloat'): Float32Array {
  if (format === 'rgba16float') {
    const half = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    return Float32Array.from(half, (h) => (h & 0x8000 ? -small(h & 0x7fff, 10) : small(h, 10)));
  }
  const packed = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const out = new Float32Array(packed.length * 4);
  for (const [i, v] of packed.entries()) out.set([small(v & 0x7ff, 6), small((v >>> 11) & 0x7ff, 6), small(v >>> 22, 5), 1], i * 4);
  return out;
}
