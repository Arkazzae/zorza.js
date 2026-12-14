// A pre-encoded ASTC normal map (PackInput.textureVariants): taken when its level 0, decoded, holds the PNG image's X
// and Y in R and G within ASTC_NORMAL_LIMIT (src/pack/texture-variants.ts astcNormalMismatch), refused otherwise with
// what was compared and found, and refused without a PNG of its size to compare with.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { encodeAstc } from '../../src/pack/astc.ts';
import { buildPack, type PackInput } from '../../src/pack/build.ts';
import { mipChain } from '../../src/pack/mips.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';
import { encodeTestKtx2 } from './ktx2-encode.ts';
import { rgbaPng } from './png-encode.ts';

const SIZE = 32;

/** A normal map of bumps on a height field, X in R and Y in G (Z in B, A 255). */
function normalMap(size: number): Uint8Array {
  const height = (x: number, y: number): number => 3 * Math.sin(x / 3) * Math.cos(y / 5) + 2 * Math.exp(-((x - 20) ** 2 + (y - 10) ** 2) / 30);
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (height(x + 1, y) - height(x - 1, y)) / 2, dy = (height(x, y + 1) - height(x, y - 1)) / 2, len = Math.hypot(dx, dy, 1);
      out.set([-dx / len, -dy / len, 1 / len].map((c) => Math.round((c * 0.5 + 0.5) * 255)).concat(255), (y * size + x) * 4);
    }
  }
  return out;
}

/** A finer normal map: heights of noise blurred four times (xorshift), about as fine as a normal map gets before it is noise. */
function detailedMap(size: number): Uint8Array {
  let state = 11;
  const random = (): number => {
    state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0;
    return state / 4294967296;
  };
  const n = size + 2;
  let h = Float32Array.from({ length: n * n }, () => random() * 40);
  for (let k = 0; k < 4; k++) {
    const o = new Float32Array(n * n);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        let sum = 0, count = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (x + dx >= 0 && y + dy >= 0 && x + dx < n && y + dy < n) { sum += h[(y + dy) * n + x + dx]; count++; }
        o[y * n + x] = sum / count;
      }
    }
    h = o;
  }
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const at = (xx: number, yy: number): number => h[(yy + 1) * n + xx + 1];
      const dx = (at(x + 1, y) - at(x - 1, y)) / 2, dy = (at(x, y + 1) - at(x, y - 1)) / 2, len = Math.hypot(dx, dy, 1);
      out.set([-dx / len, -dy / len, 1 / len].map((c) => Math.round((c * 0.5 + 0.5) * 255)).concat(255), (y * size + x) * 4);
    }
  }
  return out;
}

const NORMAL = normalMap(SIZE);
/** `map` with X in R, G and B and Y in A, as ASTC encoders commonly store a normal map, or (`yFirst`) the other way round. */
const swizzled = (map: Uint8Array, yFirst = false): Uint8Array => map.map((_, i) => map[i - (i % 4) + ((i % 4 === 3) !== yFirst ? 1 : 0)]);

/** A quad whose material samples `image` as its normal map. */
function glb(image: Uint8Array, mime: string): Uint8Array {
  const g = new GltfBuilder();
  const material = g.material({ name: 'bumps', normalTexture: { index: g.texture(g.image(image, mime, 'bumps')) } });
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TANGENT: g.accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
  };
  g.scene([g.node({ name: 'quad', mesh: g.mesh({ name: 'quad', primitives: [{ attributes, material }] }) })]);
  return g.glb();
}

/** vkFormat of astc-WxH-unorm: ASTC_4x4_UNORM_BLOCK is 157, each footprint two further. */
const ASTC_ORDER = ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'];

/** A KTX2 file of the mip chain of `rgba` (SIZE square) in astc-WxH-unorm, encoded with `channels`. */
function astcKtx2(rgba: Uint8Array, block: [number, number], channels: 'rg' | 'rgba', size = SIZE): { bytes: Uint8Array; levels: Uint8Array[] } {
  const levels = mipChain(rgba, size, size, false).map((l) => encodeAstc(l.rgba, l.width, l.height, { block, channels }));
  return { bytes: encodeTestKtx2({ vkFormat: 157 + 2 * ASTC_ORDER.indexOf(block.join('x')), width: size, height: size, levels }), levels };
}

const build = (image: Uint8Array, mime: string, variant: Uint8Array) =>
  buildPack([{ file: 'n.glb', bytes: glb(image, mime), textureVariants: [{ image: 'bumps', file: 'n.ktx2', bytes: variant }] } as PackInput], { codecs: nodeCodecs });

test('our encoder\'s ASTC normal map is taken, as given, in 4 × 4 and 8 × 8', async () => {
  for (const block of [[4, 4], [8, 8]] as [number, number][]) {
    const { bytes, levels } = astcKtx2(NORMAL, block, 'rg');
    const r = build(rgbaPng(SIZE, SIZE, NORMAL), 'image/png', bytes);
    const t = r.toc.textures.find((x) => x.name === 'bumps')!;
    assert.deepEqual(t.variants?.map((v) => v.format), [`astc-${block.join('x')}-unorm`]);
    assert.deepEqual(await (await openPack(r.bytes)).textureLevels(t.variants![0]), levels);
  }
});

test('an ASTC normal map with X and Y in other channels is refused, saying what was compared and found', () => {
  const { bytes } = astcKtx2(swizzled(NORMAL), [4, 4], 'rgba');
  assert.throws(() => build(rgbaPng(SIZE, SIZE, NORMAL), 'image/png', bytes), (e: Error) => {
    assert.match(e.message, /^n\.glb: texture variant n\.ktx2: image 'bumps' is a normal map, and its ASTC variant is taken only when it holds X in R and Y in G, where the shader reads them; its level 0 decodes [\d.]+ from the image's R and [\d.]+ from its G on average, and up to \d+, in steps of 1\/255 \(at most 26 in each and 128 are taken\), so its X and Y are likely in other channels: store X in R and Y in G, give a BC5 or EAC RG11 variant, or let the image load$/);
    // X is right in R, Y wrong in G.
    const [, r, g] = /decodes ([\d.]+) from the image's R and ([\d.]+)/.exec(e.message)!.map(Number);
    assert.ok(r < 5 && g > 26, e.message);
    return true;
  });
});

test('a finer normal map in the largest footprint: our encoder\'s is taken, with X or Y in another channel it is refused', () => {
  const size = 48, map = detailedMap(size), png = rgbaPng(size, size, map);
  assert.equal(build(png, 'image/png', astcKtx2(map, [12, 12], 'rg', size).bytes).toc.textures[0].variants?.[0].format, 'astc-12x12-unorm');
  for (const yFirst of [false, true]) {
    assert.throws(() => build(png, 'image/png', astcKtx2(swizzled(map, yFirst), [12, 12], 'rgba', size).bytes), /so its X and Y are likely in other channels: store X in R and Y in G/);
  }
});

test('an ASTC normal map with no PNG of its size to compare with is refused', () => {
  const { bytes } = astcKtx2(NORMAL, [4, 4], 'rg');
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 32, 0, 32, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  assert.throws(() => build(jpeg, 'image/jpeg', bytes),
    /^GlbError: n\.glb: texture variant n\.ktx2: image 'bumps' is a normal map, .*; its image is image\/jpeg, and only a PNG image can be compared with it: give a BC5 or EAC RG11 variant, or let the image load$/);
  const small = astcKtx2(normalMap(16), [4, 4], 'rg', 16).bytes;
  assert.throws(() => build(rgbaPng(SIZE, SIZE, NORMAL), 'image/png', small),
    /; its level 0 is 16 × 16 and the image 32 × 32, so they cannot be compared texel by texel: give one of the image's size, a BC5 or EAC RG11 variant, or let the image load$/);
});
