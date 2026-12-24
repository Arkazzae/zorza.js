// Scene edits (RFC 22) through the engine on WebGL 2's call-recording context (test/gpu/fake-gl.ts): a scene created
// with SceneOptions.editable opens edits on the engine's queue and reaches the backend's prepareEdit; one without it
// refuses; destroying the scene fails its queued edits. A field the backend does not apply yet is refused by name;
// the appliers come with their own tests (edit-*.test.ts on WebGPU, gl-edits.test.ts on WebGL 2). On both backends,
// an error a listener throws when an edit publishes without a frame reaches EngineOptions.onError.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { SceneCore } from '../../src/render/backend.ts';
import { countDynamicReferences } from '../../src/scene/edit-references.ts';
import { sceneEditors } from '../../src/scene/scene-editors.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});

function content(): SceneContent {
  return {
    meshes: [panel],
    textures: [{ name: 'texels', usage: 'color', colorSpace: 'srgb', image: { width: 2, height: 2, data: new Uint8Array(16).fill(200) } }],
    materials: [{ name: 'unlit', unlit: true, colorTexture: 0 }],
    statics: [{ mesh: 0, position: [0, 0, 0] }],
  };
}

async function start() {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  return createEngine(canvas.canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
}

test('an editable scene opens edits that reach the backend; a scene built without editable refuses them', async () => {
  const engine = await start();
  const plain = await engine.createScene(content());
  assert.throws(() => plain.edit(), /edit: the scene was created without SceneOptions\.editable/);
  const scene = await engine.createScene(content(), { editable: true });
  const camera = engine.createCamera();
  let t = 0;
  const frames = async (until: () => boolean): Promise<void> => {
    for (let k = 0; k < 20 && !until(); k++) { await new Promise((r) => setImmediate(r)); engine.frame(scene, camera, t += 16); }
  };
  // An edit publishes between frames: a static, drawn as a dynamic instance on WebGL 2.
  const edit = scene.edit();
  edit.addStatics([{ mesh: 0, position: [2, 0, 0] }]);
  const done = edit.commit();
  await frames(() => edit.state === 'published');
  await done;
  assert.equal((scene.internal as unknown as SceneCore).dynamic.staticSlot.reduce((n, v) => n + v, 0), 2);
  engine.destroy();
});

test('destroying a scene fails its queued edits; a destroyed scene opens none', async () => {
  const engine = await start();
  const scene = await engine.createScene(content(), { editable: true });
  // Two edits committed in one turn: neither has reached the backend when the scene goes, so both fail for that
  // reason, not with the backend's refusal.
  const first = scene.edit();
  first.addStatics([{ mesh: 0, position: [1, 0, 0] }]);
  const firstDone = first.commit();
  const second = scene.edit();
  second.addStatics([{ mesh: 0, position: [2, 0, 0] }]);
  const secondDone = second.commit();
  scene.destroy();
  await assert.rejects(firstDone, /destroyed/);
  await assert.rejects(secondDone, /destroyed/);
  assert.throws(() => scene.edit(), /edit: the scene was destroyed/);
  engine.destroy();
});

test('the game\'s references leave out the statics WebGL 2 spawned into the dynamic set', async () => {
  const engine = await start();
  const scene = await engine.createScene(content(), { editable: true });
  const dynamic = (scene.internal as unknown as SceneCore).dynamic;
  // The one static took a slot of its own, marked as the renderer's.
  assert.equal(dynamic.staticSlot.reduce((n, v) => n + v, 0), 1);
  const count = (): [number, number] => {
    const meshes = new Uint32Array(1), materials = new Uint32Array(1);
    countDynamicReferences(dynamic, dynamic.staticSlot, meshes, materials);
    return [meshes[0], materials[0]];
  };
  assert.deepEqual(count(), [0, 0]);
  const handle = scene.add(0);
  assert.deepEqual(count(), [1, 1]);
  handle.remove();
  engine.frame(scene, engine.createCamera(), 0);
  assert.deepEqual(count(), [0, 0]);
  // A game's instance in the slot a despawned instance left is the game's.
  scene.add(0);
  assert.deepEqual(count(), [1, 1]);
  engine.destroy();
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a listener's error at a publication without a frame goes to EngineOptions.onError; the commit resolves`, async (t) => {
    const errors: string[] = [];
    const onError = (message: string): void => { errors.push(message); };
    let engine: Awaited<ReturnType<typeof createEngine>>;
    if (backend === 'webgpu') {
      const fake = installFakeWebGpu();
      t.after(() => fake.restore());
      engine = await createEngine(fake.canvas, { tier: 'high', onError });
    } else {
      engine = await createEngine(new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas, { backend: 'webgl2', onError });
    }
    t.after(() => engine.destroy());
    const scene = await engine.createScene(content(), { editable: true });
    sceneEditors.get(scene)!.onPublished(() => { throw new Error('a listener failed'); });
    const edit = scene.edit();
    edit.addStatics([{ mesh: 0, position: [2, 0, 0] }]);
    assert.equal((await edit.commit()).revision, 1);
    assert.deepEqual(errors, ['a listener failed']);
  });
}

test('a bad description throws at the call that stages it, with createScene\'s message, and the edit stays as it was', async () => {
  const engine = await start();
  const scene = await engine.createScene(content(), { editable: true });
  const edit = scene.edit();
  const short = { ...panel, vertices: panel.vertices.subarray(4) };
  const cases: [string, () => unknown, RegExp][] = [
    ['mesh', () => edit.addMeshes([short]), /mesh 1 \(panel\): \d+ vertex bytes, expected 4 × \d+/],
    ['texture', () => edit.addTextures([{ name: 'n', usage: 'normal', colorSpace: 'srgb', image: { width: 1, height: 1, data: new Uint8Array(4) } }]), /texture n: normal must be linear/],
    ['material', () => edit.addMaterials([{ name: 'odd', alphaMode: 'dither' as 'opaque' }]), /material 1 \(odd\): bad alphaMode dither/],
    ['hooked material', () => edit.addMaterials([{ name: 'hooked', hook: 'sway' } as never]), /material 1 \(hooked\): hook 'sway' is not one of the scene's hooks \(SceneOptions\.hooks\)/],
    ['static', () => edit.addStatics([{ mesh: 0, scale: 0 }]), /static 1: scale must be a finite number other than 0/],
    ['static position', () => edit.addStatics([{ mesh: 0, position: [0, Number.NaN, 0] }]), /static 1: position has a non-finite number/],
  ];
  for (const [what, stage, message] of cases) assert.throws(stage, message, what);
  // Each refusal left the edit as it was: the next indices are the ones it would have taken first.
  assert.equal(edit.addMeshes([panel]), 1);
  assert.equal(edit.addMaterials([{ name: 'fine' }]), 1);
  edit.abort();
  // createScene says the same of the same mesh.
  await assert.rejects(engine.createScene({ ...content(), meshes: [panel, short] }), /mesh 1 \(panel\): \d+ vertex bytes, expected 4 × \d+/);
  engine.destroy();
});
