import { editText } from './edit-text.ts';

// A native temporal view renders into its own tile before copying it into the target. Suppress subpixel coverage
// changes before another view samples it, without filtering the history itself. The 1/2 centre and four 1/8 taps
// preserve constant colours and filter premultiplied RGB and alpha together. Clamp within the tile even at offsets.
const tileSample = /* wgsl */ `
fn copyViewPixel(p: vec2i) -> vec4f {
  let c = textureLoad(resolvedTex, p, 0);
  let hi = vec2i(textureDimensions(resolvedTex)) - 1;
  let left = textureLoad(resolvedTex, max(p - vec2i(1, 0), vec2i(0)), 0);
  let right = textureLoad(resolvedTex, min(p + vec2i(1, 0), hi), 0);
  let top = textureLoad(resolvedTex, max(p - vec2i(0, 1), vec2i(0)), 0);
  let bottom = textureLoad(resolvedTex, min(p + vec2i(0, 1), hi), 0);
  return c + (left + right + top + bottom - 4.0 * c) * 0.125;
}
`;

const copy = '@fragment\nfn fs_copy(';
export function temporalViewCopy(base: string): string {
  return editText(base, [
    [copy, tileSample + copy, 1],
    ['textureLoad(resolvedTex, vec2i(v.position.xy), 0)', 'copyViewPixel(vec2i(v.position.xy))', 2],
  ], 'temporal target copy');
}
