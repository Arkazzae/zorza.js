/** Decode the raw 16-bit words of a linear rgba16float readback. */
export function halfToNumber(bits: number): number {
  const magnitude = bits & 0x7fff;
  const exponent = magnitude >> 10;
  const fraction = (magnitude & 1023) / 1024;
  if (exponent === 31) return NaN;
  const value = exponent === 0 ? fraction * 2 ** -14 : (1 + fraction) * 2 ** (exponent - 15);
  return bits & 0x8000 ? -value : value;
}
