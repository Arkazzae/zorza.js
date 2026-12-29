// zorzajs/shadow-slots on the fake WebGPU device and the fake WebGL 2 context (which has no static cache): what a move
// and a fade write into the shadow word and the view records, what is refused, and a snapshot of a moved slot. The
// pictures are examples/shadow-slots-check.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lookAt, type LightDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { createLightRecords, freeLight, LIGHT_FLOATS, L_INFO, writeLight, writeShadowWord, type LightList } from '../../src/render/lights.ts';
import { POSE } from '../../src/render/shadow-views.ts';
import { createShadowDirector, hasShadow, moveShadow, setShadowStrength } from '../../src/scene/shadow-slots.ts';
import { restoreScene, saveScene } from '../../src/snapshot/index.ts';
import { areaLight, iesLight, parseIes, projectorLight } from '../../src/lights/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { rig, type Backend } from '../snapshot/world.ts';
import { runProbe } from '../support/probe-process.ts';

const point = (name: string, x: number, castShadows: boolean, near?: number): LightDesc => ({
  kind: 'point', name, position: [x, 2, 0], range: 6, castShadows, ...(near === undefined ? {} : { shadow: { near, depthBias: 2 } }),
});

const world = (): SceneContent => ({
  meshes: [buildMesh({ name: 'ground', positions: [0, 0, 0, 1, 0, 0, 0, 0, -1], indices: [0, 1, 2] })],
  textures: [],
  materials: [{ name: 'grey' }],
  statics: [{ mesh: 0, position: [0, 0, 0] }],
  lights: [],
});

const content = (): SceneContent => ({
  ...world(),
  lights: [
    point('a', -2, true), point('b', 2, false, 0.4), point('c', 0, false),
    { name: 'spot', kind: 'spot', position: [0, 4, 0], direction: [0, -1, 0], innerAngle: 0.3, outerAngle: 0.5, range: 8 },
    { name: 'sun', kind: 'directional', direction: [0, -1, 0], castShadows: true },
  ],
});

/** The shadow word of light i: its first view + 1 in bits 0–7, 255 minus its strength of 255 above. */
const word = (scene: Scene, i: number): number => scene.internal.lights.u32[i * LIGHT_FLOATS + L_INFO + 2];

for (const backend of ['webgpu', 'webgl2'] as const satisfies readonly Backend[]) {
  test(`${backend}: a move takes the views, the receiver's shadow settings and the strength, and moving back undoes it`, async () => {
    const r = await rig(backend);
    const scene = await r.engine.createScene(content(), { shadowCasters: 1 });
    const camera = r.engine.createCamera();
    lookAt(camera, 0, 6, 8, 0, 0, 0);
    let now = 0;
    const frame = () => r.engine.frame(scene, camera, now += 16.7);
    const { a, b } = scene.lights, sys = scene.internal.shadows;
    frame();
    const first = sys.entries.find(e => e.light === a.index)!.first;
    const records = () => JSON.stringify([Array.from(sys.near), Array.from(sys.depthBias), Array.from(sys.lightOf), word(scene, 0), word(scene, 1)]);
    const loaded = records();
    assert.deepEqual([hasShadow(scene, a), hasShadow(scene, b), word(scene, 0), word(scene, 1)], [true, false, first + 1, 0]);

    setShadowStrength(scene, a, 0.5);
    assert.equal(word(scene, 0), first + 1 | 127 << 8);
    moveShadow(scene, a, b);
    assert.deepEqual([hasShadow(scene, a), hasShadow(scene, b), word(scene, 0), word(scene, 1)], [false, true, 0, first + 1 | 127 << 8]);
    for (let v = first; v < first + 6; v++) assert.equal(sys.lightOf[v], b.index);
    // A dark receiver is not fitted: its views sample as lit, every point to depth 1 at w 1, so the old holder's depth
    // is read through no matrix.
    b.intensity = 0;
    frame();
    for (let v = first; v < first + 6; v++) {
      assert.deepEqual([sys.near[v], sys.depthBias[v], sys.paramData[v * 4 + 3]], [Math.fround(0.4), 2, 2]);
      assert.deepEqual([sys.staticValid[v], sys.liveValid[v], sys.pose[v * POSE + 9]], [0, 0, 0]);
      assert.deepEqual(Array.from(sys.sampleOf[v]), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1]);
    }
    b.intensity = 1;
    frame();
    assert.equal(sys.updated >= 6, true, 'the moved views are drawn in the first frame');
    assert.equal(sys.pose[first * POSE], 2, 'fitted to the receiver');

    moveShadow(scene, b, a);
    setShadowStrength(scene, a, 1);
    frame();
    assert.equal(records(), loaded);
    scene.destroy();
    r.close();
  });

  test(`${backend}: the strength outlives writes of the light, and a removed holder keeps its views until they are moved`, async () => {
    const r = await rig(backend);
    const scene = await r.engine.createScene(content(), { shadowCasters: 1 });
    const { a, b } = scene.lights;
    const plain = word(scene, a.index);
    setShadowStrength(scene, a, 0);
    assert.equal(word(scene, a.index), plain | 255 << 8);
    a.set({ intensity: 3, position: [1, 2, 3] });
    assert.equal(word(scene, a.index), plain | 255 << 8);
    a.set({ castShadows: false });
    assert.equal(word(scene, a.index), 0);
    a.set({ castShadows: true });
    assert.equal(word(scene, a.index), plain | 255 << 8);
    a.remove();
    assert.equal(hasShadow(scene, a), false);
    assert.throws(() => setShadowStrength(scene, a, 1), /light 'a' was removed/);
    assert.throws(() => moveShadow(scene, b, a), /light 'b' has no shadow views/);
    const slot = a.index, list = scene.internal.lights;
    const lamp = { kind: 'spot' as const, position: [0, 3, 0] as [number, number, number], direction: [0, -1, 0] as [number, number, number], innerAngle: 0.4, outerAngle: 0.6, range: 4 };
    assert.equal(list.shadowView[slot] >= 0, true, 'the views stay with the slot');
    assert.notEqual(scene.addLight(lamp).index, slot, 'and nothing else takes it');
    moveShadow(scene, a, b);
    assert.equal(hasShadow(scene, b), true);
    assert.equal(word(scene, b.index) >>> 8, 0, 'at full strength');
    assert.equal(list.shadowView[slot], -1);
    assert.equal(list.loaded?.[slot] ?? 0, 0, 'nothing of the removed light is left in its slot');
    assert.equal(scene.addLight(lamp).index, slot, 'the slot is free again');
    assert.throws(() => moveShadow(scene, a, b), /light 'a' was removed/);
    scene.destroy();
    r.close();
  });

  test(`${backend}: a snapshot records the lights as they were loaded, not the moved slot or the strength`, async () => {
    const r = await rig(backend);
    const scene = await r.engine.createScene(content(), { shadowCasters: 1, groups: true });
    const { a, b, c } = scene.lights;
    moveShadow(scene, a, b);
    moveShadow(scene, b, c);
    setShadowStrength(scene, c, 0.25);
    const saved = saveScene(scene);
    assert.deepEqual(saved.lights.filter(l => l.kind === 'point').map(l => l.castShadows), [true, false, false]);
    const restored = await restoreScene(r.engine, saved, { resolve: () => ({ content: content(), options: { shadowCasters: 1 } }) });
    const lights = restored.scene.lights;
    assert.deepEqual([hasShadow(restored.scene, lights.a), hasShadow(restored.scene, lights.b), hasShadow(restored.scene, lights.c)], [true, false, false]);
    assert.equal(word(restored.scene, lights.a.index) >> 8, 0);
    restored.scene.destroy();
    scene.destroy();
    r.close();
  });

  test(`${backend}: Light.set takes the four shadow settings of a holder; only a new near plane draws its views again`, async () => {
    const r = await rig(backend);
    const scene = await r.engine.createScene(content(), { shadowCasters: 1 });
    const camera = r.engine.createCamera();
    lookAt(camera, 0, 6, 8, 0, 0, 0);
    let now = 0;
    const frame = () => r.engine.frame(scene, camera, now += 16.7);
    const { a, sun } = scene.lights, sys = scene.internal.shadows;
    frame();
    frame();
    const v = sys.entries.find(e => e.light === a.index)!.first;
    a.set({ shadow: { depthBias: 3, normalBias: 4, moveThreshold: 0.5 } });
    frame();
    assert.deepEqual([sys.depthBias[v], sys.normalBias[v], sys.threshold[v], sys.paramData[v * 4 + 2], sys.paramData[v * 4 + 3], sys.staticRenders], [3, 4, 0.5, 4, 3, 0]);
    a.set({ shadow: { near: 0.3 } });
    frame();
    assert.deepEqual([sys.near[v], sys.depthBias[v], sys.staticRenders], [Math.fround(0.3), 3, 6], 'merged over the last settings');
    a.set({ intensity: 2 });
    frame();
    assert.equal(sys.staticRenders, 0);
    const c = sys.entries.find(e => e.light === sun.index)!.first;
    sun.set({ shadow: { depthBias: 2 } });
    frame();
    assert.deepEqual([sys.depthBias[c], sys.paramData[c * 4 + 3]], [2, 2]);
    // A light whose shadow is off stays off.
    a.set({ castShadows: false });
    a.set({ shadow: { depthBias: 1 } });
    a.set({ shadow: { near: undefined } });
    frame();
    assert.equal(word(scene, a.index), 0);
    assert.equal(scene.internal.lights.wantsShadow[a.index], 0);
    scene.destroy();
    r.close();
  });
}

test('Light.set refuses by name what sizes the atlas, a bad value, and a light without views; nothing is written then', async () => {
  const r = await rig('webgpu');
  const scene = await r.engine.createScene(content(), { shadowCasters: 1 });
  const { a, b, sun } = scene.lights;
  const set = (light: typeof a, shadow: object) => () => light.set({ intensity: 9, shadow });
  for (const key of ['resolution', 'cascades', 'distance', 'split', 'blend', 'fixedSphere']) {
    assert.throws(set(a, { [key]: 1 }), new RegExp(`light 'a': shadow\\.${key} sizes the shadow atlas.*make the scene again`));
  }
  assert.throws(set(a, { nearr: 1 }), /light 'a': unknown shadow field 'nearr'; set takes near, normalBias, depthBias, moveThreshold/);
  assert.throws(set(a, null as never), /light 'a': shadow must be an object/);
  assert.throws(set(a, { near: 0 }), /light 'a': shadow\.near must be positive/);
  assert.throws(set(a, { depthBias: Number.NaN }), /shadow\.depthBias must be a finite number/);
  assert.throws(set(sun, { near: 1 }), /light 'sun': shadow\.near is for spot and point lights/);
  assert.throws(set(b, { near: 1 }), /light 'b': shadow views are made with the scene/);
  assert.equal(a.intensity, 1);
  r.close();
});

test('what a move refuses, each naming the light', async () => {
  const r = await rig('webgpu');
  const scene = await r.engine.createScene(content(), { shadowCasters: 1 });
  const other = await r.engine.createScene(content(), { shadowCasters: 1 });
  const { a, b, c, spot, sun } = scene.lights;
  assert.throws(() => moveShadow(scene, a, spot), /light 'spot' is not of the kind of light 'a'/);
  assert.throws(() => moveShadow(scene, b, c), /light 'b' has no shadow views/);
  assert.throws(() => moveShadow(scene, a, a), /light 'a' already has shadow views/);
  assert.throws(() => moveShadow(scene, a, other.lights.b), /light 'b' is of another scene/);
  assert.throws(() => moveShadow(scene, sun, b), /light 'sun' is directional/);
  assert.throws(() => setShadowStrength(scene, sun, 0.5), /light 'sun' is directional/);
  assert.throws(() => setShadowStrength(scene, b, 0.5), /light 'b' has no shadow views/);
  for (const bad of [-0.1, 1.1, Number.NaN]) assert.throws(() => setShadowStrength(scene, a, bad), /strength must be from 0 to 1/);
  assert.equal(hasShadow(scene, sun), true);
  const words = [0, 1, 2].map(i => word(scene, i));
  assert.deepEqual(words.slice(1), [0, 0], 'a refused move changes nothing');
  r.close();
});

test('a receiver\'s shadow settings are checked at the move, declared caster or not', async () => {
  const r = await rig('webgpu');
  const lights = [point('a', 0, true), { ...point('b', 1, false), shadow: { near: 0 } }, { ...point('c', 2, false), shadow: { depthBias: Number.NaN } }] as LightDesc[];
  const scene = await r.engine.createScene({ ...world(), lights }, { shadowCasters: 1 });
  const { a, b, c } = scene.lights;
  assert.throws(() => moveShadow(scene, a, b), /light 'b': shadow.near must be positive/);
  assert.throws(() => moveShadow(scene, a, c), /light 'c': shadow.depthBias must be a finite number/);
  assert.equal(hasShadow(scene, a), true);
  r.close();
});

test('every view word keeps every strength', () => {
  const list = createLightRecords(1, null);
  writeLight(list, 0, point('a', 0, true));
  list.fade = new Uint8Array(1);
  for (let view = 0; view < 32; view++) {
    list.shadowView[0] = view;
    for (let fade = 0; fade < 256; fade++) {
      list.fade[0] = fade;
      writeShadowWord(list, 0, true);
      const w = list.u32[L_INFO + 2];
      // As the shaders read it.
      if ((w & 63) !== view + 1 || w >>> 8 !== fade || (w === view + 1) !== (fade === 0)) assert.fail(`view ${view}, fade ${fade}: ${w}`);
    }
    writeShadowWord(list, 0, false);
    assert.equal(list.u32[L_INFO + 2], 0);
  }
});

test('frames after a move, and a fade running each frame, stay within the heap measurement noise', async t => {
  const result = await runProbe([fileURLToPath(new URL('./shadow-slots-alloc-probe.ts', import.meta.url))]);
  t.diagnostic(result.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});

// Every field of the list: 'slot' holds something for each light and freeLight clears it, 'kept' stays with the slot,
// 'list' is about the list as a whole. A new field does not compile until it says which it is.
const AFTER_A_FREE: Record<keyof LightList, 'slot' | 'kept' | 'list'> = {
  capacity: 'list', f32: 'slot', u32: 'slot', buffer: 'list', count: 'list', liveCount: 'list', dirtyFirst: 'list',
  dirtyEnd: 'list', kind: 'slot', wantsShadow: 'slot', shadowView: 'kept', fade: 'slot', loaded: 'slot', tune: 'list',
  casters: 'list', directional: 'list', directionalCount: 'list', descs: 'slot', own: 'slot', decay: 'list', born: 'kept',
};

test('a freed light slot keeps nothing of its light', () => {
  const list = createLightRecords(1, null);
  writeLight(list, 0, point('a', -2, true));
  const fresh = createLightRecords(1, null);
  freeLight(fresh, 0);
  list.fade = Uint8Array.of(7);
  list.loaded = Uint8Array.of(2);
  freeLight(list, 0);
  for (const [name, after] of Object.entries(AFTER_A_FREE) as [keyof LightList, string][]) {
    if (after !== 'slot') continue;
    const value = list[name] as ArrayLike<unknown>;
    // The free record is what a slot freed without ever having had a light holds: kind directional, the rest zero.
    const want = (fresh[name] as ArrayLike<unknown> | undefined) ?? new Uint8Array(1);
    assert.deepEqual(Array.from(value), Array.from(want), name);
  }
});

for (const backend of ['webgpu', 'webgl2'] as const satisfies readonly Backend[]) {
  test(`${backend}: a light made in the slot of a moved and removed lamp is saved without its shadow`, async () => {
    const r = await rig(backend);
    const options = { shadowCasters: 1, maxLights: 8 };
    const scene = await r.engine.createScene(content(), options);
    const { a, b } = scene.lights;
    moveShadow(scene, a, b);
    a.remove();
    const made = scene.addLight({ kind: 'point', name: 'new', position: [0, 3, 0], range: 4 });
    assert.equal(made.index, 0, 'the slot of a');
    const saved = saveScene(scene);
    assert.equal(saved.lights.find(l => l.name === 'new')!.castShadows, false);
    const restored = await restoreScene(r.engine, saved, { resolve: () => ({ content: content(), options }) });
    assert.equal(hasShadow(restored.scene, restored.scene.lights.new), false);
    restored.scene.destroy();
    scene.destroy();
    r.close();
  });
}

for (const backend of ['webgpu', 'webgl2'] as const satisfies readonly Backend[]) {
  test(`${backend}: a shadow turned off after a move is saved as off`, async () => {
    const r = await rig(backend);
    const scene = await r.engine.createScene(content(), { shadowCasters: 1 });
    const { a, b } = scene.lights;
    moveShadow(scene, a, b);
    moveShadow(scene, b, a);
    a.set({ castShadows: false });
    const saved = saveScene(scene);
    assert.deepEqual(saved.lights.filter(l => l.kind === 'point').map(l => l.castShadows), [false, false, false]);
    const restored = await restoreScene(r.engine, saved, { resolve: () => ({ content: content(), options: { shadowCasters: 1 } }) });
    assert.equal(word(restored.scene, restored.scene.lights.a.index), 0, 'no shadow sampled');
    restored.scene.destroy();
    scene.destroy();
    r.close();
  });
}

/** A profile that shines to 90 degrees from its direction, or is dark from 60 on. */
const profile = (wide: boolean) => parseIes(`IESNA:LM-63-2002\nTILT=NONE\n1 1000 1 4 1 1 2 0 0 0\n1 1 10\n0 30 60 90\n0\n100 90 ${wide ? '60 30' : '0 0'}`);

for (const backend of ['webgpu', 'webgl2'] as const satisfies readonly Backend[]) {
  test(`${backend}: no shadow moves to an area light, or to a shaped light wider than a shadow reaches`, async () => {
    const r = await rig(backend);
    const down = { position: [0, 3, 0], direction: [0, -1, 0], range: 8 } as const;
    const scene = await r.engine.createScene({
      ...world(),
      lights: [
        { name: 'spot', kind: 'spot', ...down, innerAngle: 0.4, outerAngle: 0.7, castShadows: true },
        areaLight({ name: 'panel', ...down, width: 2, height: 1 }),
        iesLight(profile(true), { name: 'flood', ...down }),
        iesLight(profile(false), { name: 'narrow', ...down }),
        projectorLight({ width: 4, height: 4, data: new Uint8Array(64) }, { name: 'slide', ...down, outerAngle: 0.5 }),
      ],
    }, { shadowCasters: 1 });
    const { spot, panel, flood, narrow, slide } = scene.lights;
    const area = /light 'panel' is an area light, which casts no shadows/;
    const wide = /light 'flood' shines farther than 80 degrees from its direction/;
    assert.throws(() => moveShadow(scene, spot, panel), area);
    assert.throws(() => moveShadow(scene, spot, flood), wide);
    assert.throws(() => createShadowDirector(scene, { candidates: [spot, panel] }), area);
    assert.throws(() => createShadowDirector(scene, { candidates: [spot, flood] }), wide);
    assert.deepEqual([spot, panel, flood].map((l) => hasShadow(scene, l)), [true, false, false]);
    moveShadow(scene, spot, narrow);
    moveShadow(scene, narrow, slide);
    assert.equal(hasShadow(scene, slide), true);
  });
}
