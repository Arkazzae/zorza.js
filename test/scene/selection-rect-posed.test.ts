// selectRect over meshes of pick: 'posed': it takes their box at rest, so what it answers does not depend on the pose
// that the last Scene.pick happened to leave in the picker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createMeshHit, lookAt, type Scene } from '../../src/index.ts';
import { selectRect } from '../../src/scene/editing.ts';
import { EditingCanvasFake } from './editing-rig.ts';
import { engineWith } from './engine-with.ts';

/** A box of half side 0.5 with one morph target that lifts every vertex by 5 m. */
function lifted(): ReturnType<typeof buildMesh> {
  const positions: number[] = [], indices: number[] = [];
  const quad = (...corners: number[][]): void => {
    const o = positions.length / 3;
    for (const c of corners) positions.push(c[0] / 2, c[1] / 2, c[2] / 2);
    indices.push(o, o + 1, o + 2, o, o + 2, o + 3);
  };
  quad([-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]); quad([1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]);
  quad([1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]); quad([-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]);
  quad([-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]); quad([-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]);
  const built = buildMesh({ name: 'lift', positions, indices });
  const deltas = new Int16Array(positions.length / 3 * 4);
  for (let i = 1; i < deltas.length; i += 4) deltas[i] = 32767;
  return { ...built, morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(deltas.buffer), scales: [5, 1, 1] }, pick: 'posed' };
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: the same rectangle answers the same before and after a pick posed the mesh for another instance`, async () => {
    await engineWith(backend, async (engine, frame) => {
      const scene: Scene = await engine.createScene({ meshes: [lifted()], materials: [{}], statics: [{ mesh: 0 }] }, { maxInstances: 16 });
      scene.add(0, { position: [-4, 0, 0], morphWeights: [1] });
      const still = scene.add(0, { position: [4, 0, 0], morphWeights: [0] });
      frame(scene);
      const camera = engine.createCamera({ projection: 'orthographic', height: 16 });
      lookAt(camera, 0, 0, 20, 0, 0, 0);
      camera.aspect = 1;
      const canvas = new EditingCanvasFake();
      canvas.clientWidth = canvas.clientHeight = canvas.width = canvas.height = 800;
      // 16 m over 800 px: 50 px a metre, the world's origin in the middle. A rectangle of 60 px round (x, 0).
      const ask = (x: number): [number, number] => {
        const r = selectRect(scene, { camera, canvas, rect: { x: 370 + x * 50, y: 370, width: 60, height: 60 } });
        return [r.objects.length, r.statics.length];
      };
      const before = [ask(4), ask(0)];
      assert.deepEqual(before, [[1, 0], [0, 1]]);
      assert.equal(selectRect(scene, { camera, canvas, rect: { x: 570, y: 370, width: 60, height: 60 } }).objects[0], still);
      // The pick tests the lifted instance, so the picker's vertices now stand 5 m above the box.
      assert.ok(scene.pick(new Float32Array([-4, 5, 20, 0, 0, -1]), createMeshHit()));
      assert.deepEqual([ask(4), ask(0)], before);
    });
  });
}
