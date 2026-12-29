import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, lookAt, type Engine, type Scene, type SceneContent } from '../../src/index.ts';
import { createWaters, type Water, type WaterDesc } from '../../src/water/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { ringSlope, triangulateOutline } from '../../src/render/water-shape.ts';
import { MAX_RINGS, W_OUTLINE, W_RINGS, WaterSet, WaterState, type WaterView } from '../../src/render/water.ts';
import { srgbToLinear } from '../../src/core/math/color.ts';
import type { SceneEdit } from '../../src/scene/edits.ts';
import type { HeldTextures } from '../../src/render/texture-holders.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';

const bounds = [-3, -5, 3, 5] as const;
const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 2, 1] });
const content: SceneContent = { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] };
const f32 = (values: readonly number[]): number[] => values.map(Math.fround);
const uniform = (water: Water, from: number, count: number): number[] => Array.from((water as WaterState).data.subarray(from, from + count));

/** The area the triangles cover, and the outline's own, both without sign. */
function areas(o: readonly number[], triangles: readonly number[]): [number, number] {
  let covered = 0, own = 0;
  for (let i = 0; i < triangles.length; i += 3) {
    const [a, b, c] = [triangles[i], triangles[i + 1], triangles[i + 2]];
    covered += Math.abs((o[b * 2] - o[a * 2]) * (o[c * 2 + 1] - o[a * 2 + 1]) - (o[b * 2 + 1] - o[a * 2 + 1]) * (o[c * 2] - o[a * 2])) / 2;
  }
  for (let i = 0; i < o.length; i += 2) own += (o[i] * o[(i + 3) % o.length] - o[(i + 2) % o.length] * o[i + 1]) / 2;
  return [covered, Math.abs(own)];
}

test('an outline is cut into triangles that cover it, in either winding', () => {
  // An L of 3 by 3 with a 2 by 2 corner gone: area 5. A star-like comb, and a square with a point on a straight edge.
  const shapes = [
    [0, 0, 3, 0, 3, 1, 1, 1, 1, 3, 0, 3],
    [0, 0, 6, 0, 6, 4, 5, 1, 4, 4, 3, 1, 2, 4, 1, 1, 0, 4],
    [0, 0, 1, 0, 2, 0, 2, 2, 0, 2],
  ];
  for (const shape of shapes) {
    const reversed: number[] = [];
    for (let i = shape.length - 2; i >= 0; i -= 2) reversed.push(shape[i], shape[i + 1]);
    for (const o of [shape, reversed]) {
      const [covered, own] = areas(o, triangulateOutline(o, 'w'));
      assert.ok(Math.abs(covered - own) < 1e-9, `${covered} of ${own}: ${o.join(' ')}`);
    }
  }
  assert.equal(areas(shapes[0], triangulateOutline(shapes[0], 'w'))[0], 5);
});

test('an outline that is no simple polygon is refused by name', () => {
  for (const [outline, message] of [
    [[0, 0, 1, 0], /3 to 32 points/],
    [Array.from({ length: 66 }, (_, i) => i), /3 to 32 points/],
    [[0, 0, 1, 0, 1], /3 to 32 points/],
    [[0, 0, 1, 0, 1, NaN], /finite/],
    [[0, 0, 2, 2, 2, 0, 0, 2], /crosses itself/],
    [[0, 0, 4, 0, 4, 2, 2, 0, 0, 2], /crosses itself/],
    [[0, 0, 1, 1, 2, 2], /no area|crosses itself/],
    [[0, 0, 0, 0, 1, 0, 1, 1], /repeats/],
  ] as const) assert.throws(() => triangulateOutline(outline, 'water.outline'), message, outline.join(' '));
});

test('a ring travels at its speed, is a wave of its length and is gone after its life', () => {
  const [speed, wavelength, life] = [2, 0.4, 3];
  // At age 1 the crest stands 2 units out; the tilt there is 0.35 × (1 − 1/3)² / √(1 + 2 / 0.4).
  assert.ok(Math.abs(ringSlope(2, 1, 1, speed, wavelength, life) - 0.35 * (4 / 9) / Math.sqrt(6)) < 1e-12);
  // Half a wave off the crest it tilts the other way; two waves off there is nothing.
  assert.ok(ringSlope(2.2, 1, 1, speed, wavelength, life) < 0);
  assert.equal(ringSlope(2.81, 1, 1, speed, wavelength, life), 0);
  assert.equal(ringSlope(2, -0.1, 1, speed, wavelength, life), 0);
  assert.equal(ringSlope(6, 3, 1, speed, wavelength, life), 0);
  assert.equal(ringSlope(2, 1, 2, speed, wavelength, life), 2 * ringSlope(2, 1, 1, speed, wavelength, life));
});

test('a water takes its description as live fields with the air to water defaults, packed into its block', () => {
  const water = new WaterState({ bounds }, 'w');
  assert.deepEqual(water.bounds, bounds);
  assert.deepEqual(water.outline, [-3, -5, 3, -5, 3, 5, -3, 5]);
  assert.deepEqual([water.height, water.waves, water.reach, water.foam, water.refraction, water.reflectance, water.depth, water.visibility, water.visible, water.reflections],
    [0, 0.035, 24, 0.12, 0.65, 0.0204, Infinity, 1, true, true]);
  assert.equal(water.sky, null);
  assert.deepEqual(water.absorption, [0.58, 0.16, 0.09]);
  assert.deepEqual(water.scatter, [0.013, 0.117, 0.155]);
  assert.deepEqual(uniform(water, 0, 28), f32([...bounds, 0, 24, 0.65, 0.0204, 0.58, 0.16, 0.09, 0.12, 0, 0, 0, 0.035,
    0.013, 0.117, 0.155, 1e30, 4, 0, 0, 0, 0.6, 2 * Math.PI / 0.15, 0.15, 2.5]));
  assert.deepEqual(uniform(water, W_OUTLINE, 10), [-3, -5, 3, -5, 3, 5, -3, 5, 0, 0]);
  assert.equal(water.vertexCount, 6);

  water.dirty = false;
  water.height = 0; water.sky = null; water.bounds = [...bounds] as const;
  water.dirty = false;
  water.height = 0.1;
  assert.ok(water.dirty);
  assert.equal(water.height, 0.1, 'a field keeps the number written, not its float32');
  water.sky = '#80ff00';
  assert.deepEqual(water.sky, [srgbToLinear(128 / 255), 1, 0]);
  assert.deepEqual(uniform(water, 12, 3), f32([srgbToLinear(128 / 255), 1, 0]));
  assert.equal(uniform(water, 22, 1)[0], 2, 'the sky colour replaces the environment');
  water.sky = null;
  assert.equal(uniform(water, 22, 1)[0], 0);
  water.reflections = false;
  assert.equal(water.reach, 24);
  assert.equal(uniform(water, 5, 1)[0], 0, 'no march: a reach of 0');
  water.reach = 8;
  water.reflections = true;
  assert.equal(uniform(water, 5, 1)[0], 8);
  water.depth = 2;
  assert.equal(uniform(water, 19, 1)[0], 2);
  water.outline = [0, 0, 4, 0, 4, 3];
  assert.deepEqual(water.bounds, [0, 0, 4, 3]);
  assert.equal(water.vertexCount, 3);
  assert.deepEqual(uniform(water, W_OUTLINE, 8), [0, 0, 4, 0, 4, 3, 0, 0]);
  assert.ok(Object.isFrozen(water.outline) && Object.isFrozen(water.bounds) && Object.isFrozen(water.absorption) && Object.isFrozen(water.scatter));
});

test('every field refuses a value out of its range by name, before it writes anything', () => {
  const bad: [keyof Water, unknown][] = [
    ['bounds', [0, 0, 0, 1]], ['bounds', [0, 0, 1, Infinity]], ['bounds', [1, 0, 0, 1]], ['bounds', [0, 0, 1]],
    ['outline', [0, 0, 1, 1, 1, 0, 0, 1]], ['outline', 5],
    ['height', NaN], ['height', 1e39], ['height', '1'], ['waves', -1], ['reach', 0], ['reach', 1e-50], ['foam', -0.1],
    ['refraction', -0.5], ['refraction', 1.01], ['reflectance', 1.1], ['reflectance', -1e-9], ['depth', 0], ['depth', NaN],
    ['absorption', [1, 1, 1e99]], ['absorption', [1, -1, 1]], ['absorption', [1, 1]],
    ['sky', [1, -1, 1]], ['sky', '#ggg'], ['sky', 5], ['scatter', 'red'], ['scatter', [1, 1, NaN]],
    ['visibility', 0], ['visibility', 1.5], ['visible', 1], ['reflections', 0],
  ];
  for (const [field, value] of bad) {
    assert.throws(() => new WaterState({ bounds, [field]: value } as never, 'w'), /water\.|bounds or outline/, `${field} ${String(value)} at creation`);
    const water = new WaterState({ bounds, absorption: [1, 2, 3] }, 'w');
    const before = Array.from(water.data);
    assert.throws(() => { (water as unknown as Record<string, unknown>)[field] = value; }, new RegExp(`water\\.${field}:`), `${field} ${String(value)}`);
    assert.deepEqual(Array.from(water.data), before, field);
  }
  assert.throws(() => new WaterState(null as never, 'waters[0]'), /waters\[0\]: expected an object/);
  assert.throws(() => new WaterState({}, 'w'), /bounds or outline, one of the two/);
  assert.throws(() => new WaterState({ bounds, outline: [0, 0, 1, 0, 1, 1] }, 'w'), /one of the two/);
  assert.throws(() => new WaterState({ bounds, rings: { speed: 0 } }, 'w'), /rings\.speed/);
  assert.throws(() => new WaterState({ bounds, mirror: { texture: 0.5, camera: { viewProj: new Float32Array(16) } } }, 'w'), /mirror/);
  assert.throws(() => new WaterSet([], { depth: false }), /1 to 16/);
  assert.throws(() => new WaterSet(Array.from({ length: 17 }, () => ({ bounds })), { depth: false }), /1 to 16/);
  const water = new WaterState({ bounds }, 'w');
  assert.throws(() => { (water as unknown as Record<string, number>).slope = 1; }, TypeError);
});

const ring = (water: WaterState, i: number): number[] => uniform(water, W_RINGS + i * 4, 4);
const ringCount = (water: WaterState): number => uniform(water, 21, 1)[0];

test('rings start at the next frame, end after their life, and the 33rd replaces the oldest', () => {
  const water = new WaterState({ bounds, rings: { life: 2 } }, 'w');
  water.ripple(1, 2);
  water.ripple(-1, 0.5, 3);
  assert.equal(ringCount(water), 2);
  water.advance(10);
  assert.deepEqual(ring(water, 0), [1, 2, 10, 1]);
  assert.deepEqual(ring(water, 1), [-1, 0.5, 10, 3]);
  water.dirty = false;
  water.advance(11);
  assert.ok(!water.dirty, 'a ring on its way uploads nothing');
  water.ripple(0, 0);
  water.advance(11);
  water.advance(12.5);
  assert.equal(ringCount(water), 3, 'the dead ones ahead of a live one stay and skip themselves');
  water.advance(13);
  assert.equal(ringCount(water), 0);
  assert.ok(water.dirty);
  for (let i = 0; i < MAX_RINGS; i++) water.ripple(i, 0);
  water.advance(20);
  assert.equal(ringCount(water), MAX_RINGS);
  assert.deepEqual(ring(water, (3 + MAX_RINGS - 1) % MAX_RINGS), [MAX_RINGS - 1, 0, 20, 1]);
  // Three went before the 32: the next one lands where the oldest of the 32 sits.
  water.ripple(99, 0);
  water.advance(21);
  assert.deepEqual(ring(water, 3), [99, 0, 21, 1]);
  for (const bad of [[NaN, 0], [0, Infinity], [0, 0, 0], [0, 0, -1]] as const) assert.throws(() => water.ripple(...(bad as [number, number])), /water\.ripple/);
});

test('the same calls at the same frame times give the same bytes', () => {
  const run = (): number[] => {
    const water = new WaterState({ outline: [0, 0, 4, 0, 4, 4] }, 'w');
    for (let frame = 0; frame < 200; frame++) {
      if (frame % 7 === 0) water.ripple((frame % 11) / 3, (frame % 5) / 2, 1 + (frame % 3));
      water.advance(frame / 60);
    }
    return Array.from(water.data);
  };
  assert.deepEqual(run(), run());
});

/** A camera's planes and inverse view-projection, as the engine writes them. */
function cameraAt(engine: Engine, x: number, y: number, z: number, tx = 0, ty = 0, tz = 0) {
  const camera = engine.createCamera();
  lookAt(camera, x, y, z, tx, ty, tz);
  return camera;
}

test('a view holds the waters its mask admits, its frustum touches and its near plane starts under', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const scene = await engine.createScene(content);
    const split = { depth: false };
    const mirrorCamera = { viewProj: new Float32Array(16).fill(2) };
    const set = new WaterSet([
      { bounds: [-2, -2, 2, 2] },
      { bounds: [100, -2, 104, 2], visibility: 2 },
      { bounds: [-2, -12, 2, -8], mirror: { texture: 0, camera: mirrorCamera }, visibility: 4 },
    ], split);
    const texture = {};
    set.targets[2] = texture;
    const camera = cameraAt(engine, 0, 3, 6);
    engine.frame(scene, camera, 1);
    const view = (mask: number, drawn: unknown = null): WaterView => ({ mask, texture: drawn });
    assert.ok(set.select(camera, undefined, 0));
    assert.deepEqual([...set.surface], [1, 0, 1], 'the second one is off to the side');
    assert.deepEqual([...set.under], [0, 0, 0]);
    assert.ok(split.depth);
    assert.deepEqual(uniform(set.list[2], 28, 16), new Array(16).fill(2), 'the mirror camera is read');
    assert.ok(!set.select(camera, view(2), 0));
    assert.ok(!split.depth, 'nothing in view asks for no split');
    assert.ok(set.select(camera, view(5), 0));
    assert.deepEqual([...set.surface], [1, 0, 1]);
    assert.ok(set.select(camera, view(5, texture), 0));
    assert.deepEqual([...set.surface], [1, 0, 0], 'a view drawing into a mirror leaves its water out');
    set.list[0].visible = false;
    assert.ok(!set.select(camera, view(1), 0));
    set.list[0].visible = true;
    const low = cameraAt(engine, 0, -1, 1, 0, -1, -5);
    engine.frame(scene, low, 17);
    assert.ok(set.select(low, view(1), 0));
    assert.deepEqual([...set.under], [1, 0, 0]);
    const beside = cameraAt(engine, 20, -1, 1, 20, -1, -5);
    engine.frame(scene, beside, 33);
    assert.ok(!set.select(beside, view(1), 0));
    set.drop();
    assert.ok(!set.select(camera, undefined, 0));
    engine.destroy();
    // A request for depth that stood before stays.
    const asked = { depth: true };
    new WaterSet([{ bounds }], asked).drop();
    assert.ok(asked.depth);
  } finally { fake.restore(); }
});

/** One frame's draws of the waters: the colour pass and, without MSAA, the pass that writes their depth. */
const drawn = (tier: string, ...counts: number[]): string[] => {
  const pass = (label: string, pipeline: string): string[] => [label, ...counts.map((n) => `${pipeline} ${n}`)];
  return [...pass('water', 'water.surface'), ...tier === 'low' ? pass('water depth', 'water.depth') : []];
};

/** Records the labels of the render passes and the draws in each, from the device's encoders. */
function watch(fake: FakeWebGpu): string[] {
  const seen = [] as string[];
  const device = fake.device() as unknown as { createCommandEncoder(): Record<string, unknown> };
  const make = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = () => {
    const encoder = make();
    const begin = (encoder.beginRenderPass as (d: GPURenderPassDescriptor) => Record<string, unknown>).bind(encoder);
    encoder.beginRenderPass = (d: GPURenderPassDescriptor) => {
      const pass = begin(d);
      if (!String(d.label).startsWith('water')) return pass;
      seen.push(String(d.label));
      let pipeline = '';
      pass.setPipeline = (p: { label: string }) => { pipeline = p.label.split('.').slice(0, -2).join('.'); };
      pass.draw = (n: number) => { seen.push(`${pipeline} ${n}`); };
      return pass;
    };
    return encoder;
  };
  return seen;
}

const two: WaterDesc[] = [{ bounds: [-2, -2, 2, 2] }, { outline: [3, 0, 5, 0, 5, 2, 4, 2, 4, 4, 3, 4], visibility: 2 }];

for (const tier of ['low', 'high'] as const) {
  test(`${tier}: waters draw between the parts of the main pass, per view, and go with remove`, async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier });
      const scene = await engine.createScene(content);
      const camera = cameraAt(engine, 0, 8, 12);
      engine.frame(scene, camera, 1);
      const bytes = engine.stats.bufferBytes;
      const seen = watch(fake);
      const waters = await createWaters(scene, two);
      assert.equal(waters.list.length, 2);
      engine.frame(scene, camera, 17);
      assert.deepEqual(seen.splice(0), drawn(tier, 6, 12));
      assert.equal(engine.stats.opaqueColor, 1);
      const groups = fake.created.bindGroup;
      engine.frame(scene, camera, 33);
      assert.equal(fake.created.bindGroup, groups, 'bindings are made once');
      seen.length = 0;
      waters.list[1].visible = false;
      waters.list[0].visible = false;
      engine.frame(scene, camera, 49);
      assert.equal(seen.length, 0, seen.join());
      assert.equal(engine.stats.opaqueColor, 0, 'no split without a water in view');
      waters.list[0].visible = waters.list[1].visible = true;
      const views = await engine.prepareViews(scene, [
        { camera, mask: 1, rect: { x: 0, y: 0, width: 32, height: 48 } },
        { camera, mask: 2, rect: { x: 32, y: 0, width: 32, height: 48 } },
      ]);
      engine.frameViews(scene, views, 65);
      assert.deepEqual(seen.splice(0), [...drawn(tier, 6), ...drawn(tier, 12)]);
      views.release();
      const under = cameraAt(engine, 0, -1, 0, 0, -1, -4);
      engine.frame(scene, under, 81);
      assert.ok(seen.includes('water.under.absorb 3') && seen.includes('water.under.haze 3'), seen.join());
      seen.length = 0;
      waters.remove();
      waters.remove();
      engine.frame(scene, camera, 97);
      assert.equal(seen.length, 0, seen.join());
      assert.equal(engine.stats.opaqueColor, 0);
      // What the targets took for the split stays with them; the water's own buffers are gone.
      assert.equal([...fake.live].filter((r) => r.label.startsWith('water')).length, 0);
      assert.equal(engine.stats.bufferBytes, bytes);
      const again = await createWaters(scene, two);
      engine.frame(scene, camera, 113);
      assert.deepEqual(seen.splice(0), drawn(tier, 6, 12));
      engine.resize(512, 288, 1);
      engine.frame(scene, camera, 129);
      assert.equal(again.list.length, 2);
      scene.destroy();
      assert.equal([...fake.live].filter((r) => r.label.startsWith('water')).length, 0);
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
      assert.equal(fake.live.size, 0);
    } finally { fake.restore(); }
  });
}

test('a mirror view draws no water from its own target, and the main view reflects it', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const scene = await engine.createScene({
      ...content, textures: [{ name: 'mirror', usage: 'color', target: { width: 64, height: 64 } }],
      materials: [{ name: 'stone', colorTexture: 0 }],
      statics: [{ mesh: 0, visibility: 4 }],
    });
    const camera = cameraAt(engine, 0, 4, 8), mirror = cameraAt(engine, 0, -4, 8);
    const seen = watch(fake);
    await createWaters(scene, [{ bounds, mirror: { texture: 0, camera: mirror } }]);
    const views = await engine.prepareViews(scene, [{ camera: mirror, destination: 0, mask: 3 }, { camera }]);
    engine.frameViews(scene, views, 1);
    assert.deepEqual(seen, ['water', 'water.surface 6']);
    views.release();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

test('a screen pass that reads beforeVolumes gets the opaque picture with the waters in it', async () => {
  for (const tier of ['low', 'high'] as const) {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier });
      const hook = { name: 'meter', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr + maskAt(c.uv).rgb; }' };
      const scene = await engine.createScene(content, { screen: [{ name: 'meter', hook, inputs: { mask: 'beforeVolumes' } }] });
      const camera = cameraAt(engine, 0, 8, 12);
      const order: string[] = [];
      const device = fake.device() as unknown as { createCommandEncoder(): Record<string, (...args: never[]) => unknown> };
      const make = device.createCommandEncoder.bind(device);
      device.createCommandEncoder = () => {
        const encoder = make();
        for (const key of ['beginRenderPass', 'copyTextureToTexture']) {
          const call = encoder[key].bind(encoder) as (...args: unknown[]) => unknown;
          encoder[key] = (...args: unknown[]) => {
            order.push(key === 'beginRenderPass' ? (args[0] as GPURenderPassDescriptor).label! : 'copy');
            return call(...args);
          };
        }
        return encoder;
      };
      await createWaters(scene, [{ bounds }]);
      engine.frame(scene, camera, 1);
      const after = order.slice(order.indexOf('water') + 1);
      assert.ok(order.includes('water') && after.includes(tier === 'low' ? 'copy' : 'water picture'), `${tier}: ${order.join()}`);
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally { fake.restore(); }
  }
});

/** The labels of the render passes of each submitted frame or view, in order. */
function passes(fake: FakeWebGpu): () => string[] {
  const seen: string[] = [];
  const device = fake.device() as unknown as { createCommandEncoder(): Record<string, (...args: never[]) => unknown> };
  const make = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = () => {
    const encoder = make(), begin = encoder.beginRenderPass.bind(encoder) as (d: GPURenderPassDescriptor) => unknown;
    encoder.beginRenderPass = ((d: GPURenderPassDescriptor) => { seen.push(d.label!); return begin(d); }) as never;
    return encoder;
  };
  return () => seen.splice(0);
}

test('a water in view does not run a depth hook in a view into a texture', async () => {
  for (const temporal of [false, true]) {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      const scene = await engine.createScene({
        ...content, textures: [{ name: 'portal', usage: 'color', target: { width: 64, height: 64 } }],
      }, { screen: { name: 'haze', depth: true, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * sceneDepthAt(c.uv); }' } });
      await createWaters(scene, [{ bounds }]);
      const camera = cameraAt(engine, 0, 4, 8);
      const views = await engine.prepareViews(scene, [{ camera, destination: 0, ...temporal ? { temporalScale: 1 } : {} }, { camera }]);
      const drawnPasses = passes(fake);
      for (let i = 0; i < 3; i++) engine.frameViews(scene, views, i * 16);
      drawnPasses();
      engine.frameViews(scene, views, 64);
      const all = drawnPasses();
      assert.equal(all.filter((label) => label === 'screen hook').length, 1, `${temporal}: ${all.join()}`);
      views.release();
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally { fake.restore(); }
  }
});

test('a water alone resolves the depth once: nothing after the main pass reads it', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene(content);
    await createWaters(scene, [{ bounds }]);
    const camera = cameraAt(engine, 0, 4, 8), drawnPasses = passes(fake);
    for (let i = 0; i < 3; i++) engine.frame(scene, camera, i * 16);
    drawnPasses();
    engine.frame(scene, camera, 64);
    const all = drawnPasses();
    assert.ok(all.includes('water'), all.join());
    assert.equal(all.filter((label) => label === 'depth resolve').length, 1, all.join());
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

test('the waters of a scene with linear fog compile the fog text, and no others do', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const texts: string[] = [];
    const device = fake.device() as unknown as { createShaderModule(d: { label: string; code: string }): unknown };
    const make = device.createShaderModule.bind(device);
    device.createShaderModule = (d) => { if (d.label.startsWith('water')) texts.push(d.code); return make(d); };
    for (const fog of [undefined, { color: [0.5, 0.5, 0.5] as [number, number, number], density: 0.1 }]) {
      const scene = await engine.createScene(content, { fog });
      await createWaters(scene, [{ bounds }]);
      scene.destroy();
    }
    assert.equal(texts.length, 2);
    assert.ok(!texts[0].includes('waterHazed') && texts[1].includes('waterHazed(vec3f(0.87'));
    engine.destroy();
  } finally { fake.restore(); }
});

test('an edit can neither release nor replace the texture of a mirror', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const scene = await engine.createScene({
      ...content, textures: [{ name: 'mirror', usage: 'color', target: { width: 64, height: 64 } }],
      materials: [{ name: 'stone' }],
    }, { editable: true });
    const holders = () => (scene as unknown as { internal: { textures: HeldTextures } }).internal.textures.holders ?? [];
    const waters = await createWaters(scene, [{ bounds, mirror: { texture: 0, camera: engine.createCamera() } }]);
    assert.deepEqual(holders(), [{ texture: 0, what: 'the mirror of a water (createWaters)', follows: false }]);
    for (const stage of [(e: SceneEdit) => e.release({ textures: [0] }), (e: SceneEdit) => e.replaceTexture(0, { name: 'mirror', usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64) } })]) {
      const edit = scene.edit();
      stage(edit);
      await assert.rejects(edit.commit(), /texture 0 is a view target/);
      if (edit.state === 'failed') edit.abort();
    }
    waters.remove();
    assert.deepEqual(holders(), []);
    engine.destroy();
  } finally { fake.restore(); }
});

test('createWaters refuses what it cannot draw, and a refused call leaves the scene free', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas);
    const scene = await engine.createScene(content);
    const camera = { viewProj: new Float32Array(16) };
    await assert.rejects(createWaters(null as never, [{ bounds }]), /scene createScene returned/);
    await assert.rejects(createWaters({ destroyed: false }, [{ bounds }]), /scene createScene returned/);
    await assert.rejects(createWaters(scene, []), /1 to 16/);
    await assert.rejects(createWaters(scene, [{ bounds }, { bounds: [0, 0, 0, 1] }]), /water\.bounds/);
    await assert.rejects(createWaters(scene, [{ bounds, mirror: { texture: 0, camera } }]), /waters\[0\]\.mirror\.texture 0 is not a view target/);
    const loading = createWaters(scene, [{ bounds }]);
    await assert.rejects(createWaters(scene, [{ bounds }]), /has waters/);
    (await loading).remove();
    const fogged = await engine.createScene(content, { fog: { color: [0.5, 0.5, 0.5], density: 0.1, space: 'srgb' } });
    await assert.rejects(createWaters(fogged, [{ bounds }]), /scene-linear/);
    const late = createWaters(scene, [{ bounds }]);
    scene.destroy();
    await assert.rejects(late);
    await assert.rejects(createWaters(scene, [{ bounds }]), /destroyed/);
    engine.destroy();
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

test('writing every live field, rings and frames with waters allocate nothing', async () => {
  await checkAllocationProbe(new URL('./water-alloc-probe.ts', import.meta.url));
});
