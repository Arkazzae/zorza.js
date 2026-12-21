import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, createWater, lookAt, type Water } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { checkScreenHookDesc, sameScreenHook, SCREEN_ENGINE_NAMES, type ScreenParamValues } from '../../src/render/screen-hooks.ts';
import { loadWaterHook } from '../../src/render/water.ts';
import { hexToLinear, srgbToLinear } from '../../src/core/math/color.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { installFakeWebGpu } from './fakes.ts';

const names = new Set(SCREEN_ENGINE_NAMES);
const bounds = [-3, -5, 3, 5] as const;
const depth = {
  name: 'readDepth', depth: true,
  wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
    let d = sceneDepthAt(c.uv);
    let p = sceneProject(sceneWorldAt(c.uv, d));
    return vec3f(p.z / max(p.w, 0.00001));
  }`,
};
const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 2, 1] });
const content = { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] };
/** The scene's parameter block (SceneCore.screen.values). */
const blockOf = (scene: { readonly internal: unknown }): ScreenParamValues =>
  (scene.internal as { screen: { values: ScreenParamValues } }).screen.values;
const f32 = (values: readonly number[]): number[] => values.map(Math.fround);

test('depth names are opt-in and the resource layout is part of the screen hook identity', () => {
  assert.throws(() => checkScreenHookDesc({ ...depth, depth: false }, names), /sceneDepthAt/);
  assert.throws(() => checkScreenHookDesc({ ...depth, depth: 1 as unknown as boolean }, names), /boolean/);
  const identity = { name: 'same', wgsl: 'fn distort(c: ScreenHookIn) -> vec2f { return c.uv; }' };
  const ordinary = checkScreenHookDesc(identity, names);
  assert.ok(sameScreenHook(ordinary, checkScreenHookDesc({ ...identity, depth: false }, names)));
  assert.ok(!sameScreenHook(ordinary, checkScreenHookDesc({ ...identity, depth: true }, names)));
  assert.equal(checkScreenHookDesc(depth, names).blocks, 0);
});

test('the water hook reads depth, grades and packs four vec4f in a fixed order', async () => {
  const def = checkScreenHookDesc(await loadWaterHook(), names);
  assert.ok(def.depth && def.grade && !def.display && !def.distort);
  assert.equal(def.name, 'zorzaWater');
  assert.equal(def.blocks, 4);
  assert.deepEqual(def.params.map((p) => [p.name, p.offset]), [['shore', 0], ['waterPlane', 4], ['extinction', 8], ['environment', 12]]);
});

test('createWater returns the options as fields, with the defaults of the air to water interface', () => {
  const lake = createWater({ bounds });
  assert.deepEqual(lake.bounds, bounds);
  assert.deepEqual([lake.height, lake.waves, lake.reach, lake.foam, lake.refraction, lake.reflectance], [0, 0.035, 24, 0.12, 0.65, 0.0204]);
  assert.deepEqual(lake.absorption, [0.58, 0.16, 0.09]);
  assert.deepEqual(lake.sky, [0.32, 0.51, 0.74]);
  const river = createWater({ bounds, height: 8, waves: 0.5, reach: 30, foam: 0, refraction: 0, reflectance: 1, absorption: [1, 0, 0], sky: [0, 0, 2] });
  assert.deepEqual([river.height, river.waves, river.reach, river.foam, river.refraction, river.reflectance], [8, 0.5, 30, 0, 0, 1]);
  assert.deepEqual(river.absorption, [1, 0, 0]);
  assert.deepEqual(river.sky, [0, 0, 2]);
});

test('a field keeps the number written, not its float32', () => {
  const lake = createWater({ bounds });
  lake.height = 0.1;
  assert.ok(lake.height === 0.1);
  for (let i = 0; i < 1000; i++) lake.height += 1e-4;
  assert.ok(Math.abs(lake.height - 0.2) < 1e-12);
});

test('vector fields read as frozen arrays, new after a write only', () => {
  const lake = createWater({ bounds });
  const read = lake.absorption;
  assert.ok(Object.isFrozen(read) && Object.isFrozen(lake.bounds) && Object.isFrozen(lake.sky));
  assert.ok(lake.absorption === read);
  assert.throws(() => { (read as unknown as number[])[0] = 5; }, TypeError);
  lake.absorption = [1, 2, 3];
  assert.ok(lake.absorption !== read);
  assert.deepEqual(lake.absorption, [1, 2, 3]);
  const before = lake.bounds;
  lake.bounds = [0, 0, 1, 1];
  assert.deepEqual(lake.bounds, [0, 0, 1, 1]);
  assert.ok(before !== lake.bounds);
  const sky = lake.sky;
  lake.sky = '#fff';
  assert.ok(lake.sky !== sky);
});

test('sky takes an sRGB string and reads as linear numbers', () => {
  const lake = createWater({ bounds, sky: '#80ff00' });
  assert.deepEqual(lake.sky, [srgbToLinear(128 / 255), 1, 0]);
  lake.sky = '#0F0';
  assert.deepEqual(lake.sky, [0, 1, 0]);
  for (const bad of ['#ggg', '0f0', '#12345', '#1234567', 'red', '']) {
    assert.throws(() => { lake.sky = bad; }, new RegExp(`water\\.sky: '${bad}' is not a colour`));
  }
  assert.deepEqual(lake.sky, [0, 1, 0]);
  const out = [7, 7, 7];
  assert.ok(!hexToLinear(out, '#12'));
  assert.deepEqual(out, [7, 7, 7]);
  assert.ok(hexToLinear(out, '#000000'));
  assert.deepEqual(out, [0, 0, 0]);
});

test('every field refuses a value out of its range by name, before it writes anything', () => {
  const bad: [keyof Water, unknown][] = [
    ['bounds', [0, 0, 0, 1]], ['bounds', [0, 0, 1, Infinity]], ['bounds', [1, 0, 0, 1]], ['bounds', [0, 0, 1]],
    ['height', NaN], ['height', 1e39], ['height', '1'], ['waves', -1], ['reach', 0], ['reach', 1e-50], ['foam', -0.1],
    ['refraction', -0.5], ['refraction', 1.01], ['reflectance', 1.1], ['reflectance', -1e-9],
    ['absorption', [1, 1, 1e99]], ['absorption', [1, -1, 1]], ['absorption', [1, 1]],
    ['sky', [1, -1, 1]], ['sky', [1, 1, NaN]], ['sky', 5],
  ];
  for (const [field, value] of bad) {
    assert.throws(() => createWater({ bounds, [field]: value } as never), new RegExp(`water\\.${field}:`), `${field} ${String(value)} at creation`);
    const lake = createWater({ bounds, absorption: [1, 2, 3] });
    const before = JSON.stringify([lake.bounds, lake.height, lake.waves, lake.reach, lake.foam, lake.refraction, lake.reflectance, lake.absorption, lake.sky]);
    assert.throws(() => { (lake as unknown as Record<string, unknown>)[field] = value; }, new RegExp(`water\\.${field}:`), `${field} ${String(value)}`);
    assert.equal(JSON.stringify([lake.bounds, lake.height, lake.waves, lake.reach, lake.foam, lake.refraction, lake.reflectance, lake.absorption, lake.sky]), before);
  }
  assert.throws(() => createWater(null as never), /createWater: expected an options object/);
});

test('the old name slope throws and names waves; an unknown field cannot be added', () => {
  assert.throws(() => createWater({ bounds, slope: 0 } as never), /slope is called waves/);
  const lake = createWater({ bounds });
  assert.throws(() => { (lake as unknown as Record<string, number>).slope = 1; }, TypeError);
});

test('a scene with water packs the fields into the hook block and a write reaches it once', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const lake = createWater({ bounds, height: 8, absorption: [1, 0, 0], foam: 0, sky: [0.1, 0.2, 0.3], waves: 0.5 });
    const scene = await engine.createScene({ ...content, water: lake });
    const block = blockOf(scene);
    assert.deepEqual([...block.data], f32([...bounds, 8, 24, 0.65, 0.0204, 1, 0, 0, 0, 0.1, 0.2, 0.3, 0.5]));
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    engine.frame(scene, camera, 1);
    assert.ok(!block.dirty);
    lake.height = 8; lake.bounds = [...bounds]; lake.sky = [0.1, 0.2, 0.3];
    assert.ok(!block.dirty, 'an unchanged value marks nothing');
    lake.height = 0.1;
    assert.ok(block.dirty);
    assert.ok(block.data[4] === Math.fround(0.1));
    const writes: [keyof Water, unknown, number, number][] = [
      ['waves', 0.25, 15, 0.25], ['reach', 3, 5, 3], ['foam', 0.5, 11, 0.5], ['refraction', 0.3, 6, 0.3], ['reflectance', 0.7, 7, 0.7],
      ['absorption', [4, 5, 6], 9, 5], ['sky', [7, 8, 9], 14, 9], ['bounds', [-1, -2, 3, 4], 1, -2],
    ];
    for (const [field, value, at, expected] of writes) {
      engine.frame(scene, camera, 17);
      assert.ok(!block.dirty);
      (lake as unknown as Record<string, unknown>)[field] = value;
      assert.ok(block.dirty, field);
      assert.ok(block.data[at] === Math.fround(expected), field);
    }
    assert.equal(scene.screen, null);
    scene.destroy();
    lake.height = 2;
    assert.ok(block.data[4] === Math.fround(0.1), 'a write after destroy does not reach the dead scene');
    engine.destroy();
  } finally { fake.restore(); }
});

test('a water belongs to one live scene; after destroy it serves another and keeps its numbers', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const lake = createWater({ bounds });
    const loading = engine.createScene({ ...content, water: lake });
    await assert.rejects(engine.createScene({ ...content, water: lake }), /water belongs to another scene/);
    const first = await loading;
    await assert.rejects(engine.createScene({ ...content, water: lake }), /water belongs to another scene/);
    lake.height = 3; lake.absorption = [2, 2, 2];
    first.destroy();
    lake.reach = 7;
    const second = await engine.createScene({ ...content, water: lake });
    assert.ok(second !== first);
    const block = blockOf(second);
    assert.deepEqual([block.data[4], block.data[5], block.data[8]], [3, 7, 2]);
    lake.height = 4;
    assert.ok(block.data[4] === 4);
    engine.destroy();
    // The engine's destroy destroyed the scene: the water is free again.
    const other = await createEngine(fake.canvas);
    const third = await other.createScene({ ...content, water: lake });
    assert.ok(blockOf(third).data[4] === 4);
    other.destroy();
  } finally { fake.restore(); }
});

test('water refuses a single screen hook without depth and screenParams beside it, and stays free', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const lake = createWater({ bounds });
    const flat = { name: 'flat', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' };
    await assert.rejects(engine.createScene({ ...content, water: lake }, { screen: flat }), /a list of passes, or one hook that reads depth/);
    await assert.rejects(engine.createScene({ ...content, water: lake }, { screenParams: { shore: [0, 0, 1, 1] } }), /instead of SceneOptions\.screenParams/);
    await assert.rejects(engine.createScene({ ...content, water: {} as Water }), /water must be made by createWater/);
    const scene = await engine.createScene({ ...content, water: lake });
    assert.ok(!scene.destroyed);
    engine.destroy();
  } finally { fake.restore(); }
});

test('a scene that fails to build gives the water back', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const lake = createWater({ bounds });
    await assert.rejects(engine.createScene({ ...content, statics: [{ mesh: 5 }], water: lake }));
    // Destroyed while the scene loads.
    const loading = engine.createScene({ ...content, water: lake });
    engine.destroy();
    await assert.rejects(loading, /engine was destroyed/);
    const again = await createEngine(fake.canvas);
    const scene = await again.createScene({ ...content, water: lake });
    assert.ok(!scene.destroyed);
    again.destroy();
  } finally { fake.restore(); }
});

test('the backend begins in the createScene call: a shared environment is held while a water scene loads', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const environment = await engine.createEnvironment({ width: 2, height: 1, data: new Float32Array([3, 2, 1, 0.1, 0.2, 0.3]) }, { size: 16 });
    const pending = engine.createScene({ ...content, water: createWater({ bounds }) }, { environment });
    assert.throws(() => environment.destroy(), /loading scene uses it/);
    const scene = await pending;
    scene.destroy();
    environment.destroy();
    engine.destroy();
  } finally { fake.restore(); }
});

test('writing every field of a bound and an unbound water allocates nothing', async () => {
  await checkAllocationProbe(new URL('./water-alloc-probe.ts', import.meta.url));
});

for (const tier of ['low', 'medium', 'high'] as const) {
  test(tier + ' depth-only and water hooks survive resizing, sharing, interleaved views and teardown', async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier });
      const camera = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      const plain = await engine.createScene(content);
      const read = await engine.createScene(content, { screen: depth });
      const water = await engine.createScene({ ...content, water: createWater({ bounds }) });
      engine.frame(plain, camera, 1);
      engine.frame(read, camera, 17);
      engine.frame(water, camera, 33);
      engine.resize(512, 288, 1);
      engine.frame(read, camera, 49);
      engine.frame(water, camera, 65);
      const views = await engine.prepareViews(water, [0, 256].map(x => ({
        camera, rect: { x, y: 0, width: 256, height: 288 },
      })));
      engine.frameViews(water, views, 81);
      engine.frameViews(water, views, 97);
      const groups = fake.created.bindGroup;
      engine.frameViews(water, views, 113);
      assert.equal(fake.created.bindGroup, groups);
      views.release();
      engine.frame(water, camera, 129);
      engine.frame(plain, camera, 145);
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
      assert.equal(fake.live.size, 0);
    } finally { fake.restore(); }
  });
}

test('a failed content read gives the water back', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const lake = createWater({ bounds });
    await assert.rejects(engine.createScene({ ...content, water: lake, get meshes(): never { throw new Error('unavailable meshes'); } }), /unavailable meshes/);
    const scene = await engine.createScene({ ...content, water: lake });
    assert.equal(scene.screen, null);
    engine.destroy();
  } finally { fake.restore(); }
});

test('a hook name alone does not make a water', async () => {
  const fake = installFakeWebGpu();
  try {
    const other = await createEngine(fake.canvas);
    const custom = await other.createScene(content, { screen: {
      name: 'zorzaWater', params: { gain: 'f32' }, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.gain; }',
    } });
    assert.ok(custom.screen);
    custom.screen.params.gain = 2;
    assert.equal(custom.screen.params.gain, 2);
    other.destroy();
  } finally { fake.restore(); }
});
