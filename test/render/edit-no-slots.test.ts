// Scene edits (RFC 22): an edit whose statics are drawn as instances (all on WebGL 2; glass and volume-faded ones on
// WebGPU) needs free instance slots when it publishes, and publishing must not fail.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';
import { until } from '../support/until.ts';

beforeEach(holdEditTimer);

const quad = (name: string, material: number) => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], material,
});
const content: SceneContent = {
  meshes: [quad('wall', 0), quad('box', 0), quad('pane', 1)],
  materials: [{ name: 'grey' }, { name: 'glass', glass: { transmission: 0.9, thickness: 0.1 } }], statics: [{ mesh: 0 }],
};
const settle = async (): Promise<void> => { for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r)); };

// `late`: instances the game adds while the edit is prepared. An edit too big from the start is refused at once.
for (const [name, backend, add, late] of [
  ['more statics than free slots', 'webgl2', 10, 0],
  ['instances added while it prepares', 'webgl2', 4, 4],
  ['instances added while it prepares', 'webgpu', 4, 4],
] as const) {
  test(`${backend}: an edit with no instance slot left at its publish point is refused whole (${name})`, async (t) => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = fake === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const canvas = fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
    t.after(() => { engine.destroy(); fake?.restore(); });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content, { editable: true, maxInstances: 20 });
    for (let i = 0; i < 15; i++) scene.add(1, { position: [i, 0, 0] });
    let time = 0;
    const frame = async (): Promise<void> => { engine.frame(scene, camera, time += 16); await settle(); };
    await frame();
    const edit = scene.edit();
    edit.addStatics(Array.from({ length: add }, (_, i) => ({ mesh: 2, position: [i, 1, 0] })));
    let result = 'pending';
    edit.commit().then(() => { result = 'resolved'; }, (e: Error) => { result = e.message; });
    // Before the first frame after the commit: the edit is being prepared or waits to be published.
    await settle();
    for (let i = 0; i < late; i++) scene.add(1, { position: [i, 2, 0] });
    await until(() => result !== 'pending', frame);
    assert.match(result, /maxInstances/);
    assert.equal(scene.instancesAlive, 15 + late, 'nothing of the edit stayed');
    const next = scene.edit();
    next.addMaterials([{ name: 'later' }]);
    let done = false;
    const published = next.commit().finally(() => { done = true; });
    await until(() => done, frame);
    await published;
    assert.deepEqual(fake !== null ? fake.misuse : gl!.misuse, []);
  });
}
