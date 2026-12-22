// zorzajs/snapshot with packed content: the saved door of plan 0.9.0 (parent, pose, visibility, finish, tag, camera,
// lamp) placed by addAuthoredModel, and an instance of a loaded model. The fixture (test/pack/authored-fixture.ts)
// has the Panel (source 0) under the Hinge (3) at (2, 0, 0), a Hidden node (2) with a second Panel (1), and a lamp (5).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAuthoredModel } from '../../src/asset/authored-visibility.ts';
import type { LoadedModel } from '../../src/asset/loaded-model.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import type { Scene, SceneContent } from '../../src/engine.ts';
import { addSubtree, restoreScene, saveScene, snapshotToJson } from '../../src/snapshot/index.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { authoredFixture } from '../pack/authored-fixture.ts';
import { GltfBuilder, tetra } from '../pack/fixtures.ts';
import { frame, rig } from './world.ts';

const QUARTER = Math.PI / 2;
const slot = (scene: Scene, o: { slot: number }): number[] => Array.from(scene.transforms.subarray(o.slot * 8, o.slot * 8 + 8));

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: the saved door reopens with its parent, pose, visibility, finish, tag, camera and lamp`, async (t) => {
    const bytes = buildPack([{ file: 'door.glb', bytes: authoredFixture().glb(), authored: true }], { codecs: nodeCodecs }).bytes;
    const pack = await openPack(bytes);
    const packed = await pack.content(['door']);
    const content = { ...packed, materials: [...packed.materials, { name: 'iron', color: [0.1, 0.1, 0.1] }] };
    const resolve = () => ({ content: content as SceneContent, pack: content, assets: { door: bytes } });

    const a = await rig(backend);
    let text: string, partAt: number[], lampAt: number[];
    const options = { maxLights: 8, groups: true };
    try {
      const scene = await a.engine.createScene(content as SceneContent, options);
      const model = addAuthoredModel(scene, content, 'door');
      const room = scene.createGroup({ id: 'room', position: [0, 0, -5] });
      const handle = room.add(model.node(3), { id: 'handle', name: 'Handle' });
      handle.rotation.set(0, QUARTER, 0);
      const [panel] = model.instances(0);
      panel.material = 'iron';
      panel.tags.add('door', 'interactable');
      panel.tint = [1, 0.5, 0.5, 1];
      scene.lights[0].intensity = 3;
      const camera = a.engine.createCamera({ position: [0, 1, 5] });
      frame(a.engine, scene);
      partAt = slot(scene, panel);
      lampAt = [scene.lights[0].position.x, scene.lights[0].position.y, scene.lights[0].position.z];
      text = snapshotToJson(saveScene(scene, { assets: { door: bytes }, placements: { room: model }, cameras: { main: camera } }));
      // Turning the hinge after the save shows the copy is not a view of this scene.
      handle.rotation.set(0, 0, 0);
    } finally {
      a.close();
    }

    const b = await rig(backend);
    t.after(b.close);
    const r = await restoreScene(b.engine, text, { resolve });
    frame(b.engine, r.scene);
    const model = r.placements.room;
    const [panel] = model.instances(0);
    const handle = r.nodes.get('handle')!;
    assert.equal(handle.parent, r.nodes.get('room'));
    assert.equal(handle.name, 'Handle');
    assert.ok(Math.abs(handle.rotation.y - QUARTER) < 1e-12);
    const got = slot(r.scene, panel);
    for (let k = 0; k < 8; k++) assert.ok(Math.abs(got[k] - partAt![k]) < 1e-6, `transform word ${k}: ${got[k]} and ${partAt![k]}`);
    assert.equal(panel.material, 'iron');
    assert.deepEqual([panel.tint.r, panel.tint.g, panel.tint.b], [1, 0.5, 0.5]);
    assert.deepEqual(r.scene.findByTag({ all: ['door', 'interactable'] }), [panel]);
    assert.equal(r.scene.lights[0].intensity, 3);
    assert.deepEqual([r.scene.lights[0].position.x, r.scene.lights[0].position.y, r.scene.lights[0].position.z], lampAt!);
    assert.deepEqual(Array.from(r.cameras.main.position), [0, 1, 5]);
    // The hidden child stays hidden when its parent is hidden and shown again.
    assert.equal(model.isVisible(1), false);
    assert.equal(model.instances(1)[0].visible, false);
    model.setVisible(3, false);
    assert.equal(panel.visible, false);
    model.setVisible(3, true);
    assert.equal(panel.visible, true);
    assert.equal(model.instances(1)[0].visible, false);
    model.setVisible(2, true);
    assert.equal(model.instances(1)[0].visible, true);
    model.setVisible(2, false);
    assert.equal(snapshotToJson(saveScene(r.scene, { assets: { door: bytes }, placements: { room: model }, cameras: r.cameras })), text);
  });
}

test('two placements of one room keep their own finishes, visibility and tags; a removed part stays removed', async (t) => {
  const pack = await openPack(buildPack([{ file: 'door.glb', bytes: authoredFixture().glb(), authored: true }], { codecs: nodeCodecs }).bytes);
  const packed = await pack.content(['door']);
  const content = { ...packed, materials: [...packed.materials, { name: 'iron' }] };
  const resolve = () => ({ content: content as SceneContent, pack: content });
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content as SceneContent, { maxLights: 8, groups: true });
  const left = addAuthoredModel(scene, content, 'door'), right = addAuthoredModel(scene, content, 'door');
  left.instances(0)[0].material = 'iron';
  left.instances(0)[0].tags.add('door');
  right.instances(0)[0].tags.add('door');
  right.setVisible(3, false);
  right.instances(1)[0].remove();
  left.light(5)!.remove();
  const s = saveScene(scene, { placements: { left, right } });
  const r = await restoreScene(b.engine, s, { resolve });
  const { left: l, right: q } = r.placements;
  assert.equal(l.instances(0)[0].material, 'iron');
  assert.notEqual(q.instances(0)[0].material, 'iron');
  assert.equal(l.isVisible(0), true);
  assert.equal(q.isVisible(0), false);
  assert.equal(q.instances(1).length, 0);
  assert.equal(l.instances(1).length, 1);
  assert.equal(l.light(5), undefined);
  assert.ok(q.light(5));
  assert.equal(r.scene.findByTag({ any: ['door'] }).length, 2);
  q.remove();
  assert.equal(r.scene.findByTag({ any: ['door'] }).length, 1);
  const again = saveScene(r.scene, { placements: { left: l } });
  assert.deepEqual(again.placements[0], s.placements.find(p => p.id === 'left'));
});

test('a saved room with a packed door goes into the running scene again', async (t) => {
  const pack = await openPack(buildPack([{ file: 'door.glb', bytes: authoredFixture().glb(), authored: true }], { codecs: nodeCodecs }).bytes);
  const content = await pack.content(['door']);
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content as SceneContent, { maxLights: 8, groups: true });
  const model = addAuthoredModel(scene, content, 'door');
  const room = scene.createGroup({ id: 'room' });
  room.add(model.node(3), { id: 'handle' });
  model.instances(0)[0].tags.add('door');
  room.position.set(1, 0, 0);
  const s = saveScene(scene, { root: room, placements: { door: model } });
  const before = scene.instancesAlive;
  assert.throws(() => addSubtree(b.engine, scene, s), /give options\.pack/);
  const one = addSubtree(b.engine, scene, s, { pack: content });
  const two = addSubtree(b.engine, scene, s, { pack: content });
  frame(b.engine, scene);
  assert.equal(scene.findByTag({ any: ['door'] }).length, 3);
  assert.equal(scene.instancesAlive, before * 3);
  one.remove();
  assert.equal(scene.instancesAlive, before * 2, 'the whole copy, the packed parts outside its group too');
  assert.equal(scene.findByTag({ any: ['door'] }).length, 2);
  assert.ok(two.placements.door.instances(0)[0].alive);
});

function house(): Uint8Array {
  const g = new GltfBuilder();
  const mat = g.material({ name: 'skin', pbrMetallicRoughness: { baseColorFactor: [0.6, 0.4, 0.2, 1] } });
  const t = tetra([0, 1, 2, 3]);
  const mesh = g.mesh({ name: 'hut', primitives: [{ attributes: { POSITION: g.accessor(t.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(t.normals, 'VEC3') }, indices: g.accessor(t.indices, 'SCALAR', { componentType: 5123 }), material: mat }] });
  g.scene([g.node({ name: 'hut', mesh })]);
  return g.glb();
}

test('an instance of a loaded model is saved by the model\'s key', async (t) => {
  const bytes = buildPack([{ file: 'house.glb', bytes: house() }], { codecs: nodeCodecs }).bytes;
  const pack = await openPack(bytes);
  const loaded: LoadedModel = { name: 'house', pack, warnings: [], events: [] };
  const content = { models: { house: loaded, shed: loaded } };
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content, { groups: true });
  const hut = scene.add('shed', { position: [1, 2, 3], tint: [0.5, 1, 1, 1] });
  const g = scene.createGroup({ id: 'yard' });
  g.add(scene.add('house'), { id: 'home' });
  const s = saveScene(scene);
  assert.deepEqual(s.nodes.map(n => n.model), [undefined, 'house', 'shed']);
  const r = await restoreScene(b.engine, s, { resolve: () => ({ content: content as never }) });
  const back = [...r.instances].find(([id]) => id !== 'home')![1];
  assert.deepEqual([back.position.x, back.position.y, back.position.z, back.tint.r], [1, 2, 3, 0.5]);
  assert.equal(snapshotToJson(saveScene(r.scene)), snapshotToJson(s));
  assert.ok(hut.alive);
});
