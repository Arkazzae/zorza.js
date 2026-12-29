// Scene edits (RFC 22) on WebGPU, meshes: an added mesh is written into a vertex and an index range of the arena's
// pages (src/render/edit-webgpu.ts, arena-pages.ts) and takes an arena index of its own, past the build's merged
// meshes; spawn and meshIndex take its content index. A fresh build of the same mesh is the oracle for its tables.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { MESH_FLOATS } from '../../src/render/meshes.ts';
import { INSTANCE_FLOATS, I_POS_SCALE, I_TINT } from '../../src/render/instance-layout.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { installFakeWebGpu } from './fakes.ts';
import { holdEditTimer } from '../support/edit-timer.ts';

// Each test publishes its edits at frames of its own and looks between the prepare and that frame.
beforeEach(holdEditTimer);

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
    assert.equal(edit.addMeshes([{ ...added, material: 'm' }]), 1);
    const done = edit.commit();
    await settle();
    assert.equal(gpu.arena.submeshCount.length, 2, 'nothing changes before the publish point');
    engine.frame(scene, camera, 16);
    const report = await done;
    assert.equal(report.uploadBytes, added.vertices.byteLength + added.indices.byteLength);
    // Content index 1 is arena index 2; its row draws from page 1 (slot page × 2 + layout), whose start it takes.
    assert.deepEqual(gpu.meshArena, [0, 2]);
    assert.equal(scene.internal.meshNames?.get('spike'), 1);
    const row = gpu.arena.firstGeometry[2];
    assert.deepEqual([gpu.arena.geometry.vertexSlot[row], gpu.arena.geometry.indexSlot[row], gpu.arena.geometry.baseVertex[row], gpu.arena.geometry.firstIndex[row]], [2, 2, 0, 0]);
    // Its tables are a fresh build's.
    const fresh = await engine.createScene({ meshes: [added], materials: [{ name: 'm' }] });
    const want = fresh.internal.arena;
    assert.deepEqual([...gpu.arena.meshInfo.subarray(2 * MESH_FLOATS, 3 * MESH_FLOATS)], [...want.meshInfo.subarray(0, MESH_FLOATS)]);
    assert.deepEqual([...gpu.arena.bounds.subarray(8, 12)], [...want.bounds.subarray(0, 4)]);
    assert.deepEqual([gpu.arena.cullRadius[2], gpu.arena.submeshCount[2], gpu.arena.geometry.indexCount[row]], [want.cullRadius[0], want.submeshCount[0], want.geometry.indexCount[0]]);
    fresh.destroy();
    const spike = scene.add('spike', { position: [0, 0, -3], material: 'm' });
    assert.equal(gpu.dynamic.mesh[spike.slot], 2);
    assert.equal(spike.material, 'm');
    const next = scene.edit();
    next.addStatics([{ mesh: spike, materials: ['m'] }]);
    next.abort();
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
    const h = scene.add(1);
    // Released while an instance holds it: refused at the head of the queue.
    const early = scene.edit();
    early.release({ meshes: [1] });
    await assert.rejects(early.commit(), /mesh 1/);
    early.abort();
    h.remove();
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
    assert.throws(() => scene.add(1), /spawn: mesh 1 is not in the scene/);
    assert.throws(() => scene.add('a'), /no mesh named a/);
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
    // A set that a material on the mesh reads; one nothing reads is left behind (second-uv-drops.test.ts).
    const texture = edit.addTextures([{ name: 'o', usage: 'orm', image: { width: 1, height: 1, data: new Uint8Array(4) } }]);
    const material = edit.addMaterials([{ name: 'o', ormTexture: texture, secondaryUv: ['orm'] }]);
    edit.addMeshes([{ ...base, submeshes: base.submeshes.map((s) => ({ ...s, material })), secondaryUv: new Uint8Array(base.vertexCount * 8) }]);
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
    scene.add(1);
    scene.add(2);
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
    scene.add(1);
    engine.frame(scene, camera, 32);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: an edited mesh keeps its raw bounds and its spawned instance gets the hook displacement', async () => {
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
    const dyn = scene.internal.dynamic, slot = scene.add(1).slot;
    assert.equal(dyn.cullRadius[slot], Math.fround(a.cullRadius[i] + 2));
    fresh.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

/** Two submeshes over the quad's two triangles, both with material 0. */
const pair = (name: string): MeshDesc => {
  const q = quad(name, 0);
  return { ...q, submeshes: [{ ...q.submeshes[0], indexCount: 3 }, { ...q.submeshes[0], firstIndex: 3, indexCount: 3 }] };
};

test('webgpu: a released added mesh gives its arena index and rows to the next meshes added', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(), { editable: true });
    const gpu = scene.internal;
    let t = 0;
    const publish = async (stage: (e: ReturnType<typeof scene.edit>) => void): Promise<void> => {
      const edit = scene.edit();
      stage(edit);
      const done = edit.commit();
      await settle();
      engine.frame(scene, camera, t += 16);
      await done;
    };
    let a = -1;
    await publish((e) => { a = e.addMeshes([pair('a')]); });
    const at = gpu.meshArena![a], rows = gpu.arena.geometry.count, first = gpu.arena.firstGeometry[at];
    assert.equal(gpu.arena.submeshCount[at], 2);
    scene.add(a).remove();
    await publish((e) => e.release({ meshes: [a] }));
    // A mesh of one submesh takes the index and the first of the two rows; the next takes the other row and a new index.
    let b = -1, c = -1;
    await publish((e) => { b = e.addMeshes([tri('b'), tri('c')]); c = b + 1; });
    assert.equal(gpu.meshArena![b], at);
    assert.equal(gpu.arena.firstGeometry[at], first);
    assert.equal(gpu.arena.firstGeometry[gpu.meshArena![c]], first + 1);
    assert.equal(gpu.arena.geometry.count, rows, 'no row added');
    assert.deepEqual([gpu.arena.geometry.mesh[first], gpu.arena.geometry.mesh[first + 1]], [at, gpu.meshArena![c]]);
    assert.equal(gpu.arena.submeshCount[at], 1);
    // Both draw, and a spawn of the mesh in the reused index takes its own items, not the released mesh's.
    scene.add(b);
    scene.add(c);
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a hundred levels loaded and released take no more arena entries or rows than the first', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(), { editable: true });
    const gpu = scene.internal;
    let t = 0, peak: [number, number] | null = null;
    const publish = async (stage: (e: ReturnType<typeof scene.edit>) => void): Promise<void> => {
      const edit = scene.edit();
      stage(edit);
      const done = edit.commit();
      await settle();
      engine.frame(scene, camera, t += 16);
      await done;
    };
    for (let k = 0; k < 100; k++) {
      // A level: a mesh placed twice (instanced) and a mesh placed once (merged into its chunk).
      await publish((e) => {
        const m = e.addMeshes([quad(`q${k}`, 0), tri(`t${k}`)], { group: 1 });
        e.addStatics([{ mesh: m, position: [k % 3, 0, 0], group: 1 }, { mesh: m, position: [5, 0, 0], group: 1 }, { mesh: m + 1, position: [9, 0, 0], group: 1 }]);
      });
      const now: [number, number] = [gpu.arena.submeshCount.length, gpu.arena.geometry.count];
      peak ??= now;
      assert.ok(now[0] <= peak[0] + 2 && now[1] <= peak[1] + 2, `level ${k}: ${now} against ${peak}`);
      await publish((e) => e.releaseGroup(1));
    }
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a spawn of a mesh in a released mesh\'s arena index writes its own records, not the released one\'s', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(), { editable: true });
    const gpu = scene.internal;
    let t = 0;
    const publish = async (stage: (e: ReturnType<typeof scene.edit>) => void): Promise<void> => {
      const edit = scene.edit();
      stage(edit);
      const done = edit.commit();
      await settle();
      engine.frame(scene, camera, t += 16);
      await done;
    };
    let a = -1, b = -1;
    await publish((e) => { a = e.addMeshes([tri('a')]); });
    scene.add(a).remove();
    engine.frame(scene, camera, t += 16);
    await publish((e) => e.release({ meshes: [a] }));
    // Another mesh of one submesh and the same material, in the same index and row, positioned elsewhere.
    await publish((e) => { b = e.addMeshes([quad('b', 40)]); });
    const at = gpu.meshArena![b];
    assert.equal(at, 2);
    const h = scene.add(b), it = gpu.dynamic.firstItem[h.slot];
    const record = gpu.dynamic.records.subarray(it * INSTANCE_FLOATS + I_POS_SCALE, it * INSTANCE_FLOATS + I_POS_SCALE + 3);
    assert.deepEqual([...record], [...gpu.arena.meshInfo.subarray(at * MESH_FLOATS, at * MESH_FLOATS + 3)]);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a replaced mesh keeps its index and rows; live instances take its new mesh info and keep their tint', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene({ ...content(), meshes: [{ ...quad('floor', 0), pick: true }] }, { editable: true });
    const gpu = scene.internal;
    let t = 0;
    const publish = async (stage: (e: ReturnType<typeof scene.edit>) => void) => {
      const edit = scene.edit();
      stage(edit);
      const done = edit.commit();
      await settle();
      engine.frame(scene, camera, t += 16);
      return done;
    };
    let a = -1;
    await publish((e) => { a = e.addMeshes([tri('a')]); });
    const at = gpu.meshArena![a], first = gpu.arena.firstGeometry[at], rows = gpu.arena.geometry.count, ranges = gpu.edits!.meshRanges[a];
    const h = scene.add(a, { tint: [0.5, 0.25, 1, 1] });
    // A bigger triangle far off: other vertices, another box, and so other dequantisation in the records.
    const big = buildMesh({ name: 'a', positions: [10, 0, 0, 30, 0, 0, 10, 20, 5], indices: [0, 1, 2], uvs: [0, 0, 1, 0, 0, 1] });
    const report = await publish((e) => e.replaceMesh(a, big));
    assert.equal(report.uploadBytes, big.vertices.byteLength + big.indices.byteLength);
    assert.deepEqual([gpu.meshArena![a], gpu.arena.firstGeometry[at], gpu.arena.geometry.count], [at, first, rows], 'the same index and rows');
    assert.notEqual(gpu.edits!.meshRanges[a], ranges, 'ranges of its own, the old ones given back');
    const it = gpu.dynamic.firstItem[h.slot], o = it * INSTANCE_FLOATS;
    assert.deepEqual([...gpu.dynamic.records.subarray(o + I_POS_SCALE, o + I_POS_SCALE + 3)], [...gpu.arena.meshInfo.subarray(at * MESH_FLOATS, at * MESH_FLOATS + 3)]);
    assert.deepEqual([...gpu.dynamic.records.subarray(o + I_TINT, o + I_TINT + 4)], [0.5, 0.25, 1, 1], 'the tint kept');
    engine.frame(scene, camera, t += 16);
    // A build mesh placed once (merged) and picked: its chunk is recorded again, and a pick finds the new floor.
    const bundles = [...gpu.world.opaqueBundles];
    const raised = buildMesh({ name: 'floor', positions: [-1, -1, 2, 1, -1, 2, 1, 1, 2, -1, 1, 2], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] });
    await publish((e) => e.replaceMesh(0, raised));
    assert.ok(gpu.world.opaqueBundles.some((b, c) => b !== null && b !== bundles[c]), 'the floor\'s chunk recorded again');
    const hit = createMeshHit();
    assert.ok(scene.pick([0, 0, 10, 0, 0, -1], hit));
    assert.ok(Math.abs(hit.point[2] - 2) < 1e-3, `the floor at z ${hit.point[2]}`);
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: an edit that releases the only mesh on a page and adds another keeps the page, the old bytes freed at the publish point', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(), { editable: true });
    const gpu = scene.internal;
    let t = 0;
    const publish = async (stage: (e: ReturnType<typeof scene.edit>) => void) => {
      const edit = scene.edit();
      stage(edit);
      const done = edit.commit();
      await settle();
      engine.frame(scene, camera, t += 16);
      return done;
    };
    let a = -1, b = -1;
    await publish((e) => { a = e.addMeshes([tri('a')]); });
    const page = gpu.edits!.vertexPages[2], at = gpu.edits!.meshRanges[a]!;
    // The only mesh on page 1 released and another added in one edit: the frames before the publish point still draw
    // the released mesh's bytes, so the added one goes beside them, and page 1 stays.
    await publish((e) => { e.release({ meshes: [a] }); b = e.addMeshes([tri('b')]); });
    const placed = gpu.edits!.meshRanges[b]!;
    assert.equal(placed.vertex.page, 1);
    assert.ok(placed.vertex.offset >= at.vertex.offset + at.vertex.size, 'past the released mesh\'s bytes');
    assert.equal(gpu.edits!.vertexPages[2], page);
    // Freed now: the next mesh takes the released one's range.
    let c = -1;
    await publish((e) => { c = e.addMeshes([tri('c')]); });
    assert.deepEqual(gpu.edits!.meshRanges[c]!.vertex, at.vertex);
    scene.add(b);
    scene.add(c);
    engine.frame(scene, camera, t += 16);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
