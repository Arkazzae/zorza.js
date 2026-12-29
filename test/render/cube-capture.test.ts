import assert from 'node:assert/strict';
import test from 'node:test';

import { buildMesh } from '../../src/asset/geometry.ts';
import { CAPTURE_FACES, createCubeCapture } from '../../src/render/cube-capture.ts';
import { cubeDirection } from '../../src/render/environment.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { engineWith } from '../scene/engine-with.ts';

/** The world direction through normalized device coordinates (x right, y up) of a camera at the origin. */
function through(inverse: Float32Array, x: number, y: number): number[] {
  const at = (z: number): number[] => [0, 1, 2, 3].map((r) => inverse[r] * x + inverse[4 + r] * y + inverse[8 + r] * z + inverse[12 + r]);
  const near = at(1), far = at(0.5);
  const d = [0, 1, 2].map((i) => far[i] / far[3] - near[i] / near[3]);
  return d.map((v) => v / Math.hypot(...d));
}

test('each face camera, mirrored, looks where the cube map face of the environment code does', () => {
  const camera = createCamera({ fovY: Math.PI / 2, near: 0.1 });
  const want = new Float64Array(3);
  CAPTURE_FACES.forEach(([forward, up], face) => {
    camera.up.set(up);
    lookAt(camera, 0, 0, 0, forward[0], forward[1], forward[2]);
    updateCamera(camera, 1);
    for (const [sc, tc] of [[0, 0], [-0.9, -0.9], [0.9, -0.3], [0.2, 0.8]]) {
      // The capture's face texel (sc, tc), row 0 at tc −1, is the drawn pixel of the same row in the mirrored column:
      // the picture's x is −sc, and its top row (y +1) is tc −1.
      const got = through(camera.invViewProj, -sc, -tc);
      cubeDirection(want, face, sc, tc);
      got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-5, `face ${face} at ${sc},${tc}: ${got} != ${want}`));
    }
  });
});

test('createCubeCapture names what is wrong before it makes anything', async () => {
  const engine = { createEnvironment: () => assert.fail('nothing is made') };
  for (const [options, message] of [
    [{ size: 100 }, /size must be a power of two from 16 to 256/],
    [{ position: [0, NaN, 0] as const }, /position/],
    [{ near: 0 }, /near/],
    [{ mask: NaN }, /mask/],
    [{ maxRadiance: 1e9 }, /maxRadiance/],
  ] as const) {
    await assert.rejects(createCubeCapture(engine, options), message);
  }
});

test('attach refuses a scene with display-space fog before it makes anything on the GPU', async () => {
  const environment = { destroy: () => {} } as never;
  const capture = await createCubeCapture({ createEnvironment: async () => environment });
  // No renderer behind this scene: a capture that went on would fail on it with another message.
  const scene = { destroyed: false, internal: { host: [{ backend: 'webgpu' }, { time: 0, dt: 0, frame: 0 }], fog: { space: 'srgb' } } };
  await assert.rejects(capture.attach(scene), /display-space fog keeps.*use fog space 'hdr'/);
});

const CONTENT = {
  meshes: [buildMesh({ name: 'q', positions: [0, 0, -3, 1, 0, -3, 1, 1, -3], indices: [0, 1, 2], material: 0 })],
  materials: [{ name: 'm' }], statics: [{ mesh: 0 }],
};
const SMOKE = { smoke: { capacity: 16, rate: 100, life: 4, size: 0.5 } };
/** The parts of a scene's record a capture could disturb. */
const record = (scene: unknown): { effects: unknown; viewTargets: readonly unknown[] } =>
  (scene as { internal: { effects: unknown; viewTargets: readonly unknown[] } }).internal;

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`attaches to one scene wait their turn and leave the scene as it was, ${backend}`, async () => {
    await engineWith(backend, async (engine, frame) => {
      const a = await createCubeCapture(engine, { size: 16 }), b = await createCubeCapture(engine, { size: 16 });
      const scene = await engine.createScene(CONTENT, { particles: SMOKE });
      scene.addEmitter('smoke', { position: [0, 0, -2] });
      const { effects } = record(scene);
      assert.ok(effects !== null, 'the scene has particles');
      frame(scene);
      const draws = engine.stats.drawCalls;
      let pending = 2;
      const both = Promise.all([a, b].map((c) => c.attach(scene).finally(() => pending--)));
      both.catch(() => {}); // awaited below
      // Frames drawn while the attaches prepare show the whole scene, and nothing of it is borrowed meanwhile.
      // What each of those frames saw: whether the particles were on the scene, its targets and the frame's draws.
      const seen: [boolean, number, number][] = [];
      for (; pending > 0 && seen.length < 500;) {
        const here = record(scene), on = here.effects === effects, targets = here.viewTargets.length;
        frame(scene);
        seen.push([on, targets, engine.stats.drawCalls]);
        await new Promise((done) => setImmediate(done));
      }
      await both;
      assert.ok(seen.length > 0);
      assert.deepEqual(seen.filter(([on, targets, drawn]) => !on || targets !== 0 || drawn !== draws), []);
      assert.equal(record(scene).effects, effects);
      for (const capture of [a, b]) assert.equal(capture.update(), true);
      assert.equal(record(scene).effects, effects);
      assert.equal(record(scene).viewTargets.length, 0);
      scene.destroy();
      a.destroy();
      b.destroy();
    });
  });

  test(`a failed attach does not hold up the next, ${backend}`, async () => {
    await engineWith(backend, async (engine) => {
      const a = await createCubeCapture(engine, { size: 16 }), b = await createCubeCapture(engine, { size: 16 });
      const scene = await engine.createScene(CONTENT, { particles: SMOKE });
      const { effects } = record(scene);
      const first = a.attach(scene);
      const second = b.attach(scene);
      second.catch(() => {}); // awaited below
      a.destroy();
      await assert.rejects(first, /was destroyed while it was prepared/);
      await second;
      assert.equal(b.update(), true);
      assert.equal(record(scene).effects, effects);
      scene.destroy();
      b.destroy();
    });
  });
}
