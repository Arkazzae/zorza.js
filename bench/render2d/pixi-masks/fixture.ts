import { fontPixels, fontWidth } from '../pixi-compare/fixture.ts';

export const width = 256, height = 144, size = 128;
export const text = '012345678901234567890123456789';
export const samples = [0, 128, 255, 64, 255, 0, 128, 255];
export const scaled = new URLSearchParams(location.search).get('scaled') === '1';
export const maskWidth = scaled ? 4 : size, maskHeight = scaled ? 2 : size;
export const pixels = new Uint8Array(maskWidth * maskHeight * 4);
for (let y = 0; y < maskHeight; y++) for (let x = 0; x < maskWidth; x++) {
  pixels[4 * (y * maskWidth + x) + 3] = samples[Math.floor(y * 2 / maskHeight) * 4 + Math.floor(x * 4 / maskWidth)];
}
export const centre = (phase: number) => phase ? 160 : 96;
const font = fontPixels();

// The rotated white sprite covers [24,232) x [24,104). Glyphs occupy a separate band.
export function expected(x: number, y: number, phase: number, sprite: boolean, inverse: boolean): number {
  const u = x - 38, v = y - 116;
  const glyph = u >= 0 && u < text.length * 6 && v >= 0 && v < 7 && font[(v * fontWidth + u % 60) * 4 + 3];
  if (!glyph && !(x >= 24 && x < 232 && y >= 24 && y < 104)) return 0;
  const dx = x - centre(phase) + size / 2, dy = y - 8;
  const coverage = dx < 0 || dy < 0 || dx >= size || dy >= size ? 0
    : sprite ? samples[(dy >> 6) * 4 + (dx >> 5)] : 255;
  return inverse ? 255 - coverage : coverage;
}
