// A small GLB whose three PNG textures give every block family something to encode: colour with alpha, opaque data and
// a normal map, in sizes that leave partial blocks, short bands and a mip chain down to 1 × 1.
import { GltfBuilder } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

/** A w × h RGBA image of ramps and a soft edge, alpha varying unless `opaque`. */
export function rampPixels(w: number, h: number, salt: number, opaque = false): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      out.set([(x * 5 + salt * 13) & 255, (y * 3 + x + salt) & 255, ((x ^ y) * 7 + salt) & 255, opaque ? 255 : (x + y * 2) & 255], i * 4);
    }
  }
  return out;
}

/** One triangle with a material of three PNG textures: colour 96 × 72 with alpha, data 64 × 100 and a 72 × 72 normal map. */
export function textureGlb(): Uint8Array {
  const g = new GltfBuilder();
  const tex = (w: number, h: number, salt: number, opaque: boolean, name: string) => ({ index: g.texture(g.image(rgbaPng(w, h, rampPixels(w, h, salt, opaque)), 'image/png', name)) });
  const material = g.material({
    name: 'm', pbrMetallicRoughness: { baseColorTexture: tex(96, 72, 1, false, 'colour'), metallicRoughnessTexture: tex(64, 100, 2, true, 'data') },
    normalTexture: tex(72, 72, 3, true, 'normal'),
  });
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TANGENT: g.accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
  };
  g.scene([g.node({ name: 'tri', mesh: g.mesh({ name: 'tri', primitives: [{ attributes, material }] }) })]);
  return g.glb();
}
