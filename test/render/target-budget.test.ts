// The engine's target bytes (U2-5): whatever a game changes while it runs, coming back to a state takes what it took
// before. The bytes are the fake device's, counted by the engine from each texture's description.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type ViewList } from '../../src/engine.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const tick = (): Promise<void> => new Promise((r) => { setImmediate(r); });

for (const [name, msaa, upscaled] of [['the upscaler', 1, true], ['TAA', 1, false], ['TAA at the tier\'s 4x MSAA', undefined, false]] as const) {
  test(`target bytes with ${name}: 20 rounds of resizes, settings and new view lists end where they began`, async () => {
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { tier: 'high', msaa, fixedDt: 1 / 60 });
    try {
      engine.resize(320, 180, 1);
      engine.post.taa = !upscaled;
      const scene = await engine.createScene({
        meshes: [panel], materials: [{ name: 'grey' }], statics: [{ mesh: 0 }],
        textures: [{ name: 'map', usage: 'emissive', target: { width: 128, height: 128 } }],
      });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const upscaler = upscaled ? await createUpscaler(scene) : null;
      const temporal = upscaled ? {} : { temporalScale: 1 };
      const side = (x: number) => ({ camera, rect: { x, y: 0, width: 160, height: 180 }, ...temporal });
      const shapes = [[side(0), side(160)], [{ camera, ...temporal }, { camera, destination: 0, temporalScale: 0.5 }]];
      let now = 0;
      const frames = async (list: ViewList | null, n = 4): Promise<void> => {
        for (let i = 0; i < n; i++) {
          if (list === null) engine.frame(scene, camera, now += 16);
          else engine.frameViews(scene, list, now += 16);
          await tick();
        }
      };
      const bytes = () => [engine.stats.targetBytes, engine.stats.textureBytes, engine.stats.bufferBytes];
      const seen: number[][] = [];
      for (let round = 0; round < 20; round++) {
        const at: number[] = [];
        engine.resize(640, 360, 1);
        await frames(null);
        engine.resize(320, 180, 1);
        // The settings a game changes while it runs; the tier itself is fixed at createEngine.
        engine.post.taa = upscaled;
        engine.post.depthOfField = true;
        engine.post.renderScale = 0.75;
        if (upscaler) upscaler.enabled = false;
        await frames(null);
        engine.post.taa = !upscaled;
        engine.post.depthOfField = false;
        engine.post.renderScale = upscaled ? 0.5 : 1;
        if (upscaler) upscaler.enabled = true;
        for (const shape of shapes) {
          const list = await engine.prepareViews(scene, shape);
          await frames(list);
          at.push(engine.stats.targetBytes);
          list.release();
        }
        await frames(null);
        seen.push([...at, ...bytes()]);
      }
      // The first round leaves what the engine keeps for good: pipelines, tables, the lists' shared targets.
      for (let round = 2; round < seen.length; round++) assert.deepEqual(seen[round], seen[1], `round ${round}`);
      if (upscaler) assert.equal(upscaler.active, true);
      assert.deepEqual([fake.misuse, engine.stats.gpuErrors], [[], 0]);
    } finally {
      engine.destroy();
      fake.restore();
    }
    assert.equal(fake.live.size, 0, [...fake.live].map((r) => r.label).join());
  });
}
