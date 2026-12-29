// A flip selects a different geometry and pipeline, without changing the user hook.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { resolveContent } from '../../src/render/content-defaults.ts';
import { planStretch, createFeatureTable, forwardVariantsFor, variantHook, variantWord } from '../../src/render/forward-variants.ts';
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

test('fixed placements prune unreachable variants and retain submesh overrides and both winding signs', async () => {
  const mesh = { ...panel, submeshes: [panel.submeshes[0], { ...panel.submeshes[0], material: 2 }] };
  const content = resolveContent({
    meshes: [mesh], materials: [...materials, { name: 'other' }, { name: 'unused' }],
    statics: [
      { mesh: 0, scale: [-2, 1, 1], materials: [1, 2] },
      { mesh: 0, scale: [2, -1, -1] },
    ],
  });
  const gpu = () => false;
  const fixed = await planStretch(content, { mergeStatics: false }, gpu);
  assert.deepEqual([...fixed.stretchMaterials!], [1, 2, 3, 0]);
  const gl = await planStretch(content, { stretch: 'static' }, null);
  assert.deepEqual([...gl.stretchMaterials!], [1, 3, 3, 0], 'GL initializes the regular row before applying a mirror');
  const fp = { features: createFeatureTable() };
  const variants = forwardVariantsFor(content, fp, null, fixed.twins, false, [0, 1, 0, 2], fixed.stretchMaterials);
  const hooked = [...variants].filter(v => variantHook(fp.features, v) !== 0);
  assert.equal(hooked.length, 3, 'two ordinary hook variants plus the one reachable mirrored variant');
  assert.equal(hooked.filter(v => (variantWord(fp.features, v) & FEATURE_MIRROR) !== 0).length, 1);
  assert.equal((await planStretch(content, {}, null)).stretchMaterials, undefined, 'legacy GL batching');
  assert.equal((await planStretch(content, { mergeStatics: false, editable: true }, gpu)).stretchMaterials, undefined);
  assert.equal((await planStretch({ ...content, meshes: [{ ...mesh, stretch: true }] }, {}, gpu)).stretchMaterials, undefined);
  assert.equal((await planStretch(content, { mergeStatics: false }, () => true)).stretchMaterials, undefined, 'spawned glass');
});

test('a stretched wall with an attribute loads beside an empty list of hooks or shaders, as beside none', async () => {
  // A level passes the list it has, which may hold nothing: no hook is there to carry the attribute into a merged mesh.
  const wall = { meshes: [panel], materials: [{ name: 'plain' }], statics: [{ mesh: 0, scale: [1, 2, 1] as [number, number, number] }] };
  for (const options of [{}, { hooks: [] }, { shaders: [] }]) {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high' });
      const scene = await engine.createScene(wall, options);
      engine.frame(scene, engine.createCamera(), 16);
      assert.deepEqual(fake.misuse, [], JSON.stringify(options));
      engine.destroy();
    } finally {
      fake.restore();
    }
  }
});

test('the uniform scale fast path cannot bypass validation', async () => {
  for (const scale of [0, NaN, Infinity, -Infinity, [1, 0, 1]]) {
    const content = resolveContent({ meshes: [panel], statics: [{ mesh: 0, scale }] });
    await assert.rejects(planStretch(content, {}, null), /static 0: scale/);
  }
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': a fixed mirrored placement leaves ordinary spawns free to change material', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium' });
    try {
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const content = {
        meshes: [panel], materials,
        statics: [{ mesh: 0, scale: [-1, 2, 1] }, { mesh: 0, scale: 1 }],
        lights: [{ kind: 'directional' as const, direction: [0, -1, -1], intensity: 1, castShadows: true }],
      };
      const scene = await engine.createScene(content, { hooks: [lift], stretch: 'static', mergeStatics: false });
      const h = scene.add(0, { materials: [1] });
      const d = scene.internal.dynamic;
      const item = d.firstItem[h.slot];
      assert.equal(variantWord(d.features!, d.itemVariant[item]) & FEATURE_STRETCH, 0);
      engine.frame(scene, camera, 0);
      h.material = 0;
      engine.frame(scene, camera, 16);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.throws(() => h.scale.set(1, -2, 1), /stretch: true/);
      // The next scene on the same engine can still request the previously omitted hook variants.
      const dynamic = await engine.createScene(content, { hooks: [lift], stretch: true, mergeStatics: false });
      dynamic.add(0, { materials: [1], scale: [-1, 1, 2] });
      engine.frame(dynamic, camera, 32);
      assert.equal(engine.stats.lateCompiles, 0);
      engine.frame(scene, camera, 48);
      assert.equal(engine.stats.lateCompiles, 0);
    } finally { engine.destroy(); gpu?.restore(); }
  });
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': changing winding preserves the override on a stretched mesh and vice versa', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium' });
    try {
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const scene = await engine.createScene({
        meshes: [{ ...panel, stretch: true }], materials,
        statics: [{ mesh: 0, materials: [1], position: [-1, 0, 0], scale: [-1, 2, 0.5] }],
        lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }],
      }, { hooks: [lift], dynamicCapacity: 1 });
      const h = scene.add(0, { materials: [1], scale: [-1, 2, 0.5] });
      const { dynamic: dyn, arena, materials: set } = scene.internal;
      let time = 0;
      function check(material: number, mirror: boolean) {
        const it = dyn.firstItem[h.slot], v = dyn.itemVariant[it];
        assert.equal(variantHook(dyn.features!, v), set.hookOf![material]);
        assert.equal(variantWord(dyn.features!, v) & (FEATURE_STRETCH | FEATURE_MIRROR), FEATURE_STRETCH | (mirror ? FEATURE_MIRROR : 0));
        assert.equal(dyn.itemGeometry[it], arena.twinGeometry[0] + Number(mirror));
        engine.frame(scene, camera, time += 16);
        assert.equal(engine.stats.lateCompiles, 0);
      }
      check(1, true);
      h.scale.set(-1, 2, -0.5);
      check(1, false);
      h.material = 0;
      check(0, false);
      h.scale.set(1, 2, -0.5);
      check(0, true);
      h.material = 1;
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

test('webgpu: a failed build cannot block later shadow variants or a retry', async () => {
  const gpu = installFakeWebGpu();
  const engine = await createEngine(gpu.canvas, { tier: 'high' });
  try {
    const content = {
      meshes: [panel], materials,
      statics: [{ mesh: 0, materials: [0], scale: [-1, 2, 1] }],
      lights: [{ kind: 'directional' as const, direction: [0, -1, -1], intensity: 1, castShadows: true }],
    };
    const opts = { hooks: [lift], mergeStatics: false };
    await assert.rejects(engine.createScene(content, {
      ...opts, stretch: true, irradianceGrid: {} as never,
    }), /reading 'length'/);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
      // (A grid without its counts fails where the hooks are registered and no depth pipeline is asked for yet.)
  // The failed build registered a stretched hook but did not build its depth pipeline. These fogged
    // words follow that gap. Retrying the first layout must also fill the missing slot.
    const fixed = await engine.createScene({
      ...content, statics: [...content.statics, { mesh: 0, materials: [1], scale: 1 }],
    }, { ...opts, fog: { density: 0.1 } });
    engine.frame(fixed, camera, 0);
    const retry = await engine.createScene(content, { ...opts, stretch: true });
    retry.add(0, { materials: [1], scale: [-1, 2, 1] });
    engine.frame(retry, camera, 16);
    assert.equal(engine.stats.lateCompiles, 0);
  } finally { engine.destroy(); gpu.restore(); }
});

// An edit replaces no mesh with stretch twins, so a mesh the build bakes into its chunk must be given none.
test('webgpu: a per-axis wall with a surface hook merges and takes no twins; with a vertex hook it keeps them', async () => {
  const wall = buildMesh({ name: 'wall', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], material: 1 });
  const tint: HookDesc = { name: 'tint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }' };
  const sway: HookDesc = { name: 'sway', maxDisplacement: 0.1, wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }' };
  for (const [hook, refused] of [[tint, false], [sway, true]] as const) {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high' });
      const scene = await engine.createScene(
        { meshes: [panel, wall], materials: [{ name: 'm' }, { name: 'it', hook: hook.name }], statics: [{ mesh: 1, scale: [1, 2, 1] }] },
        { editable: true, hooks: [tint, sway, lift] });
      const camera = engine.createCamera();
      const edit = scene.edit();
      edit.replaceMesh(1, wall);
      let said = 'never settled';
      edit.commit().then(() => { said = 'replaced'; }, (e: Error) => { said = e.message; });
      for (let k = 0; k < 300 && said === 'never settled'; k++) {
        engine.frame(scene, camera, k * 16);
        await new Promise<void>((resolve) => { setTimeout(resolve, 1); });
      }
      assert.match(said, refused ? /has stretch twins/ : /^replaced$/, hook.name);
      assert.deepEqual(fake.misuse, [], hook.name);
      engine.destroy();
    } finally {
      fake.restore();
    }
  }
});
