// A pipeline that a frame of temporal antialiasing asks for and nothing awaits (taa-frame.ts requested): a failure is
// told to the engine's error report once, naming the hook, and not after destroy.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { installFakeWebGpu } from './fakes.ts';

const WAVE: HookDesc = {
  name: 'wave', maxDisplacement: 1,
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }',
};
const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
const content: SceneContent = { meshes: [panel], textures: [], materials: [{ name: 'water', hook: 'wave' }], statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [] };
const settle = async (): Promise<void> => { for (let k = 0; k < 8; k++) await new Promise((r) => setImmediate(r)); };

for (const gone of [false, true]) {
  test(`webgpu: a moving hook's pipeline that does not compile ${gone ? 'after destroy is not reported' : 'is reported once'}`, async () => {
    const fake = installFakeWebGpu();
    try {
      const messages: string[] = [], onError = (message: string): void => { messages.push(message); };
      const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60, onError });
      // Loaded with TAA off: the first frame with it on asks for the hook's movers.
      const scene = await engine.createScene(content, { hooks: [WAVE] } as SceneOptions);
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const device = fake.device()!, make = device.createRenderPipelineAsync.bind(device), fails: (() => void)[] = [];
      device.createRenderPipelineAsync = (d: GPURenderPipelineDescriptor) => {
        if (!String(d.label).startsWith('post.taa.movers.hook')) return make(d);
        return new Promise<GPURenderPipeline>((_resolve, reject) => { fails.push(() => reject(new Error('no such luck'))); });
      };
      engine.post.taa = true;
      for (let k = 0; k < 6; k++) { engine.frame(scene, camera, 16 * k); await settle(); }
      assert.ok(fails.length > 0, 'the frame asked for the movers');
      if (gone) engine.destroy();
      for (const fail of fails) fail();
      await settle();
      if (!gone) {
        for (let k = 6; k < 9; k++) { engine.frame(scene, camera, 16 * k); await settle(); }
        assert.deepEqual(messages, ["engine.post.taa: could not make the pipeline of hook 'wave' for moving instances (pipeline post.taa.movers.hook1.static: no such luck)"]);
        engine.destroy();
      } else assert.deepEqual(messages, []);
    } finally {
      fake.restore();
    }
  });
}
