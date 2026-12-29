// A hook's helper named like a declaration of an optional part of the engine's shaders (fog, a cutoff's fade, decals,
// ...) is refused by name at load, on both backends, whether the scene has the part or not.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const NAMES = ['fogFactor', 'orderedDither', 'volumeFade', 'lampArea', 'decalData', 'roomSample', 'materialSample', 'roomData', 'roomProbes', 'prev', 'pixelOf'];
const quad = buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] });
const content: SceneContent = { meshes: [quad], materials: [{ name: 'm', hook: 'mine' }], statics: [{ mesh: 0, position: [0, 0, 0] }] };
const options = (name: string): SceneOptions => ({
  hooks: [{ name: 'mine', wgsl: `fn ${name}(x: f32) -> f32 { return x; }\nfn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * ${name}(1.0); return o; }` }],
}) as SceneOptions;
const refused = (name: string): RegExp => new RegExp(`hook mine: 1:\\d+: '${name}' is a name of the engine's shaders; rename it`);

test('webgpu: a helper with a name of an optional part is refused by name', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, {});
    for (const name of NAMES) await assert.rejects(engine.createScene(content, options(name)), refused(name));
    (await engine.createScene(content, options('mineOwn'))).destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgl2: a helper with a name of an optional part is refused by name', async () => {
  const fake = createFakeGl();
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2' });
  for (const name of NAMES) await assert.rejects(engine.createScene(content, options(name)), refused(name));
  (await engine.createScene(content, options('mineOwn'))).destroy();
  engine.destroy();
});
