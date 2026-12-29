// Meshes on a shared grid (buildAlignedMesh, PackInput.positionStep) in scenes of both backends' fakes: the parts of a mesh
// split at 65,535 vertices, a mesh built again with pinned ranges, and scene edits of them.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAlignedMesh, buildAlignedMeshes } from '../../src/asset/aligned-mesh.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { createEngine, type Scene, type SceneContent } from '../../src/engine.ts';
import { loadPositionGrid } from '../../src/render/vertex-layout.ts';
import { buildPack } from '../../src/pack/build.ts';
import { validateMesh } from '../../src/render/meshes.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { GltfBuilder, grid } from '../pack/fixtures.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

// Below createEngine, the code of grid meshes is loaded by hand as createScene loads it.
await loadPositionGrid([], true);

beforeEach(holdEditTimer);

const STEP = 1 / 1024;

const triangle = (positions: number[], extra: object = {}): MeshDesc =>
  buildAlignedMesh({ name: 'a', positions, indices: [0, 1, 2], mutable: true, ...extra }, STEP);

/** Runs `run` with an engine of each backend. */
async function onBoth(run: (engine: Awaited<ReturnType<typeof createEngine>>, backend: string) => Promise<void>): Promise<void> {
  const fake = installFakeWebGpu();
  try {
    await run(await createEngine(fake.canvas, { tier: 'high' }), 'webgpu');
  } finally {
    fake.restore();
  }
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  await run(await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} }), 'webgl2');
}

const content = (meshes: MeshDesc[], statics = true): SceneContent =>
  ({ meshes, materials: [{ name: 'm' }], statics: statics ? meshes.map((_, mesh) => ({ mesh })) : [] });

test('the parts of a mesh split at 65,535 vertices are accepted: built, and packed', async () => {
  const n = 30000, positions: number[] = [];
  for (let k = 0; k < n; k++) positions.push(-k * 0.001, 0, 0, -k * 0.001, 1, 0, -k * 0.001 - 0.0005, 0, 0);
  const built = buildAlignedMeshes({ name: 'many', positions, indices: Array.from({ length: n * 3 }, (_, i) => i) }, STEP);
  assert.equal(built.length, 2);
  // The first part runs towards -x, so the second starts at the box's corner and the first far from it.
  assert.ok(Math.max(...built.map((m) => m.boundsMin![0] - m.aabbMin[0])) > 1, 'a part starts far from the corner of the shared box');
  // One glTF mesh of two primitives, 80,802 vertices together: the packer splits it in two.
  const g = new GltfBuilder();
  const primitive = (x: number) => {
    const half = grid(200, 20);
    for (let i = 0; i < half.positions.length; i += 3) half.positions[i] += x;
    return { attributes: { POSITION: g.accessor(half.positions, 'VEC3', { minMax: true }) }, indices: g.accessor(half.indices, 'SCALAR', { componentType: 5123 }) };
  };
  g.scene([g.node({ mesh: g.mesh({ primitives: [primitive(-10), primitive(10)] }), name: 'level' })]);
  const pack = buildPack([{ file: 'big.glb', bytes: g.glb(), positionStep: STEP }], { codecs: nodeCodecs });
  const packed = (await (await openPack(pack.bytes)).content()).meshes;
  assert.ok(packed.length >= 2, 'the packer split it');
  for (const meshes of [built, packed]) {
    meshes.forEach((m, i) => validateMesh(m, i, 1));
    for (const m of meshes) assert.deepEqual([m.positionStep, m.aabbMin], [meshes[0].positionStep, meshes[0].aabbMin]);
    await onBoth(async (engine) => { await engine.createScene(content([...meshes])); });
  }
});

test('a mesh built again with pinned ranges and other positions is accepted', async () => {
  const a = triangle([0, 0, 0, 4, 0, 0, 4, 2, 0]);
  const b = triangle([1, 1, 0, 3, 1, 0, 3, 2, 0], { ranges: a });
  assert.deepEqual(b.aabbMin, a.aabbMin);
  assert.deepEqual([b.boundsMin, b.boundsMax], [[1, 1, 0], [3, 2, 0]]);
  validateMesh(b, 0, 1);
  await onBoth(async (engine) => { await engine.createScene(content([b])); });
});

async function publish(engine: Awaited<ReturnType<typeof createEngine>>, scene: Scene, stage: (e: ReturnType<Scene['edit']>) => void, clock: { t: number }): Promise<void> {
  const edit = scene.edit();
  stage(edit);
  const done = edit.commit();
  const camera = engine.createCamera();
  for (let k = 0; k < 20 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
    await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, clock.t += 16);
  }
  await done;
}

test('updateMesh and replaceMesh take a mesh with a step, and keep what it is culled by true', async () => {
  const first = triangle([0, 0, 0, 4, 0, 0, 4, 2, 0]);
  await onBoth(async (engine, backend) => {
    const scene = await engine.createScene(content([first], false), { editable: true });
    const clock = { t: 0 };
    scene.add(0);
    const sphere = () => [...(scene.internal as unknown as { arena: { bounds: Float32Array } }).arena.bounds.subarray(0, 4)];
    const before = sphere();
    // An update inside the box the mesh is culled by keeps that box, also built by buildAlignedMesh with tighter bounds.
    const inside = triangle([1, 1, 0, 3, 1, 0, 3, 2, 0], { ranges: first });
    await publish(engine, scene, (e) => e.updateMesh(0, inside), clock);
    assert.deepEqual(sphere(), before, backend);
    // And the next update may use the whole of it again: the kept box did not shrink.
    await publish(engine, scene, (e) => e.updateMesh(0, first), clock);
    const edit = scene.edit();
    assert.throws(() => edit.updateMesh(0, triangle([0, 0, 0, 5, 0, 0, 4, 2, 0], { ranges: first })), /leave the box the mesh is culled by/, backend);
    edit.abort();
    await publish(engine, scene, (e) => e.replaceMesh(0, triangle([10, 0, 0, 16, 0, 0, 16, 2, 0])), clock);
    assert.deepEqual(sphere().slice(0, 3), [13, 1, 0], backend);
  });
});

test('a static grid mesh with one of boundsMin and boundsMax is refused by name', async () => {
  for (const backend of ['webgpu', 'webgl2'] as const) {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const engine = await createEngine(fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas, { backend });
    try {
      const mesh = { ...buildMesh({ name: 'a', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], indices: [0, 1, 2] }), positionStep: 0.01, boundsMin: [0, 0, 0] as [number, number, number] };
      await assert.rejects(engine.createScene({ meshes: [mesh], materials: [{}], statics: [{ mesh: 0 }] }), /mesh 0 \(a\): boundsMin and boundsMax need 3 numbers each/);
    } finally { engine.destroy(); fake?.restore(); }
  }
});
