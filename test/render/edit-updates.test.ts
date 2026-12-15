// Scene edits (RFC 22) on WebGPU, vertex updates of mutable meshes (src/render/edit-updates.ts): only the changed runs
// of vertices go up, written at the publish point into the place the mesh's rows draw from, and the bounds, the
// shadow views and picking's copy follow. A hook that reads a changed vertex attribute gets the run in its stream.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh, type MeshRanges } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { installFakeWebGpu } from './fakes.ts';
import { holdEditTimer } from '../support/edit-timer.ts';

// Each test publishes its edits at frames of its own and looks between the prepare and that frame.
beforeEach(holdEditTimer);

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

const N = 9, SIZE = 8;
/** A terrain grid of N × N vertices over SIZE metres, heights from `height(x, z)`, quantised over a pinned box. */
function terrain(height: (x: number, z: number) => number, ranges?: MeshRanges): MeshDesc {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = (i / (N - 1)) * SIZE, z = (j / (N - 1)) * SIZE;
    positions.push(x, height(x, z), z);
    uvs.push(i / (N - 1), j / (N - 1));
  }
  for (let j = 0; j < N - 1; j++) for (let i = 0; i < N - 1; i++) {
    const a = j * N + i;
    indices.push(a, a + N, a + 1, a + 1, a + N, a + N + 1);
  }
  const box: MeshRanges = ranges ?? { aabbMin: [0, -2, 0], aabbMax: [SIZE, 2, SIZE], uvMin: [0, 0], uvMax: [1, 1] };
  return buildMesh({ name: 'terrain', positions, uvs, indices, mutable: true, ranges: box });
}
const flat = terrain(() => 0);
/** A bump of 1.5 m over the vertices within 1.5 m of (4, 4): rows 3–5 of the grid. */
const bumped = terrain((x, z) => (Math.hypot(x - 4, z - 4) <= 1.5 ? 1.5 : 0), flat);

/** Spies on queue.writeBuffer: label, offset and bytes of every write. */
/**
 * Records the queue's buffer writes, and in `denied` each write to a buffer made without COPY_DST, which WebGPU's
 * validation drops on a device (the fake device does not check usage): a hook stream made VERTEX-only dropped every
 * update. Each test asserts `denied` is empty.
 */
function spyWrites(device: GPUDevice): { label: string; offset: number; size: number }[] & { denied: string[] } {
  const writes = Object.assign([] as { label: string; offset: number; size: number }[], { denied: [] as string[] });
  const q = device.queue as unknown as { writeBuffer: (b: { label: string; usage: number }, o: number, d: ArrayBufferView, d0?: number, s?: number) => void };
  const write = q.writeBuffer.bind(q);
  q.writeBuffer = (b, o, d, d0, s) => {
    if ((b.usage & GPUBufferUsage.COPY_DST) === 0) writes.denied.push(b.label);
    writes.push({ label: b.label, offset: o, size: s ?? d.byteLength });
    write(b, o, d, d0, s);
  };
  return writes;
}

test('webgpu: a vertex update writes the changed runs where the mesh draws from, at the publish point; shadows and picking follow', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    // The terrain drawn as dynamic instances: a static placement is merged unless it asks not to be, and merging bakes
    // the vertices, so the ledger refuses an update of a mesh a static places that way.
    const content: SceneContent = {
      meshes: [flat], materials: [{ name: 'ground' }], statics: [],
      lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], color: [1, 1, 1], intensity: 2, castShadows: true }],
    };
    const scene = await engine.createScene(content, { editable: true, pick: { meshes: ['terrain'] } } as SceneOptions);
    const gpu = scene.internal;
    scene.spawn(0);
    scene.spawn(0, { position: [20, 0, 0] });
    engine.frame(scene, camera, 16);
    const bounds = [...gpu.arena.bounds.subarray(0, 4)];
    const ray = [4, 10, 4, 0, -1, 0], hit = createMeshHit();
    assert.ok(scene.pick(ray, hit));
    assert.ok(Math.abs(hit.point[1]) < 1e-3, 'flat before');
    // A frame with nothing changed draws no shadow view's casters again.
    engine.frame(scene, camera, 24);
    const renders = gpu.shadows.staticRenders;
    engine.frame(scene, camera, 28);
    assert.equal(gpu.shadows.staticRenders, renders);
    const writes = spyWrites(fake.device() as unknown as GPUDevice);
    const edit = scene.edit();
    edit.updateMesh(0, bumped);
    const done = edit.commit();
    await settle();
    assert.equal(edit.state, 'ready');
    assert.equal(writes.filter((w) => w.label.startsWith('vertices')).length, 0, 'nothing written before the publish point');
    engine.frame(scene, camera, 32);
    const report = await done;
    assert.deepEqual(writes.denied, [], 'every write goes to a buffer made with COPY_DST');
    // The bump's vertices, in runs of the grid's rows: each at its place in the arena's vertex buffer.
    const stride = flat.vertices.byteLength / flat.vertexCount, base = gpu.arena.firstVertex[0];
    const changed: number[] = [];
    for (let v = 0; v < flat.vertexCount; v++) {
      if (flat.vertices.subarray(v * stride, (v + 1) * stride).some((b, k) => b !== bumped.vertices[v * stride + k])) changed.push(v);
    }
    const vertexWrites = writes.filter((w) => w.label.startsWith('vertices'));
    assert.equal(report.uploadBytes, changed.length * stride);
    assert.deepEqual(vertexWrites.reduce((n, w) => n + w.size, 0), changed.length * stride);
    for (const w of vertexWrites) {
      const first = w.offset / stride - base;
      for (let v = first; v < first + w.size / stride; v++) assert.ok(changed.includes(v), `vertex ${v} written`);
    }
    // The bounds stay (the update keeps the quantisation box), every shadow view draws its casters again, and a pick
    // finds the bump.
    assert.deepEqual([...gpu.arena.bounds.subarray(0, 4)], bounds);
    assert.ok(gpu.shadows.viewCount > 0 && gpu.shadows.staticRenders > renders, 'the publish frame drew the casters again');
    assert.ok(scene.pick(ray, hit));
    assert.ok(Math.abs(hit.point[1] - 1.5) < 1e-3, `the bump at ${hit.point[1]}`);
    // The edit state holds the mesh as updated, with its submeshes.
    assert.equal(gpu.edits!.meshes[0]!.vertices, bumped.vertices);
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a vertex update of a mesh the build merged everywhere and never uploaded is refused by name', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    // One placement, merged: the ledger refuses an update while it is placed, and once it is removed, the mesh has
    // never been uploaded.
    const scene = await engine.createScene({ meshes: [flat], materials: [{ name: 'ground' }], statics: [{ mesh: 0 }] }, { editable: true });
    let edit = scene.edit();
    assert.throws(() => edit.updateMesh(0, bumped), /is merged into static geometry/);
    edit.abort();
    edit = scene.edit();
    edit.removeStatics(0);
    let done = edit.commit();
    await settle();
    engine.frame(scene, camera, 16);
    await done;
    edit = scene.edit();
    edit.updateMesh(0, bumped);
    done = edit.commit();
    const refused = assert.rejects(done, /updateMesh: mesh 0 \(terrain\) was merged into static geometry and never uploaded/);
    await settle();
    engine.frame(scene, camera, 32);
    await refused;
    edit.abort();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a vertex update of an attribute a hook reads writes the run into the hook\'s stream', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium' });
    const camera = engine.createCamera();
    const BEND: HookDesc = {
      name: 'bend', maxDisplacement: 1, castShadows: true, attributes: { bend: 'f32' },
      wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend, 0.0), v.normal, v.tangent); }',
    };
    const flag = (bend: number[]): MeshDesc => buildMesh({
      name: 'flag', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3], material: 1,
      attributes: [{ name: 'bend', size: 1, values: bend }], mutable: true, ranges: { aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [0, 0], uvMax: [1, 1] },
    });
    const content = {
      meshes: [flag([0, 0, 1, 1])], materials: [{ name: 'ground' }, { name: 'flag', hook: 'bend' }],
      statics: [{ mesh: 0 }, { mesh: 0, position: [3, 0, 0] }],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { hooks: [BEND], editable: true, mergeStatics: false } as SceneOptions);
    engine.frame(scene, camera, 16);
    const writes = spyWrites(fake.device() as unknown as GPUDevice);
    const edit = scene.edit();
    edit.updateMesh(0, flag([0, 0, 1, 0.25]));
    const done = edit.commit();
    await settle();
    engine.frame(scene, camera, 32);
    const report = await done;
    assert.deepEqual(writes.denied, [], 'every write goes to a buffer made with COPY_DST');
    // Vertex 3's bend: one float in the hook's stream, at its vertex; the positions did not change.
    const base = scene.internal.arena.firstVertex[0];
    const streamWrites = writes.filter((w) => !w.label.startsWith('vertices') && w.size === 4 && w.offset === (base + 3) * 4);
    assert.equal(streamWrites.length, 1, JSON.stringify(writes));
    assert.equal(report.uploadBytes, 4);
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a static placed with merge: false stays instanced, so its mesh\'s vertices can be updated in place', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene({ meshes: [flat], materials: [{ name: 'ground' }], statics: [] }, { editable: true });
    const gpu = scene.internal, entries = gpu.arena.submeshCount.length;
    // Placed once, which would merge it, but asking not to be: no merged entry, the mesh drawn from its own rows.
    let edit = scene.edit();
    edit.addStatics([{ mesh: 0, merge: false }]);
    let done = edit.commit();
    await settle();
    engine.frame(scene, camera, 16);
    await done;
    assert.equal(gpu.arena.submeshCount.length, entries, 'no merged mesh');
    assert.equal(gpu.arena.uploaded[0], 1);
    assert.equal(gpu.world.chunkDraws.reduce((n, d) => n + d, 0), 1);
    const writes = spyWrites(fake.device() as unknown as GPUDevice);
    edit = scene.edit();
    edit.updateMesh(0, bumped);
    done = edit.commit();
    await settle();
    engine.frame(scene, camera, 32);
    const report = await done;
    assert.deepEqual(writes.denied, [], 'every write goes to a buffer made with COPY_DST');
    assert.ok(report.uploadBytes > 0);
    assert.equal(writes.filter((w) => w.label.startsWith('vertices')).reduce((n, w) => n + w.size, 0), report.uploadBytes);
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
