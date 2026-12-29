// Materials given to createScene get their programs as it loads, placed or not: a hooked one, the shadow of a cut-out
// and the movers of a vertex hook under temporal antialiasing. An edit that later places one makes none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Scene } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const wall = (name: string) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: an edit that places a material of createScene makes no program`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    try {
      const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high' });
      engine.post.taa = true;
      const scene = await engine.createScene({
        meshes: [wall('wall')],
        materials: [{ name: 'plain' }, { name: 'glow', hook: 'glow' }, { name: 'leaves', alphaMode: 'mask' }, { name: 'bent', hook: 'bend' }],
        statics: [{ mesh: 0 }],
        lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }],
      }, {
        editable: true,
        hooks: [
          { name: 'glow', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = vec3f(1.0); return o; }' },
          { name: 'bend', castShadows: true, maxDisplacement: 0.1, wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, 0.1, 0.0), v.normal, v.tangent); }' },
        ],
      });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 8, 0, 0, 0);
      let now = 0;
      const settle = async (): Promise<void> => {
        for (let k = 0; k < 12; k++) { await new Promise((r) => setTimeout(r, 1)); engine.frame(scene, camera, now += 16); }
      };
      const commit = async (edit: ReturnType<Scene['edit']>): Promise<void> => {
        let done = false, error: unknown;
        edit.commit({ budgetMs: 1e9 }).then(() => { done = true; }, (e: unknown) => { done = true; error = e; });
        for (let k = 0; k < 500 && !done; k++) await settle();
        assert.equal(error, undefined);
        await settle();
      };
      await settle();
      // Past what a first edit makes of its own, whatever it places.
      const warm = scene.edit();
      warm.addStatics([{ mesh: 0, position: [2, 0, 0] }]);
      await commit(warm);
      const before = engine.stats.pipelines;
      const edit = scene.edit();
      edit.addStatics(['glow', 'leaves', 'bent'].map((material, i) => ({ mesh: 0, materials: [material], position: [i - 1, 2, 0] })));
      await commit(edit);
      for (const material of ['glow', 'leaves', 'bent']) scene.add('wall', { material });
      await settle();
      assert.equal(engine.stats.pipelines, before);
      assert.equal(engine.stats.lateCompiles, 0);
      engine.destroy();
      assert.deepEqual(fake !== null ? fake.misuse : gl!.misuse, []);
    } finally {
      fake?.restore();
    }
  });
}
