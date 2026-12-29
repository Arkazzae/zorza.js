// A WebGL 2 context lost while a view list is prepared: the refusal says so, as the other calls do.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

test('WebGL 2: prepareViews over a lost context says the context was lost', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'low', onError: () => {} });
  const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  const scene = await engine.createScene({ meshes: [mesh], materials: [{ name: 'stone' }], statics: [] });
  const gl = fake.gl as unknown as { createProgram: () => unknown };
  const create = gl.createProgram.bind(gl);
  // The first program a list makes is its temporal history's: the context goes while that is prepared.
  gl.createProgram = () => {
    const made = create();
    if (!fake.lost) { fake.lost = true; canvas.dispatchEvent(new Event('webglcontextlost')); }
    return made;
  };
  await assert.rejects(engine.prepareViews(scene, [{ camera: engine.createCamera(), temporalScale: 1 }]),
    { name: 'EngineError', message: /^prepareViews: The WebGL 2 context is lost\. Destroy the engine and recreate it after restoration\./ });
  engine.destroy();
});
