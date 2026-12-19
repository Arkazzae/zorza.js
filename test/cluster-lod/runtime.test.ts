import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sphereMesh } from '../../bench/cluster-lod/gpu/fixtures.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { buildClusterMesh, ClusterStream, ClusterVisibility, packClusterMesh } from '../../src/cluster-lod/index.ts';
import { meshIndices } from '../../src/cluster-lod/mesh.ts';
import { checkClusterMesh, clusterIndices, cutContains } from '../../src/core/cluster-lod.ts';
import { bakeLightmaps } from '../../src/gi/index.ts';
import { diffuseGiMeshes } from '../../src/gi/content.ts';

import { ClusterDraws } from '../../src/render/cluster-draws.ts';
import { createDrawList, pushDraw } from '../../src/render/draw-list.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import { moveMeshRows, replaceInArena } from '../../src/render/edit-arena.ts';
import { FEATURE_MIRROR, FEATURE_STRETCH } from '../../src/render/materials.ts';
import { buildMeshArena, type GeometryTable } from '../../src/render/meshes.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

const input = { ...sphereMesh(4, 17), name: 'rock', material: 0 };
const mesh = buildClusterMesh(input);
const scene = { meshes: [mesh], statics: [{ mesh: 0 }], materials: [{ name: 'clay', doubleSided: true }] };

test('cluster indices follow the original draw, keeping every packed attribute and triangle', () => {
  const full = buildMesh({ ...input, wideIndices: true });
  assert.equal(mesh.fallbackReason, null);
  checkClusterMesh(mesh, mesh.clusterLod!);
  assert.deepEqual(mesh.vertices.subarray(0, full.vertices.length), full.vertices);
  assert.deepEqual(Array.from(meshIndices(mesh).subarray(0, input.indices.length)), Array.from(meshIndices(full)));
  const cut = clusterIndices(mesh.clusterLod!, meshIndices(mesh), Infinity);
  assert.ok(cut.length > 0 && cut.length < input.indices.length);
  assert.throws(() => buildClusterMesh(input, { pixelError: NaN }), /pixelError/);
});

test('static and movable GI use a complete object-space cut, respect material sides and charge all placements', async () => {
  const options = { dynamic: ['rock'], clusterProxy: 1 };
  const full = await diffuseGiMeshes(scene, { ...options, clusterProxy: false });
  const coarse = await diffuseGiMeshes(scene, options);
  assert.equal(full[1].indices.length, input.indices.length);
  assert.equal(coarse.length, 2);
  assert.equal(coarse[1].mesh, 0);
  assert.ok(coarse[0].doubleSided && coarse[1].doubleSided);
  assert.ok(coarse[1].indices.length < full[1].indices.length);
  assert.equal(coarse[0].indices.length, coarse[1].indices.length);
  const maxTriangles = coarse[1].indices.length / 3;
  await assert.rejects(diffuseGiMeshes(scene, { ...options, maxTriangles }), /triangle|budget/i);
  await diffuseGiMeshes(scene, { ...options, maxTriangles: maxTriangles * 2 });
  const other = await diffuseGiMeshes(scene, { dynamic: ['rock'], raysPerProbe: 128 });
  assert.deepEqual(other, full);
});

test('bad cuts fail before an index allocation or a GPU draw', async () => {
  const lod = mesh.clusterLod!, bad = { ...lod, clusters: lod.clusters.slice() };
  bad.clusters[3] = 0x7ffffffe;
  await assert.rejects(diffuseGiMeshes({ ...scene, meshes: [{ ...mesh, clusterLod: bad }] }), /cluster/);
  assert.throws(() => checkClusterMesh(mesh, { ...lod, groups: Float64Array.of(NaN) }), /cluster/);
});

test('the builder preserves named materials for scene resolution', () => {
  const mesh = buildClusterMesh({ ...input, material: 'clay' });
  assert.equal(mesh.material, 'clay');
  assert.ok(mesh.clusterLod);
});

test('streaming charges complete buffers, rejects corrupt pages and never switches on a stale read', async () => {
  const { manifest, pages } = packClusterMesh(mesh, 4096);
  const levels = manifest.levels, full = levels.at(-1)!;
  assert.ok(full.checksums.length > 1);
  const budget = levels[0].bytes + full.bytes;
  const read = async (id: number) => pages[id];
  await assert.rejects(ClusterStream.open(manifest, read, levels[0].bytes - 1), /budget/);
  const tight = await ClusterStream.open(manifest, read, budget - 1);
  assert.equal(await tight.request(0), false);
  assert.equal(tight.level, 0);
  let mode = 'late', resume: () => void = () => {};
  const pause = new Promise<void>(resolve => { resume = resolve; });
  const stream = await ClusterStream.open(JSON.parse(JSON.stringify(manifest)), async id => {
    if (id === full.firstPage) {
      if (mode === 'late') await pause;
      if (mode === 'corrupt') return pages[id].subarray(1);
      if (mode === 'missing') throw new Error('missing');
    }
    return pages[id];
  }, budget);
  const root = stream.mesh, request = stream.request(0);
  assert.equal(stream.loadingBytes + stream.residentBytes, budget);
  assert.equal(stream.sample(0), root);
  assert.equal(stream.fallbackFrames, 1);
  await stream.request(Infinity);
  resume();
  assert.equal(await request, false);
  assert.equal(stream.mesh, root);
  mode = 'corrupt';
  await assert.rejects(stream.request(0), /Corrupt/);
  mode = 'missing';
  await assert.rejects(stream.request(0), /missing/);
  assert.equal(stream.mesh, root);
  assert.equal(stream.loadingBytes, 0);
  mode = 'ready';
  assert.ok(await stream.request(0));
  assert.equal(stream.uploadBytes, mesh.vertices.length + mesh.indices.length);
  assert.deepEqual(stream.mesh.vertices, mesh.vertices);
  assert.deepEqual(stream.mesh.indices, mesh.indices);
  assert.deepEqual(stream.mesh.clusterLod, mesh.clusterLod);
  assert.ok(await stream.request(Infinity));
  assert.equal(stream.mesh, root);
  assert.equal(stream.residentBytes, levels[0].bytes);
  assert.equal(stream.mesh.clusterStream, true);
  mode = 'missing';
  await assert.rejects(stream.request(0), /missing/);
  assert.equal(stream.uploadBytes, 0);
});

test('each camera selects its own complete ranges with mirrored stretch and intact glass boundaries', () => {
  const set = { drawOrder: Uint32Array.of(0, 1, 2), itemInstance: Uint32Array.of(0, 1, 2), list: createDrawList(3),
    transforms: Float32Array.of(0,0,0,2,0,0,0,1, 0,0,0,1,0,0,0,1, 0,0,0,1,0,0,0,1),
    st: { capable: Uint8Array.of(1,0,0), ratios: Float32Array.of(-1,0.5,0.25,0) } } as DynamicSet;
  const g = { mesh: Uint32Array.of(0,1), firstIndex: Uint32Array.of(14,32),
    indexCount: Uint32Array.of(input.indices.length,3) } as GeometryTable;
  const cam = createCamera(), cuts = new ClusterDraws([mesh]);
  const draw = (z: number) => {
    lookAt(cam, 0, 0, z, 0, 0, 0);
    updateCamera(cam, 1920, 1080);
    set.list.count = 0;
    pushDraw(set.list, 0, 0, 0, 0, 2);
    pushDraw(set.list, 1, 0, 1, 2, 1);
    set.glassStart = 1;
    set.opaqueEnd = 2;
    cuts.prepare(set, g, cam, 1920, 1080);
    assert.equal(set.glassStart, set.list.count - 1);
    assert.equal(set.opaqueEnd, set.list.count);
    assert.equal(set.list.ranges![2 * set.glassStart], 32);
    return set.triangles;
  };
  const full = input.indices.length * 2 / 3 + 1;
  assert.equal(draw(0.1), full);
  const far = draw(100000);
  assert.ok(far < full);
  assert.equal(draw(0.1), full);
  cam.projection = 'orthographic';
  cam.height = 100000;
  assert.equal(draw(3), far);
  cam.height = 0.01;
  assert.equal(draw(3), full);
});

test('current-view depth leaves an opening, the near plane and an independent camera unobstructed', () => {
  const panel = (a: number, b: number) => ({ corners: [a,-5,0, b,-5,0, b,5,0, a,5,0], enabled: true });
  const door = panel(-0.5, 0.5);
  const culler = new ClusterVisibility([panel(-5,-0.5), panel(0.5,5), door]);
  const cam = createCamera({ position: [0,0,5], target: [0,0,0] });
  updateCamera(cam, 800, 600);
  culler.begin(cam.viewProj);
  assert.equal(culler.hidden(0,0,-1,0.15), true);
  assert.equal(culler.hidden(0,0,4.95,0.2), false);
  assert.equal(culler.hidden(0,0,2,0.2), false);
  door.enabled = false;
  culler.begin(cam.viewProj);
  assert.equal(culler.hidden(0,0,-1,0.15), false);
  assert.equal(culler.hidden(1.5,0,-1,0.15), true);
  culler.begin(cam.viewProj, 2);
  assert.equal(culler.hidden(1.5,0,-1,0.15), false);
  lookAt(cam, 0,0,-4, 0,0,0);
  updateCamera(cam, 800,600);
  culler.begin(cam.viewProj);
  assert.equal(culler.hidden(1.5,0,-1,0.15), false);
});

test('sparse traversal matches exhaustive group decisions and keeps exact range order across transitions', () => {
  const set = { drawOrder: Uint32Array.of(0), itemInstance: Uint32Array.of(0), list: createDrawList(1),
    transforms: Float32Array.of(0,0,0,1,0,0,0,1) } as DynamicSet;
  const geometry = { mesh: Uint32Array.of(0), firstIndex: Uint32Array.of(0),
    indexCount: Uint32Array.of(input.indices.length) } as GeometryTable;
  const cam = createCamera(), draws = new ClusterDraws([mesh]);
  const { groups: g, clusters: c, pixelError } = mesh.clusterLod!;
  const accepted = new Uint8Array(g.length / 5);
  let partial = 0;
  for (let frame = 0; frame < 110; frame++) {
    const z = 0.9 * 1.095 ** frame;
    lookAt(cam, 0, 0, z, 0, 0, 0);
    updateCamera(cam, 1920, 1080);
    const factor = Math.max(1080, 1920 / cam.aspect) / (2 * Math.tan(cam.fovY / 2));
    for (let i = 0; i < g.length; i += 5) {
      const near = cam.position[2] - g[i + 2] - g[i + 3];
      const side = Math.hypot(g[i], g[i + 1]) + g[i + 3];
      accepted[i / 5] = +(near > cam.near && g[i + 4] * factor * Math.hypot(1, side / near) <= pixelError * near);
    }
    const expected: number[] = [];
    if (!accepted.includes(1)) expected.push(0, input.indices.length);
    else {
      if (accepted.includes(0)) partial++;
      for (let i = 0; i < c.length; i += 4) {
        if (!cutContains(c, i, accepted)) continue;
        const end = expected.length;
        if (end && expected[end - 2] + expected[end - 1] === c[i + 2]) expected[end - 1] += c[i + 3];
        else expected.push(c[i + 2], c[i + 3]);
      }
    }
    set.list.count = 0;
    pushDraw(set.list, 0, 0, 0, 0, 1);
    set.glassStart = set.opaqueEnd = 1;
    draws.prepare(set, geometry, cam, 1920, 1080);
    assert.deepEqual(Array.from(set.list.ranges!.subarray(0, 2 * set.list.count)), expected, 'frame ' + frame);
  }
  assert.ok(partial > 0);
});

test('packing and tracing reject unresolved materials, incomplete hierarchies and invalid manifest error', async () => {
  const unresolved = { ...mesh, material: 'bronze' };
  assert.throws(() => packClusterMesh(unresolved), /named material/);
  await assert.rejects(diffuseGiMeshes({ ...scene, meshes: [unresolved] }), /named material/);
  const { manifest, pages } = packClusterMesh(mesh, 4096);
  const read = async (i: number) => pages[i], budget = manifest.levels.reduce((n, l) => n + l.bytes, 0);
  await assert.rejects(ClusterStream.open({ ...manifest, pixelError: NaN }, read, budget), /manifest/);
  const stream = await ClusterStream.open(manifest, read, budget);
  const pending = { ...scene, meshes: [stream.mesh] };
  await assert.rejects(diffuseGiMeshes(pending, { clusterProxy: false }), /fully loaded/);
  await assert.rejects(bakeLightmaps(pending), /fully loaded/);
  await stream.request(0);
  assert.equal((await diffuseGiMeshes({ ...scene, meshes: [stream.mesh] }, { clusterProxy: false }))[0].indices.length,
    input.indices.length);
});

test('stream relocation updates both twin rows without modifying the live table before publication', async () => {
  const { manifest, pages } = packClusterMesh({ ...mesh, stretch: true });
  const stream = await ClusterStream.open(manifest, async i => pages[i], manifest.levels.reduce((n, l) => n + l.bytes, 0));
  const live = buildMeshArena([mesh, stream.mesh], 1, undefined, [0,1]).tables;
  const old = live.geometry.firstIndex.slice();
  assert.ok(await stream.request(0));
  const one = buildMeshArena([stream.mesh], 1).tables;
  moveMeshRows(one, 0, stream.mesh, { vertex: { page: 3, offset: 240, size: mesh.vertices.length },
    index: { page: 2, offset: 120, size: mesh.indices.length } });
  const next = replaceInArena(live, one, 1);
  assert.deepEqual(live.geometry.firstIndex, old);
  assert.equal(next.geometry.firstIndex[0], old[0]);
  const start = next.firstGeometry[1], twin = next.twinGeometry[1], g = next.geometry;
  for (const row of [start, twin, twin + 1]) {
    for (const field of ['indexCount','firstIndex','baseVertex','indexSlot','vertexSlot','indexFormat'] as const) {
      assert.equal(g[field][row], one.geometry[field][0], field);
    }
    assert.equal(g.mesh[row], 1);
    const flags = row === start ? 0 : FEATURE_STRETCH | (row === twin ? 0 : FEATURE_MIRROR);
    assert.equal(g.features[row], (g.features[start] | flags) >>> 0);
  }
});

test('a superseding level waits for the cancelled buffer under a tight budget', async () => {
  const { manifest, pages } = packClusterMesh(mesh, 4096);
  const [root, middle] = manifest.levels, full = manifest.levels.at(-1)!;
  assert.ok(middle.error > 0);
  const budget = root.bytes + full.bytes;
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const stream = await ClusterStream.open(manifest, async page => {
    if (page === middle.firstPage) await pause;
    return pages[page];
  }, budget);
  const first = stream.request(middle.error);
  const cancelled = stream.request(0);
  stream.cancel();
  assert.equal(await cancelled, false);
  const superseded = stream.request(0);
  const next = stream.request(0);
  assert.equal(await superseded, false);
  assert.equal(stream.loadingBytes, middle.bytes);
  assert.equal(stream.mesh.clusterLod, undefined);
  release();
  assert.equal(await first, false);
  assert.equal(await next, true);
  assert.equal(stream.loadingBytes, 0);
  assert.equal(stream.residentBytes, budget);
});
