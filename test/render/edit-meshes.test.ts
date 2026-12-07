// Scene edits (RFC 22) on WebGPU, meshes: an added mesh is written into a vertex and an index range of the arena's
// pages (src/render/edit-webgpu.ts, arena-pages.ts) and takes an arena index of its own, past the build's merged
// meshes; spawn and meshIndex take its content index. A fresh build of the same mesh is the oracle for its tables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { MeshDesc } from '../../src/render/content-types.ts';
import { MESH_FLOATS } from '../../src/render/meshes.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, x: number): MeshDesc =>
  buildMesh({ name, positions: [x - 1, -1, 0, x + 1, -1, 0, x + 1, 1, 0, x - 1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] });
const tri = (name: string): MeshDesc => buildMesh({ name, positions: [0, 0, 0, 2, 0, 0, 0, 3, 1], indices: [0, 1, 2], uvs: [0, 0, 1, 0, 0, 1] });
// Mesh 0 placed once: the build merges it, and the merged mesh takes arena index 1.
const content = (): SceneContent => ({ meshes: [quad('floor', 0)], materials: [{ name: 'm' }], statics: [{ mesh: 0 }] });

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

test('webgpu: an added mesh goes into a page of the arena, takes an arena index past the merged ones, and spawns', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(), { editable: true });
    const gpu = scene.internal, arenaMeshes = gpu.arena.submeshCount.length;
    assert.equal(arenaMeshes, 2, 'the floor and its merged copy');
    const added = tri('spike');
    const edit = scene.edit();
    assert.equal(edit.addMeshes([added]), 1);
    const done = edit.commit();
    await settle();
    assert.equal(gpu.arena.submeshCount.length, 2, 'nothing changes before the publish point');
    engine.frame(scene, camera, 16);
    const report = await done;
    assert.equal(report.uploadBytes, added.vertices.byteLength + added.indices.byteLength);
    // Content index 1 is arena index 2; its row draws from page 1 (slot page × 2 + layout), whose start it takes.
    assert.deepEqual(gpu.meshArena, [0, 2]);
    assert.equal(scene.meshIndex('spike'), 1);
    const row = gpu.arena.firstGeometry[2];
    assert.deepEqual([gpu.arena.geometry.vertexSlot[row], gpu.arena.geometry.indexSlot[row], gpu.arena.geometry.baseVertex[row], gpu.arena.geometry.firstIndex[row]], [2, 2, 0, 0]);
    // Its tables are a fresh build's.
    const fresh = await engine.createScene({ meshes: [added], materials: [{ name: 'm' }] });
    const want = fresh.internal.arena;
    assert.deepEqual([...gpu.arena.meshInfo.subarray(2 * MESH_FLOATS, 3 * MESH_FLOATS)], [...want.meshInfo.subarray(0, MESH_FLOATS)]);
    assert.deepEqual([...gpu.arena.bounds.subarray(8, 12)], [...want.bounds.subarray(0, 4)]);
    assert.deepEqual([gpu.arena.cullRadius[2], gpu.arena.submeshCount[2], gpu.arena.geometry.indexCount[row]], [want.cullRadius[0], want.submeshCount[0], want.geometry.indexCount[0]]);
    fresh.destroy();
    // Spawned by its content index, drawn from the page.
    const h = scene.spawn(1, { position: [0, 0, -3] });
    assert.ok(scene.isAlive(h));
    engine.frame(scene, camera, 32);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a released added mesh gives its ranges back, and an emptied page goes at the publish point', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(), { editable: true });
    const edit = scene.edit();
    edit.addMeshes([tri('a'), tri('b')]);
    const added = edit.commit();
    await settle();
    engine.frame(scene, camera, 16);
    await added;
    const h = scene.spawn(1);
    // Released while an instance holds it: refused at the head of the queue.
    const early = scene.edit();
    early.release({ meshes: [1] });
    await assert.rejects(early.commit(), /mesh 1/);
    early.abort();
    scene.despawn(h);
    engine.frame(scene, camera, 32);
    const destroyed = fake.destroyed.buffer ?? 0;
    const free = scene.edit();
    free.release({ meshes: [1, 2] });
    const freed = free.commit();
    await settle();
    engine.frame(scene, camera, 48);
    await freed;
    // Both meshes were on page 1 of each pool, which is now empty: its vertex and index buffers are gone.
    assert.equal((fake.destroyed.buffer ?? 0) - destroyed, 2);
    assert.deepEqual(scene.internal.meshArena, [0, -1, -1]);
    assert.throws(() => scene.spawn(1), /spawn: mesh 1 is not in the scene/);
    assert.throws(() => scene.meshIndex('a'), /no mesh named a/);
    engine.frame(scene, camera, 64);
    // A material added after: its variants are compiled for the live meshes, past the released ones' places.
    const later = scene.edit();
    later.addMaterials([{ name: 'later', unlit: true }]);
    const added2 = later.commit();
    await settle();
    engine.frame(scene, camera, 80);
    await added2;
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a mesh with morph targets, a secondary UV set or vertex attributes of its own is refused by name', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene(content(), { editable: true });
    const base = tri('uv1');
    const edit = scene.edit();
    edit.addMeshes([{ ...base, secondaryUv: new Uint8Array(base.vertexCount * 8) }]);
    await assert.rejects(edit.commit(), /scene edit: mesh 1 \(uv1\) has a secondary UV set, which an edit does not add yet/);
    edit.abort();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a mesh added by a later edit lands after the first in its page, its rows moved there', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(), { editable: true });
    const publish = async (mesh: MeshDesc): Promise<void> => {
      const edit = scene.edit();
      edit.addMeshes([mesh]);
      const done = edit.commit();
      await settle();
      engine.frame(scene, camera, 16);
      await done;
    };
    const first = quad('first', 0), second = tri('second');
    await publish(first);
    await publish(second);
    const a = scene.internal.arena, row = a.firstGeometry[scene.internal.meshArena![2]];
    // After the first mesh's 4 vertices and its 6 uint16 indices (12 bytes, whole words).
    assert.deepEqual([a.geometry.vertexSlot[row], a.geometry.baseVertex[row], a.geometry.firstIndex[row], a.firstVertex[scene.internal.meshArena![2]]], [2, first.vertexCount, 6, first.vertexCount]);
    scene.spawn(1);
    scene.spawn(2);
    engine.frame(scene, camera, 32);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: an added mesh of a kind the scene had none of draws, its variants compiled as load work', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(), { editable: true });
    const painted = buildMesh({ name: 'painted', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], uvs: [0, 0, 1, 0, 0, 1], colors: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1] });
    const edit = scene.edit();
    edit.addMeshes([painted]);
    const done = edit.commit();
    await settle();
    engine.frame(scene, camera, 16);
    await done;
    scene.spawn(1);
    engine.frame(scene, camera, 32);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: an added mesh takes the bounds pad the build gave every mesh for its vertex hooks', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const sway = { name: 'sway', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, 0.1 * v.time, 0.0), v.normal, v.tangent); }', maxDisplacement: 2, castShadows: true };
    const swaying = { meshes: [quad('floor', 0)], materials: [{ name: 'm', hook: 'sway' }], statics: [{ mesh: 0 }] } as SceneContent;
    const scene = await engine.createScene(swaying, { editable: true, hooks: [sway] });
    const added = tri('spike');
    const edit = scene.edit();
    edit.addMeshes([added]);
    const done = edit.commit();
    await settle();
    engine.frame(scene, engine.createCamera(), 16);
    await done;
    const fresh = await engine.createScene({ meshes: [added], materials: [{ name: 'm', hook: 'sway' }] } as SceneContent, { hooks: [sway] });
    const a = scene.internal.arena, i = scene.internal.meshArena![1], want = fresh.internal.arena;
    assert.deepEqual([a.cullRadius[i], ...a.bounds.subarray(i * 4, i * 4 + 4), ...a.aabbs.subarray(i * 6, i * 6 + 6)], [want.cullRadius[0], ...want.bounds.subarray(0, 4), ...want.aabbs.subarray(0, 6)]);
    assert.ok(a.cullRadius[i] > 2, 'padded by the hook\'s 2 m');
    fresh.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
