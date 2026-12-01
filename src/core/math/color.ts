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
export function fromSrgb(out: Float32Array, r: number, g: number, b: number): Float32Array {
  out[0] = srgbToLinear(r); out[1] = srgbToLinear(g); out[2] = srgbToLinear(b);
  return out;
}

/** Writes linear RGB from a 0xRRGGBB sRGB integer. */
export function fromHex(out: Float32Array, hex: number): Float32Array {
  return fromSrgb(out, ((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);
}

/** Rec. 709 relative luminance of linear RGB. */
export function luminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Khronos PBR Neutral tone mapping, reference CPU implementation matching
 * shaders/output.wgsl.ts (used by tests and tools). Translated from GLSL into
 * TypeScript from Khronos's reference implementation
 * (PBR_Neutral/pbrNeutral.glsl), Apache License 2.0, Copyright 2024 The
 * Khronos Group, Inc.; full notice in THIRD_PARTY_NOTICES.md.
 */
export function pbrNeutral(out: Float32Array, r: number, g: number, b: number): Float32Array {
  const startCompression = 0.8 - 0.04;
  const desaturation = 0.15;
  const x = Math.min(r, g, b);
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  r -= offset; g -= offset; b -= offset;
  const peak = Math.max(r, g, b);
  if (peak < startCompression) {
    out[0] = r; out[1] = g; out[2] = b;
    return out;
  }
  const d = 1 - startCompression;
  const newPeak = 1 - (d * d) / (peak + d - startCompression);
  const s = newPeak / peak;
  r *= s; g *= s; b *= s;
  const t = 1 - 1 / (desaturation * (peak - newPeak) + 1);
  out[0] = r + (newPeak - r) * t;
  out[1] = g + (newPeak - g) * t;
  out[2] = b + (newPeak - b) * t;
  return out;
}
