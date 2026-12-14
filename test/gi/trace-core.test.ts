// The tracing core against brute force. Every closest hit must be the least (distance, instance, record) over all
// triangles, found by testing each one in double with the traversal's own triangle test: same instance, same record,
// same distance bits, same side. Every any-hit must agree on whether something lies in (minimum, maximum). The rays
// are drawn to reach the cases that break a tree: rays aimed at vertices and edges, zero and −0 direction components,
// rays lying in the planes of axis-aligned faces, origins on faces, and maxima shorter than the first hit.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBottomTree, type BottomTree } from '../../src/gi/trace/bottom.ts';
import { TraceScene } from '../../src/gi/trace/scene.ts';
import { INSTANCE_WORDS } from '../../src/gi/trace/layout.ts';
import { ANY_HIT, blocks, ORIGIN_FRONT, trace, TraceQuery } from '../../src/gi/trace/traverse.ts';
import { bruteForce, meshRecords, worldCorners } from '../../bench/gi/trace/brute.ts';
import { closedRoom, random, scaledInstances, slivers, thinWalls, torusProxy, type Fixture } from '../../bench/gi/trace/fixtures.ts';

function sceneOf(fixture: Fixture): { scene: TraceScene; trees: BottomTree[] } {
  const trees = fixture.meshes.map(mesh => buildBottomTree(mesh.positions, mesh.indices));
  const scene = new TraceScene(trees, fixture.instances.map(instance => instance.mesh));
  fixture.instances.forEach((instance, i) => scene.setTransform(i, instance.position, instance.rotation, instance.scale));
  scene.commit();
  return { scene, trees };
}

/** Fills `ray` with one ray of a randomly chosen class and returns the query flags for its closest hit. */
function drawRay(next: () => number, fixture: Fixture, world: Float64Array[], ray: Float64Array): number {
  const span = [fixture.max[0] - fixture.min[0], fixture.max[1] - fixture.min[1], fixture.max[2] - fixture.min[2]];
  const extent = Math.hypot(span[0], span[1], span[2]);
  for (let k = 0; k < 3; k++) ray[k] = fixture.min[k] - 0.1 * span[k] + next() * 1.2 * span[k];
  // A uniform direction.
  const z = next() * 2 - 1, phi = next() * 2 * Math.PI, radial = Math.sqrt(1 - z * z);
  ray[3] = radial * Math.cos(phi); ray[4] = radial * Math.sin(phi); ray[5] = z;
  ray[6] = Infinity; ray[7] = 0;
  const kind = next();
  const instance = Math.floor(next() * world.length), tris = world[instance];
  const triangle = Math.floor(next() * tris.length / 9) * 9;
  const target = [0, 0, 0];
  const pick = next(), a = next(), b = next();
  for (let k = 0; k < 3; k++) {
    const v0 = tris[triangle + k], v1 = tris[triangle + 3 + k], v2 = tris[triangle + 6 + k];
    // A vertex, a point on an edge, or a point inside.
    target[k] = pick < 0.3 ? (a < 0.33 ? v0 : a < 0.66 ? v1 : v2)
      : pick < 0.7 ? v0 + a * (v1 - v0)
        : v0 + (a > b ? b : a) * (v1 - v0) + Math.abs(a - b) * (v2 - v0);
  }
  if (kind < 0.25) {
    // Aimed at a vertex, edge or face of a random triangle, normalised or not.
    const dx = target[0] - ray[0], dy = target[1] - ray[1], dz = target[2] - ray[2];
    const length = next() < 0.8 ? Math.hypot(dx, dy, dz) : 1;
    ray[3] = dx / length; ray[4] = dy / length; ray[5] = dz / length;
  } else if (kind < 0.4) {
    // Zero and −0 components: the ray runs in a plane through the target, often the plane of an axis-aligned face.
    const keep = Math.floor(next() * 3);
    for (let k = 0; k < 3; k++) {
      if (k === keep || next() < 0.3) continue;
      ray[3 + k] = next() < 0.5 ? 0 : -0;
      ray[k] = target[k];
    }
    if (ray[3] === 0 && ray[4] === 0 && ray[5] === 0) ray[3 + keep] = 1;
  } else if (kind < 0.5) {
    // The origin on a face: with ORIGIN_FRONT a front face there is a hit at zero.
    ray[0] = target[0]; ray[1] = target[1]; ray[2] = target[2];
  } else if (kind < 0.7) {
    // A maximum that often ends before the first hit.
    ray[6] = next() * extent;
  } else if (kind < 0.8) {
    ray[7] = next() * 0.5 * extent;
  }
  return next() < 0.5 ? ORIGIN_FRONT : 0;
}

interface Tally { rays: number; hits: number; misses: number; extras: number; different: number; anyDisagree: number }

function run(fixture: Fixture, rays: number, seed: number): Tally {
  const { scene } = sceneOf(fixture);
  const world = worldCorners(scene), query = new TraceQuery(scene), next = random(seed);
  const ray = new Float64Array(8);
  const tally: Tally = { rays, hits: 0, misses: 0, extras: 0, different: 0, anyDisagree: 0 };
  const failures: string[] = [];
  for (let n = 0; n < rays; n++) {
    const flags = drawRay(next, fixture, world, ray);
    const found = trace(scene, ray, query, flags), expected = bruteForce(scene, ray, flags);
    if (expected.hit) tally.hits++;
    if (expected.hit && !found) tally.misses++;
    else if (!expected.hit && found) tally.extras++;
    else if (found && (query.hitWords[0] !== expected.instance || query.hitWords[1] !== expected.record
      || !Object.is(query.hit[0], expected.t) || (query.hitWords[3] === 1) !== expected.front)) tally.different++;
    else {
      const anyFound = trace(scene, ray, query, ANY_HIT), anyExpected = bruteForce(scene, ray, ANY_HIT).hit;
      if (anyFound !== anyExpected) tally.anyDisagree++;
      else continue;
    }
    if (failures.length < 5) failures.push(`${fixture.name} ray ${n} [${[...ray]}] flags ${flags}: core ${found ? [...query.hitWords, query.hit[0]] : 'miss'}, brute force ${JSON.stringify(expected)}`);
  }
  if (failures.length > 0) console.log(failures.join('\n'));
  return tally;
}

// One million rays in all. Brute force costs rays × triangles, so the 32,768-triangle proxy gets the fewest.
const budget: [() => Fixture, number][] = [
  [closedRoom, 300_000], [thinWalls, 280_000], [slivers, 200_000], [scaledInstances, 212_000], [torusProxy, 8_000],
];

test('closest and any hit agree with brute force on one million rays over five fixtures', t => {
  let total = 0;
  for (const [make, rays] of budget) {
    const fixture = make(), tally = run(fixture, rays, 1234 + total);
    total += rays;
    t.diagnostic(`${fixture.name}: ${JSON.stringify(tally)}`);
    assert.deepEqual({ misses: tally.misses, extras: tally.extras, different: tally.different, anyDisagree: tally.anyDisagree },
      { misses: 0, extras: 0, different: 0, anyDisagree: 0 }, fixture.name);
  }
  assert.ok(total >= 1_000_000);
});

test('a triangle tested before a shadow ray blocks it only where the ray\'s own trace finds a blocker', () => {
  // The probe solver tests the triangle that blocked a light's previous shadow ray before tracing the next (blocks,
  // then traceAny). blocks must accept a triangle exactly as traceAny's leaf does: the blocker traceAny reports, never
  // a hit at or beyond the maximum or at or before the minimum, and never a record of another instance's mesh.
  let reported = 0, sampled = 0, edges = 0, foreign = 0;
  for (const make of [closedRoom, thinWalls, slivers, scaledInstances]) {
    const fixture = make(), { scene } = sceneOf(fixture), world = worldCorners(scene);
    const query = new TraceQuery(scene), next = random(4321), ray = new Float64Array(8);
    const meshOf = (instance: number) => scene.instanceWords[instance * INSTANCE_WORDS + 1];
    const pick = (mesh: number) => { const [first, end] = meshRecords(scene, mesh); return first + Math.floor(next() * (end - first)); };
    for (let n = 0; n < 25_000; n++) {
      drawRay(next, fixture, world, ray);
      const found = trace(scene, ray, query, ANY_HIT);
      if (found) {
        assert.ok(blocks(scene, ray, query, query.blocker[0], query.blocker[1]), `${fixture.name} ray ${n}: reported blocker`);
        reported++;
      }
      const instance = Math.floor(next() * scene.instanceCount), record = pick(meshOf(instance));
      if (blocks(scene, ray, query, instance, record)) {
        assert.ok(found, `${fixture.name} ray ${n}: instance ${instance} record ${record} blocks where traceAny finds nothing`);
        sampled++;
      }
      // The closest hit beyond the minimum, at its own distance t: a maximum of t or a minimum of t excludes it.
      ray[7] = 0;
      if (!trace(scene, ray, query, 0) || !(query.hit[0] > 0)) continue;
      const t = query.hit[0], hitInstance = query.hitWords[0], hitRecord = query.hitWords[1], maximum = ray[6];
      assert.ok(blocks(scene, ray, query, hitInstance, hitRecord), `${fixture.name} ray ${n}: closest hit`);
      ray[6] = t;
      assert.ok(!blocks(scene, ray, query, hitInstance, hitRecord), `${fixture.name} ray ${n}: hit at the maximum`);
      ray[6] = maximum; ray[7] = t;
      assert.ok(!blocks(scene, ray, query, hitInstance, hitRecord), `${fixture.name} ray ${n}: hit at the minimum`);
      ray[7] = 0;
      edges++;
      // The same record under an instance of another mesh is no triangle of that instance.
      for (let other = 0; other < scene.instanceCount; other++) {
        if (meshOf(other) === meshOf(hitInstance)) continue;
        assert.ok(!blocks(scene, ray, query, other, hitRecord), `${fixture.name} ray ${n}: record of another mesh`);
        foreign++;
        break;
      }
    }
  }
  assert.ok(reported > 20_000 && sampled > 500 && edges > 20_000 && foreign > 10_000, JSON.stringify({ reported, sampled, edges, foreign }));
});
