import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { ragdollErrors } from '../../bench/physics/coverage.ts';
import { axisAngle, qmul, shapeVolume } from '../../bench/physics/geometry.ts';
import { loadPhysicsAdapter, PHYSICS_ENGINES } from '../../bench/physics/node-run.ts';
import { penetration, solidOf } from '../../bench/physics/overlap.ts';
import { analyzeScene, initialOverlaps, runScene, type PhysicsAdapter } from '../../bench/physics/runner.ts';
import { buildPhysicsScene, COVERAGE_SCENES, type PScene } from '../../bench/physics/scenes.ts';
import { summarizeTiming } from '../../bench/physics/suite.ts';
import { surfaceDepth, surfaceIndex, underSurface } from '../../bench/physics/surface.ts';

const fixtures = {
  // bodies, dynamic, joints, steps
  terrain: [801, 800, 0, 900],
  trimesh: [601, 600, 0, 900],
  compound: [305, 300, 0, 1200],
  ragdolls: [461, 440, 400, 900],
  character: [50, 36, 0, 1500],
} as const;

test('coverage scenes start clear with the same body, joint and step counts for every seed', () => {
  for (const name of COVERAGE_SCENES) for (const seed of [1, 2, 5]) {
    const scene = buildPhysicsScene(name, seed);
    const moving = scene.bodies.filter(b => b.dynamic);
    assert.deepEqual([scene.bodies.length, moving.length, scene.joints.length, scene.steps], fixtures[name]);
    assert.ok(moving.every(b => b.mass > 0 && Number.isFinite(b.mass)));
    assert.equal(initialOverlaps(scene).maxDepth, 0, name);
    if (scene.check === 'surface') {
      const surface = surfaceIndex(scene)!;
      assert.equal(surface.count, name === 'terrain' ? 127 * 127 * 2 : 34758);
      for (const kind of ['box', 'sphere', 'capsule', 'hull']) assert.equal(moving.filter(b => b.shape.kind === kind).length, moving.length / 4);
      for (const b of moving) {
        assert.ok(!underSurface(surface, ...b.p));
        assert.equal(surfaceDepth(surface, solidOf(b.shape, [...b.p, ...b.q])), 0);
      }
    }
  }
});

test('surface and compound depth include the last row, child offsets and gaps between legs', () => {
  const scene = buildPhysicsScene('terrain');
  scene.bodies = [{ dynamic: false, mass: 0, p: [0, 0, 0], q: [0, 0, 0, 1],
    shape: { kind: 'heightfield', cell: 1, cols: 2, rows: 2, heights: [0, 0, 0, 0] } }];
  const s = surfaceIndex(scene)!;
  assert.ok(underSurface(s, 1, -0.01, 1));
  assert.ok(!underSurface(s, 0.1, 0.01, 0.9));
  const ball = (x: number, y: number, z: number) => solidOf({ kind: 'sphere', r: 0.1 }, [x, y, z, 0, 0, 0, 1]);
  assert.ok(Math.abs(surfaceDepth(s, ball(0.5, 0.08, 0.5)) - 0.02) < 1e-5);
  const table = tableShape(), legs = solidOf(table, [0, 0, 0, 0, 0, 0, 1]);
  const [x, y, z] = table.children[1].p;
  assert.ok(Math.abs(penetration(legs, ball(0, y, 0)).depth + 0.1) < 1e-5);
  assert.ok(penetration(legs, ball(x, y, z)).depth > 0.1);
  assert.ok(Math.abs(shapeVolume(table) - (0.8 * 0.06 * 0.5 + 4 * 0.05 * 0.4 * 0.05)) < 1e-10);
});

test('ragdoll checks exclude only linked pairs and report hinge travel past the upper limit', () => {
  const scene = buildPhysicsScene('ragdolls');
  assert.ok(scene.joints.every(j => j.noContact));
  const j = scene.joints.find(j => j.type === 'hinge')!;
  const rotations = Float64Array.from(scene.bodies.flatMap(b => b.q));
  scene.joints = [j];
  assert.ok(ragdollErrors(scene, rotations).swingError < 1e-7);
  rotations.set(qmul(axisAngle(...j.axis!, j.upper! + 0.2), scene.bodies[j.b].q), j.b * 4);
  assert.ok(Math.abs(ragdollErrors(scene, rotations).twistError - 0.2) < 1e-7);
  const b = scene.bodies[j.b];
  scene.bodies = [b, b];
  scene.joints = [{ ...j, a: 1, b: 0 }];
  assert.equal(initialOverlaps(scene).maxDepth, 0);
  scene.joints = [];
  assert.ok(initialOverlaps(scene).maxDepth > 0);
});

test('diagnostic step limits reject invalid counts, omitted spawns and non-finite states', async () => {
  const a = await loadPhysicsAdapter('engine');
  for (const n of [0, -1, 2.5, 901, Infinity]) assert.throws(() => runScene(a, 'terrain', {}, 1, n), /integer/);
  assert.throws(() => runScene(a, 'pour', {}, 1, 3), /spawn/);
  const disc = runScene(a, 'disc', {});
  assert.doesNotThrow(() => summarizeTiming(disc));
  assert.throws(() => summarizeTiming({ ...disc, stepMs: disc.stepMs.slice(1) }), /Incomplete/);
  assert.throws(() => summarizeTiming({ ...disc, scene: 'rays1000' }), /Incomplete/);
  assert.throws(() => summarizeTiming(runScene(a, 'disc', {}, 1, 2)), /Incomplete/);
  const broken = { ...a, pose(_: number, out: Float64Array) { out.fill(NaN); } };
  assert.throws(() => runScene(broken, 'compound', {}, 1, 1), /non-finite pose/);
  a.dispose();
});

function tableShape() {
  const table = buildPhysicsScene('compound').bodies.find(b => b.shape.kind === 'compound' && b.shape.children.length === 5)!.shape;
  assert.ok(table.kind === 'compound');
  return table;
}

/** Vertical rays through asymmetric samples detect transposed or miscentred heightfields. */
function probe(a: PhysicsAdapter, scene: PScene, samples: number[][]): void {
  a.build(scene, {});
  try {
    a.step();
    const rays = Float64Array.from(samples.flatMap(([x, z]) => [x, 20, z, 0, -1, 0]));
    const hits = new Float64Array(samples.length).fill(NaN);
    a.castRays(rays, hits.length, 40, hits);
    samples.forEach(([x, z, y], i) => {
      if (y === undefined) assert.equal(hits[i], -1);
      else assert.ok(hits[i] >= 0 && Math.abs(20 - hits[i] - y) < 0.002, `${a.id} ${scene.name} (${x},${z}) expected ${y}, got ${20 - hits[i]}`);
    });
  } finally { a.dispose(); }
}

function geometry(a: PhysicsAdapter) {
  const c = buildPhysicsScene('compound'), table = tableShape();
  c.bodies = [{ dynamic: false, mass: 0, shape: table, p: [0, 0, 0], q: [0, 0, 0, 1] }];
  const top = table.children[0].p[1] + 0.03;
  probe(a, c, [[0.03, 0.06, top], [0.35, 0.2, top], [0.41, 0.2]]);
  // From below the upside-down table, one ray catches the leg and another sees the underside.
  c.bodies[0].q = [1, 0, 0, 0];
  probe(a, c, [[0.01, 0.03, 0.06 - top], [0.35, 0.2, 0.46 - top]]);
  if (a.id === 'cannon') return;
  const terrain = buildPhysicsScene('terrain');
  terrain.bodies = terrain.bodies.filter(b => !b.dynamic);
  const { p, shape } = terrain.bodies[0];
  assert.ok(shape.kind === 'heightfield');
  const { heights: h, cols: n, cell } = shape;
  probe(a, terrain, [[31.35, 47.15], [72.72, 22.26], [90.2, 89.9], [121.01, 126.04], [2.99, 0.11]].map(([x, z]) => {
    const i = Math.floor(x), j = Math.floor(z), k = j * n + i;
    return [p[0] + x * cell, p[2] + z * cell, h[k] + (x - i) * (h[k + 1] - h[k]) + (z - j) * (h[k + n] - h[k])];
  }));
  const mesh = buildPhysicsScene('trimesh');
  mesh.bodies = mesh.bodies.filter(b => !b.dynamic);
  probe(a, mesh, [[0.03, 0.06, -2.999], [-17.11, 0.15, 1.555], [18.6, 1.11, 2.3], [1.3, -17.2, 1.6], [0.51, 19.65, 2.4], [0.88, 14.4, 0.3]]);
  const body = mesh.bodies[0];
  mesh.bodies = [{ ...body, shape: { kind: 'capsule', r: 0.25, hh: 0.5 } },
    { ...body, p: [2, 0, 0], shape: { kind: 'hull', points: [0, 0.5, 0, 0, -0.5, 0, 1, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, -1] } }];
  probe(a, mesh, [[0, 0, 0.75], [0.26, 0], [2.3, 0.2, 0.25]]);
}

const unavailable: Record<string, string[]> = {
  engine: [], rapier: ['ragdolls'], 'rapier-simd': ['ragdolls'], havok: ['ragdolls', 'character'], jolt: [],
  cannon: ['terrain', 'trimesh', 'ragdolls', 'character'],
};
const vendors = existsSync(new URL('../../bench/.vendor/node_modules/', import.meta.url));

for (const id of PHYSICS_ENGINES) {
  test(`${id} builds the declared geometry and reports every supported or unsupported workload`, {
    skip: id !== 'engine' && !vendors && 'run sh bench/fetch-vendors.sh first',
  }, async () => {
    const a = await loadPhysicsAdapter(id);
    await a.init();
    geometry(a);
    for (const name of COVERAGE_SCENES) {
      const expected = !unavailable[id].includes(name);
      const scene = buildPhysicsScene(name);
      if (expected) {
        a.build(scene, {});
        const pose = new Float64Array(7);
        try {
          for (const [i, b] of scene.bodies.entries()) {
            a.pose(i, pose.fill(NaN));
            assert.ok(Math.hypot(...b.p.map((x, k) => pose[k] - x)) < 1e-5, `${name} body ${i} position`);
            assert.ok(Math.abs(1 - Math.abs(b.q.reduce((sum, x, k) => sum + x * pose[3 + k], 0))) < 1e-5, `${name} body ${i} rotation`);
          }
        } finally { a.dispose(); }
      }
      const steps = name === 'character' ? scene.steps : 2;
      const run = runScene(a, name, {}, 1, steps);
      assert.equal(run.supported, expected, name);
      assert.equal(run.dynamicBodies, fixtures[name][1]);
      assert.equal(run.stepMs.length, expected ? steps : 0);
      assert.equal(run.complete, expected && steps === scene.steps);
      if (!expected) { assert.ok(run.note); assert.equal(run.hash, ''); continue; }
      if (run.complete) assert.equal(run.checks.pass, true, JSON.stringify(run.checks));
      else assert.equal(run.checks.pass, undefined);
      const analysis = analyzeScene(a, name, {}, 1, undefined, steps);
      assert.equal(analysis.complete, run.complete);
      assert.equal(analysis.maxDv.length, steps);
      assert.equal(analysis.hash, run.hash, name);
      assert.equal(analysis.overlapsAtStart.maxDepth, 0);
      assert.ok(Number.isFinite(analysis.overlapsAtEnd.maxDepth));
    }
  });
}
