// Family choice and fallback over every device (each subset of bc, astc, etc2) and pack (given ASTC and ETC2/EAC
// variants, with and without --compress bc, with and without the image fallback): the reader's choice must be a
// variant of a family the device samples that serves the texture's use, preferring bc, then astc, then etc2, or the
// image when none serves; the engine's load-time checks (texture-blocks.ts blockKit) must take what the reader gives;
// and the only refusal is a texture packed without its image on a device that samples none of the pack's families.
// And the packer refuses an ETC2 RGB8 variant, which has no alpha, for an image whose alpha a material draws.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GltfBuilder } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';
import { encodeTestKtx2 } from './ktx2-encode.ts';
import { buildPack, type BuildOptions } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { openPack, type TextureCompression } from '../../src/asset/pack-reader.ts';
import { blockKit } from '../../src/render/texture-blocks.ts';
import { formatFor } from '../../src/render/texture-decode.ts';
import { resolveTexture } from '../../src/render/content-defaults.ts';
import type { TextureDesc } from '../../src/scene-contract/content-types.ts';

const FAMILY_OF = (format: string): 'bc' | 'astc' | 'etc2' => (format.startsWith('bc') ? 'bc' : format.startsWith('astc') ? 'astc' : 'etc2');
const VK: Record<string, number> = { 'astc-4x4-unorm-srgb': 158, 'astc-8x8-unorm': 171, 'etc2-rgba8unorm-srgb': 152, 'etc2-rgb8unorm-srgb': 148, 'etc2-rgba8unorm': 151, 'eac-rg11unorm': 155 };
const BLOCK: Record<string, [number, number, number]> = {
  'astc-4x4-unorm-srgb': [4, 4, 16], 'astc-8x8-unorm': [8, 8, 16], 'etc2-rgba8unorm-srgb': [4, 4, 16], 'etc2-rgb8unorm-srgb': [4, 4, 8], 'etc2-rgba8unorm': [4, 4, 16], 'eac-rg11unorm': [4, 4, 16],
};
function ktx(format: string, size: number): Uint8Array {
  const [bw, bh, bytes] = BLOCK[format], count = Math.log2(size) + 1;
  const levels = Array.from({ length: count }, (_, k) => {
    const level = new Uint8Array(Math.ceil(Math.max(1, size >> k) / bw) * Math.ceil(Math.max(1, size >> k) / bh) * bytes).fill(k + 1);
    // ASTC: valid LDR void extents (a block of one repeated byte is an illegal encoding, which the packer refuses).
    if (format.startsWith('astc-')) for (let o = 0; o < level.length; o += 16) level.set([0xfc, 0xfd, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], o);
    return level;
  });
  return encodeTestKtx2({ vkFormat: VK[format], width: size, height: size, levels });
}

/** A quad whose one material samples 'base' (colour, with alpha), 'nrm' (normal map) and 'orm' (metallic-roughness), all 16 × 16 PNGs. */
function glb(alphaMode?: 'MASK' | 'BLEND'): Uint8Array {
  const g = new GltfBuilder();
  const png = (salt: number, alpha: (i: number) => number) => {
    const rgba = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < 256; i++) rgba.set([(i * 7 + salt) & 255, (i * 3 + salt) & 255, (i + salt * 5) & 255, alpha(i)], i * 4);
    return rgbaPng(16, 16, rgba);
  };
  const tex = (bytes: Uint8Array, name: string) => ({ index: g.texture(g.image(bytes, 'image/png', name)) });
  const base = tex(png(1, (i) => (i < 128 ? 0 : 255)), 'base'), nrm = tex(png(2, () => 255), 'nrm'), orm = tex(png(3, () => 255), 'orm');
  const material = g.material({ name: 'm', pbrMetallicRoughness: { baseColorTexture: base, metallicRoughnessTexture: orm }, normalTexture: nrm, ...(alphaMode ? { alphaMode } : {}) });
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TANGENT: g.accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
  };
  g.scene([g.node({ name: 'quad', mesh: g.mesh({ name: 'quad', primitives: [{ attributes, material }] }) })]);
  return g.glb();
}

const GIVEN = [
  { image: 'base', file: 'base-astc.ktx2', bytes: ktx('astc-4x4-unorm-srgb', 16) },
  { image: 'base', file: 'base-etc.ktx2', bytes: ktx('etc2-rgba8unorm-srgb', 16) },
  { image: 'orm', file: 'orm-astc.ktx2', bytes: ktx('astc-8x8-unorm', 16) },
  { image: 'orm', file: 'orm-etc.ktx2', bytes: ktx('etc2-rgba8unorm', 16) },
  { image: 'nrm', file: 'nrm-eac.ktx2', bytes: ktx('eac-rg11unorm', 16) },
];

const DEVICES: TextureCompression[] = [];
for (let m = 0; m < 8; m++) DEVICES.push({ ...(m & 1 ? { bc: true } : {}), ...(m & 2 ? { astc: true } : {}), ...(m & 4 ? { etc2: true } : {}) });
const name = (c: TextureCompression): string => Object.keys(c).join('+') || 'none';

test('every device and pack: a variant of a family the device samples serving the use, preferred bc > astc > etc2, else the image; the engine takes it', async () => {
  const report: string[] = [];
  for (const compress of [[], ['bc']] as BuildOptions['compress'][]) {
    for (const imageFallback of [true, false]) {
      const r = buildPack([{ file: 'q.glb', bytes: glb(), textureVariants: GIVEN }], { codecs: nodeCodecs, compress, imageFallback });
      const pack = await openPack(r.bytes);
      const toc = pack.toc;
      const pk = `compress=${compress!.join() || '-'} fallback=${imageFallback}`;
      report.push(`${pk}: ${toc.textures.map((t) => `${t.name}[${t.section < 0 ? 'no image' : 'image'}; ${(t.variants ?? []).map((v) => v.format).join(', ')}]`).join(' ')}`);
      for (const device of DEVICES) {
        let textures: TextureDesc[];
        try {
          textures = (await pack.content(undefined, { compression: device })).textures as TextureDesc[];
        } catch (e) {
          // Allowed only for a texture without its image whose variant families the device lacks entirely.
          const dropped = toc.textures.filter((t) => t.section < 0);
          const ok = dropped.length > 0 && dropped.some((t) => !(t.variants ?? []).some((v) => device[FAMILY_OF(v.format)]));
          assert.ok(ok, `${pk} ${name(device)}: threw ${(e as Error).message}`);
          report.push(`  ${name(device)}: refused (${(e as Error).message.slice(0, 90)}...)`);
          continue;
        }
        const support = (format: string): string | null => (device[FAMILY_OF(format)] ? null : `no ${FAMILY_OF(format)}`);
        const kit = blockKit(support as never);
        const got: string[] = [];
        textures.forEach((t, i) => {
          const tt = toc.textures.find((x) => x.name === t.name)!;
          const use = t.usage === 'normal' ? 'normal' : t.colorSpace;
          const serving = (tt.variants ?? []).filter((v) => {
            const f = FAMILY_OF(v.format);
            const uses = v.format.endsWith('-srgb') ? ['srgb'] : /^(bc5|eac)/.test(v.format) ? ['normal'] : f === 'astc' ? ['linear', 'normal'] : ['linear'];
            return device[f] && uses.includes(use!);
          });
          const best = ['bc', 'astc', 'etc2'].map((f) => serving.find((v) => FAMILY_OF(v.format) === f)).find((v) => v !== undefined);
          if (t.compressed) {
            assert.equal(t.compressed.format, best?.format, `${pk} ${name(device)} ${t.name}: loaded ${t.compressed.format}`);
            const resolved = resolveTexture(t, i);
            kit.check(resolved);
            assert.equal(kit.format(resolved, formatFor(resolved)), t.compressed.format);
            kit.fit(resolved, 4096, 4096);
          } else {
            assert.equal(best, undefined, `${pk} ${name(device)} ${t.name}: loaded the image though ${best?.format} serves`);
            assert.ok(tt.section >= 0);
          }
          got.push(`${t.name}:${t.compressed?.format ?? 'image'}`);
        });
        report.push(`  ${name(device)}: ${got.join(' ')}`);
      }
    }
  }
});

test('an ETC2 RGB8 variant (no alpha) of an image whose alpha a material draws is refused, naming the format that carries it', () => {
  for (const alphaMode of ['MASK', 'BLEND'] as const) {
    for (const [format, carries] of [['etc2-rgb8unorm-srgb', 'etc2-rgba8unorm-srgb']] as const) {
      const given = [{ image: 'base', file: 'base-etc-rgb.ktx2', bytes: ktx(format, 16) }];
      assert.throws(() => buildPack([{ file: 'q.glb', bytes: glb(alphaMode), textureVariants: given }], { codecs: nodeCodecs }), (e: Error) =>
        e.constructor.name === 'GlbError' && e.message === `q.glb: texture variant base-etc-rgb.ktx2: image 'base' is the base colour of a material with alphaMode ${alphaMode}, and ${format} has no alpha, so a device that loads it would lose the cut-outs or the transparency; give ${carries}, which carries it`);
    }
  }
  // An opaque material's base colour takes it, as before.
  const r = buildPack([{ file: 'q.glb', bytes: glb(), textureVariants: [{ image: 'base', file: 'b.ktx2', bytes: ktx('etc2-rgb8unorm-srgb', 16) }] }], { codecs: nodeCodecs });
  assert.deepEqual(r.toc.textures.find((t) => t.name === 'base')!.variants?.map((v) => v.format), ['etc2-rgb8unorm-srgb']);
  // A specular texture's weight is in its alpha.
  const g = new GltfBuilder();
  const rgba = new Uint8Array(16 * 16 * 4).fill(200);
  const spec = { index: g.texture(g.image(rgbaPng(16, 16, rgba), 'image/png', 'spec')) };
  const material = g.material({ name: 's', extensions: { KHR_materials_specular: { specularTexture: spec } } });
  const attributes = { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2') };
  g.scene([g.node({ name: 'quad', mesh: g.mesh({ name: 'quad', primitives: [{ attributes, material }] }) })]);
  assert.throws(() => buildPack([{ file: 's.glb', bytes: g.glb(), textureVariants: [{ image: 'spec', file: 's.ktx2', bytes: ktx('etc2-rgb8unorm-srgb', 16) }] }], { codecs: nodeCodecs }),
    /^GlbError: s\.glb: texture variant s\.ktx2: image 'spec' is a specular texture, whose weight is in its alpha, and etc2-rgb8unorm-srgb has no alpha; give etc2-rgba8unorm-srgb, which carries it$/);
});
