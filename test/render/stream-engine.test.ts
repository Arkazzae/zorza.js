// World streaming end to end on the engine (RFC 24, on RFC 22's WebGPU applier): tiles packed apart, read as region
// levels (packLevel), streamed into an editable scene by a world streamer through createSceneStreamTarget as the
// camera comes and goes. Each tile's statics, meshes, materials and BC textures go in as one edit; the border image
// the tiles share is one texture; when the camera leaves, everything of the tiles goes and the scene is as it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPack, packLevel } from '../../src/asset/pack-reader.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, updateCamera } from '../../src/engine.ts';
import { createSceneStreamTarget } from '../../src/scene/stream-scene.ts';
import type { SceneCore } from '../../src/render/backend.ts';
import { createWorldStreamer, distancePolicy, type StreamRegionDesc } from '../../src/scene/streaming.ts';
import type { StreamLevelContent } from '../../src/scene/stream-edits.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { rgbaPng } from '../pack/png-encode.ts';
import { installFakeWebGpu } from './fakes.ts';

const pixels = (salt: number): Uint8Array => new Uint8Array(8 * 8 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 13 + salt * 71) & 255));
const BORDER = rgbaPng(8, 8, pixels(1));

/** Tile k: a 10 m quad with the shared border image as base colour and its own image as emissive. */
function tile(k: number): Uint8Array {
  const g = new GltfBuilder();
  const border = g.texture(g.image(BORDER, 'image/png', 'border')), own = g.texture(g.image(rgbaPng(8, 8, pixels(10 + k)), 'image/png', `own${k}`));
  const material = g.material({ name: `ground${k}`, pbrMetallicRoughness: { baseColorTexture: { index: border } }, emissiveTexture: { index: own }, emissiveFactor: [1, 1, 1] });
  const quad = g.mesh({
    name: `ground${k}`,
    primitives: [{
      attributes: {
        POSITION: g.accessor([0, 0, 0, 10, 0, 0, 10, 0, 10, 0, 0, 10], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 'VEC3'),
        TEXCOORD_0: g.accessor([0, 0, 1, 0, 1, 1, 0, 1], 'VEC2'),
      },
      indices: g.accessor([0, 2, 1, 0, 3, 2], 'SCALAR', { componentType: 5123 }), material,
    }],
  });
  g.json.asset.extras = { name: `tile${k}` };
  g.scene([g.node({ name: 'ground', mesh: quad })]);
  return g.glb();
}

test('webgpu: tiles stream into an editable scene as the camera comes, and leave nothing when it goes', async () => {
  const fake = installFakeWebGpu({ features: ['texture-compression-bc'] });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    assert.equal(engine.caps.bc, true);
    const ground = buildMesh({ name: 'base', positions: [-1, -1, -1, 1, -1, -1, 1, -1, 1, -1, -1, 1], indices: [0, 2, 1, 0, 3, 2] });
    const scene = await engine.createScene({ meshes: [ground], materials: [{ name: 'base' }], statics: [{ mesh: 0 }] }, { editable: true });
    const core = scene.internal as unknown as SceneCore;
    const built = { textures: core.mem.textureBytes, statics: scene.internal.world.chunkDraws.reduce((n, d) => n + d, 0) };
    const levels: StreamLevelContent[] = await Promise.all([0, 1, 2, 3].map(async (k) => {
      const pack = await openPack(buildPack([{ file: `tile${k}.glb`, bytes: tile(k) }], { compress: ['bc'], codecs: nodeCodecs }).bytes);
      return packLevel(pack, [{ model: `tile${k}`, position: [(k % 2) * 10, 0, Math.floor(k / 2) * 10] }], { compression: engine.caps });
    }));
    const regions: StreamRegionDesc[] = [0, 1, 2, 3].map((k) => ({ name: `tile${k}`, min: [(k % 2) * 10, 0, Math.floor(k / 2) * 10], max: [(k % 2) * 10 + 10, 1, Math.floor(k / 2) * 10 + 10], levels: 1 }));
    const target = createSceneStreamTarget(scene);
    const streamer = createWorldStreamer<StreamLevelContent>({
      regions, policy: distancePolicy([40]), target,
      source: { load: (r) => Promise.resolve(levels[r]), uploadBytes: (c) => target.uploadBytes(c) },
    });
    const camera = engine.createCamera();
    let now = 0;
    const run = async (x: number, frames: number): Promise<void> => {
      for (let f = 0; f < frames; f++) {
        lookAt(camera, x, 5, 10, x, 0, 10);
        updateCamera(camera, 16 / 9);
        streamer.update(camera, 720, 1 / 60);
        engine.frame(scene, camera, (now += 16));
        for (let k = 0; k < 3; k++) await new Promise((r) => setImmediate(r));
      }
    };
    // Near the tiles: all four come, in batches of edits.
    await run(10, 20);
    assert.deepEqual([0, 1, 2, 3].map((r) => streamer.drawn(r)), [0, 0, 0, 0]);
    const statics = scene.internal.world.chunkDraws.reduce((n, d) => n + d, 0);
    assert.ok(statics > built.statics, 'the tiles draw');
    // The border image once per use for all four tiles, as BC: one texture of it, plus each tile's own.
    assert.equal(target.shared.size, 4 + 1, 'four own images and the border');
    assert.ok(levels.every((l) => l.textures.every((d) => d.compressed !== undefined)), 'the levels load their BC variants');
    // Far away: every tile goes, and the scene is back to what it was built with.
    await run(2000, 20);
    assert.deepEqual([0, 1, 2, 3].map((r) => streamer.drawn(r)), [-1, -1, -1, -1]);
    assert.equal(scene.internal.world.chunkDraws.reduce((n, d) => n + d, 0), built.statics);
    assert.equal(core.mem.textureBytes, built.textures);
    assert.equal(target.shared.size, 0);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
