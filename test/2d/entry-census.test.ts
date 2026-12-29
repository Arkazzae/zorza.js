// What the 2D renderer makes is released: ten rounds of making a scene, its textures and a target and letting them go
// leave as many GPU objects alive as the first did, and engine.destroy() leaves none. Counted on the fake backends.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D, type Engine2D } from '../../src/2d/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const census = (live: Iterable<{ readonly kind: string }>): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const object of live) counts[object.kind] = (counts[object.kind] ?? 0) + 1;
  return counts;
};

const OPTIONS = { blendModes: ['alpha', 'add'], emission: true } as const;

/** One round: textures, a target, sprites of every kind drawn into the target and onto the canvas, all let go. */
function round(engine: Engine2D, scene: ReturnType<Engine2D['createScene']>): void {
  const texture = engine.createTexture({ width: 4, height: 4, data: new Uint8Array(64).fill(200) });
  const target = engine.createRenderTarget(32, 32);
  const camera = engine.createCamera();
  const group = scene.addGroup();
  const items = [scene.addSprite({ texture }), scene.addSprite({ texture, x: 4, blend: 'add' }), scene.addLine({ x0: 0, y0: 0, x1: 8, y1: 8 })];
  const inner = group.addSprite({ texture, emission: 2 });
  engine.render(scene, camera, target);
  items.push(scene.addSprite({ texture: target, x: 8 }));
  engine.render(scene, camera);
  inner.remove();
  for (const item of items) item.remove();
  group.remove();
  engine.destroyTexture(texture);
  engine.destroyTexture(target);
  engine.render(scene, camera);
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const bloom of [false, true]) {
    for (const inOneScene of [false, true]) {
      const name = `${backend}: a 2D ${inOneScene ? 'scene\'s items and textures' : 'scene'}${bloom ? ' under bloom' : ''} go when removed`;
      test(name, async () => {
        const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
        const gpu = gl === null ? installFakeWebGpu() : null;
        const live = () => census((gl ?? gpu!).live);
        const warn = console.warn;
        console.warn = () => {};
        try {
          const engine = await createEngine2D(gl !== null ? new FakeCanvas(gl.gl, 64, 64).canvas : gpu!.canvas, { backend, renderTargets: true, ...(bloom ? { bloom: {} } : {}) });
          if (bloom) engine.setBloom(0.5);
          let kept = inOneScene ? engine.createScene(OPTIONS) : null, first: Record<string, number> | undefined;
          for (let k = 0; k < 10; k++) {
            const scene = kept ?? engine.createScene(OPTIONS);
            await scene.ready;
            round(engine, scene);
            if (kept === null) scene.destroy();
            await new Promise((resolve) => setTimeout(resolve, 1));
            if (first === undefined) first = live();
            else assert.deepEqual(live(), first, `round ${k + 1}`);
          }
          kept?.destroy();
          kept = null;
          engine.destroy();
          // The canvas keeps its two bloom textures until engine.destroy() destroys the device, which frees them; the
          // fake device frees nothing with itself.
          assert.deepEqual(live(), bloom && gpu !== null ? { texture: 2 } : {});
        } finally {
          console.warn = warn;
          gpu?.restore();
        }
      });
    }
  }
}
