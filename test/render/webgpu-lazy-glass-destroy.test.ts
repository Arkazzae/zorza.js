// A destroy while the glass text is still loading (its own process: the text must not be there yet).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { installFakeWebGpu } from './fakes.ts';

const triangle = buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
const content = { meshes: [triangle], materials: [{ name: 'glass', glass: { transmission: 1 } }], statics: [{ mesh: 0 }] };

test('webgpu: destroying an engine while the glass text loads compiles nothing on the destroyed device', async () => {
  const gpu = installFakeWebGpu();
  const messages: string[] = [];
  const onError = (m: string): void => { messages.push(m); };
  try {
    // Every other module of the load first, so the glass text is the one import still to wait for.
    const first = await createEngine(gpu.canvas, { backend: 'webgpu', onError });
    await first.createScene({ ...content, materials: [{ name: 'plain' }] });
    first.destroy();
    const engine = await createEngine(gpu.canvas, { backend: 'webgpu', onError });
    const outcome = engine.createScene(content).then(() => null, (e: unknown) => e);
    // Eight turns in: past the point where the build issues its compiles if nothing held it for the text.
    for (let i = 0; i < 8; i++) await Promise.resolve();
    engine.destroy();
    assert.match(String(await outcome), /engine was destroyed/);
    // The text that was loading arrives after the refusal.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(gpu.misuse, []);
    assert.deepEqual([...gpu.live].map((x) => x.kind), []);
    assert.deepEqual(messages, []);
  } finally {
    gpu.restore();
  }
});
