// Scene groups and tags (src/scene/groups.ts). Expected poses are worked out by hand: a quarter turn about +y sends
// +x to -z and +z to +x.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAuthoredModel } from '../../src/asset/authored-visibility.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { LIGHT_FLOATS, L_COLOR } from '../../src/render/lights.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, createSceneStreamTarget, createWorldStreamer, distancePolicy, lookAt, type StreamLevelContent } from '../../src/index.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, tetra } from '../pack/fixtures.ts';
import type { Instance } from '../../src/scene/instance.ts';
import type { SceneNode, Taggable } from '../../src/scene/groups.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { authoredFixture } from '../pack/authored-fixture.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { objectScene, type ObjectScene } from './instance-scene.ts';
import { strip } from './strip-model.ts';

const QUARTER = Math.PI / 2;
const open = async (t: { after(fn: () => void): void }, options: Parameters<typeof objectScene>[0] = {}): Promise<ObjectScene> => {
  const s = await objectScene({ groups: true, ...options });
  t.after(s.close);
  return s;
};
const near = (actual: ArrayLike<number>, expected: ArrayLike<number>, what = ''): void => {
  for (let k = 0; k < expected.length; k++) {
    assert.ok(Math.abs(actual[k] - expected[k]) < 1e-5, `${what}: [${Array.from(actual)}] is not [${Array.from(expected)}]`);
  }
};
const pose = (s: ObjectScene, o: Instance): number[] => Array.from(s.scene.transforms.subarray(o.slot * 8, o.slot * 8 + 8));
const xyz = (v: { x: number; y: number; z: number }): number[] => [v.x, v.y, v.z];
const refuses = (fn: () => unknown, re: RegExp): void => {
  assert.throws(fn, (e: unknown) => e instanceof EngineError && re.test(e.message));
};

test('a hinge inside a group turns its door, and a uniform scale above applies to both', async (t) => {
  const s = await open(t);
  const house = s.scene.createGroup({ name: 'house', position: [10, 0, 0] });
  const hinge = s.scene.createGroup({ name: 'hinge', parent: house, position: [1, 0, 0] });
  const door = s.scene.add('tri', { position: [0.5, 0, 0] });
  const node = hinge.add(door);
  s.frame();
  near(pose(s, door), [11.5, 0, 0, 1, 0, 0, 0, 1], 'shut');
  hinge.rotation.y = QUARTER;
  s.frame();
  near(pose(s, door), [11, 0, -0.5, 1, 0, Math.SQRT1_2, 0, Math.SQRT1_2], 'open');
  near(xyz(node.worldPosition), [11, 0, -0.5], 'worldPosition');
  house.scale = 2;
  s.frame();
  near(pose(s, door), [12, 0, -1, 2, 0, Math.SQRT1_2, 0, Math.SQRT1_2], 'scaled');
  // A write the frame has not drawn yet is in worldPosition already.
  house.position.y = 3;
  near(xyz(node.worldPosition), [12, 3, -1], 'before the frame');
  assert.deepEqual(house.children, [hinge]);
  assert.equal(node.parent, hinge);
  const seen: string[] = [];
  house.traverse(n => seen.push(n.name ?? 'door'));
  assert.deepEqual(seen, ['house', 'hinge', 'door']);
});

test('worldPosition of an object in a group is its node\'s only after the frame; a child of an object is current', async (t) => {
  const s = await open(t);
  const group = s.scene.createGroup();
  const linked = s.scene.add('tri'), parent = s.scene.add('tri'), child = s.scene.add('tri', { parent });
  const node = group.add(linked);
  s.frame();
  group.position.x = 5;
  parent.position.x = 7;
  near([linked.worldPosition.x, node.worldPosition.x, child.worldPosition.x], [0, 5, 7], 'before the frame');
  s.frame();
  near([linked.worldPosition.x], [5], 'after the frame');
});

test('adding a child again moves it to the end', async (t) => {
  const s = await open(t);
  const group = s.scene.createGroup();
  const a = s.scene.createGroup({ name: 'a', parent: group }), b = s.scene.createGroup({ name: 'b', parent: group });
  const o = s.scene.add('tri'), node = group.add(o);
  const order = (): string[] => group.children.map((n) => n.name ?? 'object');
  group.add(a);
  assert.deepEqual(order(), ['b', 'object', 'a']);
  assert.ok(group.add(o) === node);
  assert.deepEqual(order(), ['b', 'a', 'object']);
  assert.ok(b.parent === group);
});

// `parent` moves an object and nothing else: a child of a linked object is not under the group, only under its parent.
test('hiding a group does not hide what hangs from its objects by parent, as parent.visible does not', async (t) => {
  const s = await open(t);
  const group = s.scene.createGroup();
  const linked = s.scene.add('tri'), child = s.scene.add('tri', { parent: linked });
  group.add(linked);
  const drawn = (): number[] => [linked, child].map((o) => s.scene.internal.dynamic.visible[o.slot]);
  group.visible = false;
  s.frame();
  assert.deepEqual(drawn(), [0, 1]);
  assert.ok(child.visible);
  group.visible = true;
  linked.visible = false;
  assert.deepEqual(drawn(), [0, 1]);
});

test('a node writes only when its subtree changed', async (t) => {
  const s = await open(t);
  const a = s.scene.createGroup(), b = s.scene.createGroup();
  const x = s.scene.add('tri'), y = s.scene.add('tri');
  a.add(x); b.add(y);
  s.frame();
  s.scene.transforms[y.slot * 8] = 42;
  a.position.x = 1;
  s.frame();
  near([pose(s, x)[0], pose(s, y)[0]], [1, 42], 'the clean subtree was not rewritten');
});

test('a lamp and a camera are carried by a moving group, and stay where they are when detached', async (t) => {
  const s = await open(t);
  const cart = s.scene.createGroup();
  const lamp = s.scene.addLight({ kind: 'spot', position: [0, 2, 1], direction: [0, 0, 1], range: 5, innerAngle: 0.2, outerAngle: 0.4 });
  const camera = s.engine.createCamera({ position: [0, 1, 5], target: [0, 1, 0] });
  const lampNode = cart.add(lamp, { name: 'lamp' }), eye = cart.add(camera, { name: 'eye' });
  cart.position.set(3, 0, 0);
  cart.rotation.y = QUARTER;
  s.frame();
  near(xyz(lamp.position), [4, 2, 0], 'lamp position');
  near(xyz(lamp.direction), [1, 0, 0], 'lamp direction');
  near(camera.position, [8, 1, 0], 'eye');
  near(camera.target, [3, 1, 0], 'target');
  near(camera.up, [0, 1, 0], 'up');
  eye.detach();
  lampNode.detach();
  assert.ok(!eye.alive && !lampNode.alive);
  assert.equal(s.scene.findByName('lamp'), null);
  cart.position.x = 100;
  s.frame();
  near(camera.position, [8, 1, 0], 'a detached camera stays');
  near(xyz(lamp.position), [4, 2, 0], 'a detached lamp stays');
});

test('a hidden parent hides the subtree and keeps each child\'s own flag; a sibling stays', async (t) => {
  const s = await open(t);
  const root = s.scene.createGroup(), left = s.scene.createGroup({ parent: root }), right = s.scene.createGroup({ parent: root });
  const a = s.scene.add('tri'), own = s.scene.add('tri'), b = s.scene.add('tri');
  const lamp = s.scene.addLight({ kind: 'point', position: [0, 1, 0], range: 3 });
  const inner = s.scene.createGroup({ parent: left });
  inner.add(a); left.add(own); right.add(b); left.add(lamp);
  const drawn = (o: Instance): number => s.scene.internal.dynamic.visible[o.slot];
  // The light's colour word in its record: intensity 1 times white while lit.
  const lit = (): number => s.scene.internal.lights.f32[lamp.index * LIGHT_FLOATS + L_COLOR];
  own.visible = false;
  assert.equal(lit(), 1);
  left.visible = false;
  assert.equal(lit(), 0);
  assert.deepEqual([drawn(a), drawn(own), drawn(b)], [0, 0, 1]);
  assert.deepEqual([a.visible, own.visible, lamp.visible, b.visible], [true, false, true, true], 'own flags stand');
  // Writing a flag under a hidden parent shows nothing yet.
  a.visible = true;
  lamp.visible = true;
  assert.equal(drawn(a), 0);
  assert.equal(lit(), 0, 'the lamp stays dark');
  left.visible = true;
  assert.deepEqual([drawn(a), drawn(own), drawn(b)], [1, 0, 1]);
  assert.equal(lit(), 1);
  // Moving an object under a hidden group hides it, and out again shows it.
  left.visible = false;
  right.add(a);
  assert.equal(drawn(a), 1);
  left.add(a);
  assert.equal(drawn(a), 0);
  s.scene.findById(left.id)!.children.find(c => c.object === a)!.detach();
  assert.equal(drawn(a), 1, 'a freed object shows by its own flag');
});

test('names, ids, cycles, depth and per-axis scale', async (t) => {
  const s = await open(t);
  const a = s.scene.createGroup({ name: 'box', id: 'first' }), b = s.scene.createGroup({ name: 'box' });
  assert.equal(s.scene.findByName('box'), a);
  assert.deepEqual(s.scene.findAllByName('box'), [a, b]);
  assert.equal(s.scene.findById('first'), a);
  refuses(() => s.scene.createGroup({ id: 'first' }), /taken/);
  a.remove();
  assert.equal(s.scene.findByName('box'), b);
  assert.equal(s.scene.createGroup({ id: 'first' }).id, 'first', 'a removed node frees its id');

  const top = s.scene.createGroup(), mid = s.scene.createGroup({ parent: top }), low = s.scene.createGroup({ parent: mid });
  refuses(() => low.add(top), /descendant/);
  refuses(() => top.add(top), /itself/);
  assert.equal(top.parent, null);
  assert.deepEqual(low.children, []);

  let tip = s.scene.createGroup({ position: [1, 0, 0] });
  const root = tip;
  for (let i = 1; i < 64; i++) tip = s.scene.createGroup({ parent: tip, position: [1, 0, 0] });
  near(xyz(tip.worldPosition), [64, 0, 0], '64 levels');
  refuses(() => s.scene.createGroup({ parent: tip }), /64 levels/);
  refuses(() => tip.add(s.scene.add('tri')), /64 levels/);
  const holder = s.scene.createGroup();
  refuses(() => holder.add(root), /64 levels/);
  assert.equal(root.parent, null, 'a refused add changed nothing');

  const g = s.scene.createGroup();
  g.scale = [1, 2, 1];
  refuses(() => g.add(s.scene.add('tri')), /sheared/);
  g.scale = 1;
  g.add(s.scene.add('tri'));
  refuses(() => { g.scale = [1, 2, 1]; }, /sheared/);
  refuses(() => { g.scale = -1; }, /mirrored/);
  refuses(() => g.position.x = Number.NaN, /finite/);
  refuses(() => s.scene.createGroup({ rotation: [0, Infinity, 0] }), /finite/);
  refuses(() => g.add({} as never), /expected/);
});

test('a linked instance is moved by its node alone, and takes its own scale per axis', async (t) => {
  const s = await open(t, { stretchMeshes: true });
  const g = s.scene.createGroup({ scale: 2 });
  const o = s.scene.add('stri', { position: [1, 0, 0], scale: [1, -2, 3] });
  const node = g.add(o);
  for (const write of [
    () => { o.position.x = 5; }, () => { o.quaternion.set(0, 0, 0, 1); }, () => { o.rotation.y = 1; },
    () => { o.scale = 2; }, () => { o.scale = [1, 1, 1]; }, () => { o.parent = s.scene.add('tri'); },
  ]) refuses(write, /in a group/);
  s.frame();
  near(pose(s, o).slice(0, 4), [2, 0, 0, 6], 'twice the largest axis');
  near(xyz(o.scale), [2, -4, 6], 'the mirrored axis stays mirrored');
  node.detach();
  o.position.x = 5;
  near([o.position.x, o.scale.x, o.scale.y, o.scale.z], [5, 2, -4, 6], 'free again, where it was');
  const parented = s.scene.add('tri', { parent: s.scene.add('tri') });
  refuses(() => g.add(parented), /has a parent/);
});

test('detach keeps the world pose, or the local numbers', async (t) => {
  const s = await open(t);
  const g = s.scene.createGroup({ position: [0, 5, 0], rotation: [0, QUARTER, 0], scale: 2 });
  const kept = s.scene.add('tri', { position: [1, 0, 0] }), local = s.scene.add('tri', { position: [1, 0, 0] });
  const a = g.add(kept), b = g.add(local);
  const sub = s.scene.createGroup({ parent: g, position: [0, 0, 1] });
  s.frame();
  a.detach();
  b.detach({ keep: 'local' });
  sub.detach();
  near(pose(s, kept), [0, 5, -2, 2, 0, Math.SQRT1_2, 0, Math.SQRT1_2], 'world');
  near(pose(s, local), [1, 0, 0, 1, 0, 0, 0, 1], 'local');
  near(xyz(sub.position), [2, 5, 0], 'a detached group holds its world pose');
  assert.equal(sub.scale.x, 2);
  refuses(() => sub.rotation.y, /unknown/);
  assert.equal(sub.parent, null);
});

test('removing a group removes its subtree; releasing keeps the children; dead handles stay dead', async (t) => {
  const s = await open(t);
  const top = s.scene.createGroup({ position: [1, 0, 0] });
  const g = s.scene.createGroup({ parent: top, position: [0, 1, 0] });
  const inner = s.scene.createGroup({ parent: g, position: [0, 0, 1] });
  const o = s.scene.add('tri'), lamp = s.scene.addLight({ kind: 'point', position: [0, 0, 0], range: 1 });
  const slot = o.slot;
  const camera = s.engine.createCamera();
  const nodes = [inner.add(o), g.add(lamp), g.add(camera)];
  s.frame();
  assert.equal(g.remove({ releaseChildren: true }), true);
  assert.equal(g.remove(), false);
  assert.ok(o.alive && lamp.alive && nodes.every(n => n.alive));
  assert.equal(inner.parent, top);
  near(xyz(inner.worldPosition), [1, 1, 1], 'released in place');
  top.remove();
  assert.ok(!o.alive && !lamp.alive && nodes.every(n => !n.alive) && !inner.alive);
  refuses(() => inner.position.x, /removed/);
  s.frame();
  s.frame();
  const reused = s.scene.add('tri', { position: [9, 0, 0] });
  assert.equal(reused.slot, slot, 'the removed instance\'s slot is taken again');
  assert.ok(!o.alive && !nodes[0].alive);
  s.frame();
  near(pose(s, reused).slice(0, 3), [9, 0, 0], 'the reused slot is its own');

  // An instance removed by itself takes its node with it, directly or by an attachment's cascade.
  const h = s.scene.createGroup(), parent = s.scene.add('tri'), child = s.scene.add('tri', { parent });
  const x = s.scene.add('tri'), nx = h.add(x, { id: 'x' });
  x.remove();
  assert.ok(!nx.alive);
  assert.equal(s.scene.findById('x'), null);
  assert.deepEqual(h.children, []);
  h.add(parent);
  const nc = h.add(s.scene.add('tri'));
  const carried = nc.object as Instance;
  carried.tags.add('gone');
  parent.remove();
  s.frame();
  assert.ok(!child.alive);
  assert.deepEqual(h.children, [nc]);
});

const match = (s: ObjectScene, any: string[] | undefined, all?: string[]): Taggable[] => s.scene.findByTag({ any, all });

test('tags find groups, instances, lights and cameras, through changes, removal and slot reuse', async (t) => {
  const s = await open(t);
  const a = s.scene.add('tri'), b = s.scene.add('tri');
  a.tags.add('interactable');
  b.tags.add('interactable', 'door');
  const count = (): number[] => [match(s, ['interactable', 'door']).length, match(s, undefined, ['interactable', 'door']).length];
  assert.deepEqual(count(), [2, 1]);
  a.tags.add('door');
  assert.deepEqual(count(), [2, 2]);
  a.tags.remove('door', 'interactable');
  assert.deepEqual(count(), [1, 1]);
  a.tags.add('interactable');
  assert.equal(a.tags.has('interactable'), true);

  const room = s.scene.createGroup();
  room.add(b);
  room.tags.add('room');
  const lamp = s.scene.addLight({ kind: 'point', position: [0, 0, 0], range: 1 });
  const camera = s.engine.createCamera();
  lamp.tags.add('interactable');
  s.scene.tags(camera).add('interactable');
  const node = room.add(lamp);
  assert.equal(node.tags.has('interactable'), true, 'an object node shows its object\'s tags');
  assert.equal(match(s, ['interactable']).length, 4);
  assert.deepEqual(match(s, ['room']), [room]);
  room.remove();
  assert.deepEqual(match(s, ['interactable', 'door', 'room']), [a, camera]);
  s.frame();
  const reused = s.scene.add('tri');
  assert.deepEqual(match(s, ['interactable']), [a, camera], 'a reused slot has no tags');
  assert.equal(reused.tags.has('door'), false);
  refuses(() => b.tags, /removed/);
  refuses(() => a.tags.add(''), /non-empty/);
  refuses(() => s.scene.findByTag({}), /any/);
});

test('unloading a streamed region clears its tagged objects', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene({ materials: [{ name: 'ground' }], meshes: [], statics: [] }, { editable: true, groups: true });
    const camera = engine.createCamera();
    const spawned: { object: Instance; room: SceneNode }[] = [];
    const target = createSceneStreamTarget(scene, {
      onShown: (_region, _level, placement) => {
        const room = scene.createGroup({ name: 'room' }), object = scene.add(placement.meshes[0]);
        room.add(object);
        object.tags.add('interactable');
        room.tags.add('interactable');
        spawned.push({ object, room });
      },
      beforeRelease: () => { spawned.at(-1)!.room.remove(); },
    });
    const level: StreamLevelContent = {
      textures: [], materials: [{ name: 'wall' }], statics: [],
      meshes: [buildMesh({ name: 'wall', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] })],
    };
    const streamer = createWorldStreamer<StreamLevelContent>({
      regions: [{ name: 'room', min: [-3, -1, -3], max: [3, 4, 3] }],
      policy: distancePolicy([15]), target,
      source: { load: async () => level, uploadBytes: (c) => target.uploadBytes(c) },
    });
    let time = 0;
    const at = async (x: number): Promise<void> => {
      lookAt(camera, x, 2, 6, x, 1, 0);
      for (let f = 0; f < 40; f++) {
        await new Promise((r) => setImmediate(r));
        engine.frame(scene, camera, (time += 16), (dt) => streamer.update(camera, 720, dt));
      }
    };
    await at(0);
    assert.equal(scene.findByTag({ any: ['interactable'] }).length, 2);
    await at(100);
    assert.equal(streamer.drawn(0), -1);
    assert.deepEqual(scene.findByTag({ any: ['interactable'] }), []);
    assert.equal(scene.findByName('room'), null);
    await at(0);
    assert.equal(scene.findByTag({ any: ['interactable'] }).length, 2);
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('a packed node turns with its group, about its own place in the world', async () => {
  const bytes = authoredFixture().glb();
  const pack = await openPack(buildPack([{ file: 'door.glb', bytes, authored: true }]).bytes);
  const content = await pack.content(['door']);
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu' });
  try {
    const scene = await engine.createScene({ meshes: content.meshes, materials: content.materials, textures: content.textures }, { groups: true, maxLights: 2 });
    const camera = engine.createCamera();
    let now = 0;
    const frame = (): void => engine.frame(scene, camera, (now += 16));
    const model = addAuthoredModel(scene, content, 'door');
    // Node 3 is the Hinge at (2, 0, 0); its Panel (node 0) has its baked vertices from x = 3.
    const node = model.node(3);
    assert.ok(model.node(3) === node);
    const [panel] = model.instances(0);
    const pivot = scene.createGroup({ position: [2, 0, 0] });
    const linked = pivot.add(node, { name: 'hinge' });
    near(xyz(linked.position), [0, 0, 0], 'local pose under a group at the hinge');
    refuses(() => { panel.position.x = 1; }, /in a group/);
    refuses(() => pivot.add(model.node(0)), /linked already/);
    frame();
    const at = (o: Instance): number[] => Array.from(scene.transforms.subarray(o.slot * 8, o.slot * 8 + 8));
    near(at(panel), [0, 0, 0, 1, 0, 0, 0, 1], 'linking moves nothing');
    pivot.rotation.y = QUARTER;
    frame();
    // The panel's baked corner (3, 0, 0), one metre along +x from the hinge, ends one metre along -z.
    const [px, py, pz, ps, qx, qy, qz, qw] = at(panel);
    near([ps, qx, qy, qz, qw], [1, 0, Math.SQRT1_2, 0, Math.SQRT1_2]);
    near([px, py, pz - 3], [2, 0, -1], 'the baked corner');
    pivot.visible = false;
    assert.equal(model.isVisible(0), false);
    assert.equal(panel.visible, false);
    pivot.visible = true;
    assert.equal(model.isVisible(0), true);
    assert.equal(model.isVisible(1), false, 'the node the file hid stays hidden');
    linked.detach();
    assert.ok(panel.alive);
    pivot.add(model.node(3));
    frame();
    near(at(panel).slice(4), [0, Math.SQRT1_2, 0, Math.SQRT1_2], 'relinking keeps the pose');
    pivot.remove();
    assert.ok(!panel.alive);
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('a loaded model of several meshes is hidden and shown as one by its group', async () => {
  const g = new GltfBuilder();
  const t = tetra([0, 1, 2, 3]);
  // A morphed mesh is packed apart from the plain one, so the model has two parts.
  const part = (name: string, morph: boolean): number => g.mesh({
    name, primitives: [{
      attributes: { POSITION: g.accessor(t.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(t.normals, 'VEC3') },
      indices: g.accessor(t.indices, 'SCALAR', { componentType: 5123 }),
      ...(morph ? { targets: [{ POSITION: g.accessor(t.positions, 'VEC3', { minMax: true }) }] } : {}),
    }],
  });
  g.scene([g.node({ name: 'walls', mesh: part('walls', false) }), g.node({ name: 'roof', mesh: part('roof', true), translation: [5, 0, 0] })]);
  const pack = await openPack(buildPack([{ file: 'house.glb', bytes: g.glb() }], { codecs: nodeCodecs }).bytes);
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  try {
    const scene = await engine.createScene({ models: { house: { name: 'house', pack, warnings: [], events: [] } } }, { groups: true, lines: true });
    const house = scene.add('house');
    // The guides read the model's parts under a name of their own: the group must take the model for an instance.
    const guides = await scene.createGuides();
    const box = guides.bounds(house);
    const corners = scene.internal.lines!.sets.at(-1)!.desc.positions as ArrayLike<number>;
    assert.ok(Array.from(corners).filter((_, i) => i % 3 === 0).some(x => x >= 5), 'the bounds take both parts');
    box.remove();
    const slots = [house.slot, house.slot + 1];
    const drawn = (): number[] => slots.map(s => scene.internal.dynamic.visible[s]);
    assert.equal(scene.internal.dynamic.alive - scene.internal.dynamic.reserved, 2, 'two parts');
    const group = scene.createGroup();
    group.add(house);
    group.visible = false;
    assert.deepEqual(drawn(), [0, 0]);
    house.visible = true;
    assert.deepEqual(drawn(), [0, 0], 'the group still hides it');
    group.visible = true;
    assert.deepEqual(drawn(), [1, 1]);
    house.visible = false;
    assert.deepEqual(drawn(), [0, 0]);
    group.remove();
    assert.ok(!house.alive);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('a scene without groups has no frame hook and refuses the group calls; destroy releases every node', async (t) => {
  const plain = await objectScene();
  t.after(plain.close);
  plain.frame();
  refuses(() => plain.scene.createGroup(), /SceneOptions\.groups/);
  refuses(() => plain.scene.add('tri').tags, /SceneOptions\.groups/);
  assert.equal(plain.scene.internal.dynamic.syncGroups, undefined);

  const s = await open(t);
  assert.equal(s.scene.internal.dynamic.syncGroups, undefined, 'nothing before the first call');
  const g = s.scene.createGroup(), o = s.scene.add('tri'), camera = s.engine.createCamera();
  const node = g.add(o), eye = g.add(camera);
  o.tags.add('x');
  const tags = o.tags, dynamic = s.scene.internal.dynamic;
  s.scene.destroy();
  assert.ok(!g.alive && !node.alive && !eye.alive);
  assert.equal(dynamic.syncGroups, undefined);
  refuses(() => g.position.x, /removed/);
  refuses(() => tags.has('x'), /destroyed/);
  refuses(() => s.scene.findByTag({ any: ['x'] }), /destroyed/);
  const other = await s.engine.createScene({ meshes: [] }, { groups: true });
  assert.equal(other.createGroup().add(camera).alive, true, 'the camera is free for another scene');
});

test('a steady frame with 1,000 moving nodes allocates nothing', async () => {
  const outputs = await checkAllocationProbe(new URL('./groups-alloc-probe.ts', import.meta.url));
  for (const output of outputs) {
    assert.match(output, /"name":"a group carrying 1,000 instances turns","sampledBytes":0,/);
    assert.match(output, /"name":"1,000 groups move one by one","sampledBytes":0,/);
  }
});

/** The door with its lamp under the hinge (node 3 at (2, 0, 0)): the panel is baked from x = 3, the lamp at (3, 3, 2). */
async function door(t: { after(fn: () => void): void }) {
  const fixture = authoredFixture();
  const nodes = fixture.json.nodes as { children?: number[] }[];
  nodes[3].children!.push(5);
  (fixture.json.scenes as { nodes: number[] }[])[1].nodes = [3, 4, 8];
  const pack = await openPack(buildPack([{ file: 'door.glb', bytes: fixture.glb(), authored: true }]).bytes);
  const content = await pack.content(['door']);
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu' });
  t.after(() => { engine.destroy(); fake.restore(); });
  const scene = await engine.createScene({ meshes: content.meshes, materials: content.materials, textures: content.textures }, { groups: true, maxLights: 4 });
  const camera = engine.createCamera();
  let now = 0;
  const frame = (): void => engine.frame(scene, camera, (now += 16));
  const model = addAuthoredModel(scene, content, 'door');
  const [panel] = model.instances(0), lamp = model.light(5)!;
  const panelPose = (): number[] => Array.from(scene.transforms.subarray(panel.slot * 8, panel.slot * 8 + 8));
  const lampAt = (): number[] => Array.from(lamp.position);
  return { scene, model, panel, frame, panelPose, lampAt };
}

test('a packed node linked after its parent had moved stays where the parent left it', async (t) => {
  for (const early of [false, true]) {
    const s = await door(t);
    // A handle made before the move and one made after it must agree.
    if (early) s.model.node(5);
    const cart = s.scene.createGroup(), node = cart.add(s.model.node(3));
    cart.position.x = 10;
    s.frame();
    node.detach();
    const lampGroup = s.scene.createGroup(), lampNode = lampGroup.add(s.model.node(5));
    near(xyz(lampNode.worldPosition), [13, 3, 2], 'the lamp node is where the lamp is');
    const other = s.scene.createGroup();
    other.add(s.model.node(0));
    s.frame();
    near(s.panelPose(), [10, 0, 0, 1, 0, 0, 0, 1], `panel, early ${early}`);
    near(s.lampAt(), [13, 3, 2], `lamp, early ${early}`);
    other.position.x = 1;
    lampGroup.position.y = 1;
    s.frame();
    near(s.panelPose(), [11, 0, 0, 1, 0, 0, 0, 1]);
    near(s.lampAt(), [13, 4, 2]);
  }
});

test('a packed node linked after a child of it had moved leaves the child where it is', async (t) => {
  const s = await door(t);
  const cart = s.scene.createGroup(), node = cart.add(s.model.node(0));
  cart.rotation.y = QUARTER;
  s.frame();
  node.detach();
  const turned = [0, 0, 0, 1, 0, Math.SQRT1_2, 0, Math.SQRT1_2];
  near(s.panelPose(), turned);
  const pivot = s.scene.createGroup();
  const whole = pivot.add(s.model.node(3));
  s.frame();
  near(s.panelPose(), turned, 'linking the parent moves nothing');
  near(s.lampAt(), [3, 3, 2]);
  pivot.rotation.y = QUARTER;
  s.frame();
  // Both quarter turns about +y: half a turn for the panel, one for the lamp.
  near(s.panelPose(), [0, 0, 0, 1, 0, 1, 0, 0]);
  near(s.lampAt(), [2, 3, -3]);
  whole.detach();
  s.scene.createGroup().add(s.model.node(0));
  s.frame();
  near(s.panelPose(), [0, 0, 0, 1, 0, 1, 0, 0]);
});

test('removing a packed node ends the handles under it', async (t) => {
  const s = await door(t);
  const child = s.model.node(0), parent = s.model.node(3);
  const group = s.scene.createGroup(), node = group.add(child);
  parent.remove();
  assert.ok(!child.alive && !node.alive && group.children.length === 0);
  for (const source of [0, 3, 5]) assert.ok(!s.model.node(source).alive, `node ${source}`);
  refuses(() => group.add(s.model.node(0)), /removed/);
  assert.ok(s.model.node(0) === child);
});

test('a packed node hidden through its group node can be shown after detach', async (t) => {
  const s = await door(t);
  const group = s.scene.createGroup();
  const node = group.add(s.model.node(3));
  node.visible = false;
  node.detach();
  assert.ok(!s.model.isVisible(0) && !s.panel.visible, 'it stays hidden, as an instance does');
  s.model.setVisible(3, true);
  assert.ok(s.model.isVisible(0) && s.panel.visible);
  // Hidden by the group above only: its own flag was never off.
  const again = group.add(s.model.node(3));
  group.visible = false;
  assert.ok(!s.panel.visible);
  again.detach();
  assert.ok(s.model.isVisible(0) && s.panel.visible);
});

// A model that nothing draws is not posed. Whether it is drawn: its own flag and, linked, every group above.
test('a model hidden by a group stops being posed, as one hidden itself', async (t) => {
  const copies = new GltfBuilder();
  const t4 = tetra([0, 1, 2, 3]);
  const tetraMesh = (): number => copies.mesh({ primitives: [{
    attributes: { POSITION: copies.accessor(t4.positions, 'VEC3', { minMax: true }), NORMAL: copies.accessor(t4.normals, 'VEC3') },
    indices: copies.accessor(t4.indices, 'SCALAR', { componentType: 5123 }),
  }] });
  const leaf = tetraMesh();
  // A part of its own that the clip moves, beside the two copies.
  const bob = copies.node({ name: 'bob', mesh: tetraMesh() });
  copies.scene([copies.node({ mesh: leaf }), copies.node({ mesh: leaf, translation: [3, 0, 0] }), bob]);
  const times = copies.accessor([0, 1], 'SCALAR', { minMax: true });
  copies.animation({ name: 'bend', samplers: [{ input: times, output: copies.accessor([0, 0, 0, 0, 1, 0], 'VEC3') }], channels: [{ sampler: 0, target: { node: bob, path: 'translation' } }] });
  const packs = [['strip', strip()], ['copies', copies.glb()]] as const;
  for (const [name, glb] of packs) {
    const pack = await openPack(buildPack([{ file: `${name}.glb`, bytes: glb }], { codecs: nodeCodecs, sharedGeometry: name === 'copies' }).bytes);
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { backend: 'webgpu' });
    t.after(() => { engine.destroy(); fake.restore(); });
    const scene = await engine.createScene({ models: { actor: { pack, name, events: [], warnings: [] } } }, { groups: true });
    const camera = engine.createCamera();
    let now = 0;
    const frame = (): void => engine.frame(scene, camera, (now += 16));
    const actor = scene.add('actor');
    const group = scene.createGroup(), node = group.add(actor);
    const posed = (): boolean => (actor as unknown as { _anim: { visible: boolean } })._anim.visible;
    actor.play('bend');
    frame();
    assert.ok(posed(), name);
    for (const [hide, show] of [
      [() => { group.visible = false; }, () => { group.visible = true; }],
      [() => { node.visible = false; }, () => { node.visible = true; }],
      [() => { actor.visible = false; }, () => { actor.visible = true; }],
    ]) {
      hide();
      frame();
      assert.ok(!posed(), `${name} hidden`);
      show();
      frame();
      assert.ok(posed(), `${name} shown`);
    }
  }
});
