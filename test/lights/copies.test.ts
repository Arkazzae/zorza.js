// What copies and saves a scene, and what changes a live light, with a light of zorzajs/lights in it: createPrefab keeps
// the shape, saveScene reports what it leaves out, and the light refuses a new kind or cone.

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { areaLight, projectorLight } from '../../src/lights/index.ts';
import { LIGHT_FLOATS, L_INFO, type LightList } from '../../src/render/lights.ts';
import type { Light } from '../../src/scene/light-object.ts';
import { createPrefab } from '../../src/scene/prefabs.ts';
import { saveScene, type SnapshotOmission } from '../../src/snapshot/index.ts';
import { engineWith } from '../scene/engine-with.ts';

const picture = { width: 1, height: 1, data: new Uint8Array(4).fill(255) };
const content = () => ({
  meshes: [buildMesh({ name: 'tri', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] })],
  materials: [{ name: 'white', color: [1, 1, 1] as const }],
  lights: [
    areaLight({ position: [0, 3, 0], direction: [0, -1, 0], width: 2, height: 1, range: 8, name: 'panel' }),
    projectorLight(picture, { position: [0, 3, 0], direction: [0, -1, 0], outerAngle: 0.5, range: 8 }),
    { kind: 'spot' as const, position: [0, 3, 0], direction: [0, -1, 0], innerAngle: 0.2, outerAngle: 0.4, range: 8, name: 'plain' },
  ],
});
const info = (light: Light): number => {
  const list: LightList = light._list;
  return list.u32[light.index * LIGHT_FLOATS + L_INFO];
};

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`a prefab copy of a shaped light keeps its shape (${backend})`, async () => {
    await engineWith(backend, async (engine, frame) => {
      const scene = await engine.createScene(content(), { groups: true, maxLights: 8 });
      const panel = scene.lights[0];
      const room = scene.createGroup({ name: 'room' });
      room.add(panel, { name: 'panel' });
      const copy = createPrefab(room).spawn({ position: [4, 0, 0] });
      const made = copy.find('panel')!.object as Light;
      assert.notEqual(made.index, panel.index);
      assert.ok(info(panel) > 255, 'the source is shaped');
      assert.equal(info(made), info(panel));
      frame(scene);
      assert.throws(() => made.set({ kind: 'point' }), EngineError);
      copy.remove();
      // The slot's next light has no shape and takes any change.
      const next = scene.addLight({ kind: 'point', position: [0, 1, 0], range: 2 });
      assert.equal(info(next), 0);
      next.set({ kind: 'spot', direction: [0, -1, 0], innerAngle: 0.1, outerAngle: 0.3 });
    });
  });

  test(`saveScene reports each shaped light (${backend})`, async () => {
    await engineWith(backend, async (engine) => {
      const scene = await engine.createScene(content());
      const omitted: SnapshotOmission[] = [];
      const saved = saveScene(scene, { onOmitted: o => omitted.push(o) });
      assert.deepEqual(omitted, [{ what: 'shaped light', count: 2, ids: ['panel', '1'] }]);
      assert.deepEqual(saved.lights.map(l => l.kind), ['spot', 'spot', 'spot']);
    });
  });

  test(`a shaped light refuses a new kind or cone, and takes the rest (${backend})`, async () => {
    await engineWith(backend, async (engine) => {
      const scene = await engine.createScene(content());
      const [panel, shown, plain] = [scene.lights[0], scene.lights[1], scene.lights[2]];
      const refused = /^light 'panel': its (kind|innerAngle|outerAngle) is part of its shape/;
      const refuses = (run: () => unknown): void => assert.throws(run, (e: unknown) => e instanceof EngineError && refused.test(e.message));
      refuses(() => panel.set({ kind: 'point' }));
      refuses(() => panel.set({ outerAngle: 0.3 }));
      refuses(() => { panel.innerAngle = 0.3; });
      assert.throws(() => { shown.outerAngle = 0.7; }, /light 1: its outerAngle/);
      // The same cone, as the description wrote it, and everything else.
      shown.set({ kind: 'spot', outerAngle: 0.5, intensity: 3 });
      shown.outerAngle = 0.5;
      panel.intensity = 2;
      panel.position.set(1, 3, 0);
      plain.set({ kind: 'point' });
      assert.equal(plain.kind, 'point');
      assert.equal(panel.kind, 'spot');
    });
  });
}
