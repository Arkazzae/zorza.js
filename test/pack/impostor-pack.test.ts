// Impostors through the packer (PackInput.impostor, TocModel.impostor): a textured box baked into two PNG atlases
// that are textures of the pack with their own usages and colour spaces; the TOC entry validates and a wrong one does
// not; with --compress bc both atlases get BC7 variants whose chains stop at tiles of 4 texels; a hemisphere grid is
// recorded as such; and a model without the option is packed without one.

import * as variantFormats from '../../src/asset/texture-variant-formats.ts';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { validatePackToc } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import type { PackInput, PackResult } from '../../src/pack/build.ts';
import { impostorMipLevels } from '../../src/pack/impostor.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { GltfBuilder } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

/** A box 2 × 1 × 1 with a 4 × 4 two-colour checker as its base colour, one quad per face. */
function boxGlb(): Uint8Array {
  const g = new GltfBuilder();
  const checker = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) checker.set(((i % 4) + (i >> 2)) & 1 ? [230, 40, 30, 255] : [20, 60, 220, 255], i * 4);
  const material = g.material({ name: 'paint', pbrMetallicRoughness: { baseColorTexture: { index: g.texture(g.image(rgbaPng(4, 4, checker), 'image/png', 'checker')) } } });
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  const half = [1, 0.5, 0.5];
  for (const [axis, sign] of [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]] as const) {
    const a = (axis + 1) % 3, b = (axis + 2) % 3, base = positions.length / 3;
    const corners = sign > 0 ? [[-1, -1], [1, -1], [1, 1], [-1, 1]] : [[-1, -1], [-1, 1], [1, 1], [1, -1]];
    for (const [u, v] of corners) {
      const p = [0, 0, 0], n = [0, 0, 0];
      p[axis] = sign * half[axis]; p[a] = u * half[a]; p[b] = v * half[b]; n[axis] = sign;
      positions.push(...p); normals.push(...n); uvs.push((u + 1) / 2, (v + 1) / 2);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const mesh = g.mesh({ name: 'box', primitives: [{
    attributes: { POSITION: g.accessor(positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(normals, 'VEC3'), TEXCOORD_0: g.accessor(uvs, 'VEC2') },
    indices: g.accessor(indices, 'SCALAR', { componentType: 5123 }), material,
  }] });
  g.scene([g.node({ name: 'box', mesh })]);
  return g.glb();
}

const BOX = boxGlb();
const pack = (over: Partial<PackInput> = {}, options: Parameters<typeof buildPack>[1] = {}): PackResult => buildPack([{ file: 'box.glb', bytes: BOX, ...over }], { ...options, codecs: nodeCodecs });

test('a model baked as an impostor: two PNG atlases with their usages, and a TOC entry that validates', () => {
  const r = pack({ impostor: { grid: 4, tile: 32 } });
  const im = r.toc.models[0].impostor!;
  assert.deepEqual({ ...im, center: im.center.map((c) => Math.round(c * 1e6) / 1e6) }, { kind: 'sphere', grid: 4, tile: 32, color: 1, normal: 2, center: [0, 0, 0], radius: im.radius });
  assert.ok(Math.abs(im.radius - Math.hypot(1, 0.5, 0.5)) < 1e-6);
  const color = r.toc.textures[im.color], normal = r.toc.textures[im.normal];
  assert.deepEqual([color.name, color.usages, color.colorSpace, color.mimeType], ['box#impostor-color', ['impostorColor'], 'srgb', 'image/png']);
  assert.deepEqual([normal.name, normal.usages, normal.colorSpace], ['box#impostor-normal', ['impostorNormal'], 'linear']);
  assert.deepEqual([color.width, color.height], [128, 128]);
  // The atlas holds the checker's colours where the box is seen, and nothing in a tile's corner.
  const section = r.toc.sections[color.section];
  const pixels = decodePngPixels(r.bytes.subarray(section.offset, section.offset + section.length), nodeCodecs.inflate);
  let red = 0, blue = 0;
  for (let i = 0; i < 128 * 128; i++) {
    if (pixels.rgba[i * 4 + 3] !== 255) continue;
    if (pixels.rgba[i * 4] > 200) red++;
    if (pixels.rgba[i * 4 + 2] > 200) blue++;
  }
  assert.ok(red > 500 && blue > 500, `${red} red and ${blue} blue texels`);
  assert.equal(pixels.rgba[3], 0);

  const end = r.toc.sections[0].offset;
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), end, variantFormats));
  const bad = (edit: (toc: any) => void, message: RegExp): void => {
    const toc = JSON.parse(JSON.stringify(r.toc));
    edit(toc);
    assert.throws(() => validatePackToc(toc, end, variantFormats), message);
  };
  bad((t) => { t.models[0].impostor.color = 0; }, /models\[0\]\.impostor\.color: texture 0 is not used as impostorColor/);
  bad((t) => { t.models[0].impostor.kind = 'cube'; }, /models\[0\]\.impostor\.kind/);
  bad((t) => { t.models[0].impostor.grid = 0; }, /models\[0\]\.impostor\.grid/);
  bad((t) => { t.models[0].impostor.radius = 0; }, /models\[0\]\.impostor\.radius: expected a positive radius/);
});

test('without the option there is no impostor; a hemisphere grid is recorded as one', () => {
  const plain = pack();
  assert.ok(!('impostor' in plain.toc.models[0]));
  assert.ok(!plain.toc.textures.some((t) => t.usages.some((u) => u.startsWith('impostor'))));
  assert.equal(pack({ impostor: { grid: 2, tile: 16, kind: 'hemisphere' } }).toc.models[0].impostor!.kind, 'hemisphere');
  assert.throws(() => pack({ impostor: { grid: 2, tile: 3 } }), /impostor: tile 3 is not a power of two from 4 to 512/);
  assert.throws(() => pack({ impostor: { grid: 2, tile: 48 } }), /impostor: tile 48 is not a power of two/);
});

test('with --compress bc both atlases get BC7 variants whose chains stop at tiles of 4 texels', () => {
  const r = pack({ impostor: { grid: 4, tile: 32 } }, { compress: ['bc'] });
  const im = r.toc.models[0].impostor!;
  const levels = impostorMipLevels(32);
  assert.equal(levels, 4);
  assert.deepEqual(r.toc.textures[im.color].variants?.map((v) => [v.format, v.levels.length]), [['bc7-rgba-unorm-srgb', levels]]);
  assert.deepEqual(r.toc.textures[im.normal].variants?.map((v) => [v.format, v.levels.length]), [['bc7-rgba-unorm', levels]]);
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset, variantFormats));
  // The model's own texture keeps its full chain.
  assert.equal(r.toc.textures[0].variants?.[0].levels.length, 3);
});
