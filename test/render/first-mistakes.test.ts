// The mistakes of a first game: each is named once, where it is made, instead of a TypeError in the loop, a canvas
// that stays blank or an option that is silently ignored.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createApp3D } from '../../src/app.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { areaLight } from '../../src/lights/area.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const glCanvas = (): HTMLCanvasElement =>
  new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
const box = () => buildMesh({ name: 'crate', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], indices: [0, 1, 2], material: 0 });
const content = (material: object = {}): SceneContent => ({ meshes: [box()], materials: [{ name: 'a', ...material }] });
const start = (): Promise<Engine> => createEngine(glCanvas(), { backend: 'webgl2' });

test('frame, frameViews, prepareViews and start name a scene that was not awaited', async () => {
  const engine = await start();
  const promise = engine.createScene(content());
  const camera = engine.createCamera();
  const expected = /expected a Scene; did you await engine\.createScene\(\)\?/;
  assert.throws(() => engine.frame(promise as never, camera, 0), expected);
  assert.throws(() => engine.frameViews(promise as never, {} as never, 0), expected);
  assert.throws(() => engine.start(promise as never, camera), expected);
  assert.throws(() => engine.start(undefined as never, camera), expected);
  await assert.rejects(engine.prepareViews(promise as never, []), expected);
  const scene = await promise;
  scene.destroy();
  assert.throws(() => engine.frame(scene, camera, 0), /frame: the scene was destroyed/);
  engine.destroy();
});

test('a scene from another engine is rejected before the update and the clock tick', async t => {
  const engine = await start(), other = await start();
  t.after(() => { engine.destroy(); other.destroy(); });
  const scene = await other.createScene(content()), camera = engine.createCamera();
  const views = await other.prepareViews(scene, [{ camera }]);
  const before = engine.clock.frame;
  let updates = 0;
  const update = () => { updates++; };
  const expected = /scene belongs to another engine/;
  assert.throws(() => engine.frame(scene, camera, 1, update), expected);
  assert.throws(() => engine.frameViews(scene, views, 2, update), expected);
  await assert.rejects(engine.prepareViews(scene, [{ camera }]), expected);
  assert.throws(() => engine.start(scene, camera, update), expected);
  assert.equal(updates, 0);
  assert.equal(engine.clock.frame, before);
  other.frameViews(scene, views, 3, update);
  assert.equal(updates, 1);
});

test('createEngine names what is not a canvas', async () => {
  await assert.rejects(createEngine(null as never), /createEngine: expected a canvas/);
  await assert.rejects(createEngine({} as never), /createEngine: expected a canvas/);
});

test('a misspelt engine, scene or light option is refused with the closest name', async () => {
  await assert.rejects(createEngine(glCanvas(), { backend: 'webgl2', fixeddt: 0 } as never), /createEngine: unknown option fixeddt; did you mean fixedDt\?/);
  await assert.rejects(createEngine(glCanvas(), { gpu: { powerPreferance: 'low-power' } } as never), /unknown option gpu\.powerPreferance; did you mean gpu\.powerPreference\?/);
  const engine = await start();
  await assert.rejects(engine.createScene(content(), { maxLight: 4 } as never), /createScene: unknown option maxLight; did you mean maxLights\?/);
  const lamp = { kind: 'point', position: [0, 1, 0], range: 4 };
  await assert.rejects(engine.createScene({ ...content(), lights: [{ ...lamp, intensty: 2 } as never] }), /createScene: light 0: unknown field intensty; did you mean intensity\?/);
  await assert.rejects(engine.createScene({ ...content(), lights: { sun: { kind: 'directional', direction: [0, -1, 0], castShadow: true } as never } }), /createScene: light sun: unknown field castShadow; did you mean castShadows\?/);
  // A light of zorzajs/lights carries its shape and loader; a field its helper does not know stays in it.
  const area = { position: [0, 3, 0], direction: [0, -1, 0], width: 1, height: 1, range: 8 };
  await assert.rejects(engine.createScene({ ...content(), lights: [areaLight({ ...area, colour: [1, 0, 0] } as never)] }), /unknown field colour; did you mean color\?/);
  const scene = await engine.createScene({ ...content(), lights: [areaLight(area), { ...lamp, name: 'a', visible: true } as never] }, { maxLights: 4 });
  assert.throws(() => scene.addLight({ ...lamp, radious: 1 } as never), /addLight: unknown field radious; did you mean radius\?/);
  engine.destroy();
});

test('createApp3D refuses a misspelt name before its copy drops it', async () => {
  await assert.rejects(createApp3D(glCanvas(), { engine: { timestamp: true } as never }), /createApp3D: unknown option engine\.timestamp; did you mean engine\.timestamps\?/);
  await assert.rejects(createApp3D(glCanvas(), { scene: { maxLight: 2 } as never }), /createApp3D: unknown option scene\.maxLight; did you mean scene\.maxLights\?/);
  const geometry = { positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], indices: [0, 1, 2] };
  await assert.rejects(createApp3D(glCanvas(), { objects: { crate: { geometry, material: { map: 0 } as never } } }), /createApp3D: objects\.crate\.material: unknown field map; did you mean colorTexture\?/);
});

test('a three.js material name is answered with the engine\'s', async () => {
  const engine = await start();
  const names: Record<string, string> = {
    map: 'colorTexture', normalMap: 'normalTexture', roughnessMap: 'ormTexture', metalnessMap: 'ormTexture', emissiveMap: 'emissiveTexture',
    aoMap: 'occlusion', bumpMap: 'bump', opacity: 'alpha', transparent: 'alphaMode', side: 'doubleSided',
  };
  for (const [theirs, ours] of Object.entries(names)) {
    await assert.rejects(engine.createScene(content({ [theirs]: 0 })), new RegExp(`unknown field ${theirs}; did you mean ${ours}\\?`));
  }
  engine.destroy();
});

test('a three.js or engine name from another place is answered with where it lives here', async () => {
  const engine = await start();
  const materials: Record<string, string> = {
    metalness: 'metallic', alphaTest: 'alphaCutoff', emissiveIntensity: 'emissive \\(times the intensity\\)',
    clearcoatRoughness: 'clearcoat\\.roughness', transmission: 'glass\\.transmission', thickness: 'glass\\.thickness',
  };
  for (const [theirs, ours] of Object.entries(materials)) {
    await assert.rejects(engine.createScene(content({ [theirs]: 0 })), new RegExp(`unknown field ${theirs}; did you mean ${ours}\\?`));
  }
  const options: Record<string, string> = {
    antialias: 'msaa', alpha: 'transparent', powerPreference: 'gpu\\.powerPreference', pixelRatio: 'knobs\\.maxDpr',
    maxDpr: 'knobs\\.maxDpr', shadowMapSize: 'knobs\\.shadowMapSize',
  };
  for (const [theirs, ours] of Object.entries(options)) {
    await assert.rejects(createEngine(glCanvas(), { [theirs]: 1 } as never), new RegExp(`unknown option ${theirs}; did you mean ${ours}\\?`));
  }
  engine.destroy();
});

test('a name near none of the known ones gets no guess', async () => {
  const engine = await start();
  for (const name of ['wireframe', 'visible', 'toneMapped', 'envMap', 'flatShading']) {
    await assert.rejects(engine.createScene(content({ [name]: 0 })), (e: Error) => e.message.includes(`unknown field ${name}; https://github.com/Arkazzae/zorza.js/blob/main/docs/reference/api/materials.md lists the fields`) && !e.message.includes('did you mean'));
  }
  await assert.rejects(createEngine(glCanvas(), { wireframe: true } as never), /unknown option wireframe; the options are backend, tier, knobs,/);
  await assert.rejects(engine.createScene(content(), { wireframe: true } as never), /unknown option wireframe; https:\/\/github\.com\/Arkazzae\/zorza\.js\/blob\/main\/docs\/reference\/api\/scene-options\.md lists the options/);
  engine.destroy();
});

test('a spawn of a merged mesh names it', async () => {
  const engine = await start();
  const scene = await engine.createScene({ ...content(), statics: [{ mesh: 0 }] });
  assert.throws(() => scene.add(0), /spawn: mesh 0 \(crate\) was merged into static geometry/);
  engine.destroy();
});

/** What the engine asks of a page to follow the CSS size of its canvas, with a canvas that never gets one. */
function sizelessPage(t: TestContext): HTMLCanvasElement {
  for (const [name, value] of Object.entries({
    HTMLCanvasElement: FakeCanvas, getComputedStyle: () => ({}),
    ResizeObserver: class { observe(): void {} disconnect(): void {} },
  })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => saved ? void Object.defineProperty(globalThis, name, saved) : void Reflect.deleteProperty(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  return Object.assign(glCanvas(), {
    clientWidth: 0, clientHeight: 0, style: {}, hasAttribute: () => false, removeAttribute() {},
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  }) as unknown as HTMLCanvasElement;
}

test('a canvas that never has a size is warned about once', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const engine = await createEngine(sizelessPage(t), { backend: 'webgl2' });
  const scene = await engine.createScene(content()), camera = engine.createCamera();
  for (let i = 0; i < 59; i++) engine.frame(scene, camera, i * 16);
  assert.equal(warn.mock.callCount(), 0);
  for (let i = 59; i < 200; i++) engine.frame(scene, camera, i * 16);
  assert.equal(warn.mock.calls.filter((c) => /no size/.test(String(c.arguments[0]))).length, 1);
  engine.destroy();
});

test('a canvas off the page is not, once its size is set', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const resized = await createEngine(sizelessPage(t), { backend: 'webgl2' });
  resized.resize(320, 180, 1);
  // With width and height attributes, or not an element at all, the engine follows no CSS size.
  const sized = await createEngine(Object.assign(sizelessPage(t), { hasAttribute: () => true }), { backend: 'webgl2' });
  for (const engine of [resized, sized]) {
    const scene = await engine.createScene(content()), camera = engine.createCamera();
    for (let i = 0; i < 100; i++) engine.frame(scene, camera, i * 16);
    engine.destroy();
  }
  assert.deepEqual(warn.mock.calls.map((c) => String(c.arguments[0])), []);
});

test('the older of two engines on one canvas fails once; destroying it leaves the canvas to the newer', async () => {
  const gpu = installFakeWebGpu();
  try {
    const older = await createEngine(gpu.canvas, { backend: 'webgpu' });
    const oldScene = await older.createScene(content()), camera = older.createCamera();
    older.frame(oldScene, camera, 0);
    const newer = await createEngine(gpu.canvas, { backend: 'webgpu' });
    const scene = await newer.createScene(content());
    assert.throws(() => older.frame(oldScene, camera, 16), /frame: another engine took this canvas after this one/);
    const submits = gpu.submits;
    older.frame(oldScene, camera, 32);
    assert.equal(gpu.submits, submits, 'nothing drawn after the refusal');
    newer.frame(scene, camera, 0);
    older.destroy();
    assert.ok(gpu.contextConfigured());
    newer.frame(scene, camera, 16);
    assert.deepEqual(gpu.misuse, []);
    newer.destroy();
    assert.ok(!gpu.contextConfigured(), 'the last engine leaves the canvas unconfigured');
  } finally {
    gpu.restore();
  }
});

test('React strict mode: a second createEngine while the first is pending, the first destroyed later', async () => {
  const gpu = installFakeWebGpu();
  try {
    const first = createEngine(gpu.canvas, { backend: 'webgpu' }), second = createEngine(gpu.canvas, { backend: 'webgpu' });
    const [older, newer] = await Promise.all([first, second]);
    older.destroy();
    const scene = await newer.createScene(content());
    newer.frame(scene, newer.createCamera(), 0);
    assert.deepEqual(gpu.misuse, []);
    newer.destroy();
  } finally {
    gpu.restore();
  }
});

test('when the newer engine goes, the older has the canvas again', async () => {
  const gpu = installFakeWebGpu();
  try {
    const older = await createEngine(gpu.canvas, { backend: 'webgpu' });
    const scene = await older.createScene(content()), camera = older.createCamera();
    const newer = await createEngine(gpu.canvas, { backend: 'webgpu' });
    newer.destroy();
    older.frame(scene, camera, 0);
    assert.deepEqual(gpu.misuse, []);
    older.destroy();
  } finally {
    gpu.restore();
  }
});
