// Mip chains on the CPU, for the block-compressed variants of a pack's textures: the levels the engine would make
// on the GPU from the same image (src/gpu/mipmaps.ts), so a texture looks the same whichever variant a device loads.
//
// Each level samples the one above it bilinearly at the centre of each of its texels, with the edge texels
// repeated past the edge (shaders/mipmap.wgsl.ts with a linear, clamping sampler): where a dimension halves exactly
// that is the 2 × 2 average; where it is odd, the taps fall between texels. An sRGB image is filtered in linear
// light, as sampling an -srgb texture decodes it and rendering to one encodes the result; alpha is always linear.
// Levels run down to 1 × 1: floor(log2(max(width, height))) + 1 of them (mipCount in src/gpu/resources.ts).

import { fail } from '../core/assert.ts';

export interface MipLevel {
  readonly width: number;
  readonly height: number;
  /** RGBA8, 4 bytes per texel, rows top to bottom. */
  readonly rgba: Uint8Array;
}

const TO_LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function toSrgbByte(l: number): number {
  const c = l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, c)) * 255);
}

/** Levels 0 (the image itself) to 1 × 1. `srgb`: RGB is sRGB-encoded and filtered in linear light. */
export function mipChain(rgba: Uint8Array, width: number, height: number, srgb: boolean): MipLevel[] {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    fail(`mipChain: size ${width} × ${height} is not a positive whole number of texels`);
  }
  if (rgba.length !== width * height * 4) {
    fail(`mipChain: expected ${width * height * 4} bytes (4 per texel of ${width} × ${height}), got ${rgba.length}`);
  }
  const levels: MipLevel[] = [{ width, height, rgba }];
  // The level above as floats: linear light for sRGB colour, bytes / 255 otherwise.
  let w = width, h = height;
  let src = new Float64Array(w * h * 4);
  for (let i = 0; i < src.length; i++) src[i] = srgb && (i & 3) !== 3 ? TO_LINEAR[rgba[i]] : rgba[i] / 255;
  while (w > 1 || h > 1) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
    const dst = new Float64Array(nw * nh * 4), bytes = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const [y0, y1, fy] = taps(y, h, nh);
      for (let x = 0; x < nw; x++) {
        const [x0, x1, fx] = taps(x, w, nw);
        const o = (y * nw + x) * 4;
        for (let c = 0; c < 4; c++) {
          const top = src[(y0 * w + x0) * 4 + c] * (1 - fx) + src[(y0 * w + x1) * 4 + c] * fx;
          const bottom = src[(y1 * w + x0) * 4 + c] * (1 - fx) + src[(y1 * w + x1) * 4 + c] * fx;
          const v = top * (1 - fy) + bottom * fy;
          dst[o + c] = v;
          bytes[o + c] = srgb && c !== 3 ? toSrgbByte(v) : Math.round(Math.min(1, Math.max(0, v)) * 255);
        }
      }
    }
    // The next level reads this one as the GPU would: from its stored bytes.
    for (let i = 0; i < dst.length; i++) dst[i] = srgb && (i & 3) !== 3 ? TO_LINEAR[bytes[i]] : bytes[i] / 255;
    levels.push({ width: nw, height: nh, rgba: bytes });
    src = dst; w = nw; h = nh;
  }
  return levels;
}

/** The two texels a bilinear tap at the centre of texel `i` of `n` reads from a row of `size`, and the weight of the second. */
function taps(i: number, size: number, n: number): [number, number, number] {
  const s = ((i + 0.5) * size) / n - 0.5;
  const f = Math.floor(s);
  const a = Math.min(size - 1, Math.max(0, f)), b = Math.min(size - 1, Math.max(0, f + 1));
  return [a, b, s - f];
}
