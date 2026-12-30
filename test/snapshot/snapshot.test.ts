// zorzajs/snapshot: a scene saved and restored. Expected values are the ones the test wrote into the first scene, or
// worked out by hand (a quarter turn about +y sends +x to -z); they are read from the restored scene's own members,
// not from a second snapshot.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { lookAt, type Scene } from '../../src/engine.ts';
import { exportGltf, type GltfNode } from '../../src/exchange/gltf-export.ts';
import { LIGHT_FLOATS, L_INFO } from '../../src/render/lights.ts';
import { addMany } from '../../src/scene/many.ts';
import { hashAsset, restoreScene, saveScene, snapshotToJson, type SnapshotOmission } from '../../src/snapshot/index.ts';
import { ASSET, assets, content, frame, options, resolve, rig, type Backend } from './world.ts';

const QUARTER = Math.PI / 2;
const near = (actual: ArrayLike<number>, expected: ArrayLike<number>, what = ''): void => {
  assert.equal(actual.length, expected.length, what);
  for (let k = 0; k < expected.length; k++) {
    assert.ok(Math.abs(actual[k] - expected[k]) < 1e-5, `${what}: [${Array.from(actual)}] is not [${Array.from(expected)}]`);
  }
};
const slot = (scene: Scene, o: { slot: number }): number[] => Array.from(scene.transforms.subarray(o.slot * 8, o.slot * 8 + 8));
const xyz = (v: { x: number; y: number; z: number }): number[] => [v.x, v.y, v.z];

async function build(backend: Backend) {
  const { engine, close } = await rig(backend);
  const scene = await engine.createScene(content(), options());
  // Removed first, so the slots the snapshot reads are not the slots a restore fills.
  const gone = scene.add('tri');
  const house = scene.createGroup({ name: 'house', id: 'house', position: [10, 0, 0], data: { rooms: [1, 2], owner: 'ana', open: null } });
  const hinge = scene.createGroup({ name: 'hinge', parent: house, position: [1, 0, 0] });
  const door = scene.add('box', { position: [0.5, 0, 0], tint: [0.5, 0.25, 1, 1], user: [1, 2, 3] });
  const node = hinge.add(door, { id: 'door', name: 'Door', data: { key: 7 } });
  hinge.rotation.y = QUARTER;
  door.tags.add('interactable', 'door');
  door.setMaterial('brass', 1);
  gone.remove();

  const crate = scene.add('tri', { position: [1, 2, 3], rotation: [0.1, 0.2, 0.3, 'YXZ'], scale: 2, visibility: 6, lightMask: 5, castShadows: false });
  crate.material = 'glass';
  crate.uvScale.set(2, 3);
  crate.uvOffset.set(0.25, 0.5);
  const lid = scene.add('tri', { parent: crate, onParentRemoved: 'detach' });
  lid.position.set(0, 0.1, 0);
  lid.quaternion.set(0, Math.SQRT1_2, 0, Math.SQRT1_2);
  const wall = scene.add('stretchy', { scale: [-0.3, 0.7, 1.1], visible: false });
  wall.tags.add('door');
  const free = scene.add('tri');
  free.quaternion.set(1, 0, 0, 0);

  scene.lights.sun.intensity = 0.3;
  scene.lights.sun.color = [0.1, 0.2, 0.3];
  scene.lights.spare.remove();
  const lamp = scene.addLight({ name: 'lamp', kind: 'spot', position: [0, 2, 0], direction: [0, 0, 1], range: 5, innerAngle: 0.2, outerAngle: 0.4 });
  house.add(lamp, { id: 'lamp' });
  const bulb = scene.addLight({ kind: 'point', position: [4, 5, 6], range: 7, channels: 3 });
  bulb.visible = false;
  bulb.tags.add('interactable');

  const camera = engine.createCamera({ position: [0, 1, 5], target: [0, 1, 0], fovY: 0.8 });
  house.add(camera, { id: 'eye' });
  const plan = engine.createCamera({ projection: 'orthographic', position: [0, 9, 0], target: [0, 0, 0], up: [0, 0, -1], height: 4, far: 30, safeArea: { x: 1, y: 2, width: 30, height: 20 } });
  scene.tags(plan).add('overview');

  scene.materials.stone.roughness = 0.25;
  scene.materials.stone.color = [0.1, 0.5, 0.9];
  scene.materials.stone.emissive = [0, 2, 0];
  scene.materials.brass.params.tint = [0.5, 0.5, 0.25];
  scene.materials.flat.color = [0.3, 0.3, 0.3];
  scene.screen!.params.gain = 1.5;
  scene.exposure = 1.25;
  scene.envIntensity = 0.5;
  scene.clearColor.set([0.1, 0.2, 0.3]);
  scene.fog!.density = 0.05;
  scene.ambient.intensity = 0.4;
  scene.setLayerIntensity(2, 0.75);
  engine.post.bloom = 0.03;
  engine.post.toneMapper = 'aces';

  const grass = addMany(scene, 'tri', 3);
  grass.transforms.set([1, 0, 0, 1, 0, 0, 0, 1, 2, 0, 0, 0.5, 0, 0, 0, 1, 3, 0, 0, 2, 0, 1, 0, 0]);
  grass.changed();
  grass.count = 2;

  const save = () => saveScene(scene, { assets, cameras: { main: camera, plan }, post: engine.post });
  return { engine, close, scene, save, camera, node, door };
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: every supported field comes back, and a second save gives the same bytes`, async (t) => {
    const a = await build(backend);
    let text: string;
    try {
      const first = a.save();
      text = snapshotToJson(first);
      assert.equal(snapshotToJson(a.save()), text, 'one scene, one text');
      assert.equal(JSON.stringify(first), text, 'the object is canonical already');
    } finally {
      a.close();
    }
    const b = await rig(backend);
    t.after(b.close);
    const r = await restoreScene(b.engine, text, { resolve });
    const { scene, instances, nodes } = r;
    assert.deepEqual(r.missing, []);
    frame(b.engine, scene);

    const house = nodes.get('house')!, door = instances.get('door')!;
    assert.equal(house.name, 'house');
    assert.deepEqual(house.data, { open: null, owner: 'ana', rooms: [1, 2] });
    assert.deepEqual(nodes.get('door')!.data, { key: 7 });
    assert.equal(nodes.get('door')!.name, 'Door');
    const hinge = nodes.get('door')!.parent!;
    assert.equal(hinge.parent, house);
    assert.ok(Math.abs(hinge.rotation.y - QUARTER) < 1e-12, 'the angle is known again');
    // The door is at +0.5 x of a hinge at +1 in the house at +10; the hinge is turned a quarter about +y.
    near(slot(scene, door), [11, 0, -0.5, 1, 0, Math.SQRT1_2, 0, Math.SQRT1_2], 'door');
    assert.deepEqual([door.tint.r, door.tint.g, door.tint.b], [0.5, 0.25, 1]);
    assert.deepEqual([door.user.x, door.user.y, door.user.z], [1, 2, 3]);
    assert.equal(door.material, 'stone', 'its first submesh');
    assert.equal(scene.internal.dynamic.overrides, true);

    const [crate, lid, wall, free] = [...instances].filter(([id]) => id !== 'door').map(([, o]) => o);
    near(xyz(crate.position), [1, 2, 3]);
    assert.ok(Math.abs(crate.rotation.y - 0.2) < 1e-6 && crate.rotation.order === 'YXZ');
    assert.equal(crate.scale.x, 2);
    assert.equal(crate.material, 'glass');
    assert.deepEqual([crate.uvScale.x, crate.uvScale.y, crate.uvOffset.x, crate.uvOffset.y], [2, 3, 0.25, 0.5]);
    assert.equal(scene.internal.dynamic.visibility![crate.slot], 6);
    assert.equal(scene.internal.dynamic.castShadow[crate.slot], 0);
    assert.equal(lid.parent, crate);
    near(xyz(lid.position), [0, 0.1, 0], 'the offset, not the world place');
    near([lid.quaternion.y, lid.quaternion.w], [Math.SQRT1_2, Math.SQRT1_2]);
    near([wall.scale.x, wall.scale.y, wall.scale.z], [-0.3, 0.7, 1.1]);
    assert.equal(wall.visible, false);
    assert.deepEqual(xyz(free.position), [0, 0, 0]);
    near([free.quaternion.x, free.quaternion.w], [1, 0]);
    assert.throws(() => free.rotation.x, /unknown/, 'a quaternion write is still one');
    assert.equal(instances.size, 5);

    assert.equal(Math.fround(scene.lights.sun.intensity), Math.fround(0.3));
    near([scene.lights.sun.color.x, scene.lights.sun.color.y, scene.lights.sun.color.z], [0.1, 0.2, 0.3]);
    assert.equal(Object.hasOwn(scene.lights, 'spare'), false, 'a light of the content that was removed');
    const lamp = scene.lights.lamp;
    near(xyz(lamp.position), [10, 2, 0], 'carried by the house');
    near(xyz(lamp.direction), [0, 0, 1]);
    assert.equal(Math.fround(lamp.innerAngle), Math.fround(0.2));
    const bulb = Object.values(scene.lights).find(l => l.kind === 'point')!;
    assert.equal(bulb.visible, false);
    assert.equal(bulb.range, 7);

    const { main, plan } = r.cameras;
    near(main.position, [10, 1, 5]);
    near(main.target, [10, 1, 0]);
    assert.equal(main.fovY, 0.8);
    assert.equal(plan.projection, 'orthographic');
    assert.equal(plan.far, 30);
    assert.deepEqual(plan.safeArea, { x: 1, y: 2, width: 30, height: 20 });
    near(plan.up, [0, 0, -1]);

    assert.equal(scene.materials.stone.roughness, 0.25);
    near(scene.materials.stone.color, [0.1, 0.5, 0.9]);
    near(scene.materials.stone.emissive, [0, 2, 0]);
    assert.deepEqual(scene.materials.brass.params.tint, [0.5, 0.5, 0.25]);
    near(scene.materials.flat.color, [0.3, 0.3, 0.3]);
    assert.equal(scene.screen!.params.gain, 1.5);
    assert.deepEqual([scene.exposure, scene.envIntensity, scene.fog!.density, scene.ambient.intensity], [1.25, 0.5, 0.05, 0.4]);
    near(scene.clearColor, [0.1, 0.2, 0.3]);
    assert.equal(scene.internal.layers[2], 0.75);
    assert.equal(b.engine.post.bloom, 0.03);
    assert.equal(b.engine.post.toneMapper, 'aces');

    const tagged = (tag: string) => scene.findByTag({ any: [tag] });
    assert.equal(tagged('door').length, 2);
    assert.equal(tagged('interactable').length, 2);
    assert.deepEqual(scene.findByTag({ all: ['door', 'interactable'] }), [door]);
    assert.deepEqual(tagged('overview'), [plan]);

    const [grass] = r.blocks;
    assert.deepEqual([grass.capacity, grass.count], [3, 2]);
    assert.deepEqual(Array.from(grass.transforms.subarray(8, 16)), [2, 0, 0, 0.5, 0, 0, 0, 1]);

    const again = saveScene(scene, { assets, cameras: { main, plan }, post: b.engine.post });
    assert.deepEqual(JSON.parse(snapshotToJson(again)), JSON.parse(text));
    assert.equal(snapshotToJson(again), text);
  });
}

test('the nodes of a snapshot are the glTF export\'s node input, once names are numbered', async () => {
  const a = await build('webgpu');
  try {
    const s = a.save();
    const meshes = content().meshes, names = content().materials!.map(m => m.name);
    const nodes: GltfNode[] = s.nodes.map(n => ({
      id: n.id, name: n.name, parent: n.parent ?? null, position: n.position, rotation: n.rotation, scale: n.scale,
      visible: n.visible, tint: n.tint,
      mesh: typeof n.mesh === 'string' ? meshes.findIndex(m => m.name === n.mesh) : n.mesh,
      materials: n.materials?.map(m => names.indexOf(m as string)),
      camera: n.camera === undefined ? undefined : s.cameras.findIndex(c => c.name === n.camera),
      light: n.light,
    }));
    const out = exportGltf({ nodes, meshes, materials: content().materials, cameras: s.cameras, lights: s.lights });
    assert.equal(out.files[0].name, 'scene.glb');
  } finally {
    a.close();
  }
});

test('an asset is named by the SHA-256 of its bytes, and a changed or missing one is refused', async (t) => {
  // The expected value comes from Node's implementation, not from the module under test.
  assert.equal(hashAsset(ASSET), 'sha256:' + createHash('sha256').update(ASSET).digest('hex'));
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content(), options());
  const s = saveScene(scene, { assets });
  assert.deepEqual(s.assets, [{ name: 'level', hash: hashAsset(ASSET) }]);
  const changed = Uint8Array.from(ASSET);
  changed[0] ^= 1;
  let created = 0;
  const createScene = b.engine.createScene.bind(b.engine);
  b.engine.createScene = ((...args: Parameters<typeof createScene>) => { created++; return createScene(...args); }) as typeof createScene;
  await assert.rejects(restoreScene(b.engine, s, { resolve: () => ({ ...resolve(), assets: { level: changed } }) }), /snapshot\.assets\[0\]: the asset 'level' changed/);
  await assert.rejects(restoreScene(b.engine, s, { resolve: () => ({ ...resolve(), assets: {} }) }), /snapshot\.assets\[0\]: the resolver gave no asset 'level'/);
  assert.equal(created, 0, 'nothing was made');
  const ok = await restoreScene(b.engine, s, { resolve: () => ({ ...resolve(), assets: { level: hashAsset(ASSET) } }) });
  ok.scene.destroy();
});

test('what the content no longer has is refused with its path, and nothing stays', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content(), options());
  scene.add('tri');
  const s = JSON.parse(snapshotToJson(saveScene(scene, { assets })));
  const made: Scene[] = [];
  const createScene = b.engine.createScene.bind(b.engine);
  b.engine.createScene = (async (...args: Parameters<typeof createScene>) => { const x = await createScene(...args); made.push(x); return x; }) as typeof createScene;
  const tries = async (change: (copy: typeof s) => void, message: RegExp): Promise<void> => {
    const copy = structuredClone(s);
    change(copy);
    await assert.rejects(restoreScene(b.engine, copy, { resolve }), message);
  };
  await tries(c => { c.nodes[0].mesh = 'barn'; }, /snapshot\.nodes\[0\]: .*no mesh 'barn'/);
  await tries(c => { c.nodes[0].materials = ['gold']; }, /snapshot\.nodes\[0\]: .*no material named 'gold'/);
  await tries(c => { c.nodes[0].materials = ['stone', 'stone']; }, /snapshot\.nodes\[0\]: .*not one for each submesh/);
  await tries(c => { c.materials[0].material = 'gold'; }, /snapshot\.materials\[0\]: .*gold/);
  await tries(c => { c.materials[0].params = { nope: 1 }; }, /snapshot\.materials\[0\]/);
  await tries(c => { c.screen[0].name = 'nope'; }, /snapshot\.screen\[0\]: .*no screen pass 'nope'/);
  assert.equal(made.length, 6);
  assert.ok(made.every(x => x.destroyed), 'each failed scene was destroyed');
  const post = structuredClone(s);
  post.post = { bloom: 0.5, sparkle: 1 };
  await assert.rejects(restoreScene(b.engine, post, { resolve }), /snapshot\.post\.sparkle: no such post setting/);
  assert.equal(b.engine.post.bloom, 0);
  const late = structuredClone(s);
  late.post = { bloom: 0.5 };
  late.screen[0].name = 'nope';
  await assert.rejects(restoreScene(b.engine, late, { resolve }), /no screen pass/);
  assert.equal(b.engine.post.bloom, 0, 'the settings are put back');
});

test('a variant is kept by name; a missing one leaves the authored material and is reported', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content(), options());
  const chosen = new Map<unknown, string>();
  const variants = {
    of: (o: { slot: number }) => chosen.get(o) ?? null,
    select: (o: { material: number | string }, name: string) => {
      if (name !== 'blue') return false;
      o.material = 'brass';
      chosen.set(o, name);
      return true;
    },
  };
  const a = scene.add('tri'), c = scene.add('tri');
  variants.select(a, 'blue');
  chosen.set(c, 'retired');
  const s = saveScene(scene, { variants });
  assert.equal(s.nodes[0].variant, 'blue');
  assert.equal(s.nodes[0].materials, undefined);
  const r = await restoreScene(b.engine, s, { resolve, variants });
  const [first, second] = [...r.instances.values()];
  assert.equal(first.material, 'brass');
  assert.equal(second.material, 'stone');
  assert.deepEqual(r.missing, [{ id: s.nodes[1].id, variant: 'retired' }]);
});

test('a light keeps its layer and channels, read from the last vec4 of its record', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content(), options());
  const light = scene.addLight({ name: 'two', kind: 'point', position: [0, 1, 0], range: 4, layer: 2, channels: 5 });
  const saved = saveScene(scene).lights.find(l => l.name === 'two')!;
  assert.deepEqual([saved.layer, saved.channels], [2, 5]);
  const list = light._list;
  assert.equal(list.u32.length / list.capacity, LIGHT_FLOATS, 'saveScene derives the stride so');
  assert.equal(L_INFO, LIGHT_FLOATS - 4, 'and the offset of info so');
  const r = await restoreScene(b.engine, saveScene(scene), { resolve });
  assert.deepEqual(saveScene(r.scene).lights.find(l => l.name === 'two'), saved);
});

test('tags of two copies of a room stay apart, and removing one removes only its results', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content(), options());
  for (const name of ['left', 'right']) {
    const room = scene.createGroup({ name });
    const o = scene.add('box');
    room.add(o);
    o.tags.add('door');
  }
  const r = await restoreScene(b.engine, saveScene(scene), { resolve });
  const doors = () => r.scene.findByTag({ any: ['door'] });
  assert.equal(doors().length, 2);
  assert.notEqual(doors()[0], doors()[1]);
  r.scene.findByName('left')!.remove();
  assert.equal(doors().length, 1);
});

test('ids stay with their objects from save to save, and new objects after a restore take new ones', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content(), options());
  const x = scene.add('tri'), y = scene.add('tri', { position: [1, 0, 0] });
  const ids = saveScene(scene).nodes.map(n => n.id);
  x.remove();
  frame(b.engine, scene);
  scene.add('tri');
  const after = saveScene(scene).nodes;
  assert.equal(after.find(n => n.position[0] === 1)!.id, ids[1], 'y keeps its id');
  assert.ok(!after.some(n => n.id === ids[0]), 'the removed id is not given again');
  assert.equal(y.alive, true);
  const r = await restoreScene(b.engine, saveScene(scene), { resolve });
  r.scene.add('tri');
  const all = saveScene(r.scene).nodes.map(n => n.id);
  assert.equal(new Set(all).size, 3);
});

test('what a snapshot leaves out is reported; what it cannot name is refused', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene(content(), options());
  const o = scene.add('box');
  o.on('click', () => {});
  const omitted: SnapshotOmission[] = [];
  const s = saveScene(scene, { onOmitted: x => omitted.push(x) });
  assert.deepEqual(omitted, [{ what: 'listeners', count: 1, ids: [s.nodes[0].id] }]);

  const camera = b.engine.createCamera();
  const g = scene.createGroup({ id: 'rig' });
  g.add(camera, { id: 'eye' });
  assert.throws(() => saveScene(scene), /group 'eye' holds a camera that options\.cameras does not name/);
  g.data = { run: () => 1 };
  assert.throws(() => saveScene(scene, { cameras: { main: camera } }), /snapshot\.nodes\[0\]\.data\.run: expected JSON data, got a function/);
  g.data = new Date(0);
  assert.throws(() => saveScene(scene, { cameras: { main: camera } }), /snapshot\.nodes\[0\]\.data: a class instance is not data/);
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  g.data = loop;
  assert.throws(() => saveScene(scene, { cameras: { main: camera } }), /deeper than 32 levels, or a cycle/);
  g.data = { n: Number.NaN };
  assert.throws(() => saveScene(scene, { cameras: { main: camera } }), /data\.n: expected a finite number/);

  const editable = await b.engine.createScene(content(), { ...options(), editable: true });
  assert.throws(() => saveScene(editable), /cannot hold an editable scene/);
  scene.destroy();
  assert.throws(() => saveScene(scene), /destroyed/);
  lookAt(camera, 0, 0, 1, 0, 0, 0);
});

test('instance field values come back', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  // Fields and per-axis scale exclude each other, so this scene has no stretched mesh.
  const plain = () => ({ ...content(), meshes: content().meshes.filter(m => m.name !== 'stretchy'), statics: [] });
  const fields = { instanceFields: { amount: 'f32', dir: 'vec3f' } } as const;
  const scene = await b.engine.createScene(plain(), { ...options(), ...fields });
  scene.add('tri', { params: { amount: 0.1, dir: [0, 1, 0] } });
  const s = saveScene(scene);
  const source = () => ({ content: plain(), options: { ...options(), ...fields } });
  const r = await restoreScene(b.engine, s, { resolve: source });
  const [o] = [...r.instances.values()];
  assert.equal(o.params.amount, Math.fround(0.1));
  assert.deepEqual(o.params.dir, [0, 1, 0]);
  const wrong = structuredClone(s) as unknown as { nodes: { params: Record<string, number> }[] };
  wrong.nodes[0].params = { nope: 1 };
  await assert.rejects(restoreScene(b.engine, wrong as never, { resolve: source }), /snapshot\.nodes\[0\]: .*nope/);
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: local lights preserve a changed radius, an explicit zero and an older snapshot without a radius`, async t => {
    const a = await rig(backend);
    t.after(a.close);
    const resolve = () => ({
      content: { ...content(), lights: [
        { name: 'lamp', kind: 'point' as const, position: [1, 1, 1], range: 3, radius: 0.125 },
        { name: 'cone', kind: 'spot' as const, position: [0, 1, 2], direction: [0, -1, 0], range: 5, radius: 1, innerAngle: 0.2, outerAngle: 0.5 },
      ] },
      options: options(),
    });
    const scene = await a.engine.createScene(resolve().content, options());
    scene.lights.lamp.set({ radius: 0.75 });
    scene.lights.cone.set({ radius: 0 });
    const saved = saveScene(scene);
    const restored = await restoreScene(a.engine, snapshotToJson(saved), { resolve });
    const radius = (s: Scene, name: string) => s.internal.lights.descs[s.lights[name].index]?.radius;
    assert.equal(radius(restored.scene, 'lamp'), 0.75);
    assert.equal(radius(restored.scene, 'cone'), 0);
    const old = { ...saved, lights: saved.lights.map(({ radius: _unused, ...fields }) => fields) };
    const fromOld = await restoreScene(a.engine, old, { resolve });
    assert.equal(radius(fromOld.scene, 'lamp'), 0.125);
    assert.equal(radius(fromOld.scene, 'cone'), 1);
  });
}
