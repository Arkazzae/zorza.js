// Images for accepting a change tuned on the P45 corpus (bench/texture/astc-time.ts --held-out): none of them was used
// to tune the ASTC encoder. They come from the procedural textures of the render benchmarks (bench/shared/textures.ts),
// the engine's normal map from a height (src/render/normal-map.ts) and generators of their own here, so they share no
// source with P45's photographs, brand art and sample-model textures. 512 × 512 each, rows top to bottom.

import { normalMapFromHeight } from '../../src/render/normal-map.ts';
import { planks, softDot, uvGrid } from '../shared/textures.ts';

export interface HeldOutImage {
  readonly name: string;
  readonly rgba: Uint8Array;
  /** A normal map: encoded with channels 'rg', linear. */
  readonly rg: boolean;
}

const S = 512;

/** Deterministic numbers in [0, 1). */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 8) / 16777216;
}

/** Smooth value noise in [0, 1) on a lattice of `cell` texels, bilinear with a smoothstep. */
function valueNoise(seed: number, cell: number): (x: number, y: number) => number {
  const n = Math.ceil(S / cell) + 2, rnd = random(seed), lattice = Float64Array.from({ length: n * n }, rnd);
  return (x, y) => {
    const fx = x / cell, fy = y / cell, ix = Math.floor(fx), iy = Math.floor(fy);
    const sx = (fx - ix) * (fx - ix) * (3 - 2 * (fx - ix)), sy = (fy - iy) * (fy - iy) * (3 - 2 * (fy - iy));
    const at = (i: number, j: number): number => lattice[j * n + i];
    const top = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * sx, bottom = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * sx;
    return top + (bottom - top) * sy;
  };
}

function image(fill: (x: number, y: number, out: number[]) => void): Uint8Array {
  const rgba = new Uint8Array(S * S * 4), texel = [0, 0, 0, 255];
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { fill(x, y, texel); rgba.set(texel.map((v) => Math.max(0, Math.min(255, Math.round(v)))), (y * S + x) * 4); }
  return rgba;
}

/** Terrain-like colour: three octaves of value noise through a palette, with fine grain. */
function terrain(): Uint8Array {
  const a = valueNoise(1, 64), b = valueNoise(2, 16), c = valueNoise(3, 4), grain = random(4);
  return image((x, y, o) => {
    const h = 0.6 * a(x, y) + 0.3 * b(x, y) + 0.1 * c(x, y), g = grain() * 10;
    o[0] = 70 + 120 * h + g; o[1] = 60 + 150 * (1 - Math.abs(h - 0.5) * 2) + g; o[2] = 40 + 60 * (1 - h) + g; o[3] = 255;
  });
}

/** Interface art: rounded panels, rings and bars in flat colours with antialiased edges and translucent shadows. */
function panels(): Uint8Array {
  const rnd = random(9), shapes: number[][] = [];
  for (let i = 0; i < 40; i++) shapes.push([rnd() * S, rnd() * S, 12 + rnd() * 60, 8 + rnd() * 40, rnd() * 255, rnd() * 255, rnd() * 255, rnd() < 0.3 ? 1 : 0]);
  return image((x, y, o) => {
    o[0] = 0; o[1] = 0; o[2] = 0; o[3] = 0;
    for (const [cx, cy, w, h, r, g, b, ring] of shapes) {
      const dx = Math.max(Math.abs(x + 0.5 - cx) - w, 0), dy = Math.max(Math.abs(y + 0.5 - cy) - h, 0), d = Math.hypot(dx, dy) - 6;
      const cover = ring ? Math.max(0, Math.min(1, 2 - Math.abs(d + 3))) : Math.max(0, Math.min(1, 0.5 - d));
      const shadow = Math.max(0, Math.min(1, (12 - d) / 12)) * 0.25;
      const alpha = Math.max(cover, shadow), mix = cover > 0 ? 1 : 0;
      o[0] = o[0] * (1 - alpha) + (mix ? r : 0) * alpha; o[1] = o[1] * (1 - alpha) + (mix ? g : 0) * alpha; o[2] = o[2] * (1 - alpha) + (mix ? b : 0) * alpha;
      o[3] = 255 * (o[3] / 255 + alpha * (1 - o[3] / 255));
    }
  });
}

/** Grey stone: luminance only, cracks and grain. */
function stone(): Uint8Array {
  const a = valueNoise(21, 32), b = valueNoise(22, 6), grain = random(23);
  return image((x, y, o) => {
    const crack = Math.abs(a(x, y) - 0.5) < 0.015 ? 0.4 : 1, l = (60 + 140 * b(x, y) + grain() * 20) * crack;
    o[0] = o[1] = o[2] = l; o[3] = 255;
  });
}

/** Smoke: grey with an alpha that varies apart from it. */
function smoke(): Uint8Array {
  const a = valueNoise(31, 48), b = valueNoise(32, 12);
  return image((x, y, o) => {
    const l = 120 + 100 * b(x, y), u = (x + 0.5) / S * 2 - 1, v = (y + 0.5) / S * 2 - 1, r = Math.max(0, 1 - Math.hypot(u, v));
    o[0] = o[1] = o[2] = l; o[3] = 255 * r * (0.4 + 0.6 * a(x, y));
  });
}

/** A normal map of the engine's own from rolling height plus rivets. */
function rivets(): Uint8Array {
  const n = valueNoise(41, 40), heights = new Float32Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const rx = (x % 64) - 32, ry = (y % 64) - 32, rivet = Math.max(0, 1 - Math.hypot(rx, ry) / 6);
    heights[y * S + x] = 0.7 * n(x, y) + 0.3 * rivet;
  }
  return normalMapFromHeight({ width: S, height: S, data: heights }, { strength: 0.02 }).data;
}

export function heldOutImages(): HeldOutImage[] {
  return [
    { name: 'planks', rgba: planks('planks', S, [190, 130, 80]).pixels as Uint8Array, rg: false },
    { name: 'uvgrid', rgba: uvGrid('uvgrid', S).pixels as Uint8Array, rg: false },
    { name: 'softdot', rgba: softDot('softdot', S).pixels as Uint8Array, rg: false },
    { name: 'terrain', rgba: terrain(), rg: false },
    { name: 'panels', rgba: panels(), rg: false },
    { name: 'stone', rgba: stone(), rg: false },
    { name: 'smoke', rgba: smoke(), rg: false },
    { name: 'rivets', rgba: rivets(), rg: true },
  ];
}
