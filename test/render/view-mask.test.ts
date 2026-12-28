// ViewList.setMask on both backends: a prepared list draws the new mask from the next frame as a list prepared with it
// would, keeps its targets, histories and pipelines, and refuses what it cannot draw without changing anything.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type ViewList } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { measureFrameAllocations } from '../support/frame-allocations.ts';
import { installFakeWebGpu } from './fakes.ts';

const triangle = buildMesh({ name: 'triangle', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': setMask keeps targets, histories and pipelines and draws what the mask admits', async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    try {
      // The second material shows the view target: a camera admitting bit 8 samples target 0.
      const scene = await engine.createScene({
        textures: [{ usage: 'color', target: { width: 64, height: 32 } }],
        meshes: [triangle], materials: [{ unlit: true }, { unlit: true, colorTexture: 0 }],
        statics: [{ mesh: 0, visibility: 1 }, { mesh: 0, position: [0.2, 0, 0], visibility: 2 }],
      }, { mergeStatics: false });
      scene.add(0, { visibility: 4 });
      scene.add(0, { visibility: 8, materials: [1] });
      const portal = engine.createCamera(), camera = engine.createCamera();
      lookAt(portal, 0, 0, 4, 0, 0, 0); lookAt(camera, 0, 0, 4, 0, 0, 0);
      const specs = [{ camera: portal, destination: 0, mask: 7, temporalScale: 0.5 }, { camera, mask: 1, temporalScale: 1 }];
      let now = 0;
      const counts = (list: ViewList): number[] => {
        engine.frameViews(scene, list, now += 16);
        return [engine.stats.drawCalls, engine.stats.triangles];
      };
      /** A list prepared with these masks from the start draws this much. */
      const fresh = async (a: number, b: number): Promise<number[]> => {
        const list = await engine.prepareViews(scene, [{ ...specs[0], mask: a }, { ...specs[1], mask: b }]);
        counts(list);
        const out = counts(list);
        list.release();
        return out;
      };
      const views = await engine.prepareViews(scene, specs);
      for (let i = 0; i < 3; i++) counts(views);
      const bytes = [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
      const rects = views.rects;

      for (const [view, mask, age] of [[1, 3, 4], [1, 2, 5], [0, 1, 6], [1, -5, 7]] as const) {
        views.setMask(view, mask);
        assert.equal(views.views[view].mask, mask);
        const masks = [views.views[0].mask!, views.views[1].mask!] as const;
        const got = counts(views);
        assert.deepEqual([views.framesSince(0), views.framesSince(1)], [age, age], 'the histories go on');
        assert.deepEqual([engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes], bytes, 'nothing is made');
        assert.deepEqual(got, await fresh(...masks), `masks ${masks}`);
      }
      // -5 admits bit 8, so view 1 came to sample target 0: the list was planned again, rectangles as before.
      assert.notEqual(views.rects, rects);
      assert.deepEqual(views.rects, rects);

      // Refused, and nothing changed: a view sampling what it draws into, a wrong index, a bad mask, a released list.
      const before = counts(views);
      assert.throws(() => views.setMask(0, 9), /view 0 samples target 0, which it draws into/);
      for (const index of [2, -1, 0.5, NaN]) assert.throws(() => views.setMask(index, 1), /setMask: view .* out of range/);
      for (const mask of [1.5, NaN, 2 ** 32, '1' as unknown as number]) assert.throws(() => views.setMask(1, mask), /setMask: view 1: mask .* is not a 32-bit integer/);
      assert.deepEqual([views.views[0].mask, views.views[1].mask], [1, -5]);
      assert.deepEqual(counts(views), before);

      views.setMask(1, 1);
      const steady = measureFrameAllocations((frames) => { for (let n = 0; n < frames; n++) views.setMask(1, n & 1 ? 1 : 3); }, 8, { frames: 20_000 });
      assert.ok(steady.settled, `setMask allocates ${steady.perFrame.toFixed(2)} B a call`);

      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
      views.release();
      assert.throws(() => views.setMask(1, 1), /setMask: the view list was released/);
      const gone = await engine.prepareViews(scene, specs);
      scene.destroy();
      assert.throws(() => gone.setMask(1, 1), /setMask: the view list was released/);
    } finally {
      engine.destroy(); fake?.restore();
    }
  });
}
