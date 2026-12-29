// `camera.mask`: what engine.frame and engine.start draw without a view list. A surface it leaves out keeps its shadow.
// Both fake backends; a frame is compared with itself before the mask changes, so that the default path is the measure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { exportGltf } from '../../src/exchange/gltf-export.ts';
import { createDecals } from '../../src/decals/index.ts';
import { DecalPool } from '../../src/decals/pool.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createCamera, lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import { createMeshHit } from '../../src/scene/instance-transform.ts';
import { createPrefab } from '../../src/scene/prefabs.ts';
import { restoreScene, saveScene, snapshotToJson } from '../../src/snapshot/index.ts';
import { createWaters } from '../../src/water/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { objectScene } from '../scene/instance-scene.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string) => buildMesh({ name, positions: [-1, 0, -1, -1, 0, 1, 1, 0, 1, 1, 0, -1], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 0, 1, 1, 1, 1, 0] });
const content = (): SceneContent => ({
  meshes: [quad('floor'), quad('crate')],
  materials: [{ name: 'm' }],
  statics: [{ mesh: 0, scale: 6 }, { mesh: 1, position: [-1, 1, 0], visibility: 2 }],
  lights: [{ kind: 'directional', direction: [-0.3, -1, -0.4], intensity: 2, castShadows: true }],
});

interface Rig {
  engine: Engine;
  scene: Scene;
  camera: Camera;
  /** Two frames, so that the counts are a settled scene's; the draw calls the second made on the API. */
  frame(): number;
  close(): void;
}

let now = 0;

async function webgpu(options?: SceneOptions): Promise<Rig> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  let draws = 0;
  const device = fake.device()! as unknown as { createCommandEncoder: () => Record<string, (...a: unknown[]) => unknown> };
  const make = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = () => {
    const encoder = make(), begin = encoder.beginRenderPass;
    encoder.beginRenderPass = (desc: unknown) => {
      const pass = begin(desc) as Record<string, (...a: unknown[]) => unknown>;
      for (const name of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']) {
        const draw = pass[name];
        pass[name] = (...a: unknown[]) => { draws++; return draw(...a); };
      }
      return pass;
    };
    return encoder;
  };
  const scene = await engine.createScene(content(), { keepMergedSources: true, ...options });
  const camera = engine.createCamera();
  lookAt(camera, 0, 6, 8, 0, 0, 0);
  return {
    engine, scene, camera,
    frame() { engine.frame(scene, camera, now += 16); draws = 0; engine.frame(scene, camera, now += 16); return draws; },
    close() { engine.destroy(); fake.restore(); },
  };
}

async function webgl2(options?: SceneOptions): Promise<Rig> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: () => {} });
  const scene = await engine.createScene(content(), { keepMergedSources: true, ...options });
  const camera = engine.createCamera();
  lookAt(camera, 0, 6, 8, 0, 0, 0);
  return {
    engine, scene, camera,
    frame() {
      engine.frame(scene, camera, now += 16);
      fake.calls.length = 0;
      engine.frame(scene, camera, now += 16);
      return fake.calls.filter((c) => c[0].startsWith('draw')).length;
    },
    close() { engine.destroy(); },
  };
}

for (const [backend, rig] of [['webgpu', webgpu], ['webgl2', webgl2]] as const) {
  test(`${backend}: camera.mask hides statics and instances from engine.frame and keeps their shadows`, async () => {
    const r = await rig();
    try {
      const { camera, engine, scene } = r;
      assert.equal(camera.mask, -1, 'every bit by default');
      r.frame();
      const all = engine.stats.triangles;
      assert.equal(all, 4, 'a plain camera draws the floor and the crate');
      const crate = scene.add('crate', { position: [1, 1, 0] });
      crate.visibility = 2;
      r.frame();
      assert.equal(engine.stats.triangles, all + 2);
      camera.mask = 1;
      r.frame();
      assert.equal(engine.stats.triangles, 2, 'the floor alone: the static crate and the instance are left out');
      // A shadow view is redrawn when a caster changes.
      crate.position.set(1.5, 1, 0);
      engine.frame(scene, camera, now += 16);
      const moved = engine.stats.shadowDraws;
      assert.ok(moved > 0, 'the hidden instance moved in its shadow');
      crate.castShadows = false;
      r.frame();
      crate.position.set(1, 1, 0);
      engine.frame(scene, camera, now += 16);
      assert.ok(engine.stats.shadowDraws < moved, 'the draws counted above were the hidden instance\'s');
      camera.mask = 2;
      r.frame();
      assert.equal(engine.stats.triangles, 4, 'the two crates: the floor has bit 1 alone');
      camera.mask = 3;
      r.frame();
      assert.equal(engine.stats.triangles, 6);
    } finally {
      r.close();
    }
  });

  test(`${backend}: camera.mask decides particles, lines and water`, async () => {
    const r = await rig({ particles: [{ name: 'fire', capacity: 8, maxEmitters: 2, life: 1, size: 0.2 }], lines: true });
    try {
      const { camera, engine, scene } = r;
      camera.mask = 1;
      const without = r.frame();
      camera.mask = -1;
      const bare = r.frame();
      scene.createLines({ kind: 'segments', positions: [0, 0, 0, 0, 1, 0] }, { mask: 2 });
      const lined = r.frame();
      assert.ok(lined > bare, 'the set is drawn');
      camera.mask = 1;
      assert.equal(r.frame(), without, 'the camera leaves the set out');
      camera.mask = -1;
      const emitter = scene.addEmitter('fire', { position: [0, 1, 0], visibility: 2 });
      emitter.burst(5);
      r.frame();
      assert.equal(engine.stats.particles.drawn, 5);
      camera.mask = 1;
      r.frame();
      assert.equal(engine.stats.particles.drawn, 0, 'the camera leaves the emitter out');
      camera.mask = 2;
      r.frame();
      assert.equal(engine.stats.particles.drawn, 5);
      emitter.remove();
      const before = r.frame();
      await createWaters(scene, [{ bounds: [-2, -2, 2, 2], height: 0.5, visibility: 2 }]);
      const wet = r.frame();
      assert.ok(wet > before, 'the water is drawn');
      camera.mask = 1;
      assert.ok(r.frame() < wet, 'the camera leaves the water out');
    } finally {
      r.close();
    }
  });

  test(`${backend}: camera.mask decides the decals a plain frame lights`, async (t) => {
    let admitted = -1;
    const prepare = DecalPool.prototype.prepare;
    t.mock.method(DecalPool.prototype, 'prepare', function (this: DecalPool, ...args: Parameters<DecalPool['prepare']>) {
      prepare.apply(this, args);
      admitted = this.data[2];
    });
    const r = await rig();
    try {
      const decals = await createDecals(r.scene, { materials: [{ name: 'soot', color: [0, 0, 0, 1] }], textureSize: 4 });
      decals.add({ material: 'soot', position: [0, 0, 0], normal: [0, 1, 0], size: [1, 1, 1], visibility: 2 });
      r.frame();
      assert.equal(admitted, 1);
      r.camera.mask = 1;
      r.frame();
      assert.equal(admitted, 0);
    } finally {
      r.close();
    }
  });
}

test('createCamera takes a mask; a mask that is not a 32-bit integer is refused when the camera is made and when it is drawn', async () => {
  assert.equal(createCamera({ mask: 5 }).mask, 5);
  assert.throws(() => createCamera({ mask: 1.5 }), (e: unknown) => e instanceof EngineError && /camera\.mask/.test(e.message));
  const r = await webgpu();
  try {
    r.camera.mask = 2 ** 32;
    assert.throws(() => r.engine.frame(r.scene, r.camera, now += 16), EngineError);
    r.camera.mask = 0xffffffff;
    r.frame();
    assert.equal(r.engine.stats.triangles, 4, 'every bit written unsigned is every bit');
  } finally {
    r.close();
  }
});

test('the object events of a plain frame see only what the camera draws; scene.pick keeps its own mask', async (t) => {
  const s = await objectScene();
  t.after(s.close);
  const box = s.scene.add('box');
  let downs = 0;
  box.on('pointerdown', () => { downs++; });
  await s.listening();
  s.frame();
  s.press('pointerdown');
  assert.equal(downs, 1);
  box.visibility = 2;
  s.camera.mask = 1;
  s.frame();
  s.press('pointerdown');
  assert.equal(downs, 1, 'the camera does not draw it');
  assert.equal(s.scene.pick(Float32Array.of(0, 0, 10, 0, 0, -1), createMeshHit()), true);
  s.camera.mask = 2;
  s.frame();
  s.press('pointerdown');
  assert.equal(downs, 2);
});

test('a camera keeps its mask through a snapshot and a prefab; a camera at the default writes none', async () => {
  const r = await webgpu({ groups: true });
  try {
    const { engine, scene, camera } = r;
    const room = scene.createGroup({ name: 'room' });
    room.add(camera, { name: 'eye' });
    const plain = snapshotToJson(saveScene(scene, { cameras: { main: camera } }));
    assert.ok(!plain.includes('"mask"'), 'a snapshot of the default is the one 0.8 wrote');
    camera.mask = 5;
    const text = snapshotToJson(saveScene(scene, { cameras: { main: camera } }));
    const copy = createPrefab(room).spawn().find('eye')!.object as Camera;
    assert.equal(copy.mask, 5);
    const restored = await restoreScene(engine, text, { resolve: () => ({ content: content() }) });
    assert.equal(restored.cameras.main.mask, 5);
    const used = engine.createCamera({ mask: 3 });
    await restoreScene(engine, plain, { resolve: () => ({ content: content() }), cameras: { main: used } });
    assert.equal(used.mask, -1, 'a camera given to restore takes what was saved');
  } finally {
    r.close();
  }
});

test('glTF export lists a mask it cannot write', () => {
  const camera = { name: 'eye', projection: 'perspective' as const, fovY: 1, near: 0.1 };
  const losses = (mask?: number) => exportGltf({ cameras: [{ ...camera, mask }], nodes: [{ id: 'eye', name: 'eye', camera: 0 }] }).losses.map((l) => l.element);
  assert.deepEqual(losses(0xffffffff), []);
  assert.deepEqual(losses(-1), []);
  assert.deepEqual(losses(2), ["camera 'eye'.mask"]);
});
