// BuildOptions.library: a pack leaves out the images its library holds in the same way, and content() takes them from
// the library. Hashes, kinds of use and bytes are checked against the images that were written into the GLBs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageChannel, Worker } from 'node:worker_threads';
import { openPack, packLevel } from '../../src/asset/pack-reader.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { createEngine } from '../../src/engine.ts';
import { deflateRaw } from '../../src/pack/deflate.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { buildPack, type BuildOptions } from '../../src/pack/build.ts';
import { createPackWorkers, type PackWorkerPort } from '../../src/pack/workers.ts';
import { inspectPack } from '../../src/pack/report.ts';
import { joinLevels } from '../../src/scene/join-levels.ts';
import { createSceneStreamTarget } from '../../src/scene/stream-scene.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { GltfBuilder } from './fixtures.ts';
import { box } from './shared-fixture.ts';

/** An 8 × 8 PNG of one colour. */
function png(shade: number): Uint8Array {
  const rgba = new Uint8Array(8 * 8 * 4).fill(255);
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = shade; rgba[i + 1] = i % 64; rgba[i + 2] = 9; }
  return encodeRgbaPng(8, 8, rgba, deflateRaw);
}
const WALL = png(40), FLOOR = png(80), OWN = png(120);

type Use = 'color' | 'orm' | 'normal';
/** One box per [image, use]. */
function glb(parts: readonly (readonly [Uint8Array, Use, string])[]): Uint8Array {
  const g = new GltfBuilder();
  const nodes = parts.map(([bytes, use, name], k) => {
    const texture = { index: g.texture(g.image(bytes, 'image/png', name)) };
    const material = g.material({
      name: `${name}-${use}`,
      ...(use === 'color' ? { pbrMetallicRoughness: { baseColorTexture: texture } }
        : use === 'orm' ? { pbrMetallicRoughness: { metallicRoughnessTexture: texture } } : { normalTexture: texture }),
    });
    return g.node({ name: `n${k}`, mesh: g.mesh({ primitives: [{ ...box(g, [0, 0, 0], [1, 1, 1]), material }] }), translation: [k * 2, 0, 0] });
  });
  g.scene(nodes);
  return g.glb();
}

const build = (file: string, parts: Parameters<typeof glb>[0], options: BuildOptions = {}) =>
  buildPack([{ file, bytes: glb(parts) }], { codecs: nodeCodecs, ...options });
const COMMON = [[WALL, 'color', 'wall'], [FLOOR, 'color', 'floor']] as const;

async function libraryOf(options: BuildOptions = {}) {
  const built = build('common.glb', COMMON, options);
  const pack = await openPack(built.bytes);
  return { built, pack, library: { name: 'common.bin', toc: pack.toc } };
}

test('an image the library holds is left out, and content() reads it from the library', async () => {
  const { pack: common, library } = await libraryOf();
  const zone = build('zone.glb', [[WALL, 'color', 'wall'], [OWN, 'color', 'own']], { library });
  assert.deepEqual(zone.toc.library, { name: 'common.bin' });
  assert.deepEqual(zone.toc.textures.map((t) => [t.name, t.library ?? false, t.section < 0]), [['wall', true, true], ['own', false, false]]);
  assert.deepEqual(zone.toc.sections.filter((s) => s.kind === 'image').map((s) => s.name), ['image/zone/own']);
  assert.ok(zone.bytes.length < build('zone.glb', [[WALL, 'color', 'wall'], [OWN, 'color', 'own']]).bytes.length);
  assert.deepEqual(zone.warnings, []);

  const opened = await openPack(zone.bytes);
  const content = await opened.content(undefined, { library: common });
  assert.deepEqual(content.textures.map((t) => [t.name, t.bytes]), [['wall', WALL], ['own', OWN]]);
  assert.match(await inspectPack(zone.bytes, 'zone.bin'), /texture 0 'wall'.*in library 'common.bin'[\s\S]*not built, textures are in the library 'common.bin'/);
});

test('the same bytes used another way are not taken from the library', async () => {
  const { pack: common, library } = await libraryOf({ compress: ['bc'] });
  // The wall's base colour is this pack's roughness map: another encoding, so the pack keeps its own.
  const zone = build('zone.glb', [[WALL, 'orm', 'wall'], [FLOOR, 'color', 'floor']], { library, compress: ['bc'] });
  assert.deepEqual(zone.toc.textures.map((t) => t.library ?? false), [false, true]);
  assert.match(zone.warnings.join('\n'), /image 'wall' is in the library 'common\.bin', but the library has it as baseColor and this pack uses it as metallicRoughness/);
  const content = await (await openPack(zone.bytes)).content(undefined, { library: common, compression: { bc: true } });
  assert.deepEqual(content.textures.map((t) => [t.colorSpace, t.compressed?.format]), [['linear', 'bc7-rgba-unorm'], ['srgb', 'bc7-rgba-unorm-srgb']]);
});

test('block families and footprints have to agree, and images the library dropped are kept by a pack that keeps images', async () => {
  const cases: [BuildOptions, BuildOptions, boolean][] = [
    [{ compress: ['bc'] }, {}, false],
    [{}, { compress: ['bc'] }, false],
    [{ compress: ['bc'] }, { compress: ['bc'] }, true],
    [{ compress: ['astc'] }, { compress: ['astc'], astcBlock: [8, 8] }, false],
    [{ compress: ['astc'], astcBlock: [8, 8] }, { compress: ['astc'], astcBlock: [8, 8] }, true],
    [{ compress: ['bc'], imageFallback: false }, { compress: ['bc'] }, false],
    [{ compress: ['bc'], imageFallback: false }, { compress: ['bc'], imageFallback: false }, true],
  ];
  for (const [held, asked, shared] of cases) {
    const { library } = await libraryOf(held);
    const zone = build('zone.glb', [[WALL, 'color', 'wall']], { ...asked, library });
    assert.equal(zone.toc.textures[0].library ?? false, shared, JSON.stringify([held, asked]));
    assert.equal(zone.toc.library !== undefined, shared);
    if (!shared) assert.match(zone.warnings.join('\n'), /is in the library 'common\.bin', but /);
  }
});

test('a missing or different library is refused by the texture, its hash, and both libraries', async () => {
  const { library } = await libraryOf();
  const zone = await openPack(build('zone.glb', [[WALL, 'color', 'wall']], { library }).bytes);
  const hash = zone.toc.textures[0].hash;
  await assert.rejects(zone.content(), new RegExp(`texture 'wall' \\(hash ${hash}\\): is in the library 'common\\.bin', which content\\(\\) was not given`));
  const other = await openPack(build('other.glb', [[OWN, 'color', 'own']]).bytes);
  await assert.rejects(zone.content(undefined, { library: other }),
    new RegExp(`'wall' \\(hash ${hash}\\): is in the library 'common\\.bin', and the library given \\(models from other\\.glb; 1 textures\\) does not hold it`));
  const data = await openPack(build('data.glb', [[WALL, 'orm', 'wall']]).bytes);
  await assert.rejects(zone.content(undefined, { library: data }), /holds it for metallicRoughness, not for baseColor/);
  // A library that only grew still serves the packs made with the smaller one.
  const grown = await openPack(build('common.glb', [...COMMON, [OWN, 'color', 'own']]).bytes);
  assert.equal((await zone.content(undefined, { library: grown })).textures.length, 1);
  await assert.rejects(async () => build('zone.glb', [[WALL, 'color', 'wall']], { library: { name: '', toc: zone.toc } }), /library needs a name and the toc/);
  assert.throws(() => build('zone.glb', [[WALL, 'color', 'wall']], { library: { name: 'z', toc: zone.toc } }), /library 'z' uses a library itself/);
  // A texture without an image is allowed only when the pack names its library.
  const toc = structuredClone(zone.toc) as { library?: unknown };
  delete toc.library;
  assert.throws(() => validatePackToc(toc, 0), /textures\[0\]\.section: is −1/);
});

test('a library texture is on the GPU once for the packs of a level and leaves with the last of them', async () => {
  const fake = installFakeWebGpu();
  const global = globalThis as { createImageBitmap?: unknown };
  const decode = global.createImageBitmap;
  global.createImageBitmap = async () => ({ width: 8, height: 8, close() {} });
  try {
    const { pack: common, library } = await libraryOf();
    const zones = await Promise.all(['a.glb', 'b.glb'].map(async (file) => {
      const pack = await openPack(build(file, [[WALL, 'color', 'wall']], { library }).bytes);
      return packLevel(pack, [{ model: file.slice(0, 1), position: [0, 0, 0] }], { library: common });
    }));
    assert.equal(zones[0].textureKeys[0], zones[1].textureKeys[0]);

    const joined = joinLevels(zones);
    assert.equal(joined.textures.length, 1);
    assert.equal(joined.meshes.length, 2);
    assert.deepEqual(joined.materials.map((m) => m.colorTexture), [0, 0]);
    assert.deepEqual(joined.meshes.map((m) => m.submeshes[0].material), [0, 1]);
    assert.deepEqual(joined.statics.map((s) => s.mesh), [0, 1]);

    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene({ meshes: [], materials: [{}], textures: [] }, { editable: true });
    const camera = engine.createCamera();
    const target = createSceneStreamTarget(scene);
    const run = async (step: Promise<void>): Promise<void> => {
      for (let k = 0; k < 8; k++) { await new Promise((r) => setImmediate(r)); engine.frame(scene, camera, 16 * k); }
      await step;
    };
    const signal = new AbortController().signal;
    const before = engine.stats.textureBytes;
    await run(target.show(0, 0, zones[0], -1, signal));
    const one = engine.stats.textureBytes - before;
    assert.ok(one > 0);
    await run(target.show(1, 0, zones[1], -1, signal));
    assert.equal(engine.stats.textureBytes - before, one, 'the second zone uploads no second copy');
    await run(target.hide(0, 0, signal));
    assert.equal(engine.stats.textureBytes - before, one, 'the second zone still draws it');
    await run(target.hide(1, 0, signal));
    assert.equal(engine.stats.textureBytes, before);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    global.createImageBitmap = decode;
    fake.restore();
  }
});

test('without the option, and with a library that holds nothing of the pack, the bytes are as before', async () => {
  const parts = [[OWN, 'color', 'own']] as const;
  const { library } = await libraryOf();
  assert.deepEqual(build('zone.glb', parts, { library }).bytes, build('zone.glb', parts).bytes);
});

test('pack workers take the library as they take any option, and make the bytes buildPack makes', async () => {
  const { library } = await libraryOf();
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./pack-worker-node.ts', import.meta.url), { workerData: { port: port2, mode: 'honest' }, transferList: [port2] });
  const packer = createPackWorkers([port1 as unknown as PackWorkerPort], { onWorkerError: () => {} });
  try {
    const parts = [[WALL, 'color', 'wall'], [OWN, 'color', 'own']] as const;
    const built = await packer.build([{ file: 'zone.glb', bytes: glb(parts) }], { library });
    assert.deepEqual(built.toc.textures.map((t) => t.library ?? false), [true, false]);
    assert.deepEqual(built.bytes, buildPack([{ file: 'zone.glb', bytes: glb(parts) }], { library }).bytes);
  } finally {
    packer.dispose();
    port1.close();
    await worker.terminate();
  }
});
