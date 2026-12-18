// A loaded model's animation (src/anim/model-anim.ts): skeleton and clips from its pack, the game's events checked
// against its clips, and a player of it that plays a clip and sends an event.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadAnimModel } from '../../src/anim/model-anim.ts';
import { createAnimPlayers } from '../../src/anim/player.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { createEngine } from '../../src/engine.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { testSink } from './fixtures.ts';

/** A strip of two joints whose clip 'bend' lifts the outer joint over 2 s. */
function strip(): Uint8Array {
  const g = new GltfBuilder();
  const positions: number[] = [], normals: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  for (let i = 0; i <= 4; i++) {
    const x = i, w = i / 4;
    for (const z of [-0.5, 0.5]) { positions.push(x, 0, z); normals.push(0, 1, 0); joints.push(0, 1, 0, 0); weights.push(1 - w, w, 0, 0); }
    if (i < 4) indices.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3);
  }
  const mesh = g.mesh({
    primitives: [{
      attributes: { POSITION: g.accessor(positions, 'VEC3'), NORMAL: g.accessor(normals, 'VEC3'), JOINTS_0: g.accessor(joints, 'VEC4', { componentType: 5121 }), WEIGHTS_0: g.accessor(weights, 'VEC4') },
      indices: g.accessor(indices, 'SCALAR', { componentType: 5123 }),
    }],
  });
  const outer = g.node({ name: 'outer', translation: [2, 0, 0] });
  const root = g.node({ name: 'root', children: [outer] });
  const inverseBind = g.accessor([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 0, 0, 1], 'MAT4');
  const body = g.node({ name: 'strip', mesh, skin: g.skin({ name: 'rig', joints: [root, outer], inverseBindMatrices: inverseBind }) });
  const times = g.accessor([0, 1, 2], 'SCALAR', { minMax: true });
  g.animation({ name: 'bend', samplers: [{ input: times, output: g.accessor([2, 0, 0, 2, 1, 0, 2, 3, 0], 'VEC3') }], channels: [{ sampler: 0, target: { node: outer, path: 'translation' } }] });
  g.json.asset.extras = { name: 'strip' };
  g.scene([root, body]);
  return g.glb();
}

test('a packed model\'s skeleton and clips play through a player, with the game\'s events', async () => {
  const pack = await openPack(buildPack([{ file: 'strip.glb', bytes: strip() }], { codecs: nodeCodecs }).bytes);
  const name = pack.toc.models[0].name;
  const model = await loadAnimModel(pack, name, 'hero', [{ clip: 'bend', time: 1, name: 'up' }]);
  assert.deepEqual(model.clips, ['bend']);
  assert.equal(model.name, 'hero');
  const players = createAnimPlayers({ timings: false });
  const hero = players.add(model, testSink(8));
  let ups = 0;
  hero.on('up', () => ups++);
  hero.play('bend', { fade: 0 });
  players.update(1.5);
  assert.equal(ups, 1);
  await assert.rejects(loadAnimModel(pack, name, 'hero', [{ clip: 'walk', time: 0, name: 'x' }]), /event 'x' names clip 'walk'; its clips are 'bend'/);
});

test('scene players update before joint children and release their poses on removal', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  try {
    const pack = await openPack(buildPack([{ file: 'strip.glb', bytes: strip() }], { codecs: nodeCodecs }).bytes);
    const hero = { pack, name: 'strip', events: [{ clip: 'bend', time: 0.02, name: 'up' }], warnings: [] };
    const scene = await engine.createScene({ models: { hero } });
    const actor = scene.add('hero', { position: [3, 0, 0] });
    const camera = engine.createCamera();
    const hand = actor.joint('outer');
    const child = scene.add('hero', { parent: hand, onParentRemoved: 'detach' });
    let count = 0;
    actor.on('up', event => { assert.ok(event.object === actor); count++; });
    actor.play('bend', { fade: 0 });
    for (let i = 0; i < 6; i++) engine.frame(scene, camera, i * 16);
    assert.equal(count, 1);
    assert.ok(hand.worldPosition.y > 0);
    assert.ok(Math.abs(child.worldPosition.y - hand.worldPosition.y) < 1e-5);
    assert.equal(actor.remove(), true);
    assert.throws(() => hand.worldPosition.x, /removed/);
    assert.throws(() => actor.play('bend'), /removed/);
    engine.frame(scene, camera, 96);
    assert.equal(child.parent, null);
    scene.destroy();
    assert.throws(() => child.play('bend'), /removed|destroyed/);
  } finally { engine.destroy(); fake.restore(); }
});

test('a graph change in a marker listener keeps the names of markers already queued', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  try {
    const pack = await openPack(buildPack([{ file: 'strip.glb', bytes: strip() }], { codecs: nodeCodecs }).bytes);
    const hero = { pack, name: 'strip', events: [{ clip: 'bend', time: 0.01, name: 'first' }], warnings: [] };
    const scene = await engine.createScene({ models: { hero } });
    const actor = scene.add('hero');
    actor.setGraph({
      layers: [{ states: { bend: 'bend' } }],
      events: [{ clip: 'bend', time: 0.02, name: 'second' }],
    });
    const calls: string[] = [];
    actor.on('first', () => { calls.push('first'); actor.setGraph(null); });
    actor.on('second', e => calls.push(e.type));
    actor.on('end', () => calls.push('end'));
    const views = await engine.prepareViews(scene, [{ camera: engine.createCamera() }]);
    engine.frameViews(scene, views, 0);
    engine.frameViews(scene, views, 50);
    assert.deepEqual(calls, ['first', 'second']);
  } finally { engine.destroy(); fake.restore(); }
});

test('a view list advances clips and joint children once, even with two cameras', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  try {
    const pack = await openPack(buildPack([{ file: 'strip.glb', bytes: strip() }], { codecs: nodeCodecs }).bytes);
    const hero = { pack, name: 'strip', events: [{ clip: 'bend', time: 0.02, name: 'up' }], warnings: [] };
    const scene = await engine.createScene({ models: { hero } });
    const actor = scene.add('hero');
    const hand = actor.joint('outer');
    const child = scene.add('hero', { parent: hand });
    const views = await engine.prepareViews(scene, [
      { camera: engine.createCamera(), rect: { x: 0, y: 0, width: 32, height: 48 } },
      { camera: engine.createCamera(), rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    let ups = 0;
    actor.on('up', () => { ups++; });
    engine.frameViews(scene, views, 0);
    engine.frameViews(scene, views, 16, () => actor.play('bend', { fade: 0 }));
    assert.equal(ups, 0);
    engine.frameViews(scene, views, 32);
    assert.equal(ups, 1);
    assert.ok(hand.worldPosition.y > 0);
    assert.ok(Math.abs(child.worldPosition.y - hand.worldPosition.y) < 1e-5);
  } finally { engine.destroy(); fake.restore(); }
});

test('a model removed with its parent gives up its player in the same frame', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  try {
    const pack = await openPack(buildPack([{ file: 'strip.glb', bytes: strip() }], { codecs: nodeCodecs }).bytes);
    const scene = await engine.createScene({ models: { hero: { pack, name: 'strip', events: [], warnings: [] } } });
    const parent = scene.add('hero');
    const child = scene.add('hero', { parent });
    const play = child.play.bind(child);
    parent.remove();
    engine.frame(scene, engine.createCamera(), 0);
    assert.equal(child.alive, false);
    assert.throws(() => play('bend'), /removed/);
    assert.throws(() => child.stop(), /removed/);
  } finally { engine.destroy(); fake.restore(); }
});
