// A pack written by Zorza 0.5.0, kept byte for byte (fixtures/legacy-0.5.0.bin, made from
// fixtures/legacy-0.5.0.source.ts): today's reader opens it, verifies every section and builds the same content as from
// a pack of the same model written by today's packer. Its textures are images only, and they load as images on any
// device.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { chooseTextureVariant, openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { decodePngPixels } from '../../tools/pack/png-pixels.ts';
import { legacyGlb, leafPixels } from './fixtures/legacy-0.5.0.source.ts';

const LEGACY = new Uint8Array(readFileSync(new URL('./fixtures/legacy-0.5.0.bin', import.meta.url)));

test('a 0.5.0 pack opens and verifies: its models, meshes, skeleton, clip and images', async () => {
  const pack = await openPack(LEGACY);
  assert.equal(pack.header.version, 1);
  assert.equal(pack.toc.generator, 'Zorza.js tools/pack.ts v1');
  assert.deepEqual(pack.toc.models.map((m) => m.name), ['legacy']);
  assert.deepEqual(pack.toc.textures.map((t) => [t.name, t.usages, t.colorSpace]), [
    ['leaf', ['baseColor'], 'srgb'], ['leaf_normal', ['normal'], 'linear'], ['leaf_orm', ['occlusion', 'metallicRoughness'], 'linear'],
  ]);
  for (const t of pack.toc.textures) assert.ok(!('variants' in t) && t.section >= 0, t.name);
  // Every section reads back with its CRC.
  for (let i = 0; i < pack.toc.sections.length; i++) await pack.section(i);
  const skeleton = pack.toc.skeletons[0];
  assert.deepEqual(skeleton.names, ['(root)', 'flap']);
  assert.deepEqual(pack.toc.clips.map((c) => [c.name, c.duration]), [['open', 1]]);
  // The base colour image is the PNG the model holds, mask and all.
  const leaf = decodePngPixels(await pack.section(pack.toc.textures[0].section), nodeCodecs.inflate);
  assert.deepEqual([leaf.width, leaf.height], [16, 16]);
  assert.deepEqual(leaf.rgba, leafPixels());
});

test('its content is what today\'s packer gives for the same model, and its images load on any device', async () => {
  const legacy = await (await openPack(LEGACY)).content();
  const today = await (await openPack(buildPack([{ file: 'legacy.glb', bytes: legacyGlb() }], { codecs: nodeCodecs }).bytes)).content();
  assert.deepEqual(legacy.materials, today.materials);
  // The packer keeps the model's PNGs as they are, but the model's are deflated by whichever zlib runs the fixture:
  // 0.5.0's machine and this one give other bytes for the same pixels. Everything else about a texture is exact.
  const images = (textures: typeof legacy.textures) => textures.map(({ bytes, ...rest }) => {
    assert.ok(bytes, rest.name);
    return { ...rest, pixels: decodePngPixels(bytes, nodeCodecs.inflate) };
  });
  assert.deepEqual(images(legacy.textures), images(today.textures));
  // Byte for byte: vertex streams, indices, quantisation boxes and draw ranges.
  assert.deepEqual(legacy.meshes, today.meshes);
  assert.deepEqual([...legacy.models], [...today.models]);
  assert.deepEqual(legacy.warnings, today.warnings);
  // An image-only texture has no variant for any device: it loads its image.
  const pack = await openPack(LEGACY);
  for (const t of pack.toc.textures) {
    for (const use of ['srgb', 'linear', 'normal'] as const) assert.equal(chooseTextureVariant(t, use, { bc: true, astc: true, etc2: true }), null);
  }
});
