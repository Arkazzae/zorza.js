import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type ViewList } from '../../src/engine.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const wall = buildMesh({ name: 'wall', positions: [-5, -6, 0, 5, -6, 0, 5, 6, 0, -5, 6, 0], indices: [0, 1, 2, 0, 2, 3] });
const gc = (globalThis as { gc?: () => void }).gc;
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    gc!();
  }
}

test('WebGPU: an attached upscaler releases destroyed scenes with a direct pass set aside', { skip: !gc && 'run with --expose-gc' }, async () => {
  const fake = installFakeWebGpu({ width: 64, height: 48 });
  const engine = await createEngine(fake.canvas, { tier: 'high', msaa: 1, fixedDt: 1 / 60 });
  try {
    const main = await engine.createScene({ meshes: [wall] });
    const up = await createUpscaler(main);
    const camera = engine.createCamera(), refs: WeakRef<object>[] = [];
    let time = 0;
    engine.post.directOutput = true;
    for (let i = 0; i < 3; i++) {
      const scene = await engine.createScene({ meshes: [wall] });
      for (let j = 0; j < 4; j++) engine.frame(scene, camera, time += 16);
      refs.push(new WeakRef(scene.internal));
      scene.destroy();
    }
    engine.frame(main, camera, time += 16);
    await settle();
    assert.equal(refs.filter((r) => r.deref() !== undefined).length, 0);
    up.remove();
    engine.frame(main, camera, time += 16);
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  for (const variant of ['taa', 'released views', 'scene-owned views'] as const) {
    test(`${backend} ${variant}: a destroyed scene's record is unreachable while the engine lives`, { skip: !gc && 'run with --expose-gc' }, async () => {
      const fakeGl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
      const fakeGpu = backend === 'webgpu' ? installFakeWebGpu() : null;
      const engine = await createEngine(fakeGl ? new FakeCanvas(fakeGl.gl, 64, 48).canvas : fakeGpu!.canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
      try {
        engine.post.taa = variant === 'taa';
        const camera = engine.createCamera({ position: [0, 0.5, 6], target: [0, 0.5, -5], near: 0.1, far: 100 });
        let record: WeakRef<object>;
        let views: ViewList | undefined;
        {
          const scene = await engine.createScene({ meshes: [wall] });
          for (let f = 0; f < 3; f++) engine.frame(scene, camera, 16 * (f + 1));
          if (variant !== 'taa') {
            views = await engine.prepareViews(scene, [{ camera, temporalScale: 1, rect: { x: 0, y: 0, width: 40, height: 40 } }]);
            engine.frameViews(scene, views, 100);
            if (variant === 'released views') views.release();
          }
          record = new WeakRef(scene.internal as object);
          scene.destroy();
        }
        if (fakeGl) fakeGl.calls.length = 0;
        await settle();
        assert.equal(record.deref() === undefined, true, 'the destroyed scene record is still reachable');
        if (views) assert.equal(views.released, true);
      } finally {
        engine.destroy();
        fakeGpu?.restore();
      }
    });
  }
}
