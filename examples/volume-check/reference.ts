// CPU reference for an axis-aligned orthographic ray through piecewise-linear R8 density.
export function densityIntegral(samples: Uint8Array, extent: number, entry: number, exit: number): number {
  const end = Math.min(extent, exit);
  let start = Math.max(0, entry), integral = 0;
  if (end <= start) return 0;
  const step = extent / samples.length;
  // R8 linear sampling is constant outside the first/last texel centres and linear between centres.
  for (let i = 0; i <= samples.length && start < end; i++) {
    const right = Math.min(extent, (i + 0.5) * step);
    if (right <= start) continue;
    const left = Math.max(0, (i - 0.5) * step);
    const stop = Math.min(end, right);
    const lo = samples[Math.max(0, i - 1)] / 255, hi = samples[Math.min(i, samples.length - 1)] / 255;
    const mean = lo + (hi - lo) * ((start + stop) * 0.5 - left) / (right - left);
    integral += mean * (stop - start);
    start = stop;
  }
  return integral;
}

/** One channel of homogeneous emission per unit density, composited over a linear background. */
export function transportChannel(column: number, extinction: number, emission: number, background: number): number {
  const removed = -Math.expm1(-extinction * column);
  return emission * (extinction === 0 ? column : removed / extinction) + background * (1 - removed);
}

export function toSrgbByte(linear: number): number {
  const srgb = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
  return Math.round(255 * Math.max(0, Math.min(1, srgb)));
}
