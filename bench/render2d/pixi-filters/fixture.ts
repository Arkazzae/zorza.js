export const width = 512, height = 256;
export const modes = ['blur', 'matrix', 'offset', 'sequence'] as const;
export type Mode = typeof modes[number];
export const matrix = [0,0,1,0,0, 1,0,0,0,0, 0,1,0,0,0, 0,0,0,1,0];
export const items = Array.from({ length: 60 }, (_, i) => ({
  x: 16 + i % 10 * 49, y: 14 + Math.floor(i / 10) * 40, width: 15 + i % 21, height: 12 + i % 14,
  tint: i % 2 ? 0xff0000 : 0x0000ff,
}));
export const changedRows = 32;
export function field(channels: 2 | 4, changed = false) {
  const values = new Uint8Array(width * height * channels).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const k = (y * width + x) * channels;
    values[k] = (!!(x & 32) !== (changed && y < changedRows)) ? 255 : 0;
    values[k + 1] = (y & 32) ? 0 : 255;
  }
  return values;
}

// Independent oracle for this fixture. All rectangles have saturated primary colour
// and enough empty space that the five-tap kernels never mix different colours.
export function reference(mode: Mode, phase: number, changed = false): Uint8ClampedArray {
  const size = width * height, out = new Uint8ClampedArray(size * 4);
  let alpha = new Uint8Array(size);
  const channel = new Uint8Array(size);
  const blur = mode === 'blur' || mode === 'sequence';
  for (const t of items) {
    const x0 = t.x + phase * 3, y0 = t.y;
    for (let y = y0 - 2; y < y0 + t.height + 2; y++) for (let x = x0 - 2; x < x0 + t.width + 2; x++) {
      const p = y * width + x;
      channel[p] = t.tint === 255 ? 2 : 0;
      if (x >= x0 && x < x0 + t.width && y >= y0 && y < y0 + t.height) alpha[p] = 255;
    }
  }
  if (blur) for (const d of [1, width]) {
    const next = new Uint8Array(size);
    for (let i = 2 * d; i < size - 2 * d; i++) {
      next[i] = Math.round(alpha[i] * .250301 + (alpha[i-d] + alpha[i+d]) * .221461 + (alpha[i-2*d] + alpha[i+2*d]) * .153388);
    }
    alpha = next;
  }
  const shift = mode === 'offset' || mode === 'sequence', rotate = mode === 'matrix' || mode === 'sequence';
  for (let i = 0; i < size; i++) {
    const x = i % width, y = Math.floor(i / width);
    const p = shift ? Math.min(height - 1, Math.max(0, y + ((y & 32) ? -4 : 4))) * width +
      Math.min(width - 1, Math.max(0, x + ((x & 32) ? 4 : -4) * (changed && y < changedRows ? -1 : 1))) : i;
    if (!alpha[p]) continue;
    out[i * 4 + 3] = alpha[p];
    out[i * 4 + (rotate ? (channel[p] + 1) % 3 : channel[p])] = 255;
  }
  return out;
}
