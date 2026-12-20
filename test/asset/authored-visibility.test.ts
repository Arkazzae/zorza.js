import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAuthoredModel } from '../../src/asset/authored-visibility.ts';
import { openPack, type PackContent } from '../../src/asset/pack-reader.ts';
import { createEngine, type Engine, type Scene } from '../../src/engine.ts';
import { buildPack } from '../../src/pack/build.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { authoredFixture } from '../pack/authored-fixture.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

async function createScene(engine: Engine, { meshes, materials, textures }: PackContent, maxLights = 2) {
  for (const mesh of meshes) mesh.pick = true;
  return engine.createScene({ meshes, materials, textures }, { maxLights });
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: authored visibility controls the first draw, picking and subsequent draws`, async () => {
    const bytes = authoredFixture().glb();
    const result = buildPack([
      { file: 'store.glb', bytes, scene: 0, authored: true },
      { file: 'door.glb', bytes, authored: true },
    ]);
    const pack = await openPack(result.bytes);
    const content = await pack.content(['door']);
    const nodes = content.models.get('door')!.authored!.nodes;
    // The second model owns meshes 1 and 2 globally. Loading just that model must remap both node references.
    assert.deepEqual(nodes.flatMap(n => n.meshes ?? []), [0, 1]);
    assert.deepEqual(pack.toc.models[1].authored!.nodes.flatMap(n => n.meshes ?? []), [1, 2]);
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ width: 128, height: 96 }) : undefined;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 128, 96).canvas;
    const engine = await createEngine(canvas, { backend });
    try {
      const scene = await createScene(engine, content);
      const camera = engine.createCamera({ position: [5, 0.5, 8], target: [5, 0.5, 0] });
      const model = addAuthoredModel(scene, content, 'door');
      const [left] = model.instances(0), [right] = model.instances(1);
      const hit = createMeshHit();
      const pick = (x: number) => scene.pick([x + 0.25, 0.25, 3, 0, 0, -1], hit) ? hit.object : null;
      assert.equal(model.instances(2).length, 0);
      assert.equal(model.isVisible(1), false);
      assert.equal(right.visible, false);
      assert.equal(pick(6), null);
      engine.frame(scene, camera, 0);
      assert.equal(engine.stats.dynamicVisible, 1);
      assert.equal(pick(3), left, 'baked parent translation applied once');
      assert.equal(pick(6), null);
      model.setVisible(2, true);
      engine.frame(scene, camera, 16);
      assert.equal(engine.stats.dynamicVisible, 2);
      assert.equal(pick(6), right);
      assert.equal(pick(3), left);
      model.setVisible(3, false);
      model.setVisible(1, false);
      model.setVisible(2, false);
      model.setVisible(2, true);
      assert.equal(model.isVisible(2), false);
      assert.equal(pick(3), null);
      model.setVisible(3, true);
      engine.frame(scene, camera, 32);
      assert.equal(engine.stats.dynamicVisible, 1);
      assert.equal(pick(3), left);
      assert.equal(pick(6), null, 'local change under a hidden ancestor survived');
      model.setVisible(1, true);
      assert.equal(pick(6), right);
      const second = addAuthoredModel(scene, content, 'door');
      assert.equal(second.isVisible(1), false, 'a placement never mutates the source flags');
      assert.throws(() => second.isVisible(6), /source node 6/);
      assert.throws(() => second.setVisible(1, 1 as never), /boolean/);
      second.remove();
      const light = model.light(5)!;
      model.remove();
      model.remove();
      assert.ok(!left.alive && !right.alive && !light.alive);
      assert.equal(pick(6), null);
      engine.frame(scene, camera, 48);
      assert.equal(engine.stats.dynamicInstances, 0);
    } finally {
      engine.destroy();
      gpu?.restore();
    }
  });
}

test('a hidden parent controls both a mesh and a light, and a failed placement rolls back', async () => {
  const g = authoredFixture();
  g.json.nodes[2].children.push(5);
  g.json.scenes[1].nodes = [3, 4, 8];
  delete g.json.extensions.KHR_lights_punctual.lights[0].range;
  const bytes = g.glb();
  const pack = await openPack(buildPack([
    { file: 'door.glb', bytes, authored: true },
    { file: 'old.glb', bytes },
  ]).bytes);
  const content = await pack.content();
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2' });
  try {
    const scene = await createScene(engine, content, 1);
    assert.throws(() => addAuthoredModel(scene, content, 'old'), /authored: true/);
    assert.throws(() => addAuthoredModel(scene, content, 'missing'), /missing/);
    for (const defaultRange of [NaN, 0, -1, 1e-100, 1e100, Infinity]) {
      assert.throws(() => addAuthoredModel(scene, content, 'door', { defaultRange }), /defaultRange/);
    }
    assert.equal(scene.instancesAlive, 0);
    const model = addAuthoredModel(scene, content, 'door', { defaultRange: 25 });
    const light = model.light(5)!;
    assert.equal(light.range, 25);
    assert.equal(light.position.x, 3, 'light inherits its world transform');
    assert.equal(light.visible, false);
    model.setVisible(2, true);
    assert.equal(light.visible, true);
    assert.equal(model.instances(1)[0].visible, true);
    assert.throws(() => addAuthoredModel(scene, content, 'door'), /light slots/);
    engine.frame(scene, engine.createCamera(), 0);
    assert.equal(engine.stats.dynamicInstances, 2);
    assert.equal(light.alive, true);
    model.remove();
    assert.equal(light.alive, false);
    addAuthoredModel(scene, content, 'door').remove();
  } finally { engine.destroy(); }
});

test('a later mesh or light failing frees every earlier addition, including the first light', async () => {
  const g = authoredFixture();
  g.json.nodes[1].extensions = { KHR_lights_punctual: { light: 0 } };
  const pack = await openPack(buildPack([{ file: 'door.glb', bytes: g.glb(), authored: true }]).bytes);
  const content = await pack.content();
  const { meshes, materials, textures } = content;
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2' });
  try {
    const small = await engine.createScene({ meshes, materials, textures }, { maxInstances: 1, dynamicCapacity: 1 });
    assert.throws(() => addAuthoredModel(small, content, 'door'), /maxInstances/);
    assert.equal(small.instancesAlive, 0);
    const scene = await createScene(engine, content, 1);
    assert.throws(() => addAuthoredModel(scene, content, 'door'), /light slots/);
    assert.equal(scene.instancesAlive, 0);
    const replacement = scene.addLight({ kind: 'point', position: [1, 2, 3], range: 1 });
    assert.equal(replacement.index, 0);
  } finally { engine.destroy(); }
});

test('manually removed handles cannot affect replacements in the same slots', async () => {
  const bytes = authoredFixture().glb();
  const content = await (await openPack(buildPack([{ file: 'door.glb', bytes, authored: true }]).bytes)).content();
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2' });
  try {
    const { meshes, materials, textures } = content;
    const scene = await engine.createScene({ meshes, materials, textures }, { maxInstances: 2, dynamicCapacity: 2, maxLights: 1 });
    const model = addAuthoredModel(scene, content, 'door');
    const [left] = model.instances(0), oldSlot = left.slot;
    const light = model.light(5)!;
    left.remove();
    light.remove();
    engine.frame(scene, engine.createCamera(), 0);
    const next = scene.add(0);
    const lamp = scene.addLight({ kind: 'point', position: [1, 2, 3], range: 1 });
    assert.equal(next.slot, oldSlot);
    assert.equal(lamp.index, light.index);
    model.setVisible(3, false);
    model.setVisible(5, false);
    assert.deepEqual(model.instances(0), []);
    assert.equal(model.light(5), undefined);
    model.remove();
    assert.throws(() => model.setVisible(1, true), /removed/);
    assert.throws(() => model.instances(0), /removed/);
    assert.ok(next.alive && next.visible && lamp.alive && lamp.visible);
  } finally { engine.destroy(); }
});

test('without the visibility extension each source mesh starts visible', async () => {
  const g = authoredFixture();
  delete g.json.nodes[2].extensions;
  g.json.extensionsUsed = ['KHR_lights_punctual'];
  const pack = await openPack(buildPack([{ file: 'door.glb', bytes: g.glb(), authored: true }]).bytes);
  const content = await pack.content();
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2' });
  try {
    const scene = await createScene(engine, content);
    const model = addAuthoredModel(scene, content, 'door');
    assert.ok(model.instances(0)[0].visible && model.instances(1)[0].visible);
    model.setVisible(2, false);
    assert.ok(!model.instances(1)[0].visible && model.instances(0)[0].visible);
  } finally { engine.destroy(); }
});

test('all chunks of a shared node follow its visibility in packed order', async () => {
  const g = authoredFixture();
  // The second triangle has a custom attribute and sits directly above the first. Each node needs both draws.
  const primitives = g.json.meshes[0].primitives;
  const POSITION = g.accessor([0, 1, 0, 1, 1, 0, 0, 2, 0], 'VEC3', { minMax: true });
  const _bend = g.accessor([0, 0, 1], 'SCALAR');
  primitives.push({ ...primitives[0], attributes: { ...primitives[0].attributes, POSITION, _bend } });
  const result = buildPack([{ file: 'door.glb', bytes: g.glb(), authored: true, attributes: ['bend'] }]);
  const content = await (await openPack(result.bytes)).content();
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2' });
  try {
    const scene = await createScene(engine, content);
    const model = addAuthoredModel(scene, content, 'door');
    const right = model.instances(1);
    assert.equal(right.length, 2);
    const hit = createMeshHit();
    const pick = (y: number) => scene.pick([6.25, y, 3, 0, 0, -1], hit) ? hit.object : null;
    assert.equal(pick(0.25), null);
    assert.equal(pick(1.25), null);
    model.setVisible(2, true);
    assert.equal(pick(0.25), right[0]);
    assert.equal(pick(1.25), right[1]);
    right[0].remove();
    assert.equal(model.instances(1).length, 1);
    assert.equal(model.instances(1)[0], right[1]);
    model.setVisible(2, false);
    assert.equal(pick(1.25), null);
    assert.ok(model.instances(0).every(part => part.visible));
  } finally { engine.destroy(); }
});

test('empty nodes share one frozen list across a deep branch and a wide sibling group', () => {
  const local = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const depth = 8192;
  const nodes = Array.from({ length: 2 * depth }, (_, source) => ({
    source, parent: source < depth ? source - 1 : 0, local, name: '', visible: true,
  }));
  const authored = { source: 0, name: 'empty', nodes, cameras: [], lights: [] };
  const content: PackContent = {
    meshes: [], materials: [], textures: [], warnings: [], textureSources: [],
    models: new Map([['empty', { authored, meshes: [], materials: [], clips: [], skeleton: -1 }]]),
  };
  const model = addAuthoredModel({} as Scene, content, 'empty');
  const lists = new Set(nodes.map(n => model.instances(n.source)));
  assert.equal(lists.size, 1);
  assert.ok(Object.isFrozen(model.instances(0)));
  model.setVisible(1, false);
  assert.equal(model.isVisible(depth - 1), false);
  assert.equal(model.isVisible(depth), true);
  model.setVisible(0, false);
  model.setVisible(1, true);
  assert.equal(model.isVisible(depth - 1), false);
  model.setVisible(depth, false);
  model.setVisible(0, true);
  for (const n of nodes) assert.equal(model.isVisible(n.source), n.source !== depth);
  model.remove();
});
