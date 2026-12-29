// The 4 × 4 ordered dither (B. E. Bayer, 1973): a threshold in (0, 1) for every pixel of the target, the same in every
// frame, so a surface thrown away by it does not flicker under the temporal resolve. A part that draws only a share of
// its pixels keeps those whose threshold lies above the share it loses. The GLSL twin is in gl/ordered-dither.glsl.ts.

/** `text` with the function, unless it has it: the cutoff's fade and the alpha hash both call it. */
export const withOrderedDither = (text: string): string => (text.includes(ORDERED_DITHER_WGSL) ? text : text + ORDERED_DITHER_WGSL);

export const ORDERED_DITHER_WGSL: string = /* wgsl */ `
fn orderedDither(pixel: vec2f) -> f32 {
  let p = vec2u(pixel);
  let a = p.x ^ p.y;
  return (f32(((a & 1u) << 3u) | ((p.y & 1u) << 2u) | (a & 2u) | ((p.y >> 1u) & 1u)) + 0.5) / 16.0;
}
`;
