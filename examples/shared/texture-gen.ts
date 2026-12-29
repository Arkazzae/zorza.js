// Generated test textures. Data textures are built as raw RGBA8 and decoded
// with premultiplyAlpha / colorSpaceConversion 'none' so values arrive
// untouched. One texture goes through the encoded-bytes path (PNG + mime).

import type { TextureDesc, TextureUsage } from '../../src/scene-contract/content-types.ts';

const DECODE: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };

export type Pixel = (x: number, y: number, out: Uint8ClampedArray, o: number) => void;

function pixels(size: number, fn: Pixel): ImageData {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) fn(x, y, data, (y * size + x) * 4);
  return new ImageData(data, size, size);
}

export async function bitmapTexture(name: string, usage: TextureUsage, size: number, fn: Pixel): Promise<TextureDesc> {
  const image = await createImageBitmap(pixels(size, fn), DECODE);
  return { name, usage, colorSpace: usage === 'color' || usage === 'emissive' || usage === 'specular' ? 'srgb' : 'linear', image };
}

/** Same as bitmapTexture but delivered as PNG bytes, exercising the decode path. */
export async function pngTexture(name: string, usage: TextureUsage, size: number, fn: Pixel): Promise<TextureDesc> {
  const canvas = new OffscreenCanvas(size, size);
  // On the CPU: an accelerated canvas reads as zeros under Chrome's Vulkan flags (docs/development/gpu-testing.md).
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.putImageData(pixels(size, fn), 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { name, usage, colorSpace: usage === 'color' || usage === 'emissive' || usage === 'specular' ? 'srgb' : 'linear', bytes, mime: 'image/png' };
}

// ---------------------------------------------------------------------------
// Patterns (sRGB 8-bit colour for base colour, linear for data)

export function checker(cells: number, size: number, a: number[], b: number[]): Pixel {
  return (x, y, o, i) => {
    const c = ((Math.floor((x * cells) / size) + Math.floor((y * cells) / size)) & 1) ? a : b;
    o[i] = c[0]; o[i + 1] = c[1]; o[i + 2] = c[2]; o[i + 3] = 255;
  };
}

/**
 * UV grid: red rises with u, green with v (v down), grid lines every 1/8,
 * and a white marker block in the top-left cell so flips are obvious.
 */
export function uvGrid(size: number): Pixel {
  return (x, y, o, i) => {
    const u = x / size, v = y / size;
    const line = (x % (size / 8)) < 2 || (y % (size / 8)) < 2;
    const marker = u > 0.02 && u < 0.09 && v > 0.02 && v < 0.06 || u > 0.02 && u < 0.04 && v > 0.02 && v < 0.11;
    if (marker) { o[i] = 250; o[i + 1] = 250; o[i + 2] = 250; }
    else if (line) { o[i] = 30; o[i + 1] = 30; o[i + 2] = 34; }
    else { o[i] = 60 + u * 180; o[i + 1] = 60 + v * 180; o[i + 2] = 120; }
    o[i + 3] = 255;
  };
}

/** Height field of round rivets on a grid plus one diagonal groove, in [0, 1]. */
function rivetHeight(u: number, v: number, cells: number): number {
  const fu = (u * cells) % 1 - 0.5, fv = (v * cells) % 1 - 0.5;
  const d = Math.hypot(fu, fv);
  const rivet = d < 0.32 ? Math.sqrt(1 - (d / 0.32) ** 2) : 0;
  const g = Math.abs(((u + v) * cells * 0.5) % 1 - 0.5);
  const groove = g < 0.04 ? -(1 - g / 0.04) * 0.6 : 0;
  return rivet + groove;
}

/**
 * Tangent-space normal map of rivets (+Y green up, glTF): derived from the
 * height field with n = normalize(−∂h/∂u, +∂h/∂v, 1/strength), v pointing down
 * the image, so raised features catch light from above when T/B are right.
 */
export function rivetNormal(size: number, cells: number, strength: number): Pixel {
  return (x, y, o, i) => {
    const e = 1 / size;
    const u = (x + 0.5) / size, v = (y + 0.5) / size;
    const dhu = (rivetHeight(u + e, v, cells) - rivetHeight(u - e, v, cells)) / (2 * e);
    const dhv = (rivetHeight(u, v + e, cells) - rivetHeight(u, v - e, cells)) / (2 * e);
    let nx = -dhu * strength / (cells * 4), ny = dhv * strength / (cells * 4), nz = 1;
    const l = Math.hypot(nx, ny, nz);
    nx /= l; ny /= l; nz /= l;
    o[i] = Math.round((nx * 0.5 + 0.5) * 255);
    o[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
    o[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
    o[i + 3] = 255;
  };
}

/** ORM: occlusion darkens rivet rims, roughness ramps left→right 0.08→1, metallic in alternating rows. */
export function ormRamp(size: number, cells: number): Pixel {
  return (x, y, o, i) => {
    const u = (x + 0.5) / size, v = (y + 0.5) / size;
    const h = rivetHeight(u, v, cells);
    o[i] = Math.round(255 * (h < 0 ? 0.55 : 1));
    o[i + 1] = Math.round(255 * (0.08 + 0.92 * u));
    o[i + 2] = Math.floor(v * 4) % 2 === 0 ? 255 : 0;
    o[i + 3] = 255;
  };
}

/** Wood-like planks for statics. */
export function planks(size: number, tint: number[]): Pixel {
  return (x, y, o, i) => {
    const plank = Math.floor((y / size) * 6);
    const grain = 0.82 + 0.18 * Math.sin((x / size) * 60 + plank * 7 + Math.sin(y * 0.11) * 2);
    const seam = (y % (size / 6)) < 2 ? 0.45 : 1;
    const k = grain * seam * (0.9 + 0.1 * ((plank * 37) % 5) / 5);
    o[i] = tint[0] * k; o[i + 1] = tint[1] * k; o[i + 2] = tint[2] * k; o[i + 3] = 255;
  };
}

/** Emissive runes: dark, with glowing horizontal strokes. */
export function runes(size: number): Pixel {
  return (x, y, o, i) => {
    const u = x / size, v = y / size;
    const on = Math.abs(Math.sin(u * 40) * 0.5 + 0.5 - v) < 0.02 || (Math.abs(v - 0.5) < 0.015 && u > 0.1 && u < 0.9);
    o[i] = on ? 255 : 0; o[i + 1] = on ? 170 : 0; o[i + 2] = on ? 60 : 0; o[i + 3] = 255;
  };
}

/** Base colour with alpha holes (alpha 0 inside circles) for alpha-mask tests. */
export function grille(size: number, cells: number): Pixel {
  return (x, y, o, i) => {
    const fu = ((x + 0.5) / size * cells) % 1 - 0.5, fv = ((y + 0.5) / size * cells) % 1 - 0.5;
    const hole = Math.hypot(fu, fv) < 0.36;
    o[i] = 150; o[i + 1] = 110; o[i + 2] = 70; o[i + 3] = hole ? 0 : 255;
  };
}

/** Panel face: cream with a red border and a red rhombus; the corner block marks the top-left. */
export function panelFace(size: number): Pixel {
  return (x, y, o, i) => {
    const u = (x + 0.5) / size, v = (y + 0.5) / size;
    const border = u < 0.06 || u > 0.94 || v < 0.04 || v > 0.96;
    const mark = Math.abs(u - 0.5) * 1.4 + Math.abs(v - 0.5) < 0.22;
    const corner = u > 0.1 && u < 0.2 && v > 0.07 && v < 0.2;
    const red = border || mark || corner;
    o[i] = red ? 190 : 240; o[i + 1] = red ? 30 : 232; o[i + 2] = red ? 40 : 214; o[i + 3] = 255;
  };
}

export function panelBack(size: number): Pixel {
  return (x, y, o, i) => {
    const u = x / size, v = y / size;
    const diag = (Math.floor((u + v) * 16) + Math.floor((u - v + 1) * 16)) & 1;
    const border = u < 0.06 || u > 0.94 || v < 0.04 || v > 0.96;
    o[i] = border ? 230 : diag ? 40 : 25; o[i + 1] = border ? 225 : diag ? 70 : 50; o[i + 2] = border ? 215 : diag ? 140 : 110; o[i + 3] = 255;
  };
}

/** Solid colour (sRGB 8-bit). */
export function solid(rgb: number[]): Pixel {
  return (_x, _y, o, i) => { o[i] = rgb[0]; o[i + 1] = rgb[1]; o[i + 2] = rgb[2]; o[i + 3] = 255; };
}
