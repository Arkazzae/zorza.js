// A scene's readiness follows from what it declares, not from how much a backend compiles for it: the same sequence
// of scenes is ready at once, or waits, on WebGPU and on WebGL 2 alike (docs/reference/api/2d.md, Scenes).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D, type Engine2D, type EngineOptions2D } from '../../src/2d/engine.ts';
import type { SceneOptions2D } from '../../src/2d/scene.ts';
import { createShapes, type ShapeBatchOptions2D } from '../../src/2d/shapes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

async function onBackend<T>(backend: 'webgpu' | 'webgl2', options: EngineOptions2D, run: (engine: Engine2D) => Promise<T>): Promise<T> {
  const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
  const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl().gl, 64, 48).canvas;
  const engine = await createEngine2D(canvas, { backend, ...options });
  try {
    return await run(engine);
  } finally {
    engine.destroy();
    gpu?.restore();
  }
}

/** Creates each scene and records whether it can render at once, then whether it renders once its ready settled. */
type Declared = Omit<SceneOptions2D, 'shapes'> & { shapes?: readonly ShapeBatchOptions2D[] };

async function readiness(engine: Engine2D, declarations: readonly Declared[]): Promise<string[]> {
  const camera = engine.createCamera();
  const seen: string[] = [];
  for (const declared of declarations) {
    // A batch belongs to one scene: each engine gets batches of its own.
    const { shapes, ...rest } = declared;
    const scene = engine.createScene({ ...rest, shapes: shapes?.map(o => createShapes(o)) });
    let now = 'renders at once';
    try {
      engine.render(scene, camera);
    } catch (error) {
      assert.match(String(error), /still compiling; await scene.ready/);
      now = 'waits';
    }
    await scene.ready;
    engine.render(scene, camera);
    seen.push(`${JSON.stringify(declared)}: ${now}`);
  }
  assert.equal(engine.stats.lateCompiles, 0);
  return seen;
}

const sequence: readonly Declared[] = [
  {},
  { blendModes: ['add'] },
  { blendModes: ['add'] },
  { blendModes: ['alpha', 'add'] },
  { blendModes: ['multiply'] },
  { emission: true },
  { emission: true, blendModes: ['add'] },
  { emission: true },
  { shapes: [{ capacity: 1 }] },
  { shapes: [{ capacity: 1, blend: 'add' }] },
  { shapes: [{ capacity: 2 }, { capacity: 1 }] },
  { colorMaps: ['r8'] },
  { colorMaps: ['r32float'] },
  { colorMaps: ['r16uint'], blendModes: ['add'] },
  { colorMaps: ['r8', 'r16uint'], blendModes: ['add'] },
  {},
];

test('2D scenes are ready at once, or wait, by what they declare, the same on WebGPU and WebGL 2', async () => {
  const spriteHooks = [{ name: 'tinted', wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { return i.tint; }' }];
  for (const options of [{}, { renderTargets: true }, { bloom: { strength: 0.5 } }, { spriteHooks }] satisfies EngineOptions2D[]) {
    const webgpu = await onBackend('webgpu', options, engine => readiness(engine, sequence));
    const webgl2 = await onBackend('webgl2', options, engine => readiness(engine, sequence));
    assert.deepEqual(webgl2, webgpu, JSON.stringify(options));
    assert.deepEqual(webgpu.map(line => line.endsWith('waits')), [
      false, true, false, false, true, true, true, false, true, true, false, true, false, true, true, false,
    ], 'a scene waits when it declares a variant that neither the engine nor a ready scene declared');
  }
});

test('2D: a scene that declares what an earlier scene still compiles waits for it on both backends', async () => {
  for (const backend of ['webgpu', 'webgl2'] as const) {
    await onBackend(backend, {}, async engine => {
      const first = engine.createScene({ blendModes: ['add'] });
      const second = engine.createScene({ blendModes: ['add'] });
      const camera = engine.createCamera();
      assert.throws(() => engine.render(second, camera), /still compiling/, backend);
      await Promise.all([first.ready, second.ready]);
      engine.render(second, camera);
      const third = engine.createScene({ blendModes: ['add'] });
      engine.render(third, camera);
    });
  }
});
