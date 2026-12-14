import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh, createTessellationController, plane, tessellate, type MeshInput } from '../../src/asset/geometry.ts';
import { create, perspectiveReverseZ } from '../../src/core/math/mat4.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

const quad: MeshInput = {
  name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
  indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  submeshes: [{ firstIndex: 0, indexCount: 3, material: 2 }, { firstIndex: 3, indexCount: 3, material: 4 }],
};
function view(maxEdgePixels: number, width = 200, height = width) {
  return { clipFromLocal: create(), width, height, maxEdgePixels };
}
function signedArea(mesh: MeshInput) {
  let total = 0;
  const p = mesh.positions;
  for (let k = 0; k < mesh.indices.length; k += 3) {
    const a = mesh.indices[k] * 3, b = mesh.indices[k + 1] * 3, c = mesh.indices[k + 2] * 3;
    const cross = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[c] - p[a]) * (p[b + 1] - p[a + 1]);
    assert.ok(cross > 0);
    total += cross / 2;
  }
  return total;
}

test('projected edge ties, viewport dimensions, local constraints and winding', () => {
  for (const [width, height, limit, count] of [[200, 200, 142, 2], [200, 200, 100, 4], [200, 20, 90, 6], [200, 200, 99, 8]]) {
    const r = tessellate(quad, { projection: view(limit, width, height) });
    assert.equal(r.indices.length / 3, count);
    assert.equal(signedArea(r), 1);
    assert.deepEqual(r.submeshes?.map(g => g.material), [2, 4]);
  }
  const sparse = tessellate(quad, { projection: view(1), levels: 4, maxEdgeLength: 1.1 });
  assert.equal(sparse.indices.length / 3, 4);
  const local = tessellate(quad, { projection: view(1), region: [0.2, 0.2, -1, 0.8, 0.8, 1] });
  assert.equal(local.indices.length / 3, 4);
});

test('projected over-budget builds return the previous complete geometry and material ranges', () => {
  const projection = view(1);
  const limited = tessellate(quad, { levels: 4, projection, maxTriangles: 31 });
  assert.deepEqual(limited, tessellate(quad));
  assert.deepEqual(tessellate(quad, { projection, maxTriangles: 7 }), tessellate(quad, { levels: 0 }));
  assert.throws(() => tessellate(quad, { projection, maxTriangles: 1 }), /already exceeds/);
  assert.throws(() => tessellate(quad, { maxTriangles: 7 }), /exceeds/);
});

test('projection clips both depth planes and handles a point exactly on the eye plane', () => {
  const projection = { ...view(10), clipFromLocal: perspectiveReverseZ(create(), Math.PI / 2, 1, 0.1) };
  const triangle = (a: number, b: number, c: number) => ({
    name: 'edge', positions: [0, 0, a, 1, 0, b, 0, 1, c], indices: [0, 1, 2],
  });
  assert.equal(tessellate(triangle(0, 1, -0.01), { projection }).indices.length, 3);
  assert.equal(tessellate(triangle(2, 2, 2), { projection: view(1) }).indices.length, 3);
  assert.equal(tessellate(triangle(-1, -1, -1), { projection: view(1) }).indices.length, 3);
  for (const z of [-0.05, 0, 1]) {
    const split = tessellate(triangle(z, -1, -1), { levels: 3, projection });
    assert.ok(split.indices.length > 3 && Array.from(split.positions).every(Number.isFinite));
    assert.equal(signedArea(split), 0.5);
  }
  // Both edges leaving the eye are viewed end-on. Only the third edge has nonzero projected length.
  const source = { name: 'vertical', positions: [0, 0, 0, 0, 0, -1, 1, 0, -1], indices: [0, 1, 2] };
  assert.equal(tessellate(source, { projection }).indices.length, 6);
});

test('displaced chart copies stay coincident across the camera path, including a near-plane crossing', () => {
  const charts = { name: 'charts', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0],
    uvs: [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1], indices: [0, 1, 2, 3, 4, 5] };
  const displacement = { width: 2, height: 1, data: Float32Array.of(0, 1), scale: 0.6, reference: 0, address: 'clamp' as const };
  const cam = createCamera({ near: 0.1 });
  const counts = [];
  for (const z of [40, 4, 1, 0.04, 1, 4, 40]) {
    lookAt(cam, 0.5, 0.1, z, 0.5, 0.5, 0);
    updateCamera(cam, 640, 480);
    const projection = { ...view(24, 640, 480), clipFromLocal: cam.viewProj };
    const mesh = tessellate(charts, { projection, levels: 4, displacement });
    const copies = new Map<number, number>();
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i];
      if (x !== mesh.positions[i + 1]) continue;
      assert.equal(mesh.positions[i + 2], Math.fround(0.3));
      copies.set(x, (copies.get(x) ?? 0) + 1);
    }
    assert.ok(copies.size >= 2 && [...copies.values()].every(n => n === 2));
    assert.equal(buildMesh(mesh).aabbMax[2], Math.fround(0.6));
    assert.equal(signedArea(mesh), 1);
    counts.push(mesh.indices.length);
  }
  assert.ok(counts[0] < counts[2]);
  assert.deepEqual(counts, [...counts].reverse());
});

test('controller avoids rebuilding on identical views and inside the hysteresis band', async () => {
  let builds = 0;
  const controller = createTessellationController(quad, { prepare(mesh) { builds++; return mesh; } });
  const projection = view(150);
  assert.equal(await controller.update(projection), true);
  assert.equal(controller.triangles, 2);
  assert.equal(await controller.update(projection), false);
  assert.equal(await controller.update(view(135)), false);
  assert.equal(builds, 1);
  assert.equal(await controller.update(view(124)), true);
  assert.equal(controller.triangles, 4);
  assert.equal(await controller.update(view(150)), false);
  assert.equal(await controller.update(view(160)), true);
  assert.equal(controller.triangles, 2);
  projection.clipFromLocal[0] = 4;
  assert.equal(await controller.update(projection), true);
  assert.ok(controller.triangles > 2);
  controller.destroy();
  await assert.rejects(controller.update(projection), /destroyed/);
});

type Job = { signal: AbortSignal; resolve: (resource: string) => void; reject: (error: Error) => void };
/** A prepare that resolves only when the test says so. */
function slow(jobs: Job[]) {
  return (_: MeshInput, signal: AbortSignal) => new Promise<string>((resolve, reject) => jobs.push({ signal, resolve, reject }));
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('controller runs one prepare at a time, publishes it and lets only the newest view wait', { timeout: 5000 }, async () => {
  const jobs: Job[] = [];
  const released: string[] = [];
  const controller = createTessellationController(quad, { levels: 4, prepare: slow(jobs), release: value => released.push(value) });
  const base = controller.update(view(200));
  await flush();
  jobs[0].resolve('base');
  assert.equal(await base, true);
  // Newer views neither cancel the plan in flight nor start a second preparation.
  const middle = controller.update(view(20));
  const dropped = controller.update(view(5));
  const near = controller.update(view(3));
  assert.equal(controller.update(view(3)), near);
  await flush();
  assert.equal(jobs.length, 2);
  assert.equal(await dropped, false);
  // The plan in flight is closer to the newest view than the surface on screen, so it is published.
  jobs[1].resolve('middle');
  assert.equal(await middle, true);
  assert.equal(controller.current, 'middle');
  await flush();
  assert.equal(jobs.length, 3);
  jobs[2].resolve('near');
  assert.equal(await near, true);
  assert.equal(controller.current, 'near');
  assert.deepEqual(released, ['base', 'middle']);
  assert.ok(jobs.every(job => !job.signal.aborted));
  // A failed preparation keeps the surface on screen.
  const failed = controller.update(view(200));
  await flush();
  jobs[3].reject(Error('upload'));
  await assert.rejects(failed, /upload/);
  assert.equal(controller.current, 'near');
  // A result for a view the camera has left, back to the surface on screen, is retired unpublished.
  const reversed = controller.update(view(200));
  assert.equal(await controller.update(view(3)), false);
  await flush();
  jobs[4].resolve('reversed');
  assert.equal(await reversed, false);
  assert.equal(controller.current, 'near');
  // Teardown aborts the work in flight and releases its late result.
  const teardown = controller.update(view(200));
  await flush();
  controller.destroy();
  controller.destroy();
  assert.ok(jobs[5].signal.aborted);
  jobs[5].resolve('late');
  assert.equal(await teardown, false);
  assert.equal(controller.current, undefined);
  assert.deepEqual(released, ['base', 'middle', 'reversed', 'near', 'late']);
  await assert.rejects(controller.update(view(3)), /destroyed/);
});

test('a view oscillating across a band edge starts one rebuild, not one per crossing', { timeout: 5000 }, async () => {
  const jobs: Job[] = [];
  const controller = createTessellationController(quad, { prepare: slow(jobs) });
  const base = controller.update(view(150));
  await flush();
  jobs[0].resolve('whole');
  assert.equal(await base, true);
  assert.equal(controller.triangles, 2);
  // The 141-pixel diagonal leaves the band of the published plan at 128 pixels and is back inside at 129.
  const requests = [];
  for (let i = 0; i < 10; i++) {
    requests.push(controller.update(view(128)));
    await flush();
    requests.push(controller.update(view(129)));
    await flush();
  }
  assert.equal(jobs.length, 2);
  jobs[1].resolve('split');
  assert.ok((await Promise.all(requests)).every(Boolean));
  assert.equal(controller.current, 'split');
  assert.equal(controller.triangles, 4);
  for (let i = 0; i < 10; i++) assert.equal(await controller.update(view(i % 2 ? 128 : 129)), false);
  assert.equal(jobs.length, 2);
  controller.destroy();
});

test('a rebuild that throws leaves the plan in flight and the published surface alone', { timeout: 5000 }, async () => {
  // At 2^23 a unit edge has no float32 midpoint, so splitting it fails. The other edges split cleanly.
  const far = 2 ** 23;
  const mesh: MeshInput = {
    name: 'offset', positions: [0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0, far, 0, 0, far + 1, 0, 0, far, 1, 0],
    indices: [0, 1, 2, 0, 2, 3, 4, 5, 6],
  };
  const jobs: Job[] = [];
  const controller = createTessellationController(mesh, { prepare: slow(jobs) });
  const base = controller.update(view(300));
  await flush();
  jobs[0].resolve('base');
  assert.equal(await base, true);
  const healthy = controller.update(view(250));
  const failing = controller.update(view(90));
  await flush();
  jobs[1]?.resolve('healthy');
  assert.equal(await healthy, true);
  assert.equal(controller.current, 'healthy');
  assert.equal(controller.triangles, 5);
  await assert.rejects(failing, /float32 precision/);
  assert.equal(controller.current, 'healthy');
  assert.equal(jobs.length, 2);
  await assert.rejects(controller.update(view(90)), /float32 precision/);
  assert.equal(controller.current, 'healthy');
  controller.destroy();
});

test('a steady approach keeps replacing the surface while every update outruns prepare', { timeout: 5000 }, async () => {
  const jobs: Job[] = [];
  const controller = createTessellationController({ name: 'ground', ...plane(4, 4) }, { levels: 5, prepare: slow(jobs) });
  const cam = createCamera({ near: 0.1 });
  const frame = (distance: number) => {
    lookAt(cam, 0.3, -0.5 * distance, distance, 0, 0, 0);
    updateCamera(cam, 640, 480);
    return controller.update({ clipFromLocal: cam.viewProj, width: 640, height: 480, maxEdgePixels: 12 });
  };
  const first = frame(24);
  await flush();
  jobs[0].resolve('0');
  assert.equal(await first, true);
  const start = controller.triangles;
  const published = new Set([controller.current]);
  // Every step leaves the hysteresis band, and each preparation finishes only after two more updates.
  let settled = 0;
  const settleNext = async () => {
    jobs[++settled].resolve(String(settled));
    await flush();
    published.add(controller.current);
  };
  for (let step = 1; step <= 30; step++) {
    void frame(24 * 0.88 ** step);
    await flush();
    if (step % 3 === 0 && jobs.length - 1 > settled) await settleNext();
  }
  while (jobs.length - 1 > settled) await settleNext();
  assert.ok(published.size >= 6, `${published.size} surfaces published`);
  assert.ok(jobs.length <= published.size + 1, `${jobs.length} preparations for ${published.size} publications`);
  assert.ok(controller.triangles > 4 * start, `${start} to ${controller.triangles} triangles`);
  controller.destroy();
});

test('controller keeps a published resource through failure and teardown', { timeout: 5000 }, async () => {
  const jobs: Job[] = [];
  const controller = createTessellationController(quad, { levels: 4, prepare: slow(jobs) });
  const base = controller.update(view(200));
  await flush();
  jobs[0].reject(Error('first upload'));
  await assert.rejects(base, /first upload/);
  assert.equal(controller.current, undefined);
  const retry = controller.update(view(200));
  await flush();
  jobs[1].resolve('base');
  assert.equal(await retry, true);
  controller.destroy();
});

test('controller validates the mesh and every option at creation', () => {
  const prepare = (mesh: MeshInput) => mesh;
  const displacement = { width: 1, height: 1, data: Float32Array.of(0), scale: 1 };
  const cases: [MeshInput, object, RegExp][] = [
    [{ ...quad, indices: [0, 1, 9] }, {}, /indices\[2\] is 9/],
    [quad, { levels: 9 }, /levels must be an integer/],
    [quad, { maxTriangles: 0 }, /invalid maxTriangles/],
    [quad, { maxTriangles: 1 }, /already exceeds maxTriangles/],
    [quad, { maxEdgeLength: -1 }, /maxEdgeLength must be positive/],
    [quad, { region: [0, 0, 0, -1, 1, 1] }, /region must give/],
    [{ ...quad, uvs: undefined }, { displacement }, /needs primary UVs/],
    [{ ...quad, ranges: { aabbMin: [0, 0], aabbMax: [1, 1, 1] } }, {}, /ranges.aabbMin needs 3 numbers/],
  ];
  for (const [mesh, options, message] of cases) {
    assert.throws(() => createTessellationController(mesh, { ...options, prepare }), message);
  }
});

test('an unchanged view returns the same settled promise without validating again', async () => {
  let reads = 0;
  const clipFromLocal = new Proxy(create(), {
    get(target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const controller = createTessellationController(quad, { prepare: mesh => mesh });
  const projection = { clipFromLocal, width: 200, height: 200, maxEdgePixels: 150 };
  assert.equal(await controller.update(projection), true);
  const settled = controller.update(projection);
  reads = 0;
  for (let i = 0; i < 100; i++) assert.equal(controller.update(projection), settled);
  // One comparison reads each element once. Finite checks plus an inverse read each of them many times.
  assert.ok(reads <= 16 * 100, `${reads} matrix reads for 100 unchanged updates`);
  assert.equal(await settled, false);
  clipFromLocal[0] = 2;
  assert.notEqual(controller.update(projection), settled);
  controller.destroy();
});

test('invalid projections and hysteresis fail explicitly', () => {
  for (const invalid of [{ width: 0 }, { height: 3.1 }, { maxEdgePixels: Infinity }, { maxEdgePixels: 0 },
    { clipFromLocal: [] }, { clipFromLocal: new Float32Array(16) }, { clipFromLocal: create().fill(NaN) }]) {
    assert.throws(() => tessellate(quad, { projection: { ...view(10), ...invalid } }), /tessellate/);
  }
  for (const hysteresis of [-1, 1, NaN]) {
    assert.throws(() => createTessellationController(quad, { hysteresis, prepare: m => m }), /hysteresis/);
  }
});
