// A pack's block-compressed textures from the packer to the GPU (plan-0.6.0, "GPU-compressed textures in packs"): the
// reader picks the variants the engine's device samples (engine.caps), and the WebGL 2 backend uploads their levels
// as packed, generating no mips. On a device without them, a pack that left its images out cannot load, and says
// which textures and formats it needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPack, packLevel, PackError } from '../../src/asset/pack-reader.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { foliagePacks } from '../../bench/gen/compressed-pack.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const { lean } = foliagePacks();

async function start(extensions: string[]) {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', ...extensions] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
  return { fake, engine };
}

test('webgl2: a pack\'s BC7 and BC5 variants load as the device samples them and upload level by level, no mips generated', async () => {
  const { fake, engine } = await start(['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc']);
  assert.equal(engine.caps.bc, true);
  const pack = await openPack(lean.bytes);
  const level = await packLevel(pack, [{ model: 'foliage', position: [0, 0, 0] }], { compression: engine.caps });
  assert.deepEqual(level.textures.map((t) => [t.name, t.compressed?.format, t.compressed?.levels.length]), [
    ['leaf_sheet', 'bc7-rgba-unorm-srgb', 10], ['bark_normal', 'bc5-rg-unorm', 10],
  ]);
  const content: SceneContent = { meshes: level.meshes, materials: level.materials, textures: level.textures, statics: level.statics };
  fake.calls.length = 0;
  const scene = await engine.createScene(content);
  const uploads = fake.named('compressedTexSubImage2D');
  // Ten levels of each, 512 × 512 down to 1 × 1, as packed.
  assert.equal(uploads.length, 20);
  const leaf = level.textures[0].compressed!.levels;
  assert.deepEqual(uploads.slice(0, 10).map((c) => [c[2], c[5], c[6], (c[8] as Uint8Array).length]), leaf.map((l, i) => [i, Math.max(1, 512 >> i), Math.max(1, 512 >> i), l.length]));
  assert.deepEqual(fake.named('generateMipmap'), [], 'the levels are the mips');
  engine.frame(scene, engine.createCamera(), 0);
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

test('webgl2 without BPTC and RGTC: the variants alone cannot load, and the reader names the textures and the formats', async () => {
  const { engine } = await start([]);
  assert.equal(engine.caps.bc, false);
  const pack = await openPack(lean.bytes);
  await assert.rejects(pack.content(undefined, { compression: engine.caps }), (e: Error) => e instanceof PackError
    && /^pack: texture 'leaf_sheet' was packed without its image, only as bc7-rgba-unorm-srgb, which a device samples with texture compression 'bc'; this one does not/.test(e.message));
  engine.destroy();
});
