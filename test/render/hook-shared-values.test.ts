// HookDesc.shared and setHookShared: values every hook of a scene shares, in blocks of the material table that each
// hook reads at its own place. examples/scene-depth-check's neighbour examples/hook-shared-check holds the pictures.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, setHookShared, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { MATERIAL_FLOATS, REGION_SHARED, SHARED_STRUCTS } from '../../src/render/material-layout.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const SWAY: HookDesc = {
  name: 'sway', maxDisplacement: 4, castShadows: true, shared: { gain: 'f32', tint: 'vec3f' },
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position * v.globals.gain, v.normal, v.tangent); }
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = s.globals.tint; return o; }`,
};
// Its values lie at other places of its own block: the layout is the hook's.
const GLOW: HookDesc = {
  name: 'glow', shared: { a: 'vec4f', b: 'vec4f', c: 'vec4f', d: 'vec4f', gain: 'f32' },
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = vec3f(s.globals.gain + s.globals.a.x + s.globals.d.w); return o; }',
};
const quad = (material: number) => buildMesh({ name: `quad${material}`, material, positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = () => ({
  meshes: [quad(0), quad(1)], materials: [{ name: 'a', hook: 'sway' }, { name: 'b', hook: 'glow' }], textures: [],
  statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [2, 0, 0] }],
  lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
}) as unknown as SceneContent;

/** The float of `name` in a hook's block: hooks take ids in registry order. */
const at = (scene: Scene, hook: number, offset: number): number => {
  const set = scene.internal.materials;
  return set.data[(REGION_SHARED * set.count + hook * SHARED_STRUCTS) * MATERIAL_FLOATS + offset];
};
const settle = async (): Promise<void> => { for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r)); };
const frame = (engine: Engine, scene: Scene, t: number): void => engine.frame(scene, engine.createCamera(), t);

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: values are laid out by hook, set by name in each, and kept through an edit that regrows the table`, async (t) => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const warned = t.mock.method(console, 'warn', () => {});
    try {
      const engine = await createEngine(fake?.canvas ?? new FakeCanvas(createFakeGl().gl, 64, 48).canvas, { backend, tier: 'medium' });
      const scene = await engine.createScene(content(), { hooks: [SWAY, GLOW], hookShared: { values: { gain: 2, tint: [0.25, 0.5, 1] } }, editable: true } as SceneOptions);
      assert.match(String(warned.mock.calls[0]?.arguments[0]), /nobody gave are 0: a, b, c, d/);
      // sway is hook 1: gain at float 0, tint from float 1, in the same vec4f. glow is hook 2: gain past its four vec4f.
      assert.deepEqual([at(scene, 1, 0), at(scene, 1, 1), at(scene, 1, 2), at(scene, 1, 3), at(scene, 2, 16)], [2, 0.25, 0.5, 1, 2]);
      frame(engine, scene, 16);
      const version = scene.internal.materials.version, values = { gain: 3 };
      setHookShared(scene, values);
      assert.deepEqual([at(scene, 1, 0), at(scene, 2, 16)], [3, 3]);
      assert.ok(scene.internal.materials.version > version);
      const after = scene.internal.materials.version;
      setHookShared(scene, values);
      assert.equal(scene.internal.materials.version, after, 'an unchanged value marks nothing');
      for (const [bad, message] of [
        [{ nope: 1 }, /no hook of the scene declares a shared value 'nope'/], [{ gain: [1, 2] }, /gain is a f32, which takes a number/],
        [{ gain: 5, tint: [1, 2, NaN] }, /not a finite number/],
      ] as const) assert.throws(() => setHookShared(scene, bad as never), message);
      assert.equal(at(scene, 1, 0), 3, 'a refused call writes nothing');
      // An edit that outgrows the table: a value set while it prepares is kept, at the block's new place.
      const count = scene.internal.materials.count;
      const edit = scene.edit();
      edit.addMaterials(Array.from({ length: count }, (_, i) => ({ name: `more${i}`, hook: 'glow' })));
      const done = edit.commit();
      setHookShared(scene, { gain: 7 });
      for (let k = 0; k < 60 && scene.internal.materials.count === count; k++) { await settle(); frame(engine, scene, 32 + k); }
      await done;
      assert.ok(scene.internal.materials.count > count);
      assert.deepEqual([at(scene, 1, 0), at(scene, 1, 3), at(scene, 2, 16)], [7, 1, 7]);
      frame(engine, scene, 200);
      assert.equal(engine.stats.lateCompiles, 0);
      if (fake) assert.deepEqual(fake.misuse, []);
      engine.destroy();
    } finally { fake?.restore(); }
  });
}

test('one name has one type in a scene, and a value no hook declares is refused at createScene', async (t) => {
  const fake = installFakeWebGpu();
  t.mock.method(console, 'warn', () => {});
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium' });
    const other: HookDesc = { name: 'other', shared: { gain: 'vec2f' }, wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' };
    await assert.rejects(engine.createScene(content(), { hooks: [SWAY, GLOW, other] } as SceneOptions), /shared value 'gain' is a f32 in hook 'sway' and a vec2f in hook 'other'/);
    await assert.rejects(engine.createScene(content(), { hooks: [SWAY, GLOW], hookShared: { values: { nope: 1 } } } as SceneOptions), /no hook of the scene declares a shared value 'nope'/);
    const plain = await engine.createScene({ meshes: [quad(0)], textures: [], materials: [{ name: 'p' }], statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [] } as unknown as SceneContent);
    assert.throws(() => setHookShared(plain, { gain: 1 }), /no hook of the scene declares shared values/);
    engine.destroy();
  } finally { fake.restore(); }
});
