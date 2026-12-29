// An edit that failed and is committed again after a later one published keeps its static indices, which then join the
// picker's placements behind higher ones (src/scene/mesh-picking.ts): a removed one of them must not be picked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { createMeshHit } from '../../src/scene/instance-transform.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const tile = (name: string) => ({ ...buildMesh({ name, positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] }), pick: true });

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a static of a retried edit, removed, is picked no more`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    try {
      const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high' });
      const scene = await engine.createScene({ meshes: [tile('tile'), tile('old')], materials: [{ name: 'm' }], statics: [{ mesh: 0 }] }, { editable: true });
      const camera = engine.createCamera(), hit = createMeshHit();
      let now = 0;
      const settle = async (commit: Promise<unknown>): Promise<boolean> => {
        let done = false;
        const out = commit.then(() => true, () => false).finally(() => { done = true; });
        for (let k = 0; k < 300 && !done; k++) { await new Promise((r) => setTimeout(r, 1)); engine.frame(scene, camera, now += 16); }
        return out;
      };
      const at = (x: number): number => (scene.pick(Float32Array.of(x, 5, 0, 0, -1, 0), hit) ? hit.staticIndex : -1);
      // The first edit releases a mesh that an instance takes up while it is prepared, so it fails.
      const first = scene.edit();
      const held = first.addStatics([{ mesh: 0, position: [10, 0, 0], group: 7 }]);
      first.release({ meshes: [1] });
      const failing = first.commit();
      const user = scene.add('old', { position: [0, 50, 0] });
      assert.equal(await settle(failing), false);
      const later = scene.edit();
      const higher = later.addStatics([{ mesh: 0, position: [20, 0, 0] }, { mesh: 0, position: [30, 0, 0] }]);
      assert.equal(await settle(later.commit()), true);
      user.remove();
      assert.equal(await settle(first.commit()), true);
      assert.deepEqual([at(10), at(20), at(30)], [held, higher, higher + 1]);
      const removal = scene.edit();
      removal.removeStatics(7);
      assert.equal(await settle(removal.commit()), true);
      assert.deepEqual([at(10), at(20), at(30)], [-1, higher, higher + 1]);
      engine.destroy();
      assert.deepEqual((fake ?? gl)!.misuse, []);
    } finally {
      fake?.restore();
    }
  });
}
