// Portable hooks and scene edits (RFC 20 rung 1 with RFC 22): an editable scene's material set has room past its
// materials, so a hooked material's parameter block sits at the room's stride, which setHookParam writes; an edit
// that places a static with a hooked material draws it with the hook's pipelines, nothing compiled in a frame; a
// spawn with it takes the hook's variant.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { CUSTOM_VARIANT_FIRST } from '../../src/render/forward-variants.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { MATERIAL_FLOATS, REGION_HOOK } from '../../src/render/material-layout.ts';
import { installFakeWebGpu } from './fakes.ts';

const BEND: HookDesc = {
  name: 'bend', maxDisplacement: 1, castShadows: true, params: { k: 'f32' }, attributes: { bend: 'f32' },
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend * v.params.k, 0.0), v.normal, v.tangent); }',
};
const quad = (name: string, attributes: boolean, material: number) => buildMesh({
  name, positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3], material,
  ...(attributes ? { attributes: [{ name: 'bend', size: 1, values: [0, 0, 1, 1] }] } : {}),
});
const ground = buildMesh({ name: 'ground', positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}
async function publish(engine: Engine, scene: Scene, stage: (e: ReturnType<Scene['edit']>) => void, t: number): Promise<unknown> {
  const edit = scene.edit();
  stage(edit);
  const done = edit.commit();
  await settle();
  engine.frame(scene, engine.createCamera(), t);
  return done;
}

test('webgpu: hooked materials in an editable scene: the room\'s stride, an edited static, a spawn', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium' });
    const content = {
      meshes: [ground, quad('flag', true, 1), quad('bare', false, 0)],
      materials: [{ name: 'ground' }, { name: 'flag', hook: 'bend', hookParams: { k: 0.5 } }],
      statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 0, 0] }],
      lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { hooks: [BEND], editable: true } as SceneOptions);
    const gpu = scene.internal;
    const n = gpu.materials.count;
    assert.ok(n > 2, `the set has room past its materials (${n})`);
    // The parameter block of material 1 at the room's stride, which frame.counts.w carries.
    const block = (REGION_HOOK * n + 1) * MATERIAL_FLOATS;
    assert.equal(gpu.materials.data[block], 0.5);
    scene.materials[1].params.k = 0.75;
    assert.equal(gpu.materials.data[block], 0.75);
    engine.frame(scene, engine.createCamera(), 16);
    // An edit placing the hooked flag again: drawn, with the hook's pipelines.
    await publish(engine, scene, (e) => e.addStatics([{ mesh: 1, position: [3, 0, 0], group: 1 }]), 32);
    assert.equal(engine.stats.lateCompiles, 0);
    // A spawn with it takes the hook's variant.
    const h = scene.add(1, { materials: [1] });
    const items = (gpu as unknown as { dynamic: { firstItem: Uint32Array; itemVariant: Uint16Array } }).dynamic;
    assert.ok(items.itemVariant[items.firstItem[h.slot]] >= CUSTOM_VARIANT_FIRST, 'the spawn draws with the hook');
    h.remove();
    engine.frame(scene, engine.createCamera(), 48);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: an edit refuses a hooked material on a mesh without its attributes, as createScene does', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium' });
    const content = {
      meshes: [ground, quad('flag', true, 1), quad('bare', false, 0)],
      materials: [{ name: 'ground' }, { name: 'flag', hook: 'bend', hookParams: { k: 0.5 } }],
      statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 0, 0] }],
      lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { hooks: [BEND], editable: true, keepMergedSources: true } as SceneOptions);
    const gpu = scene.internal;
    engine.frame(scene, engine.createCamera(), 16);
    // The hook reads `bend`, which mesh 2 lacks: a static of it with the hooked material, and a mesh drawn with it, as createScene refuses them.
    // A frame after the commit, so that an edit wrongly accepted publishes and the check fails at once.
    const refused = async (stage: (e: ReturnType<Scene['edit']>) => void, message: RegExp): Promise<void> => {
      const edit = scene.edit();
      stage(edit);
      const rejected = assert.rejects(edit.commit(), message);
      await settle();
      engine.frame(scene, engine.createCamera(), 24);
      await rejected;
      edit.abort();
    };
    await refused((e) => e.addStatics([{ mesh: 2, materials: [1], group: 2 }]),
      /static 2: material 1 \(flag\): hook 'bend' reads vertex attribute bend \(f32\), which mesh bare does not have/);
    await refused((e) => e.addMeshes([quad('plain', false, 1)]), /mesh 3 \(plain\): material 1 \(flag\): hook 'bend' reads vertex attribute bend \(f32\)/);
    engine.frame(scene, engine.createCamera(), 40);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: once the scene\'s last hooked material goes, an added plain material takes its slot with fewer regions', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium' });
    const content = {
      meshes: [ground, quad('flag', true, 1), quad('bare', false, 0)],
      materials: [{ name: 'ground' }, { name: 'flag', hook: 'bend', hookParams: { k: 0.5 } }],
      statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 0, 0] }],
      lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { hooks: [BEND], editable: true, keepMergedSources: true } as SceneOptions);
    const gpu = scene.internal;
    engine.frame(scene, engine.createCamera(), 16);
    // The scene's last hooked material goes; a plain one added after needs fewer parameter regions than the set has,
    // takes its slot, and the hook's block there is zero again.
    await publish(engine, scene, (e) => e.removeStatics(0), 32);
    await publish(engine, scene, (e) => e.release({ meshes: [1], materials: [1] }), 48);
    let plain = -1;
    await publish(engine, scene, (e) => { plain = e.addMaterials([{ name: 'plain' }]); }, 64);
    const n = gpu.materials.count;
    assert.equal(gpu.materialSlot![plain], 1);
    assert.equal(gpu.materials.data[(REGION_HOOK * n + 1) * MATERIAL_FLOATS], 0);
    scene.add(2, { materials: [plain] });
    engine.frame(scene, engine.createCamera(), 80);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: an edit adds a hooked material with an occlusion map: it loses the map and takes the scene\'s shared texture', async (t) => {
  const fake = installFakeWebGpu();
  const warned = t.mock.method(console, 'warn', () => {});
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium' });
    // Binding 10 of group 1 is a hook's first texture: what each material's group gets there.
    const bound: unknown[] = [];
    const device = fake.device()!, create = device.createBindGroup.bind(device);
    device.createBindGroup = (d: GPUBindGroupDescriptor) => {
      for (const e of d.entries) if (e.binding === 10) bound.push(e.resource);
      return create(d);
    };
    const image = { width: 1, height: 1, data: new Uint8Array(4) };
    const tint: HookDesc = { name: 'tint', textures: ['table'], wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = textureSample(table, hookSampler, s.uv).rgb; return o; }' };
    const content = {
      textures: [{ name: 'table', usage: 'color', image }, { name: 'ao', usage: 'orm', image }],
      meshes: [ground], materials: [{ name: 'floor', hook: 'tint' }], statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { hooks: [tint], hookShared: { textures: { table: 0 } }, editable: true } as SceneOptions);
    engine.frame(scene, engine.createCamera(), 16);
    assert.ok(bound.length > 0);
    const shared = bound[0];
    bound.length = 0;
    await publish(engine, scene, (e) => { e.addMaterials([{ name: 'added', hook: 'tint', occlusion: { texture: 1 }, wrap: 'clamp' }]); }, 32);
    const texture = (v: unknown): unknown => (v as { texture: unknown }).texture;
    assert.deepEqual(bound.map(texture), [texture(shared)], 'the added material binds the shared texture');
    assert.match(String(warned.mock.calls.map((c) => c.arguments[0])), /'added' \(separate occlusion map\)/);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});
