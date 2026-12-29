// A spawn that is refused changes nothing: a hooked material on a mesh without the attribute it reads used to be
// refused while the items were written, after the slot was taken.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const hook: HookDesc = {
  name: 'hs', attributes: { a: 'f32' },
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.attributes.a; return o; }',
  glsl: 'SurfaceHookIn surface(SurfaceHookIn s) { s.base *= s.attributes.a; return s; }',
} as HookDesc;
const tri = (name: string, material: number, attribute: boolean, times = 1) => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: Array.from({ length: times }, () => [0, 1, 2]).flat(), material,
  ...(attribute ? { attributes: [{ name: 'a', size: 1, values: [1, 2, 3] }] } : {}),
});
const materials = [{ name: 'plain' }, { name: 'hooked', hook: 'hs' }];

for (const backend of ['webgpu', 'webgl2'] as const) {
  const scene = async (content: SceneContent, options: object) => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60, onError: () => {} });
    const made = await engine.createScene(content, { hooks: [hook], editable: true, ...options });
    let time = 0;
    const camera = engine.createCamera();
    return { scene: made, frame: () => engine.frame(made, camera, time += 16), end: () => { engine.destroy(); gpu?.restore(); } };
  };
  const slots = (s: Scene) => [s.internal.dynamic.count, s.internal.dynamic.alive];

  test(`${backend}: a refused add takes no slot, new or used, and the frames go on`, async () => {
    const r = await scene({ meshes: [tri('wall', 0, false), tri('own', 1, true, 2)], materials, statics: [{ mesh: 0 }] }, { keepMergedSources: true });
    try {
      r.frame();
      const refused = () => assert.throws(() => r.scene.add('wall', { materials: [1] }), /reads vertex attributes mesh/);
      const before = slots(r.scene);
      refused();
      assert.deepEqual(slots(r.scene), before);
      r.frame();
      const first = r.scene.add('wall');
      r.frame();
      first.remove();
      r.frame();
      const used = slots(r.scene);
      refused();
      assert.deepEqual(slots(r.scene), used);
      r.frame();
      r.scene.add('wall');
      assert.deepEqual(slots(r.scene), [used[0], used[1] + 1], 'into the slot that was free');
      r.frame();
    } finally { r.end(); }
  });

  test(`${backend}: after a refused add and a full rebuild, the draw list is that of a scene that never tried`, async () => {
    const drawn = async (tries: boolean) => {
      const r = await scene({ meshes: [tri('wall', 0, false), tri('own', 1, true, 2)], materials, statics: [{ mesh: 1 }] }, { keepMergedSources: true });
      try {
        r.frame();
        if (tries) assert.throws(() => r.scene.add('wall', { materials: [1], position: [0, 0, -3] }), /attributes mesh 0 \(wall\) does not have/);
        r.frame();
        for (let i = 0; i < 1200; i++) r.scene.add('wall', { position: [0, 0, -3 - i / 1000] });
        r.frame();
        r.frame();
        const set = r.scene.internal.dynamic;
        const order = [...set.drawOrder.subarray(0, set.visibleItems)].map(it => [set.itemInstance[it], set.itemGeometry[it], set.itemVariant[it]]);
        return { slots: slots(r.scene), draws: set.list.count, order };
      } finally { r.end(); }
    };
    const plain = await drawn(false);
    assert.ok(plain.order.length >= 1200, `${plain.order.length} drawn`);
    assert.deepStrictEqual(await drawn(true), plain);
  });
}
