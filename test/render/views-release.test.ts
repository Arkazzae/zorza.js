// What view lists, edits and the outline leave behind them or count: the canvas's opaque picture and the culling's views
// after a release, the outline's notice and the instance count.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { Occlusion } from '../../src/render/occlusion.ts';
import type { SceneEdit } from '../../src/scene/edits.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';
import { until } from '../support/until.ts';

beforeEach(holdEditTimer);

const quad = (name: string, material = 0) => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material,
});
const content = (): SceneContent => ({ meshes: [quad('wall'), quad('box')], materials: [{ name: 'grey' }], statics: [{ mesh: 0 }] });
const settle = async (): Promise<void> => { for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r)); };

test('webgl2: a view list leaves the canvas\'s opaque picture to go with its scene', async (t) => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 128, 128).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  t.after(() => engine.destroy());
  const camera = engine.createCamera(), other = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  lookAt(other, 3, 0, 5, 0, 0, 0);
  const plain = await engine.createScene(content());
  let time = 0;
  const frames = async (draw: () => void): Promise<void> => { for (let i = 0; i < 2; i++) { draw(); await settle(); } };
  await frames(() => engine.frame(plain, camera, time += 16));
  const textures = (): number => [...fake.live].filter((o) => o.kind === 'Texture').length;
  const before = textures();
  const hook = { name: 'mixed', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return mix(hdr, clearAt(c.uv).rgb, 0.5); }' };
  const scene = await engine.createScene(content(), { screen: [{ name: 'mixed', hook, inputs: { clear: 'beforeVolumes' } }] });
  await frames(() => engine.frame(scene, camera, time += 16));
  const views = await engine.prepareViews(scene, [{ camera: other }]);
  await frames(() => engine.frameViews(scene, views, time += 16));
  scene.destroy();
  await frames(() => engine.frame(plain, camera, time += 16));
  assert.equal(textures(), before);
  assert.deepEqual(fake.misuse, []);
});

test('webgl2: the outline\'s notice of a missing mask program is no GPU error', async (t) => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const said: string[] = [];
  const engine = await createEngine(new FakeCanvas(fake.gl, 128, 128).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60, onError: (m) => { said.push(String(m)); } });
  t.after(() => engine.destroy());
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content(), { editable: true });
  const outline = await createOutline(scene), set = outline.createSet({ width: 3 });
  let time = 0;
  const frame = async (): Promise<void> => { engine.frame(scene, camera, time += 16); await settle(); };
  await frame();
  // A material whose mask needs another program: alpha tested and double sided.
  const edit = scene.edit();
  const mesh = edit.addMeshes([quad('leaf', edit.addMaterials([{ name: 'leaf', alphaMode: 'mask', doubleSided: true }]))]);
  let done = false;
  const published = edit.commit().finally(() => { done = true; });
  await until(() => done, frame);
  await published;
  set.add(scene.add(mesh, { position: [0, 1, 0] }));
  await frame();
  await frame();
  assert.match(said.join(), /no mask program/);
  assert.equal(engine.stats.gpuErrors, 0);
});

test('webgpu: the culling keeps nothing of a released view list', async (t) => {
  const fake = installFakeWebGpu();
  type Culling = { createView(...args: unknown[]): unknown; made: unknown[] };
  const proto = Occlusion.prototype as unknown as Culling, createView = proto.createView;
  let culling: Culling | null = null;
  proto.createView = function (this: Culling, ...args) { culling = this; return createView.apply(this, args); };
  const engine = await createEngine(fake.canvas, { fixedDt: 1 / 60 });
  t.after(() => { engine.destroy(); proto.createView = createView; fake.restore(); });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content());
  await createOcclusionCulling(scene);
  let time = 0;
  const kept: number[] = [];
  for (let i = 0; i < 4; i++) {
    const views = await engine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 32 } }]);
    for (let f = 0; f < 3; f++) { engine.frameViews(scene, views, time += 16); await settle(); }
    kept.push(culling!.made.length);
    views.release();
  }
  assert.deepEqual(kept, kept.map(() => kept[0]));
  assert.deepEqual(fake.misuse, []);
});

// An edit's statics of glass (WebGPU) or of any kind (WebGL 2) take instance slots, which are not the game's.
for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: instancesAlive counts the game's instances through edits that add and release statics`, async (t) => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = fake === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const engine = await createEngine(fake?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
    t.after(() => { engine.destroy(); fake?.restore(); });
    const camera = engine.createCamera();
    const scene = await engine.createScene({
      meshes: [quad('wall'), quad('box'), quad('pane', 1)], materials: [{ name: 'grey' }, { name: 'glass', glass: { transmission: 0.9, thickness: 0.1 } }],
      statics: Array.from({ length: 6 }, (_, i) => ({ mesh: i < 3 ? 0 : 2, position: [i, 0, 0], group: 1 })),
    }, { editable: true, maxInstances: 100 });
    let time = 0;
    const frame = async (): Promise<void> => { engine.frame(scene, camera, time += 16); await settle(); };
    const publish = async (work: (e: SceneEdit) => void): Promise<void> => {
      const edit = scene.edit();
      work(edit);
      let done = false;
      const published = edit.commit().finally(() => { done = true; });
      await until(() => done, frame);
      await published;
    };
    for (let i = 0; i < 2; i++) scene.add(1, { position: [i, 1, 0] });
    await frame();
    const alive = [scene.instancesAlive];
    await publish((e) => e.addStatics(Array.from({ length: 5 }, (_, i) => ({ mesh: 2, position: [i, 2, 0], group: 2 }))));
    alive.push(scene.instancesAlive);
    await publish((e) => e.removeStatics(2));
    alive.push(scene.instancesAlive);
    await publish((e) => e.removeStatics(1));
    alive.push(scene.instancesAlive);
    assert.deepEqual(alive, [2, 2, 2, 2]);
  });
}
