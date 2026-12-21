// An engine on the fake WebGPU or WebGL 2 for scene tests, which must end without a call the fake counts as misuse.

import assert from 'node:assert/strict';
import { createEngine, type Scene } from '../../src/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

export async function engineWith(
  backend: 'webgpu' | 'webgl2', run: (engine: Awaited<ReturnType<typeof createEngine>>, frame: (scene: Scene) => void) => Promise<void>,
): Promise<void> {
  const fake = installFakeWebGpu();
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(backend === 'webgl2' ? new FakeCanvas(gl.gl, 640, 360).canvas : fake.canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
  try {
    const camera = engine.createCamera();
    let t = 0;
    await run(engine, (scene) => engine.frame(scene, camera, (t += 16)));
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
}
