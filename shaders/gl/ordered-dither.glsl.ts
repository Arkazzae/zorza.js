// GLSL ES 3.00 twin of ../ordered-dither.wgsl.ts.

export const ORDERED_DITHER_GLSL: string = `
float orderedDither(vec2 pixel) {
  uvec2 p = uvec2(pixel);
  uint a = p.x ^ p.y;
  return (float(((a & 1u) << 3u) | ((p.y & 1u) << 2u) | (a & 2u) | ((p.y >> 1u) & 1u)) + 0.5) / 16.0;
}
`;
