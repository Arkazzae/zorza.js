// A model packed with sharedGeometry in a scene: scene.add, a static `{ model }`, addAuthoredModel and groups place
// every copy, and a pick names the source node and instance. Each expected point comes from the glTF transforms.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAuthoredModel } from '../../src/asset/authored-visibility.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { EngineError } from '../../src/core/assert.ts';
import { addMany, createMeshHit, type Scene, type SceneContent } from '../../src/index.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { INSTANCED, PEG_A, PEG_B, PEGS, aimAtCopy, copiesGlb, inWorld } from '../pack/shared-fixture.ts';
import { applyPoint } from '../pack/fixtures.ts';
import { engineWith } from './engine-with.ts';

const bytesOf = (authored = false) => buildPack([{ file: 'copies.glb', bytes: copiesGlb(), sharedGeometry: true, authored }], { codecs: nodeCodecs }).bytes;
const near = (a: ArrayLike<number>, b: ArrayLike<number>, what: string, tolerance = 4e-3): void => {
  assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= tolerance, `${what}: ${Array.from(a)} is not ${Array.from(b)}`);
};
const hitCopy = (scene: Scene, k: number, move: number[] = [0, 0, 0]): ReturnType<typeof createMeshHit> => {
  const hit = createMeshHit(), { ray, point } = aimAtCopy(k);
  for (let c = 0; c < 3; c++) ray[c] += move[c];
  assert.ok(scene.pick(ray, hit), `copy ${k} is hit`);
  near(hit.point, point.map((v, c) => v + move[c]), `copy ${k}`);
  assert.deepEqual([hit.sourceNode, hit.sourceInstance], [INSTANCED, k]);
  return hit;
};
const loaded = async (authored = false) => {
  const pack = await openPack(bytesOf(authored));
  return { pack, content: await pack.content() };
};
const pickable = (content: Awaited<ReturnType<typeof loaded>>['content']): SceneContent => ({
  meshes: content.meshes.map((m) => ({ ...m, pick: true })), materials: content.materials, textures: content.textures,
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`scene.add places every copy, names them in picks and removes them together (${backend})`, async () => {
    const { pack } = await loaded();
    await engineWith(backend, async (engine, frame) => {
      const scene = await engine.createScene({ models: { bolts: { pack, name: 'copies', events: [], warnings: [] } } }, { maxInstances: 512 });
      const model = scene.add('bolts');
      // The mesh placed once is the model's handle; the 125 + 2 copies hang from it.
      const parts = (model as unknown as { _modelParts: import('../../src/scene/instance.ts').Instance[] })._modelParts;
      assert.equal(parts.length, 128);
      model.position.set(10, 0, 0);
      frame(scene);
      const copy = parts.find((p) => p._source?.instance === 62 && p._source.node === INSTANCED)!;
      const w = copy.worldPosition, want = inWorld([0, 0, 0], 62);
      near([w.x, w.y, w.z], [want[0] + 10, want[1], want[2]], 'copy 62');
      model.visible = false;
      assert.ok(parts.every((p) => !p.visible));
      model.visible = true;
      assert.ok(parts.every((p) => p.visible));
      model.remove();
      frame(scene);
      assert.ok(!model.alive);
      assert.ok(parts.every((p) => !p.alive));
      assert.throws(() => addMany(scene, 'bolts', 4), (e: unknown) => e instanceof EngineError && /sharedGeometry|one unskinned mesh/.test(e.message));
    });
  });

  test(`a model of copies only has a hidden anchor, and addMany refuses it (${backend})`, async () => {
    const only = buildPack([{
      file: 'copies.glb', sharedGeometry: true, bytes: copiesGlb(125, (g) => { g.json.scenes[0].nodes = [g.json.scenes[0].nodes[0]]; }),
    }], { codecs: nodeCodecs }).bytes;
    const pack = await openPack(only);
    await engineWith(backend, async (engine, frame) => {
      const scene = await engine.createScene({ models: { bolts: { pack, name: 'copies', events: [], warnings: [] } } }, { maxInstances: 512 });
      const model = scene.add('bolts', { position: [0, 5, 0] });
      const parts = (model as unknown as { _modelParts: import('../../src/scene/instance.ts').Instance[] })._modelParts;
      assert.equal(parts.length, 126);
      frame(scene);
      assert.ok(model.visible);
      model.visible = false;
      assert.ok(!model.visible && parts.every((p) => !p.visible));
      model.visible = true;
      assert.ok(model.visible);
      // The anchor is never drawn.
      const anchor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(model), 'visible')!.get!.call(model);
      assert.equal(anchor, false);
      assert.throws(() => addMany(scene, 'bolts', 4), (e: unknown) => e instanceof EngineError && /sharedGeometry/.test(e.message));
      model.remove();
      frame(scene);
      assert.ok(parts.every((p) => !p.alive));
    });
  });

  test(`copies are picked where they are drawn, mirrored and unequally scaled ones included (${backend})`, async () => {
    const { content } = await loaded();
    await engineWith(backend, async (engine, frame) => {
      const scene = await engine.createScene(pickable(content));
      const parts: { i: number; p?: NonNullable<typeof content.meshes[number]['placements']>[number] }[] = content.meshes.flatMap((m, i) => (m.placements ?? [undefined]).map((p) => ({ i, p })));
      for (const { i, p } of parts) {
        const o = scene.add(i, p && { position: p.position, quaternion: p.rotation, scale: p.scale });
        if (p) o._source = p;
      }
      frame(scene);
      for (const k of [62, 0, 3, 10, 38, 124]) hitCopy(scene, k);
    });
  });
}

test('a static { model } and placeSharedModel place every copy, and picks name the sources', async () => {
  const { pack } = await loaded();
  await engineWith('webgpu', async (engine, frame) => {
    const content = await pack.content();
    const scene = await engine.createScene({
      models: { bolts: { pack, name: 'copies', events: [], warnings: [] } }, statics: [{ model: 'bolts', position: [0, 100, 0] }],
    });
    frame(scene);
    // Without pick on a mesh nothing is picked; the statics exist and are the same copies placeSharedModel gives.
    assert.equal(scene.pickBytes, 0);
    const { placeSharedModel } = await import('../../src/asset/pack-reader.ts');
    const picked = await engine.createScene({ ...pickable(content), statics: placeSharedModel(content, 'copies', [0, 100, 0]) });
    frame(picked);
    for (const k of [62, 3, 0]) assert.equal(hitCopy(picked, k, [0, 100, 0]).object, null);
    const peg = createMeshHit();
    const at = applyPoint(PEGS[1], [0.25, 0, 0]);
    const out = applyPoint(PEGS[1], [1, 0, 0]).map((v, c) => v - at[c]);
    const unit = out.map((v) => v / Math.hypot(...out));
    assert.ok(picked.pick(new Float32Array([at[0] + unit[0] * 0.05, at[1] + 100 + unit[1] * 0.05, at[2] + unit[2] * 0.05, -unit[0], -unit[1], -unit[2]]), peg));
    assert.deepEqual([peg.sourceNode, peg.sourceInstance], [PEG_B, -1]);
    assert.equal(PEG_A < PEG_B, true);
  });
});

test('addAuthoredModel places each node\'s copies, hides them with the node and moves them with a group', async () => {
  const { content } = await loaded(true);
  await engineWith('webgpu', async (engine, frame) => {
    const scene = await engine.createScene(pickable(content), { groups: true });
    const placed = addAuthoredModel(scene, content, 'copies');
    assert.equal(placed.instances(INSTANCED).length, 125);
    assert.equal(placed.instances(PEG_A).length, 1);
    frame(scene);
    hitCopy(scene, 62);
    placed.setVisible(INSTANCED, false);
    frame(scene);
    assert.equal(scene.pick(aimAtCopy(62).ray, createMeshHit()), false);
    placed.setVisible(INSTANCED, true);
    // The node under a group keeps its place; turning the group turns every copy about the node's origin.
    const group = scene.createGroup();
    group.add(placed.node(INSTANCED));
    frame(scene);
    hitCopy(scene, 62);
    hitCopy(scene, 3);
    group.position.set(0, 50, 0);
    frame(scene);
    hitCopy(scene, 62, [0, 50, 0]);
    hitCopy(scene, 3, [0, 50, 0]);
    group.scale = 2;
    frame(scene);
    const hit = createMeshHit(), { ray, point } = aimAtCopy(38);
    const scaled = point.map((v, c) => v * 2 + (c === 1 ? 50 : 0));
    ray.set(scaled.map((v, c) => v - ray[3 + c] * 0.05), 0);
    assert.ok(scene.pick(ray, hit));
    near(hit.point, scaled, 'scaled copy 38');
    assert.equal(hit.sourceInstance, 38);
    placed.remove();
    frame(scene);
    assert.equal(scene.pick(ray, hit), false);
  });
});
