import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, createWaterScreen, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { checkScreenHookDesc, sameScreenHook, SCREEN_ENGINE_NAMES, screenParamValues } from '../../src/render/screen-hooks.ts';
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

test('depth names are opt-in and the resource layout is part of the screen hook identity', () => {
  assert.throws(() => checkScreenHookDesc({ ...depth, depth: false }, names), /sceneDepthAt/);
  assert.throws(() => checkScreenHookDesc({ ...depth, depth: 1 as unknown as boolean }, names), /boolean/);
  const identity = { name: 'same', wgsl: 'fn distort(c: ScreenHookIn) -> vec2f { return c.uv; }' };
  const ordinary = checkScreenHookDesc(identity, names);
  assert.ok(sameScreenHook(ordinary, checkScreenHookDesc({ ...identity, depth: false }, names)));
  assert.ok(!sameScreenHook(ordinary, checkScreenHookDesc({ ...identity, depth: true }, names)));
  assert.equal(checkScreenHookDesc(depth, names).blocks, 0);
});

test('one water pipeline supports different planes and optical parameters with no shared state', async () => {
  const a = await createWaterScreen({ bounds, height: 8, absorption: [1, 0, 0], foam: 0 });
  const b = await createWaterScreen({ bounds, height: 4, reach: 30, refraction: 0 });
  const def = checkScreenHookDesc(a.screen, names);
  assert.ok(def.depth && def.grade);
  assert.ok(sameScreenHook(def, checkScreenHookDesc(b.screen, names)));
  assert.equal(def.blocks, 4);
  const first = screenParamValues(def, a.screenParams);
  const second = screenParamValues(def, b.screenParams);
  assert.deepEqual([...first.data.slice(0, 5)], [...bounds, 8]);
  assert.deepEqual([...first.data.slice(8, 12)], [1, 0, 0, 0]);
  assert.deepEqual([...second.data.slice(4, 7)], [4, 30, 0]);
});

test('degenerate planes, non-finite values and invalid optical inputs fail before scene creation', async () => {
  await assert.rejects(createWaterScreen({ bounds: [0, 0, 0, 1] }), /bounds/);
  await assert.rejects(createWaterScreen({ bounds: [0, 0, 1, Infinity] }), /bounds/);
  for (const bad of [{ reach: 0 }, { slope: -1 }, { sky: [1, -1, 1] as const }, { foam: -1 }, { height: NaN },
    { reflectance: 1.1 }, { refraction: -0.5 }, { absorption: [1, 1, 1e99] as const }]) {
    await assert.rejects(createWaterScreen({ bounds, ...bad }), /water/);
  }
});

for (const tier of ['low', 'medium', 'high'] as const) {
  test(tier + ' depth-only and water hooks survive resizing, sharing, interleaved views and teardown', async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier });
      const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
      const content = { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] };
      const camera = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      const plain = await engine.createScene(content);
      const read = await engine.createScene(content, { screen: depth });
      const water = await engine.createScene(content, await createWaterScreen({ bounds }));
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
