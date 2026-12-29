// createPrefab (zorzajs/prefabs): copies of a subtree share meshes and materials and nothing that can change. The RiggedSimple
// and AnimatedMorphCube cases run when bench/.models holds the files (tools/fetch-models.ts).

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { addAuthoredModel } from '../../src/asset/authored-visibility.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import type { SceneContent } from '../../src/index.ts';
import { buildPack } from '../../src/pack/build.ts';
import type { Instance } from '../../src/scene/instance.ts';
import type { ModelInstance } from '../../src/engine-models.ts';
import { createPrefab } from '../../src/scene/prefabs.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { INSTANCED, copiesGlb } from '../pack/shared-fixture.ts';
import { engineWith } from './engine-with.ts';

const refuses = (re: RegExp) => (e: unknown): boolean => e instanceof EngineError && re.test(e.message);
const triangle = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] };
const content = (): SceneContent => ({
  meshes: [buildMesh({ name: 'door', ...triangle }), buildMesh({ name: 'handle', ...triangle })],
  materials: [{ name: 'oak', color: [0.6, 0.4, 0.2] }, { name: 'steel', color: [0.5, 0.5, 0.5] }],
});
const world = (o: Instance): number[] => [o.worldPosition.x, o.worldPosition.y, o.worldPosition.z];
const parts = (o: Instance): Instance[] => (o as unknown as { _modelParts: Instance[] })._modelParts;

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`a copy of a room has its own nodes, instances, light, camera and tags, and leaves nothing (${backend})`, async () => {
    await engineWith(backend, async (engine, frame) => {
      const scene = await engine.createScene(content(), { groups: true, maxLights: 4, maxInstances: 64 });
      const room = scene.createGroup({ name: 'room', id: 'room', data: { rooms: [1] }, position: [1, 0, 0] });
      const door = scene.add('door', { tint: [0.5, 1, 1, 1], user: [7, 0, 0], visibility: 3, lightMask: 5, castShadows: false });
      door.material = 'steel';
      const doorNode = room.add(door, { name: 'door', id: 'door' });
      door.tags.add('enter');
      doorNode.position.set(2, 0, 0);
      const handle = scene.add('handle', { parent: door, position: [0, 1, 0], onParentRemoved: 'detach', visible: false });
      handle.tags.add('grab');
      const lamp = scene.addLight({ kind: 'point', position: [0, 3, 0], range: 5, intensity: 2, color: [1, 0.5, 0.25], name: 'lamp' });
      room.add(lamp, { name: 'lamp' });
      const camera = engine.createCamera({ position: [0, 2, 6], target: [0, 1, 0] });
      room.add(camera, { name: 'eye' });
      const shelf = scene.createGroup({ name: 'shelf', parent: room, visible: false });
      shelf.add(scene.add('door'), { name: 'spare' });
      shelf.tags.add('storage');
      frame(scene);

      const before = scene.instancesAlive;
      const prefab = createPrefab(room);
      const one = prefab.spawn({ position: [11, 0, 0], data: { rooms: [2] } }), two = prefab.spawn({ position: [21, 0, 0] });
      frame(scene);
      assert.equal(scene.instancesAlive, before * 3);
      const ids = [room, one.root, two.root].flatMap((r) => { const all: string[] = []; r.traverse((n) => all.push(n.id)); return all; });
      assert.equal(new Set(ids).size, ids.length);
      assert.equal(one.node('door'), one.find('door'));

      const a = one.find('door')!.object as Instance, b = two.find('door')!.object as Instance;
      assert.notEqual(a, door);
      assert.deepEqual(world(a), [13, 0, 0]);
      assert.deepEqual(world(b), [23, 0, 0]);
      assert.equal(a.material, 'steel');
      assert.deepEqual([a.tint.r, a.tint.g, a.user.x], [0.5, 1, 7]);
      const set = scene.internal.dynamic;
      assert.equal(set.visibility![a.slot], 3);
      assert.equal(set.castShadow[a.slot], 0);
      assert.ok(a.tags.has('enter') && b.tags.has('enter'));
      assert.equal(scene.findByTag({ any: ['grab'] }).length, 3);
      assert.equal(scene.findByTag({ any: ['storage'] }).length, 3);
      assert.ok((one.find('spare')!.object as Instance).visible, 'its own flag is kept');
      assert.ok(!one.find('shelf')!.visible);
      const held = (scene.findByTag({ any: ['grab'] }) as Instance[]).find((h) => h !== handle && h.parent === a)!;
      assert.deepEqual(world(held), [13, 1, 0]);
      assert.ok(!held.visible);

      // Changing one copy changes nothing else.
      a.material = 'oak';
      a.tint = [1, 0, 0, 1];
      (one.find('lamp')!.object as typeof lamp).intensity = 9;
      one.find('lamp')!.position.set(0, 4, 0);
      const eye = one.find('eye')!.object as typeof camera;
      one.find('eye')!.position.set(0, 9, 6);
      (one.root.data as { rooms: number[] }).rooms.push(3);
      frame(scene);
      assert.equal(door.material, 'steel');
      assert.equal(b.material, 'steel');
      assert.equal(b.tint.r, 0.5);
      assert.equal(lamp.intensity, 2);
      assert.equal((two.find('lamp')!.object as typeof lamp).intensity, 2);
      assert.deepEqual([lamp.position.x, lamp.position.y], [1, 3]);
      assert.notEqual(eye, camera);
      assert.deepEqual([eye.position[1], camera.position[1]], [9, 2]);
      assert.deepEqual(room.data, { rooms: [1] });
      assert.deepEqual(two.root.data, { rooms: [1] });

      assert.ok(one.remove());
      assert.ok(!one.remove() && !one.alive && !a.alive && !held.alive && one.find('door') === null);
      frame(scene);
      assert.equal(scene.instancesAlive, before * 2);
      assert.deepEqual([b.alive, lamp.alive, two.root.alive, door.alive], [true, true, true, true]);
      assert.deepEqual(world(b), [23, 0, 0]);
      assert.equal(scene.findByTag({ any: ['grab'] }).length, 2);
      assert.equal(scene.findAllByName('door').length, 2);

      // The source may go: the snapshot holds values.
      room.remove();
      // The source's handle detaches rather than go with its parent.
      assert.ok(handle.alive);
      handle.remove();
      two.remove();
      frame(scene);
      assert.equal(scene.instancesAlive, 0);
      assert.equal(scene.findByTag({ any: ['enter', 'grab', 'storage'] }).length, 0);
      const three = prefab.spawn();
      frame(scene);
      assert.equal(scene.instancesAlive, before);
      assert.deepEqual(world(three.find('door')!.object as Instance), [3, 0, 0]);
      three.remove();
      frame(scene);
      assert.equal(scene.instancesAlive, 0);
    });
  });

  test(`a copy that cannot be made whole leaves nothing, and what cannot be copied is refused (${backend})`, async () => {
    await engineWith(backend, async (engine, frame) => {
      const scene = await engine.createScene(content(), { groups: true, maxLights: 1, maxInstances: 8 });
      const room = scene.createGroup({ name: 'room' });
      for (let i = 0; i < 3; i++) room.add(scene.add('door'));
      const lamp = scene.addLight({ kind: 'point', position: [0, 3, 0], range: 5 });
      const lit = room.add(lamp);
      frame(scene);
      const prefab = createPrefab(room);
      // The second light has no slot: nothing of the copy stays.
      assert.throws(() => prefab.spawn(), refuses(/light slots are taken/));
      frame(scene);
      assert.equal(scene.instancesAlive, 3);
      assert.equal(scene.findByName('room'), room);
      assert.equal(scene.findAllByName('room').length, 1);
      lit.remove();
      const bare = createPrefab(room);
      bare.spawn();
      assert.throws(() => bare.spawn(), EngineError);
      frame(scene);
      assert.equal(scene.instancesAlive, 6);

      room.data = () => 1;
      assert.throws(() => createPrefab(room), refuses(/structuredClone/));
      room.data = undefined;
      const skin = scene.add('door', { jointOffset: 4 });
      assert.throws(() => createPrefab(room.add(skin)), refuses(/jointOffset/));
      // One object: its copy hangs from a group of its own.
      const single = createPrefab(room.children[0]);
      room.children[0].remove();
      frame(scene);
      const copy = single.spawn({ position: [0, 4, 0], id: 'single' });
      assert.equal(copy.root.id, 'single');
      assert.equal(copy.root.children.length, 1);
      frame(scene);
      assert.deepEqual(world(copy.root.children[0].object as Instance), [0, 4, 0]);
      copy.remove();
    });
  });

  test(`a copy of a model kept once per mesh places every copy (${backend})`, async () => {
    const pack = await openPack(buildPack([{ file: 'copies.glb', bytes: copiesGlb(), sharedGeometry: true }], { codecs: nodeCodecs }).bytes);
    await engineWith(backend, async (engine, frame) => {
      const scene = await engine.createScene({ models: { bolts: { pack, name: 'copies', events: [], warnings: [] } } }, { groups: true, maxInstances: 512 });
      const room = scene.createGroup();
      const model = scene.add('bolts');
      model.tint = [1, 0, 0, 1];
      room.add(model, { name: 'bolts' });
      frame(scene);
      const copy = createPrefab(room).spawn({ position: [10, 0, 0] });
      frame(scene);
      const made = copy.find('bolts')!.object as Instance;
      assert.equal(parts(made).length, parts(model).length);
      assert.equal(made.tint.g, 0);
      parts(made).forEach((p, i) => {
        const from = world(parts(model)[i]);
        world(p).forEach((v, c) => assert.ok(Math.abs(v - from[c] - (c === 0 ? 10 : 0)) < 1e-4, `part ${i}`));
      });
      copy.remove();
      frame(scene);
      assert.ok(parts(made).every((p) => !p.alive) && parts(model).every((p) => p.alive));
    });
  });
}

test('a node of a packed scene is refused', async () => {
  const pack = await openPack(buildPack([{ file: 'copies.glb', bytes: copiesGlb(), authored: true }], { codecs: nodeCodecs }).bytes);
  const c = await pack.content();
  await engineWith('webgpu', async (engine) => {
    const scene = await engine.createScene({ meshes: c.meshes, materials: c.materials, textures: c.textures }, { groups: true, maxInstances: 512 });
    const placed = addAuthoredModel(scene, c, 'copies');
    const room = scene.createGroup();
    room.add(placed.node(INSTANCED));
    assert.throws(() => createPrefab(room), refuses(/packed scene/));
  });
});

const RIGGED = 'bench/.models/RiggedSimple/RiggedSimple.glb';
const MORPH = 'bench/.models/AnimatedMorphCube/AnimatedMorphCube.glb';

async function model(file: string, name: string) {
  const pack = await openPack(buildPack([{ file: `${name}.glb`, bytes: new Uint8Array(readFileSync(file)) }], { codecs: nodeCodecs }).bytes);
  return { pack, name, events: [], warnings: [] };
}

const lastJoint = (o: ModelInstance): string => (o as unknown as { _anim: { skeleton: { names: string[] } } })._anim.skeleton.names.at(-1)!;
const rows = (o: ModelInstance): number[] => {
  const source = o.joint(lastJoint(o));
  const p = source.worldPosition, q = source.worldQuaternion;
  return [p.x, p.y, p.z, q.x, q.y, q.z, q.w];
};

test('two copies of RiggedSimple have their own skeletons and clip clocks', { skip: !existsSync(RIGGED) }, async () => {
  const hero = await model(RIGGED, 'RiggedSimple');
  await engineWith('webgpu', async (engine, frame) => {
    const scene = await engine.createScene({ models: { hero }, meshes: content().meshes, materials: content().materials }, { groups: true });
    const source = scene.add('hero') as ModelInstance;
    source.play(source.clips[0], { speed: 1 });
    const hat = scene.add('door', { parent: source.joint(lastJoint(source)) });
    hat.tags.add('hat');
    const room = scene.createGroup();
    room.add(source, { name: 'hero' });
    frame(scene);
    const prefab = createPrefab(room);
    const one = prefab.spawn({ position: [5, 0, 0] }), two = prefab.spawn({ position: [-5, 0, 0] });
    const a = one.find('hero')!.object as ModelInstance, b = two.find('hero')!.object as ModelInstance;
    assert.equal(a.playing, source.clips[0]);
    a.stop({ fade: 0 });
    for (let i = 0; i < 40; i++) frame(scene);
    const anim = (o: ModelInstance) => (o as unknown as { _anim: { jointOffset: number; graph: { layers: { phase: number }[] } } })._anim;
    assert.equal(new Set([anim(source).jointOffset, anim(a).jointOffset, anim(b).jointOffset]).size, 3);
    // b's clock runs on its own, started when it was spawned; a was stopped and rests.
    assert.equal(a.playing, null);
    assert.equal(b.playing, source.clips[0]);
    assert.ok(anim(b).graph.layers[0].phase > 0);
    assert.notEqual(anim(b).graph.layers[0].phase, anim(source).graph.layers[0].phase);
    const restOfA = rows(a), movingB = rows(b);
    for (let i = 0; i < 20; i++) frame(scene);
    rows(a).forEach((v, i) => assert.ok(Math.abs(v - restOfA[i]) < 1e-6, 'a stands still'));
    assert.ok(rows(b).some((v, i) => Math.abs(v - movingB[i]) > 1e-4), 'b moves');
    // The hat of each copy follows its own joint.
    const hats = scene.findByTag({ any: ['hat'] }) as Instance[];
    assert.equal(hats.length, 3);
    one.remove();
    for (let i = 0; i < 2; i++) frame(scene);
    assert.equal(scene.findByTag({ any: ['hat'] }).length, 2);
    assert.ok(source.alive && b.alive && !a.alive);
    two.remove();
  });
});

test('copies of AnimatedMorphCube keep weights of their own', { skip: !existsSync(MORPH) }, async () => {
  const cube = await model(MORPH, 'AnimatedMorphCube');
  await engineWith('webgpu', async (engine, frame) => {
    const scene = await engine.createScene({ models: { cube } }, { groups: true });
    const source = scene.add('cube') as ModelInstance;
    source.setMorphWeights([0.25, 0.75]);
    const room = scene.createGroup();
    room.add(source, { name: 'cube' });
    const prefab = createPrefab(room);
    const copy = prefab.spawn();
    const made = copy.find('cube')!.object as ModelInstance;
    const weights = (o: Instance): number[] => {
      const dm = scene.internal.dynamic.morph!, from = ((dm.blockOf[o.slot] - 1) / dm.blockSize) * dm.meshes.maxTargets;
      return Array.from(dm.weights.subarray(from, from + 2));
    };
    assert.deepEqual(weights(made), [0.25, 0.75]);
    made.setMorphWeights([1, 0]);
    assert.deepEqual(weights(source), [0.25, 0.75]);
    frame(scene);
    copy.remove();
  });
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`a copy of a lamp keeps its radius and its shadow settings, as its own (${backend})`, async () => {
    await engineWith(backend, async (engine) => {
      const scene = await engine.createScene({ ...content(), lights: [{ kind: 'point', name: 'lamp', position: [0, 1, 0], range: 5, radius: 0.3, shadow: { near: 0.4, depthBias: 2 } }] }, { groups: true, maxLights: 4 });
      const room = scene.createGroup({ name: 'room' });
      room.add(scene.lights.lamp, { name: 'lamp' });
      const copy = createPrefab(room).spawn({ position: [3, 0, 0] });
      const made = copy.find('lamp')!.object as typeof scene.lights.lamp;
      const list = scene.internal.lights;
      const source = list.descs[scene.lights.lamp.index]!, own = list.descs[made.index]!;
      assert.deepEqual([(own as { radius?: number }).radius, own.shadow], [0.3, { near: 0.4, depthBias: 2 }]);
      assert.notEqual(own.shadow, source.shadow);
    });
  });
}
