// The pictures examples/compress-check compresses: made from a seeded noise, so every run and device encodes the same
// texels, and between them the block contents an encoder meets.

import type { TexturePixels } from '../../src/scene-contract/content-types.ts';

const byte = (v: number): number => Math.max(0, Math.min(255, Math.round(v)));

/** A hash of a lattice point to [0, 1). */
function hash(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth noise in [0, 1): `octaves` of value noise from `cell` texels down. */
function noise(x: number, y: number, cell: number, octaves: number, seed: number): number {
  let sum = 0, weight = 0.5, total = 0;
  for (let o = 0; o < octaves; o++) {
    const fx = x / cell, fy = y / cell, x0 = Math.floor(fx), y0 = Math.floor(fy);
    const u = fx - x0, v = fy - y0, s = u * u * (3 - 2 * u), t = v * v * (3 - 2 * v);
    const a = hash(x0, y0, seed + o), b = hash(x0 + 1, y0, seed + o), c = hash(x0, y0 + 1, seed + o), d = hash(x0 + 1, y0 + 1, seed + o);
    sum += weight * (a + (b - a) * s + (c - a) * t + (a - b - c + d) * s * t);
    total += weight;
    weight /= 2;
    cell = Math.max(1, cell / 2);
  }
  return sum / total;
}

export function picture(width: number, height: number, texel: (x: number, y: number) => readonly number[]): TexturePixels {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = texel(x, y), o = (y * width + x) * 4;
      data[o] = byte(c[0]); data[o + 1] = byte(c[1]); data[o + 2] = byte(c[2]); data[o + 3] = c.length > 3 ? byte(c[3]) : 255;
    }
  }
  return { width, height, data };
}

/** Bricks and mortar: two colours meeting at edges, with grain. */
export const bricks = (size: number, seed = 1): TexturePixels => picture(size, size, (x, y) => {
  const row = Math.floor(y / 32), bx = (x + (row & 1) * 32) % 64, edge = y % 32 < 4 || bx < 4;
  const grain = noise(x, y, 16, 5, seed), tone = hash(Math.floor((x + (row & 1) * 32) / 64), row, seed);
  return edge ? [150 + 70 * grain, 145 + 65 * grain, 135 + 60 * grain] : [120 + 90 * grain + 40 * tone, 50 + 50 * grain + 20 * tone, 35 + 40 * grain];
});

/** Round leaves cut out by alpha with a rim one texel wide, green under and beside them. */
export const leaves = (size: number): TexturePixels => picture(size, size, (x, y) => {
  const cx = Math.floor(x / 40) * 40 + 20, cy = Math.floor(y / 40) * 40 + 20, r = Math.hypot(x - cx, (y - cy) * 1.5), n = noise(x, y, 12, 4, 7);
  return [40 + 60 * n, 90 + 110 * n, 30 + 30 * n, 255 * Math.max(0, Math.min(1, 16.5 - r))];
});

/** Occlusion, roughness and metalness that vary apart. */
export const orm = (size: number): TexturePixels => picture(size, size, (x, y) =>
  [160 + 95 * noise(x, y, 64, 3, 11), 60 + 180 * noise(x, y, 10, 4, 12), noise(x, y, 48, 2, 13) > 0.52 ? 255 : 0]);

/** The normals of a noise height field, Z in blue. */
export const normals = (size: number): TexturePixels => picture(size, size, (x, y) => {
  const h = (px: number, py: number): number => 9 * noise(px, py, 24, 5, 21);
  const nx = h(x - 1, y) - h(x + 1, y), ny = h(x, y + 1) - h(x, y - 1), l = Math.hypot(nx, ny, 1);
  return [127.5 + (127.5 * nx) / l, 127.5 + (127.5 * ny) / l, 127.5 + 127.5 / l];
});

/** A slow gradient in every channel. */
export const gradient = (size: number): TexturePixels => picture(size, size, (x, y) => [(255 * x) / size, (255 * y) / size, 128 + (64 * (x + y)) / size / 2]);

/** A random colour and alpha for every 4 × 4 block. */
export const flats = (size: number): TexturePixels => picture(size, size, (x, y) =>
  [0, 1, 2, 3].map((c) => 255 * hash(x >> 2, y >> 2, 31 + c)));

/** Random texels: the worst case, which no block holds well. */
export const static_ = (size: number): TexturePixels => picture(size, size, (x, y) => [0, 1, 2].map((c) => 255 * hash(x, y, 41 + c)));
