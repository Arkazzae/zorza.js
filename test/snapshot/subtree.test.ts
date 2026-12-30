// zorzajs/snapshot subtrees (SaveOptions.root, addSubtree): a saved room is put back into a scene that runs, twice, and
// what a scene cannot give or a snapshot cannot hold is named.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { MORPH_WORDS } from '../../src/render/meshes.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { addSubtree, restoreScene, saveScene, snapshotToJson, type SnapshotOmission } from '../../src/snapshot/index.ts';
import { assets, content, frame, options, resolve, rig } from './world.ts';

/** A room under `house`: a door on a hinge, a crate with a lid on it, a lamp and a camera; and things outside it. */
function build(engine: Engine, scene: Scene) {
  const house = scene.createGroup({ id: 'house', position: [10, 0, 0] });
  const room = scene.createGroup({ id: 'room', parent: house, position: [2, 0, 0] });
  const hinge = scene.createGroup({ id: 'hinge', parent: room, position: [1, 0, 0] });
  const door = scene.add('box', { position: [0.5, 0, 0], tint: [0.5, 0.25, 1, 1] });
  hinge.add(door, { id: 'door', name: 'Door' });
  door.tags.add('door');
  door.material = 'brass';
  const crate = scene.add('tri', { position: [0, 0, 1] });
  room.add(crate, { id: 'crate' });
  const lid = scene.add('tri', { parent: crate });
  lid.position.set(0, 0.5, 0);
  lid.tags.add('lid');
  const lamp = scene.addLight({ name: 'lamp', kind: 'point', position: [0, 2, 0], range: 5 });
  room.add(lamp, { id: 'lamp' });
  const eye = engine.createCamera({ position: [0, 1, 4], target: [0, 1, 0] });
  room.add(eye, { id: 'eye' });
  scene.tags(eye).add('view');
  const stray = scene.add('tri', { position: [50, 0, 0] });
  stray.tags.add('door');
  const elsewhere = engine.createCamera();
  return { house, room, door, crate, lid, lamp, eye, elsewhere, stray };
}

const x = (o: Instance): number => Math.round(o.worldPosition.x * 1000) / 1000;
const counts = (scene: Scene) => ({
  instances: scene.instancesAlive, lights: scene.internal.lights.liveCount, doors: scene.findByTag({ any: ['door'] }).length,
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a subtree holds its own things alone, in its parent's space`, async (t) => {
    const a = await rig(backend);
    t.after(a.close);
    const scene = await a.engine.createScene(content(), options());
    const w = build(a.engine, scene);
    scene.materials.stone.roughness = 0.25;
    const omitted: SnapshotOmission[] = [];
    const s = saveScene(scene, { root: w.room, cameras: { eye: w.eye, elsewhere: w.elsewhere }, onOmitted: o => omitted.push(o) });
    assert.deepEqual(omitted, []);
    assert.equal(s.root, 'room');
    assert.equal(s.settings, undefined);
    assert.deepEqual([s.nodes.length, s.lights.length, s.cameras.map(c => c.name)], [7, 1, ['eye']]);
    assert.deepEqual(s.nodes[0].position, [2, 0, 0]);
    assert.equal(s.nodes[0].parent, undefined);
    // tri and box draw with the first material, the door with brass.
    assert.deepEqual(s.materials.map(m => m.material), ['stone', 'brass']);
    assert.equal(snapshotToJson(saveScene(scene, { root: w.room, cameras: { eye: w.eye } })), snapshotToJson(s));
  });

  test(`${backend}: a saved room goes into a running scene twice, and one copy leaves with its own things only`, async (t) => {
    const a = await rig(backend);
    t.after(a.close);
    const scene = await a.engine.createScene(content(), options());
    const w = build(a.engine, scene);
    const text = snapshotToJson(saveScene(scene, { root: w.room, cameras: { eye: w.eye } }));
    const before = counts(scene);
    assert.deepEqual(before, { instances: 4, lights: 3, doors: 2 });
    scene.materials.stone.roughness = 0.75;

    const wing = scene.createGroup({ id: 'wing', position: [-20, 0, 0] });
    const one = addSubtree(a.engine, scene, text, { parent: wing });
    const two = addSubtree(a.engine, scene, text, { parent: wing });
    frame(a.engine, scene);
    assert.equal(scene.materials.stone.roughness, 0.75, 'shared materials are left as they are');
    const roots = [one.root, two.root] as { id: string; parent: unknown }[];
    assert.deepEqual(roots.map(r => r.id), ['room#2', 'room#3']);
    assert.ok(roots.every(r => r.parent === wing));
    for (const copy of [one, two]) {
      const door = copy.instances.get('door')!;
      // wing -20, room +2, hinge +1, door +0.5.
      assert.equal(x(door), -16.5);
      assert.equal(door.material, 'brass');
      assert.equal(copy.nodes.get('door')!.name, 'Door');
      assert.equal(copy.lights.length, 1);
      assert.match(copy.lights[0].name!, /^lamp#[23]$/);
      assert.equal(copy.cameras.eye === w.eye, false);
      assert.equal(x([...copy.instances].find(([id]) => id.startsWith('obj-'))![1]), -18, 'the lid follows its crate');
    }
    assert.notEqual(one.instances.get('door'), two.instances.get('door'));
    assert.deepEqual(counts(scene), { instances: before.instances + 6, lights: before.lights + 2, doors: 4 });
    assert.equal(scene.findByTag({ any: ['lid'] }).length, 3);

    const whole = saveScene(scene, { cameras: { a: w.eye, b: one.cameras.eye, c: two.cameras.eye } });
    assert.equal(new Set(whole.nodes.map(n => n.id)).size, whole.nodes.length, 'every object has an id of its own');

    one.remove();
    frame(a.engine, scene);
    assert.deepEqual(counts(scene), { instances: before.instances + 3, lights: before.lights + 1, doors: 3 });
    assert.deepEqual(scene.findByTag({ any: ['lid'] }).length, 2);
    assert.ok(two.instances.get('door')!.alive && w.door.alive);
    assert.equal(one.instances.get('door')!.alive, false);
    assert.equal(scene.findById('room#2'), null);
    assert.equal(scene.tags(one.cameras.eye).has('view'), false);
  });

  test(`${backend}: a failed copy rolls back shared material values and hook parameters`, async t => {
    const a = await rig(backend);
    t.after(a.close);
    const scene = await a.engine.createScene(content(), { ...options(), maxLights: 3 });
    const w = build(a.engine, scene);
    const { stone, brass } = scene.materials;
    stone.roughness = 0.25;
    const saved = saveScene(scene, { root: w.room, cameras: { eye: w.eye } });
    stone.roughness = 0.75;
    brass.params.tint = [1, 0, 0];
    const before = counts(scene);
    assert.throws(() => addSubtree(a.engine, scene, saved, { materialValues: true }), /light/i);
    assert.deepEqual(counts(scene), before);
    assert.equal(stone.roughness, 0.75);
    assert.deepEqual(brass.params.tint, [1, 0, 0]);

    // A material setter can throw after earlier values of that very material have changed.
    const broken = { ...saved, materials: [{ ...saved.materials[0], color: [0, 0, 0], alpha: 0.5 }] };
    const previous = stone.color;
    assert.throws(() => addSubtree(a.engine, scene, broken, { materialValues: true }), /opaque/);
    assert.deepEqual(stone.color, previous);

    w.lamp.remove();
    const copy = addSubtree(a.engine, scene, saved, { materialValues: true });
    copy.remove();
    assert.equal(stone.roughness, 0.25);
    assert.deepEqual(brass.params.tint, [1, 1, 1]);
  });

  test(`${backend}: a subtree restores into a new scene`, async (t) => {
    const a = await rig(backend);
    const scene = await a.engine.createScene(content(), options());
    const w = build(a.engine, scene);
    const s = saveScene(scene, { root: w.room, assets, cameras: { eye: w.eye } });
    a.close();
    const b = await rig(backend);
    t.after(b.close);
    const r = await restoreScene(b.engine, s, { resolve });
    frame(b.engine, r.scene);
    assert.equal((r.root as { id: string }).id, 'room');
    assert.equal(x(r.instances.get('door')!), 3.5, 'the parent is not part of it');
    // The content's own lights stay, with the lamp.
    assert.deepEqual(Object.values(r.scene.lights).map(l => l.name).sort(), ['lamp', 'spare', 'sun']);
    assert.equal(r.scene.instancesAlive, 3);
  });
}

test('what a running scene lacks is named, and nothing of the copy stays', async (t) => {
  const a = await rig('webgpu');
  t.after(a.close);
  const scene = await a.engine.createScene(content(), options());
  const w = build(a.engine, scene);
  const s = JSON.parse(snapshotToJson(saveScene(scene, { root: w.room, cameras: { eye: w.eye } })));
  const other = await a.engine.createScene({ ...content(), meshes: content().meshes.slice(0, 1), materials: [{ name: 'stone' }], statics: [] }, options());
  assert.throws(() => addSubtree(a.engine, other, s), /the scene has no .*material 'brass'.*mesh 'box'|the scene has no .*mesh 'box'.*material 'brass'/);
  assert.equal(other.instancesAlive, 0);

  const before = counts(scene);
  const shadowed = structuredClone(s);
  shadowed.lights[0].castShadows = true;
  assert.throws(() => addSubtree(a.engine, scene, shadowed), /light 'lamp' casts shadows/);
  const late = structuredClone(s);
  late.nodes[late.nodes.length - 1].position = [0, 0, 0];
  late.nodes.find((n: { id: string }) => n.id === 'crate').materials = ['stone', 'stone'];
  assert.throws(() => addSubtree(a.engine, scene, late), /not one for each submesh/);
  assert.deepEqual(counts(scene), before);
  assert.equal(scene.findById('room#2'), null);
  assert.throws(() => addSubtree(a.engine, scene, saveScene(scene, { cameras: { eye: w.eye } })), /snapshot of a whole scene/);
});

test('references that leave a subtree are reported', async (t) => {
  const a = await rig('webgpu');
  t.after(a.close);
  const scene = await a.engine.createScene(content(), options());
  const post = scene.add('tri', { position: [5, 0, 0] });
  const sign = scene.add('box', { parent: post });
  sign.position.set(0, 1, 0);
  sign.on('click', () => {});
  const omitted: SnapshotOmission[] = [];
  const s = saveScene(scene, { root: sign, onOmitted: o => omitted.push(o) });
  assert.deepEqual(omitted.map(o => [o.what, o.count]), [['attachment', 1], ['listeners', 1]]);
  assert.deepEqual(s.nodes[0].position, [0, 1, 0], 'its place in its parent');
});

test('what a scene holds besides its objects is reported once a kind, with a count', async (t) => {
  const a = await rig('webgpu');
  t.after(a.close);
  const scene = await a.engine.createScene(content(), { ...options(), lines: true, particles: [{ name: 'fire', capacity: 8, maxEmitters: 2, life: 1, size: 0.2 }] });
  scene.createLines({ kind: 'strip', positions: [0, 0, 0, 1, 1, 1] });
  scene.createLines({ kind: 'strip', positions: [0, 0, 0, 2, 2, 2] });
  scene.addEmitter('fire');
  const omitted: SnapshotOmission[] = [];
  saveScene(scene, { onOmitted: o => omitted.push(o) });
  assert.deepEqual(omitted, [{ what: 'particles', count: 1, ids: [] }, { what: 'lines', count: 2, ids: [] }]);
});

test('morph weights are saved and restored', async (t) => {
  const morphed = (): SceneContent => {
    const c = content();
    const tri = buildMesh({ name: 'blob', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
    return { ...c, meshes: [...c.meshes, { ...tri, morph: { targetCount: 2, attributes: 1, deltas: new Uint8Array(2 * 3 * MORPH_WORDS[1] * 4), scales: [0, 0, 0, 0, 0, 0] } }] };
  };
  const a = await rig('webgpu');
  t.after(a.close);
  const scene = await a.engine.createScene(morphed(), options());
  const o = scene.add('blob');
  o.setMorphWeights([0.25, 0.75]);
  const s = saveScene(scene);
  assert.deepEqual(s.nodes[0].morph, [[0.25, 0.75]]);
  const r = await restoreScene(a.engine, s, { resolve: () => ({ content: morphed(), options: options() }) });
  assert.deepEqual(saveScene(r.scene).nodes[0].morph, [[0.25, 0.75]]);
});
