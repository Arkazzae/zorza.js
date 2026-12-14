// A pre-encoded ASTC variant (PackInput.textureVariants) is scanned block by block (texture-variants.ts
// checkAstcBlocks): a block that needs HDR or is an illegal encoding is refused, naming the file, the level and the
// block, since a device shows it as magenta on one backend and as HDR or NaN on another.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPack, type PackInput } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { ASTC_VECTORS } from './astc-vectors.ts';
import { GltfBuilder } from './fixtures.ts';
import { encodeTestKtx2 } from './ktx2-encode.ts';
import { rgbaPng } from './png-encode.ts';

const ORDER = ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'];

/** A quad whose material samples a `w` × `h` PNG 'leaf' as base colour. */
function glb(w: number, h: number): Uint8Array {
  const g = new GltfBuilder();
  const material = g.material({ name: 'm', pbrMetallicRoughness: { baseColorTexture: { index: g.texture(g.image(rgbaPng(w, h, new Uint8Array(w * h * 4).fill(200)), 'image/png', 'leaf')) } } });
  const attributes = { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2') };
  g.scene([g.node({ name: 'quad', mesh: g.mesh({ name: 'quad', primitives: [{ attributes, material }] }) })]);
  return g.glb();
}

/** One sRGB level of 3 × 2 blocks of footprint `fw` × `fh`, all a valid void extent but block `at`, which is `block`. */
function level(fw: number, fh: number, block: Uint8Array, at: number): { bytes: Uint8Array; size: [number, number] } {
  const fill = ASTC_VECTORS.find((v) => v.name === 'void extent')!.block, bytes = new Uint8Array(6 * 16);
  for (let b = 0; b < 6; b++) bytes.set(b === at ? block : fill, b * 16);
  return { bytes, size: [3 * fw, 2 * fh] };
}

const pack = ([w, h]: [number, number], ktx: Uint8Array) =>
  buildPack([{ file: 'q.glb', bytes: glb(w, h), textureVariants: [{ image: 'leaf', file: 'leaf.ktx2', bytes: ktx }] } as PackInput], { codecs: nodeCodecs });

test('a given ASTC variant with a block that needs HDR or is illegal is refused, naming the level and the block', () => {
  const odd = ASTC_VECTORS.filter((v) => v.kind !== 'ldr');
  assert.equal(odd.length, 13);
  for (const v of odd) {
    const [fw, fh] = v.footprint, { bytes, size } = level(fw, fh, v.block, 4);
    // ASTC sRGB is vkFormat 158 for 4 × 4, each footprint two further.
    const ktx = encodeTestKtx2({ vkFormat: 158 + 2 * ORDER.indexOf(`${fw}x${fh}`), width: size[0], height: size[1], levels: [bytes] });
    const sentence = v.kind === 'hdr'
      ? 'needs HDR, which a device shows as magenta on one backend and decodes as HDR on another; give a file of LDR blocks'
      : 'is an illegal ASTC encoding, which a device shows as magenta on one backend and as NaN on another, where it spreads through lighting; give a file of LDR blocks';
    assert.throws(() => pack(size, ktx), (e: Error) =>
      e.constructor.name === 'GlbError' && e.message === `q.glb: texture variant leaf.ktx2: level 0, block 4 (column 1, row 1) ${sentence}`, v.name);
  }
  // The same file with LDR blocks only is taken.
  const { bytes, size } = level(4, 4, ASTC_VECTORS.find((v) => v.name === 'mode 8: RGB direct')!.block, 4);
  const r = pack(size, encodeTestKtx2({ vkFormat: 158, width: size[0], height: size[1], levels: [bytes] }));
  assert.deepEqual(r.toc.textures[0].variants?.map((v) => v.format), ['astc-4x4-unorm-srgb']);
});
