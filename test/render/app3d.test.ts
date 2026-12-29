import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp3D, createMeshHit, EngineError, geometry, type App3D, type AppObject3D, type AppOptions3D } from '../../src/index.ts';
import { CAMERA_KEYS, CONTENT_KEYS, ENGINE_KEYS, GEOMETRY_KEYS, GPU_KEYS, MATERIAL_KEYS, SCENE_KEYS } from '../../src/app.ts';
import { screenToPlane } from '../../src/input/picking.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

function cube(): AppObject3D {
  return { geometry: { ...geometry.box(), pick: true }, material: { color: '#cb613f', unlit: true } };
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: first view and typed objects are ready before the first frame`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ width: 144, height: 96 }) : undefined;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 144, 96).canvas;
    try {
      const app = await createApp3D(canvas, {
        backend, camera: { position: [0, 3, 5], target: [0, 0, 0] },
        objects: { box: cube(), ball: { geometry: geometry.sphere(), material: { unlit: true } } },
      });
      try {
        const typed: App3D<'box' | 'ball'> = app;
        assert.equal(typed.engine.backend, backend);
        assert.equal(app.camera.aspect, 1.5);
        const p = screenToPlane(app.camera, { clientWidth: 144, clientHeight: 96 }, 72, 48, [0, 1, 0, 0]);
        assert.ok(p && Math.hypot(...p) < 1e-4);
        assert.deepEqual(Object.keys(app.objects), ['box', 'ball']);
        // @ts-expect-error only the object keys supplied to createApp3D are present
        assert.equal(app.objects.bal, undefined);
        app.objects.ball.position.x = 2;
        const hit = createMeshHit();
        assert.ok(app.scene.pick([0, 0, 2, 0, 0, -1], hit));
        assert.equal(hit.object, app.objects.box);
        app.engine.frame(app.scene, app.camera, 0);
        assert.equal(app.engine.stats.dynamicVisible, 2);
      } finally { app.destroy(); }
      assert.equal(app.objects.box.alive, false);
      assert.ok(app.engine.destroyed && app.scene.destroyed);
    } finally { gpu?.restore(); }
  });
}

test('createApp3D with no options has one controllable loop and no initial objects', async () => {
  const fake = installFakeWebGpu();
  try {
    const app = await createApp3D(fake.canvas);
    try {
      assert.deepEqual(Object.keys(app.objects), []);
      assert.equal(fake.pendingFrames(), 0);
      const steps: number[] = [];
      await app.start(dt => steps.push(dt));
      assert.equal(fake.stepFrame(0), 1);
      assert.equal(fake.stepFrame(16), 1);
      assert.deepEqual(steps, [0, 0.016]);
      app.stop();
      assert.equal(fake.pendingFrames(), 0);
      await app.start();
      assert.equal(fake.stepFrame(1000), 1);
      assert.equal(steps.length, 2);
      app.destroy();
      assert.equal(fake.pendingFrames(), 0);
    } finally { app.destroy(); }
    assert.equal(fake.live.size, 0);
    assert.equal(fake.contextConfigured(), false);
  } finally { fake.restore(); }
});

test('own object keys can shadow prototype names. Inherited objects do not enter the scene', async () => {
  const fake = installFakeWebGpu();
  try {
    const objects = { ['__proto__']: cube(), constructor: cube(), toString: cube() };
    Object.setPrototypeOf(objects, { get inherited() { throw new Error('inherited object read'); } });
    const app = await createApp3D(fake.canvas, { backend: 'webgpu', objects });
    try {
      assert.equal(Object.getPrototypeOf(app.objects), null);
      assert.deepEqual(Object.keys(app.objects), ['__proto__', 'constructor', 'toString']);
      assert.equal(app.objects.__proto__.alive, true);
      assert.equal(app.objects.constructor.alive, true);
      assert.equal(app.objects.toString.alive, true);
      assert.equal(new Set(Object.values(app.objects)).size, 3);
    } finally { app.destroy(); }
  } finally { fake.restore(); }
});

test('nested getters run once and changes while opening the device do not replace descriptions', async () => {
  const fake = installFakeWebGpu();
  try {
    const reads = new Set<string>();
    function read<T>(name: string, value: T): T {
      assert.equal(reads.has(name), false, name);
      reads.add(name);
      return value;
    }
    let name = 'box';
    const options: AppOptions3D<'box'> = {
      get backend() { return read('backend', 'webgpu' as const); },
      get engine() { return read('engine', { get fixedDt() { return read('fixedDt', 0.03); } }); },
      get scene() { return read('scene', { get maxLights() { return read('lights', 2); } }); },
      get camera() { return read('camera', { get near() { return read('near', 0.2); } }); },
      get objects() { return read('objects', { get box() { return read('box', {
        get geometry() { return read('geometry', geometry.box()); },
        get material() { return read('material', { get name() { return read('name', name); } }); },
      }); } }); },
    };
    const ready = createApp3D(fake.canvas, options);
    name = 'changed';
    const app = await ready;
    try {
      assert.equal(reads.size, 12);
      assert.equal(app.camera.near, 0.2);
      assert.ok(app.objects.box.alive);
    } finally { app.destroy(); }
  } finally { fake.restore(); }
});

test('ambiguous options fail before acquiring the canvas', async () => {
  const canvas = new FakeCanvas(null);
  const bad = [
    { backend: 'webgl2', engine: { backend: 'webgpu' } },
    { scene: { meshes: {} } },
    { objects: { box: { ...cube(), material: { name: 'other' } } } },
    { objects: { box: { ...cube(), geometry: { ...geometry.box(), material: 'other' } } } },
    { objects: { box: { ...cube(), geometry: { ...geometry.box(), name: 'other' } } } },
    { objects: { '': cube() } }, { objects: { 0: cube() } },
    { objects: null }, { objects: { box: { geometry: geometry.box() } } },
  ];
  for (const options of bad) await assert.rejects(createApp3D(canvas.canvas, options as unknown as AppOptions3D), /createApp3D/);
  assert.deepEqual(canvas.asked, []);
});

test('engine, scene and camera accept prototype getters without reading unrelated properties', async () => {
  const fake = installFakeWebGpu();
  try {
    const settings = Object.create({ get backend() { return 'webgpu'; } });
    Object.defineProperty(settings, 'other', { enumerable: true, get() { throw new Error('unrelated'); } });
    const app = await createApp3D(fake.canvas, {
      engine: settings, scene: Object.create({ get maxLights() { return 1; } }),
      camera: Object.create({ get near() { return 0.4; } }),
      objects: { box: { geometry: Object.create(geometry.box()), material: Object.create({ name: 'box', unlit: true }) } },
    });
    try {
      assert.equal(app.camera.near, 0.4);
      assert.ok(app.objects.box.alive);
      const lamp = { kind: 'point', position: [1, 2, 3], range: 8 } as const;
      app.scene.addLight(lamp);
      assert.throws(() => app.scene.addLight(lamp), /light slots/);
    } finally { app.destroy(); }
  } finally { fake.restore(); }
});

test('errors while preparing scene, adding objects or creating the camera release all acquired resources', async () => {
  for (const options of [
    { scene: { maxInstances: 0 } },
    { scene: { maxInstances: 1, dynamicCapacity: 1 }, objects: { a: cube(), b: cube() } },
    { camera: { projection: 'orthographic', height: 0 }, objects: { box: cube() } },
  ] as const) {
    const fake = installFakeWebGpu();
    try {
      await assert.rejects(createApp3D(fake.canvas, { backend: 'webgpu', ...options } as AppOptions3D), EngineError);
      assert.equal(fake.live.size, 0);
      assert.equal(fake.pendingFrames(), 0);
      assert.equal(fake.contextConfigured(), false);
      assert.deepEqual(fake.misuse, []);
    } finally { fake.restore(); }
  }
});

/** `target` with every read of a property noted in `seen`. */
const watched = <T extends object>(target: T, seen: Set<PropertyKey>): T =>
  new Proxy(target, { get: (t, k) => { seen.add(k); return Reflect.get(t, k) as unknown; } });

test('scene options and material fields that were dropped reach the scene and the material', async () => {
  const fake = installFakeWebGpu();
  try {
    const scene = new Set<PropertyKey>(), material = new Set<PropertyKey>();
    const app = await createApp3D(fake.canvas, {
      backend: 'webgpu', scene: watched({ groups: true }, scene), objects: { box: { ...cube(), material: watched({ unlit: true }, material) } },
    });
    try {
      app.scene.createGroup().add(app.objects.box);
      for (const key of ['cutoff', 'groups', 'hookShared', 'pickUv', 'reserveVolumes']) assert.ok(scene.has(key), `scene.${key} was not read`);
      assert.ok(material.has('reactive'), 'material.reactive was not read');
    } finally { app.destroy(); }
    // A cutoff createScene refuses is refused here too, so it arrived.
    await assert.rejects(createApp3D(fake.canvas, { backend: 'webgpu', scene: { cutoff: {} } }), /cutoff/);
  } finally { fake.restore(); }
});

// The lists are those src/app.ts copies by; the type check holds each equal to its type's keys.
test('every key of every options type is read, or refused by name', async () => {
  const fake = installFakeWebGpu();
  try {
    const seen = Object.fromEntries(['engine', 'gpu', 'scene', 'camera', 'geometry', 'material'].map(n => [n, new Set<PropertyKey>()]));
    const app = await createApp3D(fake.canvas, {
      engine: watched({ backend: 'webgpu' as const, gpu: watched({}, seen.gpu) }, seen.engine), scene: watched({}, seen.scene), camera: watched({}, seen.camera),
      objects: { box: { geometry: watched({ ...geometry.box() }, seen.geometry), material: watched({ unlit: true }, seen.material) } },
    });
    app.destroy();
    for (const [name, keys] of [['engine', ENGINE_KEYS], ['gpu', GPU_KEYS], ['scene', SCENE_KEYS], ['camera', CAMERA_KEYS], ['geometry', GEOMETRY_KEYS], ['material', MATERIAL_KEYS]] as const) {
      assert.deepEqual(Object.keys(keys).filter(key => !seen[name].has(key)), [], name);
    }
    for (const key of Object.keys(CONTENT_KEYS)) {
      await assert.rejects(createApp3D(fake.canvas, { scene: { [key]: [] } } as unknown as AppOptions3D), new RegExp(`createApp3D: scene\\.${key} belongs in the content`));
    }
  } finally { fake.restore(); }
});
