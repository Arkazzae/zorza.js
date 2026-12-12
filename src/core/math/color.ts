// Colour helpers. Shading is linear scene-referred; authored colours are
// usually sRGB, so convert at load time, never per pixel on the CPU.

/** sRGB transfer function, inverse (encoded 0–1 → linear). */
export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** sRGB transfer function (linear 0–1 → encoded). */
export function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** Writes linear RGB from sRGB components in 0–1. */
export function fromSrgb<T extends Float32Array | Float64Array | number[]>(out: T, r: number, g: number, b: number): T {
  out[0] = srgbToLinear(r); out[1] = srgbToLinear(g); out[2] = srgbToLinear(b);
  return out;
}

/** Writes linear RGB from a 0xRRGGBB sRGB integer. */
export function fromHex<T extends Float32Array | Float64Array | number[]>(out: T, hex: number): T {
  return fromSrgb(out, ((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);
}

/** Creates linear RGBA for a material from an sRGB 0xRRGGBB color and linear alpha. */
export function rgbaFromHex(hex: number, alpha = 1): [number, number, number, number] {
  const rgba: [number, number, number, number] = [0, 0, 0, alpha];
  return fromHex(rgba, hex);
}

/** Rec. 709 relative luminance of linear RGB. */
export function luminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Khronos PBR Neutral, evaluated as a peak and distances from that peak.
 * Equations: https://github.com/KhronosGroup/ToneMapping/tree/main/PBR_Neutral#pbr-neutral-specification
 */
export function pbrNeutral<T extends Float32Array | Float64Array>(out: T, r: number, g: number, b: number): T {
  const high = Math.max(r, g, b), low = Math.min(r, g, b);
  const toe = Math.min(0, low - 0.08);
  const offset = 0.04 - toe * toe / 0.16;
  const peak = high - offset;
  if (peak <= 0.76) {
    out[0] = r - offset; out[1] = g - offset; out[2] = b - offset;
  } else {
    const excess = peak - 0.76;
    const white = 0.76 + 0.24 * (excess / (0.24 + excess));
    const chroma = (white / peak) / (1 + 0.15 * (peak - white));
    out[0] = white - (high - r) * chroma;
    out[1] = white - (high - g) * chroma;
    out[2] = white - (high - b) * chroma;
  }
  return out;
}
