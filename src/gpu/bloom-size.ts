/** Level sizes of the bloom chain: [width, height] per level (WebGPU mip rule, floor, at least 1). Both backends. */
export function bloomMipSizes(canvasWidth: number, canvasHeight: number, divisor: number, maxMips: number): [number, number][] {
  const w0 = Math.max(1, Math.floor(canvasWidth / divisor)), h0 = Math.max(1, Math.floor(canvasHeight / divisor));
  const levels = Math.max(0, Math.min(maxMips, Math.floor(Math.log2(Math.max(w0, h0))) + 1));
  const sizes: [number, number][] = [];
  for (let i = 0; i < levels; i++) sizes.push([Math.max(1, w0 >> i), Math.max(1, h0 >> i)]);
  return sizes;
}
