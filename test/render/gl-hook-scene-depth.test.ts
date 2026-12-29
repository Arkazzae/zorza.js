// WebGL 2: the scene depth of a hook that calls sceneDepthAt takes the unit after the hook's own textures, so the
// irradiance grid and the volumes' interval keep unit 31, whatever draws before the hook's draw or after it.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { UNIT_HOOK_TEXTURES } from '../../shaders/gl/forward-units.glsl.ts';
import { UNIT_IRRADIANCE_GRID } from '../../shaders/gl/irradiance-grid.glsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { IrradianceGridDesc } from '../../src/render/irradiance-grid.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { watchCompleteness } from '../gpu/gl-completeness.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const irradianceGrid: IrradianceGridDesc = {
  size: [2, 2, 2], bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, irradiance: new Float32Array(8 * 18).fill(0.5),
};
const gap = `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  let p = sceneProject(s.world);
  o.alpha = clamp(length(sceneWorldAt(p.xy / p.w, sceneDepthAt(p.xy / p.w)) - s.world), 0.0, 1.0);
  return o;
}`;

test('webgl2: a reader hook and an irradiance grid keep their own units', async () => {
  const fake = createFakeGl(), gl = fake.gl;
  const engine = await createEngine(new FakeCanvas(gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const content: SceneContent = {
    meshes: [panel],
    materials: [{ name: 'wall' }, { name: 'soft', hook: 'gap', alphaMode: 'blend' }, { name: 'veil', alphaMode: 'blend', alpha: 0.5 }],
    statics: [0, 1, 2].map((m) => ({ mesh: 0, position: [0, 0, m - 1] as [number, number, number], materials: [m] })),
    lights: [],
  };
  const scene = await engine.createScene(content, { hooks: [{ name: 'gap', wgsl: gap }], irradianceGrid });
  engine.frame(scene, camera, 16);
  fake.calls.length = 0;
  engine.frame(scene, camera, 32);

  const bound = new Map<number, unknown>();
  const draws: { grid: unknown; depth: unknown }[] = [];
  let unit = 0;
  for (const c of fake.calls) {
    if (c[0] === 'activeTexture') unit = (c[1] as number) - gl.TEXTURE0;
    if (c[0] === 'bindTexture') bound.set(unit, c[2]);
    if (c[0] === 'drawElementsInstanced') draws.push({ grid: bound.get(UNIT_IRRADIANCE_GRID), depth: bound.get(UNIT_HOOK_TEXTURES) });
  }
  assert.equal(draws.length, 3, 'the wall, the reader, the veil behind it in the draw order');
  assert.ok(draws[1].depth, 'the depth is bound for the reader');
  assert.notEqual(draws[1].depth, draws[1].grid);
  for (const d of draws) assert.equal(d.grid, draws[0].grid);
  assert.ok(draws[0].grid);
});

test('webgl2: after glass and a volume-faded surface, the reader hook still reads the depth', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] }), gl = fake.gl, watch = watchCompleteness(fake);
  const engine = await createEngine(new FakeCanvas(gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const content: SceneContent = {
    meshes: [panel],
    materials: [{ name: 'wall' }, { name: 'pane', glass: { transmission: 1, thickness: 0.3 } }, { name: 'haze', alphaMode: 'blend', alpha: 0.5, volumeFade: true },
      { name: 'soft', hook: 'gap', alphaMode: 'blend' }],
    statics: [0, 1, 2, 3].map((m) => ({ mesh: 0, position: [0, 0, m - 2] as [number, number, number], materials: [m] })),
    lights: [],
  };
  const scene = await engine.createScene(content, {
    hooks: [{ name: 'gap', wgsl: gap }], irradianceGrid,
    volumes: [{ position: [0, 0, 0], halfSize: [0.5, 0.5, 0.5], size: { width: 4, height: 4, depth: 4 }, medium: { scattering: [1, 1, 1], extinction: 1 } }],
  });
  engine.frame(scene, camera, 16);
  engine.frame(scene, camera, 32);
  watch.stop();
  assert.ok(watch.read.has('sceneDepthTex'), [...watch.read].join());
  assert.ok(watch.read.has('volumeInterval'), [...watch.read].join());
  assert.deepEqual([...watch.problems], []);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a reader hook on an instance of the first-person layer is left out and reported once`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const messages: string[] = [];
    try {
      const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(createFakeGl().gl, 64, 48).canvas,
        { backend, tier: 'medium', fixedDt: 1 / 60, onError: (m) => messages.push(m) });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const scene = await engine.createScene({ meshes: [panel], materials: [{ name: 'wall' }, { name: 'flash', hook: 'gap', alphaMode: 'additive' }],
        statics: [{ mesh: 0, position: [0, 0, -1] }] }, { hooks: [{ name: 'gap', wgsl: gap }], keepMergedSources: true });
      await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.9 });
      scene.add('panel', { visibility: 2, materials: [1] });
      engine.frame(scene, camera, 16);
      engine.frame(scene, camera, 32);
      assert.equal(messages.length, 1, messages.join('\n'));
      assert.match(messages[0], /hook 'gap' calls sceneDepthAt/);
    } finally { gpu?.restore(); }
  });
}
