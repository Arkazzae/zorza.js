// Procedural RGBA8 textures (rows top to bottom), identical bytes for every engine.

import type { TextureData } from './types.ts';

export function checker(name: string, size: number, cells: number, a: readonly number[], b: readonly number[]): TextureData {
  const px = new Uint8Array(size * size * 4);
  const cell = size / cells;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const c = ((Math.floor(x / cell) + Math.floor(y / cell)) & 1) ? a : b;
    const o = (y * size + x) * 4;
    px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = 255;
  }
  return { name, width: size, height: size, pixels: px, srgb: true };
}

export function planks(name: string, size: number, base: readonly number[]): TextureData {
  const px = new Uint8Array(size * size * 4);
  const rows = 8;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const row = Math.floor((y / size) * rows);
    const seam = (y % (size / rows)) < 2 || ((x + row * 37) % (size / 2)) < 2;
    const grain = 0.85 + 0.15 * Math.sin((x * 0.11 + row * 3.1) + Math.sin(y * 0.3 + row) * 2.0);
    const shade = seam ? 0.45 : grain * (0.9 + 0.1 * ((row * 7) % 3) / 2);
    const o = (y * size + x) * 4;
    px[o] = Math.min(255, base[0] * shade); px[o + 1] = Math.min(255, base[1] * shade); px[o + 2] = Math.min(255, base[2] * shade); px[o + 3] = 255;
  }
  return { name, width: size, height: size, pixels: px, srgb: true };
}

export function uvGrid(name: string, size: number): TextureData {
  const px = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const line = (x % (size / 8)) < 2 || (y % (size / 8)) < 2;
    const o = (y * size + x) * 4;
    px[o] = line ? 240 : 60 + (x / size) * 160;
    px[o + 1] = line ? 240 : 60 + (y / size) * 160;
    px[o + 2] = line ? 240 : 120;
    px[o + 3] = 255;
  }
  return { name, width: size, height: size, pixels: px, srgb: true };
}

/** A round soft dot, white with alpha (1 − r²)² (r the distance from the centre in half widths): the particle sprite. */
export function softDot(name: string, size: number): TextureData {
  const px = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = ((x + 0.5) / size) * 2 - 1, v = ((y + 0.5) / size) * 2 - 1;
    const d = Math.max(0, 1 - (u * u + v * v));
    const o = (y * size + x) * 4;
    px[o] = 255; px[o + 1] = 255; px[o + 2] = 255; px[o + 3] = Math.round(255 * d * d);
  }
  return { name, width: size, height: size, pixels: px, srgb: true };
}
