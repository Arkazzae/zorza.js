// What optional entries add to a scene is told by saveScene (onOmitted), and a pass at rest comes back at rest.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDecals } from '../../src/decals/index.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { createBackground } from '../../src/render/background.ts';
import type { SceneOptions } from '../../src/engine.ts';
import { restoreScene, saveScene, snapshotToJson, type SnapshotOmission } from '../../src/snapshot/index.ts';
import { content, frame, options, rig, type Backend } from './world.ts';

const GRADE = 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.gain; }';
const listed = (): SceneOptions => ({
  ...options(),
  screen: [
    { name: 'plain', hook: { name: 'plain', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' } },
    { name: 'gain', hook: { name: 'gain', wgsl: GRADE, params: { gain: 'f32' } } },
  ],
});
const dusty = (): SceneOptions => ({ ...options(), particles: [{ name: 'dust', capacity: 4, maxEmitters: 2, life: 10, size: 1, forces: true }] });
const collect = () => {
  const told: SnapshotOmission[] = [];
  return { told, onOmitted: (x: SnapshotOmission): void => { told.push(x); } };
};

for (const backend of ['webgpu', 'webgl2'] as Backend[]) {
  test(`${backend}: a pass at rest comes back at rest, with and without parameters`, async (t) => {
    const b = await rig(backend);
    t.after(b.close);
    const scene = await b.engine.createScene(content(), listed());
    scene.screen!.pass('gain').params.gain = 0.5;
    const awake = saveScene(scene);
    assert.deepEqual(awake.screen, [{ name: 'gain', params: { gain: 0.5 } }], 'a pass that is awake and has no parameters has no entry');

    scene.screen!.pass('plain').enabled = false;
    scene.screen!.pass('gain').enabled = false;
    const { told, onOmitted } = collect();
    const saved = snapshotToJson(saveScene(scene, { onOmitted }));
    assert.deepEqual(told, []);
    const restored = await restoreScene(b.engine, saved, { resolve: () => ({ content: content(), options: { ...listed(), groups: false } }) });
    assert.equal(restored.scene.screen!.pass('plain').enabled, false);
    assert.equal(restored.scene.screen!.pass('gain').enabled, false);
    assert.equal(restored.scene.screen!.pass('gain').params.gain, 0.5);
    assert.equal(snapshotToJson(saveScene(restored.scene)), saved);

    // A snapshot made before this holds no `enabled`: every pass is awake.
    const before = await restoreScene(b.engine, awake, { resolve: () => ({ content: content(), options: { ...listed(), groups: false } }) });
    assert.equal(before.scene.screen!.pass('plain').enabled, true);
    assert.equal(before.scene.screen!.pass('gain').enabled, true);
  });

  test(`${backend}: decals, a background, probes, the first-person layer and particle forces are reported`, async (t) => {
    const b = await rig(backend);
    t.after(b.close);
    const scene = await b.engine.createScene(content(), dusty());
    const nothing = collect();
    saveScene(scene, { onOmitted: nothing.onOmitted });
    assert.deepEqual(nothing.told, []);

    const decals = await createDecals(scene, { materials: [{ name: 'soot', color: [0, 0, 0, 1] }], textureSize: 4 });
    const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8 });
    const probes = await createReflectionProbes(scene, { max: 2, size: 64 });
    const background = await createBackground(scene, { image: { width: 4, height: 2, data: new Uint8Array(32).fill(9) } });
    frame(b.engine, scene);
    const empty = collect();
    saveScene(scene, { onOmitted: empty.onOmitted });
    // A pool and a probe set that hold nothing lose nothing.
    assert.deepEqual(empty.told.map(x => x.what).sort(), ['background', 'first-person layer']);

    for (let k = 0; k < 3; k++) decals.add({ material: 'soot', position: [0, -1, 0], normal: [0, 1, 0], size: [1, 1, 1] });
    const face = { width: 4, height: 4, data: new Uint8Array(64).fill(128) };
    const environment = await b.engine.createEnvironment({ faces: [face, face, face, face, face, face] }, { size: 32 });
    probes.add({ position: [0, 0, 0], size: [8, 4, 8], fade: 0.5, environment });
    scene.particles!.forces!.set(1, { kind: 'push', position: [0, 0, 0], reach: 2, strength: 1 });
    scene.particles!.forces!.set(2, { kind: 'swirl', position: [0, 0, 0], reach: 0, strength: 1 });
    const full = collect();
    saveScene(scene, { onOmitted: full.onOmitted });
    assert.deepEqual(Object.fromEntries(full.told.map(x => [x.what, x.count])),
      { 'particle forces': 1, decals: 3, background: 1, 'reflection probes': 1, 'first-person layer': 1 });

    background.remove();
    layer.remove();
    decals.clear();
    scene.particles!.forces!.set(1, null);
    const after = collect();
    saveScene(scene, { onOmitted: after.onOmitted });
    assert.deepEqual(after.told.map(x => x.what), ['reflection probes']);
  });
}
