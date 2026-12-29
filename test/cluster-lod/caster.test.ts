// Coarser shadow casters (ClusterMeshOptions.shadowError): the caster cut stored after the cluster pool, its
// validation, and the index ranges the shadow draws take. The pictures are checked by examples/shadow-lod-check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box, sphere } from '../../src/asset/primitives.ts';
import { buildClusterMesh, type ClusterMeshOptions } from '../../src/cluster-lod/mesh.ts';
import { packClusterMesh } from '../../src/cluster-lod/stream.ts';
import { packClusterGroups } from '../../src/cluster-lod/stream-groups.ts';
import { checkClusterMesh } from '../../src/core/cluster-lod.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { ClusterDraws } from '../../src/render/cluster-draws.ts';
import { createDrawList, pushDraw } from '../../src/render/draw-list.ts';
import type { GeometryTable } from '../../src/render/meshes.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const ball = (options: ClusterMeshOptions = {}) => {
  const g = sphere(1, 64, 48);
  return buildClusterMesh({ name: 'ball', positions: g.positions, indices: g.indices, normals: g.normals!, uvs: g.uvs! }, options);
};
const crate = () => {
  const g = box(1, 1, 1);
  return buildMesh({ name: 'crate', positions: g.positions, indices: g.indices, normals: g.normals });
};

const poolOf = (mesh: ReturnType<typeof ball>) => mesh.indexFormat === 'uint16'
  ? new Uint16Array(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength / 2)
  : new Uint32Array(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength / 4);

test('the caster cut follows the cluster pool and holds the clusters no group replaces at a huge error', () => {
  const plain = ball(), coarse = ball({ shadowError: 1e9 });
  const lod = coarse.clusterLod!, [first, count] = lod.caster!;
  assert.equal(plain.clusterLod!.caster, undefined);
  assert.deepEqual(coarse.vertices, plain.vertices);
  const pool = poolOf(plain);
  assert.equal(first, pool.length);
  assert.equal(poolOf(coarse).length, pool.length + count);
  assert.deepEqual(poolOf(coarse).slice(0, first), pool);
  // At an error above every group's, the cut is the roots: clusters that no group consumes (consumer −1).
  const roots: number[] = [];
  for (let i = 0; i < lod.clusters.length; i += 4) {
    if (lod.clusters[i + 1] === -1) roots.push(...pool.subarray(lod.clusters[i + 2], lod.clusters[i + 2] + lod.clusters[i + 3]));
  }
  assert.deepEqual([...poolOf(coarse).subarray(first)], roots);
  assert.ok(count < coarse.submeshes[0].indexCount / 2, `${count} of ${coarse.submeshes[0].indexCount}`);
  checkClusterMesh(coarse, lod);
});

test('an error that removes nothing adds nothing, and a bad one or a damaged range is refused', () => {
  assert.equal(ball({ shadowError: 0 }).clusterLod!.caster, undefined);
  for (const shadowError of [-1, NaN, Infinity]) assert.throws(() => ball({ shadowError }), /shadowError/);
  const mesh = ball({ shadowError: 0.05 }), lod = mesh.clusterLod!, [first, count] = lod.caster!;
  for (const caster of [[first + 3, count - 3], [first, count - 3], [first, count + 3], [first, -3]] as const) {
    assert.throws(() => checkClusterMesh(mesh, { ...lod, caster }), /cluster/i, String(caster));
  }
});

test('a shadow list takes the caster range for a mesh with a cut and the whole geometry for the others', () => {
  const cut = ball({ shadowError: 0.05 });
  const draws = new ClusterDraws([crate(), cut]);
  const g = { mesh: [0, 1], firstIndex: [7, 1000], indexCount: [36, cut.submeshes[0].indexCount] } as unknown as GeometryTable;
  const list = createDrawList(4);
  pushDraw(list, 0, 0, 0, 0, 2);
  pushDraw(list, 0, 0, 1, 2, 3);
  draws.cast(list, g);
  assert.deepEqual([...list.ranges!.subarray(0, 4)], [7, 36, 1000 + cut.clusterLod!.caster![0], cut.clusterLod!.caster![1]]);
  // The list is rebuilt each cull: ranges of the draws before must not survive into the draws after.
  list.count = 0;
  pushDraw(list, 0, 0, 0, 0, 1);
  draws.cast(list, g);
  assert.deepEqual([...list.ranges!.subarray(0, 2)], [7, 36]);
  const none = createDrawList(2);
  pushDraw(none, 0, 0, 0, 0, 1);
  draws.cast(none, g);
  assert.equal(none.ranges, undefined);
});

const content = (mesh: ReturnType<typeof ball>): SceneContent => ({
  meshes: [crate(), mesh],
  statics: [{ mesh: 0, position: [2, 0, 0] }, { mesh: 1, position: [0, 0, 0] }],
  lights: [{ kind: 'directional', direction: [-0.3, -1, -0.4], intensity: 2, castShadows: true, shadow: { cascades: 1 } }],
});

test('webgl2: the shadow pass draws the caster cut, the camera does not, and the plain mesh casts in full', async () => {
  installFakeWebGpu();
  for (const shadowError of [undefined, 0.05]) {
    const mesh = ball({ shadowError });
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: () => {} });
    const scene = await engine.createScene(content(mesh));
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 6, 0, 0, 0);
    fake.calls.length = 0;
    engine.frame(scene, camera, 0);
    const g = (scene.internal as unknown as { arena: { geometry: GeometryTable } }).arena.geometry;
    const row = Array.from(g.mesh.slice(0, g.count)).indexOf(1);
    const draws = fake.named('drawElementsInstanced').map(c => ({ count: c[2] as number, offset: c[4] as number }));
    const width = mesh.indexFormat === 'uint16' ? 2 : 4, full = mesh.submeshes[0].indexCount;
    const at = (first: number): number[] => draws.filter(d => d.offset === (g.firstIndex[row] + first) * width).map(d => d.count);
    const caster = mesh.clusterLod!.caster;
    if (caster === undefined) assert.ok(at(0).includes(full), 'the sun draws the whole mesh');
    else {
      assert.deepEqual(at(caster[0]), [caster[1]], 'one cascade draws the cut, the camera never does');
      assert.ok(!draws.some(d => d.count === full), 'nothing draws the whole mesh');
    }
    // The crate casts and is drawn with its 36 indices either way.
    assert.ok(draws.filter(d => d.count === 36).length >= 2);
    engine.destroy();
  }
});

test('the packers write the same pages with a caster cut as without', () => {
  const plain = ball(), coarse = ball({ shadowError: 0.05 });
  assert.notEqual(coarse.clusterLod!.caster, undefined);
  // Compared as text: assert's own diff of pages this large runs out of memory.
  const text = (pack: { manifest: unknown; pages: Uint8Array[] }) => JSON.stringify([pack.manifest, pack.pages.map(p => Buffer.from(p).toString('base64'))]);
  assert.ok(text(packClusterMesh(coarse)) === text(packClusterMesh(plain)), 'level pages differ');
  assert.ok(text(packClusterGroups(coarse)) === text(packClusterGroups(plain)), 'group pages differ');
});
