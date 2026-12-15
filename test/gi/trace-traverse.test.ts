// The tracing core's traversal and top tree: the GI tracer's acceptance rules on single triangles, instance maps
// with distances kept in world units, the stack bound on trees that are as deep as the builder allows at both levels,
// the nearer-child order, and no allocation while tracing or moving instances, there and in the probe solver's adapter.
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import test from 'node:test';
import { box } from '../../src/asset/primitives.ts';
import { DiffuseMesh } from '../../src/gi/geometry.ts';
import type { DiffuseGiMesh } from '../../src/gi/types.ts';
import { buildBottomTree } from '../../src/gi/trace/bottom.ts';
import { MAX_DEPTH } from '../../src/gi/trace/layout.ts';
import { ProbeRayQuery, ProbeScene } from '../../src/gi/trace/probe.ts';
import { TraceScene } from '../../src/gi/trace/scene.ts';
import { ANY_HIT, ORIGIN_FRONT, PREPARED, prepareOrigins, trace, TraceQuery } from '../../src/gi/trace/traverse.ts';
import { bruteForce } from '../../bench/gi/trace/brute.ts';
import { closedRoom, random, torusProxy, type Fixture } from '../../bench/gi/trace/fixtures.ts';

const unit = buildBottomTree([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 2]);

function sceneOf(fixture: Fixture): TraceScene {
  const trees = fixture.meshes.map(mesh => buildBottomTree(mesh.positions, mesh.indices));
  const scene = new TraceScene(trees, fixture.instances.map(instance => instance.mesh));
  fixture.instances.forEach((instance, i) => scene.setTransform(i, instance.position, instance.rotation, instance.scale));
  return scene;
}

test('one triangle keeps the GI tracer rules: inclusive edges, exclusive limits, a front face through the origin', () => {
  const scene = new TraceScene([unit], [0]), query = new TraceQuery(scene);
  const hit = (values: number[], flags: number): number | null => trace(scene, Float64Array.from(values), query, flags) ? query.hit[0] : null;
  // A −0 direction component along the triangle's edge plane x = 0.
  assert.equal(hit([0, 0.5, 1, -0, 0, -1, 2, 0], ORIGIN_FRONT), 1);
  assert.equal(hit([-Number.EPSILON, 0.5, 1, 0, 0, -1, 2, 0], ORIGIN_FRONT), null);
  assert.equal(hit([0, 0.5, 1, 0, 0, -1, 1, 0], ANY_HIT), null);
  assert.equal(hit([0, 0.5, 1, 0, 0, -1, 2, 1], ANY_HIT), null);
  assert.equal(hit([0, 0.5, 1, 0, 0, -1, 1.0000001, 0.9999999], ANY_HIT), 1);
  // The face's normal is +z. From an origin on it, a ray into the front is a hit at 0; out through the back passes.
  assert.equal(hit([0.25, 0.25, 0, 0, 0, -1, 2, 0], ORIGIN_FRONT), 0);
  assert.equal(query.hitWords[3], 1);
  assert.equal(hit([0.25, 0.25, 0, 0, 0, -1, 2, 0], 0), null);
  assert.equal(hit([0.25, 0.25, 0, 0, 0, 1, 2, 0], ORIGIN_FRONT), null);
  assert.equal(hit([0.25, 0.25, 1, 0, 0, -1, 2, 0], 0), 1);
  assert.equal(query.hitWords[3], 1);
  assert.equal(hit([0.25, 0.25, -1, 0, 0, 1, 2, 0], 0), 1);
  assert.equal(query.hitWords[3], 0, 'back face');
  // A ray in the triangle's own plane has a determinant of exactly zero and no hit.
  assert.equal(hit([-1, 0.25, 0, 1, 0, 0, 5, 0], 0), null);
});

test('the probe solver\'s shadow rays answer only whether they hit', () => {
  const inputs: DiffuseGiMesh[] = [{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], albedo: [1, 1, 1] }];
  const meshes = inputs.map(input => new DiffuseMesh(input)), query = new ProbeRayQuery(new ProbeScene(meshes, inputs));
  const ray = Float64Array.from([0.25, 0.25, 1, 0, 0, -1, 2, 0]);
  assert.ok(query.trace(meshes, ray, false));
  assert.deepEqual([query.distance, query.mesh, query.triangle, query.front], [1, 0, 0, true]);
  // The solver reads nothing else of a shadow ray, so the adapter sets no result field for one: the closest hit's stay.
  ray[2] = 0.5;
  assert.ok(query.trace(meshes, ray, true));
  assert.deepEqual([query.distance, query.mesh, query.triangle, query.front], [1, 0, 0, true]);
});

test('instances map rays by translation, rotation and scale, and distances stay in world units', () => {
  const scene = new TraceScene([unit], [0, 0]), query = new TraceQuery(scene), ray = new Float64Array(8);
  const cast = (x: number, y: number, z: number, dx: number, dy: number, dz: number): boolean => {
    ray.set([x, y, z, dx, dy, dz, Infinity, 0]);
    return trace(scene, ray, query, ORIGIN_FRONT);
  };
  // Instance 0: the triangle scaled (2, 3, 1), turned a half turn about x (its normal now −z), and moved to z = 5.
  scene.setTransform(0, [1, 1, 5], [1, 0, 0, 0], [2, 3, 1]);
  scene.setTransform(1, [100, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
  assert.ok(cast(1.5, 0.5, -2, 0, 0, 1));
  assert.equal(query.hit[0], 7);
  assert.deepEqual([...query.hitWords], [0, 0, 0, 1]);
  // Inside the scaled triangle only: local (0.7, 0.2) maps to world (2.4, 0.4).
  assert.ok(cast(2.4, 0.4, -2, 0, 0, 1));
  assert.ok(!cast(2.4, 1.4, -2, 0, 0, 1));
  // A direction of length 2 halves the distance parameter.
  assert.ok(cast(1.5, 0.5, -2, 0, 0, 2));
  assert.equal(query.hit[0], 3.5);
  // Moving an instance rebuilds the top tree on the next trace.
  scene.setTransform(0, [1, 1, 9], [1, 0, 0, 0], [2, 3, 1]);
  assert.ok(scene.dirty);
  assert.ok(cast(1.5, 0.5, -2, 0, 0, 1));
  assert.equal(query.hit[0], 11);
  assert.ok(!scene.dirty);
  // Mirroring a flat triangle across its own plane leaves it where it was, on the same side.
  scene.setTransform(0, [1, 1, 9], [1, 0, 0, 0], [2, 3, -1]);
  assert.ok(cast(1.5, 0.5, -2, 0, 0, 1));
  assert.deepEqual([query.hit[0], query.hitWords[3]], [11, 1]);
  // Mirrored across x, its world normal turns from −z to +z, so a ray along +z meets its back.
  scene.setTransform(0, [1, 1, 9], [1, 0, 0, 0], [-2, 3, 1]);
  assert.ok(cast(0.5, 0.5, -2, 0, 0, 1));
  assert.deepEqual([query.hit[0], query.hitWords[3]], [11, 0]);
  // The rigid form keeps the caller's matrix: a quarter turn about z as GI meshes store it.
  scene.setRigid(1, [0, 0, 3], [0, -1, 0, 1, 0, 0, 0, 0, 1], true);
  assert.ok(cast(-0.25, 0.25, 0, 0, 0, 1));
  assert.equal(query.hitWords[0], 1);
  assert.equal(query.hit[0], 3);
  // Prepared origins give the same answer as mapping the origin per ray.
  prepareOrigins(scene, ray, query);
  assert.ok(trace(scene, ray, query, ORIGIN_FRONT | PREPARED));
  assert.equal(query.hit[0], 3);
});

test('prepared rays keep each transformed instance origin and the exclusive distance limits', () => {
  const scene = new TraceScene([unit], [0, 0]), query = new TraceQuery(scene);
  scene.setRigid(0, [0, 0, 2], [0, -1, 0, 1, 0, 0, 0, 0, 1], true);
  scene.setRigid(1, [0, 1, 4], [0, 1, 0, -1, 0, 0, 0, 0, 1], true);
  // The same oblique ray crosses separate points of the two instances, at distances 2 and 4.
  const ray = new Float64Array([0.625, 0.25, 6, -0.25, 0, -1, 6, 0]);
  prepareOrigins(scene, ray, query);
  for (const flags of [ORIGIN_FRONT, ORIGIN_FRONT | PREPARED]) {
    ray[7] = 0;
    assert.ok(trace(scene, ray, query, flags));
    assert.deepEqual([...query.hitWords], [1, 0, 0, 1]);
    assert.deepEqual([...query.hit], [2, 0.75, 0.125]);
    ray[7] = 2;
    assert.ok(trace(scene, ray, query, flags));
    assert.deepEqual([...query.hitWords], [0, 0, 0, 1]);
    assert.deepEqual([...query.hit], [4, 0.25, 0.375]);
  }
  ray[6] = 2;
  ray[7] = 0;
  assert.ok(!trace(scene, ray, query, ORIGIN_FRONT | PREPARED));
});

test('trees as deep as the builder allows at both levels stay within the stack', () => {
  // 300 walls across the x axis, each 1.2 times farther out and larger than the last: SAH splits a few walls off per
  // level until the depth bound takes over. The top tree holds 300 copies of that chain, each squashed along x into a
  // slab and placed the same way, so both levels reach MAX_DEPTH. A ray near the x axis meets both children of most
  // nodes on its way to the nearest slab's nearest wall, and those walls are too small to hit, so the traversal must
  // come back for the siblings it pushed at both levels.
  const count = 300, length = 1.2 ** (count - 1), positions: number[] = [], indices: number[] = [];
  for (let i = 0; i < count; i++) {
    const x = 1.2 ** i;
    positions.push(x, -x, -x, x, x, -x, x, 0, x);
    indices.push(i * 3, i * 3 + 1, i * 3 + 2);
  }
  const chain = buildBottomTree(positions, indices);
  assert.equal(chain.depth, MAX_DEPTH);
  const scene = new TraceScene([chain], new Array<number>(count).fill(0));
  for (let i = 0; i < count; i++) {
    const x = 1.2 ** i;
    scene.setTransform(i, [x, 0, 0], [0, 0, 0, 1], [1e-25 * x, x / length, x / length]);
  }
  scene.commit();
  assert.equal(scene.topDepth, MAX_DEPTH);
  const query = new TraceQuery(scene), ray = new Float64Array(8), next = random(5);
  let hits = 0;
  for (let n = 0; n < 1000; n++) {
    // Heights from 1 down to 1.2^-250: the first slab and wall large enough to be hit vary over the whole chain.
    const height = 1.2 ** (-250 * next()), turn = next() * 2 * Math.PI, tilt = n % 3 === 0 ? 1e-12 * (next() - 0.5) : 0;
    ray.set([0, height * Math.cos(turn), height * Math.sin(turn), 1, tilt, -tilt, Infinity, 0]);
    if (n % 4 === 3) ray[6] = 1.2 ** (next() * count);
    for (const flags of [0, ANY_HIT]) {
      const found = trace(scene, ray, query, flags), expected = bruteForce(scene, ray, flags);
      assert.equal(found, expected.hit, `ray ${n}`);
      if (found && flags === 0) {
        hits++;
        assert.deepEqual([query.hitWords[0], query.hitWords[1], query.hit[0]], [expected.instance, expected.record, expected.t], `ray ${n}`);
      }
    }
  }
  assert.ok(hits > 500, `${hits} hits`);
});

/** Mean nodes visited per closest-hit ray from inside the closed room and from around the torus. */
function work(): { room: number; torus: number } {
  const result = { room: 0, torus: 0 };
  for (const [name, fixture] of [['room', closedRoom()], ['torus', torusProxy()]] as const) {
    const scene = sceneOf(fixture), query = new TraceQuery(scene), ray = new Float64Array(8), next = random(11);
    const rays = 20_000;
    for (let n = 0; n < rays; n++) {
      for (let k = 0; k < 3; k++) ray[k] = fixture.min[k] + next() * (fixture.max[k] - fixture.min[k]);
      const z = next() * 2 - 1, phi = next() * 2 * Math.PI, radial = Math.sqrt(1 - z * z);
      ray.set([radial * Math.cos(phi), radial * Math.sin(phi), z, Infinity, 0], 3);
      trace(scene, ray, query, ORIGIN_FRONT);
    }
    result[name] = query.counters[0] / rays;
  }
  return result;
}

test('closest hits visit the nearer child first and cull the farther', () => {
  const visits = work();
  // Measured with the nearer child first: 14.7 nodes per ray in the room and 16.8 around the torus. Taking the farther
  // child first finds the same hits after 25.1 nodes around the torus; the room's few small trees barely notice.
  assert.ok(visits.room < 17, `room: ${visits.room} nodes per ray`);
  assert.ok(visits.torus < 20, `torus: ${visits.torus} nodes per ray`);
});

test('shadow rays take the farther top-tree child first, past the mesh they leave', () => {
  // The probe solver's shadow rays start 1e-6 above the surface they leave, inside that mesh's padded box, and are
  // blocked by a plate near the light. Measured: 10.0 nodes and 1.5 triangles per ray; with the nearer child first in
  // the top tree as well, 16.9 nodes and 5.5 triangles, most of them in the floor the rays leave.
  const slab = (w: number, h: number, d: number) => { const b = box(w, h, d); return buildBottomTree(b.positions, b.indices); };
  const placed: [number, number[]][] = [[0, [0, -0.05, 0]], [2, [0, 3, 0]]];
  for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) placed.push([1, [-3.5 + i, 0.1, -3.5 + j]]);
  const scene = new TraceScene([slab(10, 0.1, 10), slab(0.2, 0.2, 0.2), slab(2, 0.05, 2)], placed.map(([mesh]) => mesh));
  placed.forEach(([, position], i) => scene.setTransform(i, position, [0, 0, 0, 1], [1, 1, 1]));
  const query = new TraceQuery(scene), ray = new Float64Array(8), rays = 1000;
  let blocked = 0;
  for (let k = 0; k < rays; k++) {
    const x = -0.6 + 1.2 * ((k * 0.618034) % 1), z = -0.6 + 1.2 * ((k * 0.754878) % 1);
    const dx = -x, dy = 4 - 1e-6, dz = -z, d = Math.hypot(dx, dy, dz);
    ray.set([x, 1e-6, z, dx / d, dy / d, dz / d, d, 1e-6]);
    if (trace(scene, ray, query, ANY_HIT)) blocked++;
  }
  assert.equal(blocked, rays);
  assert.ok(query.counters[0] / rays < 12, `${query.counters[0] / rays} nodes per ray`);
  assert.ok(query.counters[1] / rays < 2, `${query.counters[1] / rays} triangles per ray`);
});

test('instance maps and setters are validated', () => {
  assert.throws(() => new TraceScene([unit], [1]), /names a mesh outside the scene/);
  const scene = new TraceScene([unit], [0]);
  assert.throws(() => scene.setTransform(1, [0, 0, 0], [0, 0, 0, 1], [1, 1, 1]), /index is outside the scene/);
  assert.throws(() => scene.setTransform(0, [0, NaN, 0], [0, 0, 0, 1], [1, 1, 1]), /position contains an invalid component/);
  assert.throws(() => scene.setTransform(0, [0, 0, 0], [0, 0, 0, 0], [1, 1, 1]), /nonzero finite quaternion/);
  assert.throws(() => scene.setTransform(0, [0, 0, 0], [0, 0, 0, 1], [1, 0, 1]), /scale must be finite and nonzero/);
  assert.throws(() => scene.setRigid(0, [0, 0, 0], [1, 0, 0, 0, 1, 0, 0, 0, Infinity], true), /rotation contains an invalid component/);
  // No instances: nothing is hit.
  const empty = new TraceScene([unit], []);
  assert.equal(trace(empty, Float64Array.from([0, 0, 1, 0, 0, -1, 9, 0]), new TraceQuery(empty), 0), false);
});

function engineBytes(node: { callFrame: { url: string }; selfSize: number; children: unknown[] }, inEngine = false): number {
  const here = inEngine || node.callFrame.url.includes('/src/');
  let bytes = here ? node.selfSize : 0;
  for (const child of node.children as (typeof node)[]) bytes += engineBytes(child, here);
  return bytes;
}

/** Runs `run(frames)` until a window of `frames` frames samples no allocation from src/, up to 12; returns the last. */
async function quietWindow(run: (frames: number) => void, frames: number): Promise<{ bytes: number; windows: number }> {
  const session = new Session();
  session.connect();
  let bytes = -1, windows = 0;
  try {
    // Optimizing compiles land on a background thread: measure windows until one samples nothing from the engine.
    while (bytes !== 0 && windows < 12) {
      windows++;
      await session.post('HeapProfiler.startSampling', {
        samplingInterval: 64, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
      });
      run(frames);
      const { profile } = await session.post('HeapProfiler.stopSampling');
      bytes = engineBytes(profile.head);
    }
  } finally {
    session.disconnect();
  }
  return { bytes, windows };
}

test('tracing, preparing origins and moving instances allocate nothing once warm', async () => {
  const fixture = closedRoom(), scene = sceneOf(fixture), query = new TraceQuery(scene);
  const ray = new Float64Array(8), next = random(3), position = [0, 0, 0], rotation = [0, 0, 0, 1], scale = [1, 1, 1];
  const rigid = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const run = (frames: number): void => {
    for (let frame = 0; frame < frames; frame++) {
      // A crate moves and turns every frame, which rebuilds the top tree on the next trace.
      position[0] = -1.5 + 0.1 * (frame & 7); position[1] = 0.5; position[2] = 0.75;
      rotation[1] = 0.05 * (frame & 3);
      scene.setTransform(1, position, rotation, scale);
      scene.setRigid(3, position, rigid, (frame & 1) === 1);
      for (let n = 0; n < 32; n++) {
        for (let k = 0; k < 3; k++) ray[k] = fixture.min[k] + next() * (fixture.max[k] - fixture.min[k]);
        ray[3] = next() - 0.5; ray[4] = next() - 0.5; ray[5] = next() - 0.5; ray[6] = 3 + next(); ray[7] = 0;
        if (n === 0) prepareOrigins(scene, ray, query);
        trace(scene, ray, query, n === 0 ? ORIGIN_FRONT | PREPARED : n & 1 ? ANY_HIT : ORIGIN_FRONT);
      }
    }
  };
  run(20_000);
  const { bytes, windows } = await quietWindow(run, 2000);
  assert.equal(bytes, 0, `engine allocations in the last of ${windows} windows`);
});

test('the probe solver\'s queries and mesh moves allocate nothing once warm', async () => {
  // A float32 crate, a floor that f32 rounds and an exact wall; the probe lies on the floor, so preparing a probe
  // takes the rounded-origin test on the first two.
  const inputs: DiffuseGiMesh[] = [
    {
      positions: Float32Array.from([0, 0, 0, 0.3, 0, 0, 0, 0.3, 0, 0, 0, 0.3]),
      indices: [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3], albedo: [1, 1, 1], position: [0.5, 0.1, 0.5],
    },
    { positions: [-2, 0.1, -2, 2, 0.1, -2, 2, 0.1, 2, -2, 0.1, 2], indices: [0, 2, 1, 0, 3, 2], albedo: [1, 1, 1] },
    { positions: [-2, 0, 2, 2, 0, 2, 2, 2, 2, -2, 2, 2], indices: [0, 2, 1, 0, 3, 2], albedo: [1, 1, 1] },
  ];
  const meshes = inputs.map(input => new DiffuseMesh(input)), [crate] = meshes, probe = new ProbeScene(meshes, inputs);
  const primary = new ProbeRayQuery(probe, meshes.length), shadow = new ProbeRayQuery(probe);
  const ray = new Float64Array([0.3, 0.1, -0.7, 0, 0, 0, 6, 0]), next = random(5), position = [0.5, 0.1, 0.5], turn = [0, 0, 0, 1];
  let found = 0;
  const run = (frames: number): void => {
    for (let frame = 0; frame < frames; frame++) {
      // The crate moves every frame; every fourth frame the scene catches up through sync instead of move.
      position[0] = 0.5 + 0.05 * (frame & 7); turn[1] = 0.1 * (frame & 3); turn[3] = 1;
      crate.setTransform(position, turn);
      if ((frame & 3) === 0) probe.sync();
      else probe.move(0);
      primary.preparePrimary(meshes, ray);
      for (let n = 0; n < 16; n++) {
        ray[3] = next() - 0.5; ray[4] = next() - 0.5; ray[5] = next() - 0.5;
        if (primary.trace(meshes, ray, false)) {
          found++;
          primary.replay(meshes, ray, primary.mesh, primary.record, primary.front, primary.rounded);
        }
        if (shadow.trace(meshes, ray, true)) found++;
      }
    }
  };
  run(20_000);
  assert.ok(found > 0);
  const { bytes, windows } = await quietWindow(run, 2000);
  console.log(`ProbeRayQuery and ProbeScene: ${bytes} bytes sampled in window ${windows} of 2000 frames (32 traces, 1 prepare, 1 move each)`);
  assert.equal(bytes, 0, `engine allocations in the last of ${windows} windows`);
});
