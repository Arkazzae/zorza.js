// A flip selects a different geometry and pipeline, without changing the user hook.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { variantHook, variantWord } from '../../src/render/forward-variants.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { FEATURE_MIRROR, FEATURE_STRETCH } from '../../src/render/materials.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({
  name: 'panel', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2],
  attributes: [{ name: 'amount', size: 1, values: [0.25, 0.5, 1] }],
});
const lift: HookDesc = {
  name: 'lift', attributes: { amount: 'f32' }, maxDisplacement: 0.25, castShadows: true,
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.amount * 0.25, 0.0), v.normal, v.tangent); }',
};
const materials = [{ name: 'plain' }, { name: 'lifted', hook: 'lift' }];

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': changing winding preserves the override on a stretched mesh and vice versa', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium' });
    try {
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const scene = await engine.createScene({
        meshes: [panel], materials,
        statics: [{ mesh: 0, materials: [1], position: [-1, 0, 0], scale: [-1, 2, 0.5] }],
        lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }],
      }, { hooks: [lift], stretch: [0], dynamicCapacity: 1 });
      const h = scene.spawn(0, { materials: [1], scale: [-1, 2, 0.5] });
      const { dynamic: dyn, arena, materials: set } = scene.internal;
      let time = 0;
      function check(material: number, mirror: boolean) {
        const it = dyn.firstItem[h & dyn.slotMask], v = dyn.itemVariant[it];
        assert.equal(variantHook(dyn.features!, v), set.hookOf![material]);
        assert.equal(variantWord(dyn.features!, v) & (FEATURE_STRETCH | FEATURE_MIRROR), FEATURE_STRETCH | (mirror ? FEATURE_MIRROR : 0));
        assert.equal(dyn.itemGeometry[it], arena.twinGeometry[0] + Number(mirror));
        engine.frame(scene, camera, time += 16);
        assert.equal(engine.stats.lateCompiles, 0);
      }
      check(1, true);
      scene.setScale(h, -1, 2, -0.5);
      check(1, false);
      scene.setMaterial(h, 0);
      check(0, false);
      scene.setScale(h, 1, 2, -0.5);
      check(0, true);
      scene.setMaterial(h, 1);
      check(1, true);
    } finally { engine.destroy(); gpu?.restore(); }
  });
}

test('taa: a static vertex hook with per-axis scale invalidates velocity even with no dynamic stretch list', async () => {
  const gpu = installFakeWebGpu();
  const engine = await createEngine(gpu.canvas, { tier: 'high' });
  try {
    engine.post.taa = true;
    const scene = await engine.createScene({
      meshes: [panel], materials,
      statics: [{ mesh: 0, materials: [1], position: [0, 0, 0], scale: [-1, 2, 0.5] }],
    }, { hooks: [lift] });
    const dev = gpu.device() as unknown as {
      createCommandEncoder(...args: unknown[]): { beginRenderPass(p: { label?: string }): { setPipeline(q: { label?: string }): void } };
    };
    const seen: string[] = [];
    const encoder = dev.createCommandEncoder.bind(dev);
    dev.createCommandEncoder = (...args) => {
      const e = encoder(...args), begin = e.beginRenderPass.bind(e);
      e.beginRenderPass = p => {
        const pass = begin(p);
        if (p.label === 'taa movers') {
          const set = pass.setPipeline.bind(pass);
          pass.setPipeline = q => { seen.push(q.label!); set(q); };
        }
        return pass;
      };
      return e;
    };
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 0);
    engine.frame(scene, camera, 16);
    assert.ok(seen.some(label => label.startsWith('post.taa.movers.hook') && label.endsWith('.stretch.static')), seen.join());
  } finally { engine.destroy(); gpu.restore(); }
});
