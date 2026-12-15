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

/** Every directed edge inside the unit quad has its reverse, so no split leaves a T-junction. */
function assertConforming(mesh: MeshInput) {
  const p = mesh.positions, edges = new Set<string>();
  const key = (a: number, b: number) => `${p[3 * a]},${p[3 * a + 1]}>${p[3 * b]},${p[3 * b + 1]}`;
  const each = (visit: (a: number, b: number) => void) => {
    for (let k = 0; k < mesh.indices.length; k += 3) {
      for (let j = 0; j < 3; j++) visit(mesh.indices[k + j], mesh.indices[k + (j + 1) % 3]);
    }
  };
  each((a, b) => edges.add(key(a, b)));
  each((a, b) => {
    const border = [0, 1].some(c => p[3 * a + c] === p[3 * b + c] && (p[3 * a + c] === 0 || p[3 * a + c] === 1));
    assert.ok(border || edges.has(key(b, a)), `open edge ${key(a, b)}`);
  });
}

test('a level over maxTriangles keeps its longest edges, so detail never drops as edges grow', () => {
  const capped = (maxEdgePixels: number) => tessellate(quad, { levels: 4, maxTriangles: 31, projection: view(maxEdgePixels) });
  // The review's case: 100-pixel quad sides at 60 and then 40 pixels. Discarding the over-budget level gave 16 then 8.
  assert.equal(capped(60).indices.length / 3, 16);
  assert.ok(capped(40).indices.length / 3 > 16);
  let previous = 0;
  for (let px = 150; px >= 1; px *= 0.9) {
    const mesh = capped(px), triangles = mesh.indices.length / 3;
    assert.ok(triangles >= previous && triangles <= 31, `${triangles} triangles at ${px.toFixed(1)} pixels after ${previous}`);
    assert.equal(signedArea(mesh), 1);
    assertConforming(mesh);
    assert.deepEqual(mesh.submeshes?.map(g => g.material), [2, 4]);
    assert.equal(mesh.submeshes![1].firstIndex, mesh.submeshes![0].indexCount);
    assert.equal(mesh.submeshes![1].firstIndex + mesh.submeshes![1].indexCount, mesh.indices.length);
    previous = triangles;
  }
  assert.ok(previous >= 30);
  // One triangle short of a full level: the diagonal and three of the four sides split.
  assert.equal(tessellate(quad, { projection: view(1), maxTriangles: 7 }).indices.length / 3, 7);
  assert.throws(() => tessellate(quad, { projection: view(1), maxTriangles: 1 }), /already exceeds/);
  assert.throws(() => tessellate(quad, { maxTriangles: 7 }), /exceeds/);
});

test('the cap skips a group of coincident edges that does not fit and splits shorter edges together', () => {
  const sheet: MeshInput = {
    name: 'two-sided sheet',
    positions: [...Array.from(quad.positions), ...Array.from(quad.positions)],
    indices: [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6],
  };
  for (const maxTriangles of [31, 47]) {
    const mesh = tessellate(sheet, { levels: 4, maxTriangles, projection: view(1) });
    assert.equal(mesh.indices.length / 3, maxTriangles - 1);
    assertConforming(mesh);
  }
});

test('a midpoint that rounds onto a neighbouring edge does not produce a collapsed child', () => {
  const y = Math.fround(2.159), up = Math.fround(y + 2 ** -22);
  const sliver = { name: 'sliver', positions: [1.75, y, 0, 2, y, 0, 1.875, up, 0], indices: [0, 1, 2] };
  assert.throws(() => tessellate(sliver, { levels: 1, maxEdgeLength: 0.01 }), /collapse or reverse a child triangle/);
});

test('under perspective the triangle count never drops as the camera approaches a capped mesh', () => {
  const ground = { name: 'ground', ...plane(4, 4, 3, 3) };
  const cam = createCamera({ near: 0.1 });
  for (const [maxTriangles, maxEdgePixels] of [[300, 10], [1000, 6], [4000, 4]]) {
    let previous = 0, capped = 0;
    for (let distance = 40; distance > 0.4; distance *= 0.96) {
      lookAt(cam, 0.4, -0.7 * distance, distance, 0, 0, 0);
      updateCamera(cam, 640, 480);
      const projection = { clipFromLocal: cam.viewProj, width: 640, height: 480, maxEdgePixels };
      const triangles = tessellate(ground, { levels: 6, maxTriangles, projection }).indices.length / 3;
      // At the cap an interior edge costs two triangles, so whether the last one fits depends on the parity
      // of the rounds before it. That one triangle is the only step down allowed.
      const parity = previous === maxTriangles && triangles === maxTriangles - 1;
      assert.ok((triangles >= previous || parity) && triangles <= maxTriangles,
        `${triangles} triangles at distance ${distance.toFixed(2)} after ${previous}, cap ${maxTriangles}`);
      previous = Math.max(previous, triangles);
      if (triangles >= maxTriangles - 1) capped++;
    }
    assert.ok(capped >= 20, `the cap of ${maxTriangles} binds at ${capped} distances`);
  }
});

test('controller neither rebuilds nor republishes while the cap holds and the plan is unchanged', async () => {
  const built: MeshInput[] = [];
  const controller = createTessellationController(quad, { levels: 4, maxTriangles: 31, prepare(mesh) { built.push(mesh); return mesh; } });
  assert.equal(await controller.update(view(60)), true);
  assert.equal(controller.triangles, 16);
  assert.equal(await controller.update(view(40)), true);
  const capped = controller.triangles;
  assert.ok(capped > 16 && capped <= 31, `${capped} triangles`);
  for (const px of [36, 30, 20, 10, 4, 1]) assert.equal(await controller.update(view(px)), false, `${px} pixels`);
  assert.equal(built.length, 2);
  assert.equal(controller.triangles, capped);
  controller.destroy();
});

test('under perspective the controller publishes only changed geometry and never less of it', async () => {
  const built: MeshInput[] = [];
  const ground = { name: 'ground', ...plane(4, 4, 3, 3) };
  const maxTriangles = 600;
  const controller = createTessellationController(ground, { levels: 6, maxTriangles, prepare(mesh) { built.push(mesh); return mesh; } });
  const cam = createCamera({ near: 0.1 });
  let previous = 0;
  for (let distance = 40; distance > 0.4; distance *= 0.97) {
    lookAt(cam, 0.4, -0.7 * distance, distance, 0, 0, 0);
    updateCamera(cam, 640, 480);
    await controller.update({ clipFromLocal: cam.viewProj, width: 640, height: 480, maxEdgePixels: 8 });
    const triangles = controller.triangles;
    const parity = previous === maxTriangles && triangles === maxTriangles - 1;
    assert.ok((triangles >= previous || parity) && triangles <= maxTriangles,
      `${triangles} triangles at distance ${distance.toFixed(2)} after ${previous}`);
    previous = Math.max(previous, triangles);
  }
  assert.ok(previous === maxTriangles, `${previous} triangles at the end`);
  const equal = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.prototype.every.call(a, (v, i) => v === b[i]);
  for (let k = 1; k < built.length; k++) {
    const a = built[k - 1], b = built[k];
    assert.ok(!(equal(a.indices, b.indices) && equal(a.positions, b.positions)), `preparation ${k} repeats the one before it`);
  }
  controller.destroy();
});

test('a budgeted check of a large capped plan converges after its view stops changing', async () => {
  const mesh = { name: 'large ground', ...plane(4, 4, 40, 40) };
  const options = { levels: 3, maxTriangles: 20_000 };
  const controller = createTessellationController(mesh, { ...options, prepare: m => m });
  assert.equal(await controller.update(view(2)), true);
  const old = controller.current;
  const target = view(2, 400, 200);
  target.clipFromLocal[4] = -1;
  assert.equal(await controller.update(target), false, 'the cap check takes more than one update');
  assert.equal(controller.current, old);
  let rebuilt = false;
  for (let frame = 0; frame < 8 && !rebuilt; frame++) rebuilt = await controller.update(target);
  assert.ok(rebuilt, 'the fixed view completes the bounded check');
  const expected = tessellate(mesh, { ...options, projection: target });
  assert.deepEqual(controller.current!.indices, expected.indices);
  assert.deepEqual(controller.current!.positions, expected.positions);
  assert.equal(await controller.update(target), false);
  controller.destroy();
});

test('an edge crossing the near plane measures at most the viewport diagonal', () => {
  const projection = { clipFromLocal: perspectiveReverseZ(create(), Math.PI / 2, 1, 0.1), width: 200, height: 200, maxEdgePixels: 300 };
  // Two edges leave the eye plane off axis. Unclamped, the visible part of each projects to 900 pixels.
  const crossing = { name: 'crossing', positions: [1, 0, 0, 1, 0, -1, 0, 0, -1], indices: [0, 1, 2] };
  assert.equal(tessellate(crossing, { projection }).indices.length, 3);
  // Below the 283-pixel diagonal both split, and only they: the third edge is 100 pixels long.
  assert.equal(tessellate(crossing, { projection: { ...projection, maxEdgePixels: 280 } }).indices.length, 9);
});

test('projection clips both depth planes and handles a point exactly on the eye plane', () => {
  const projection = { ...view(10), clipFromLocal: perspectiveReverseZ(create(), Math.PI / 2, 1, 0.1) };
  const triangle = (a: number, b: number, c: number) => ({
    name: 'edge', positions: [0, 0, a, 1, 0, b, 0, 1, c], indices: [0, 1, 2],
  });
  assert.equal(tessellate(triangle(0, 1, -0.01), { projection }).indices.length, 3);
  assert.equal(tessellate(triangle(2, 2, 2), { projection: view(1) }).indices.length, 3);
  assert.equal(tessellate(triangle(-1, -1, -1), { projection: view(1) }).indices.length, 3);
  // One corner sits between the eye and the near plane, on the eye plane, or behind the eye. Each edge from it
  // is measured from where it crosses the near plane at z = -0.1: 47 pixels for z = -0.05, nothing for z = 0
  // (seen end-on), and 450 pixels clamped to the 283-pixel diagonal for z = 1. The far edge is 141 pixels.
  for (const [z, first] of [[-0.05, 4], [0, 2], [1, 4]]) {
    assert.equal(tessellate(triangle(z, -1, -1), { projection }).indices.length / 3, first, `level 1 with a corner at z = ${z}`);
    const split = tessellate(triangle(z, -1, -1), { levels: 3, projection });
    assert.ok(split.indices.length > 3 * first && Array.from(split.positions).every(Number.isFinite));
    assert.equal(signedArea(split), 0.5);
    if (z !== 0) continue;
    // Every edge from a corner at the eye is a ray through the eye, so no round ever splits one.
    for (let i = 3; i < split.positions.length; i += 3) {
      const [x, y] = [split.positions[i], split.positions[i + 1]];
      assert.ok(!(y === 0 && x > 0 && x < 1) && !(x === 0 && y > 0 && y < 1), `vertex ${i / 3} splits an edge from the eye`);
    }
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
  // A camera writes its matrix in place, so the published plan must not share the caller's array.
  const camera = view(160);
  assert.equal(await controller.update(camera), true);
  assert.equal(controller.triangles, 2);
  camera.clipFromLocal[0] = 4;
  assert.equal(await controller.update(camera), true);
  assert.ok(controller.triangles > 2);
  controller.destroy();
  await assert.rejects(controller.update(camera), /destroyed/);
});

type Job = { signal: AbortSignal; resolve: (resource: string) => void; reject: (error: Error) => void };
/** A prepare that resolves only when the test says so. */
function slow(jobs: Job[]) {
  return (_: MeshInput, signal: AbortSignal) => new Promise<string>((resolve, reject) => jobs.push({ signal, resolve, reject }));
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('under perspective a camera jitter inside the band reuses the surface and a larger move rebuilds', async () => {
  let builds = 0;
  const controller = createTessellationController({ name: 'ground', ...plane(4, 4, 3, 3) }, {
    levels: 5, prepare(mesh) { builds++; return mesh; },
  });
  const cam = createCamera({ near: 0.1 });
  const at = (distance: number) => {
    lookAt(cam, 0.4, -0.7 * distance, distance, 0, 0, 0);
    updateCamera(cam, 640, 480);
    return controller.update({ clipFromLocal: cam.viewProj, width: 640, height: 480, maxEdgePixels: 8 });
  };
  assert.equal(await at(6), true);
  const triangles = controller.triangles;
  for (const distance of [6.03, 5.97, 6.02, 6]) assert.equal(await at(distance), false, `distance ${distance}`);
  assert.equal(builds, 1);
  assert.equal(await at(4), true);
  assert.equal(builds, 2);
  assert.ok(controller.triangles > triangles);
  controller.destroy();
});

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

test('a camera reversing across a band edge settles without repeated rebuilds', async () => {
  const mesh = { name: 'ground', ...plane(4, 4, 3, 3) };
  const cam = createCamera({ near: 0.1 });
  const at = (distance: number) => {
    lookAt(cam, 0.4, -0.7 * distance, distance, 0, 0, 0);
    updateCamera(cam, 640, 480);
    return { clipFromLocal: cam.viewProj.slice(), width: 640, height: 480, maxEdgePixels: 8 };
  };
  let builds = 0;
  const controller = createTessellationController(mesh, { levels: 6, prepare: m => { builds++; return m; } });
  const far = at(6 * 1.06), near = at(6 * 0.94);
  assert.equal(await controller.update(far), true);
  for (let frame = 0; frame < 20; frame++) await controller.update(frame % 2 ? far : near);
  assert.ok(builds <= 3, `${builds} preparations over 20 reversals`);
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

test('a far preparation cannot replace a finer surface once the camera moves near', async () => {
  const jobs: Job[] = [];
  const released: string[] = [];
  const controller = createTessellationController({ name: 'ground', ...plane(4, 4, 3, 3) }, {
    levels: 6, prepare: slow(jobs), release: value => released.push(value),
  });
  const cam = createCamera({ near: 0.1 });
  const at = (distance: number) => {
    lookAt(cam, 0.4, -0.7 * distance, distance, 0, 0, 0);
    updateCamera(cam, 640, 480);
    return controller.update({ clipFromLocal: cam.viewProj, width: 640, height: 480, maxEdgePixels: 8 });
  };
  const middle = at(4);
  jobs[0].resolve('middle');
  assert.equal(await middle, true);
  const triangles = controller.triangles;
  const far = at(30);
  const near = at(1);
  jobs[1].resolve('far');
  assert.equal(await far, false);
  assert.equal(controller.current, 'middle');
  assert.deepEqual(released, ['far']);
  jobs[2].resolve('near');
  assert.equal(await near, true);
  assert.ok(controller.triangles > triangles);
  controller.destroy();
});

test('an unchanged view retries both synchronous throws and rejected preparations', async () => {
  for (const fail of [() => { throw Error('upload'); }, () => Promise.reject(Error('upload'))]) {
    let calls = 0;
    const controller = createTessellationController(quad, {
      prepare: mesh => ++calls === 1 ? fail() : mesh,
    });
    const projection = view(100);
    await assert.rejects(controller.update(projection), /upload/);
    assert.equal(await controller.update(projection), true);
    assert.equal(await controller.update(projection), false);
    assert.equal(calls, 2);
    controller.destroy();
  }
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
