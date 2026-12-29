// Frame sets with a group 0 of their own (src/render/frame-extension.ts): two extensions on one scene, taken one after
// the other and at once, both end up in its set, its group and its modules, and the scene's own group stays.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { extendFrame, type FrameExtension } from '../../src/render/frame-extension.ts';
import type { RenderScene } from '../../src/render/renderer.ts';
import type { WebGpuBackend } from '../../src/render/webgpu-backend.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content: SceneContent = { meshes: [quad], materials: [{ name: 'a' }], textures: [], lights: [], statics: [{ mesh: 0 }] };

const extension = (bit: number, name: string, binding: number): FrameExtension => ({
  bit, name, label: name,
  bindings: [{ binding, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
  module: (_label, code) => `${code}\n// ${name}`,
});

for (const together of [false, true]) {
  test(`two extensions of group 0 on one scene, ${together ? 'at once' : 'one after the other'}`, async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      const scene = await engine.createScene(content);
      const internal = scene.internal as unknown as RenderScene;
      const r = ((scene.internal as unknown as { host: [WebGpuBackend] }).host[0]).renderer;
      const device = fake.device()!, modules: string[] = [], groups: GPUBindGroupDescriptor[] = [];
      const module = device.createShaderModule.bind(device), group = device.createBindGroup.bind(device);
      device.createShaderModule = (d) => { modules.push(d.code); return module(d); };
      device.createBindGroup = (d) => { groups.push(d); return group(d); };
      const own = internal.frameBindGroup, set = internal.frameSet;
      const uniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM });
      const take = (x: FrameExtension): Promise<void> =>
        extendFrame(r, internal, x, () => [{ binding: x.bindings[0].binding, resource: { buffer: uniform } }], 'take', 'a uniform');
      const a = extension(1 << 21, 'first', 20), b = extension(1 << 22, 'second', 21);
      if (together) await Promise.all([take(a), take(b)]);
      else { await take(a); await take(b); }
      assert.equal(internal.frameSet, set | a.bit | b.bit);
      assert.equal(internal.frameBindGroup, own);
      const last = groups.filter((d) => d.label === 'frame.extended').at(-1)!;
      assert.deepEqual([...last.entries].map((e) => e.binding).sort((x, y) => x - y), [...internal.frameEntries.map((e) => e.binding), 20, 21]);
      // In the order of the bits, whichever came first.
      assert.ok(modules.some((code) => code.endsWith('// first\n// second')));
      engine.frame(scene, engine.createCamera(), 16);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
      scene.destroy();
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally {
      fake.restore();
    }
  });
}
