// The reference gate (decision G2): on a Cornell room the producer's error against a brute-force path trace on the same
// tracing core falls with each of its three fixes, a ray that leaves the scene returning the sky, further bounces from
// the published field, and a hit adding its mesh's emission. bench/gi/cornell.ts runs the same comparison at high sample
// counts and breaks down what remains; bench/gi/cornell-reference.ts defines the room and the reference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiffuseGi, type DiffuseGiMesh, type DiffuseGiOptions } from '../../src/gi/index.ts';
import {
  activeProbes, average, cornellRoom, difference, pathTrace, probeOrigins, rectangle, STEPS, stepOptions, upToLength, walls,
  type Vec3,
} from '../../bench/gi/cornell-reference.ts';

/** Inward faces of the box [−1, 1]³, in the order −x, +x, −y, +y, −z, +z, leaving out `skip`. */
function box(albedo: Vec3, emission?: Vec3, skip?: number): DiffuseGiMesh[] {
  const faces: [Vec3, Vec3, Vec3][] = [
    [[-1, -1, -1], [0, 2, 0], [0, 0, 2]], [[1, -1, -1], [0, 0, 2], [0, 2, 0]],
    [[-1, -1, -1], [0, 0, 2], [2, 0, 0]], [[-1, 1, -1], [2, 0, 0], [0, 0, 2]],
    [[-1, -1, -1], [2, 0, 0], [0, 2, 0]], [[-1, -1, 1], [0, 2, 0], [2, 0, 0]],
  ];
  return faces.flatMap((face, i) => (i === skip ? [] : [{ ...rectangle(...face), albedo, emission }]));
}

/** Cosine-weighted share of the upper hemisphere a parallel rectangle covers, h above, one corner straight above. */
function corner(a: number, b: number, h: number): number {
  const A = a / h, B = b / h, rootA = Math.sqrt(1 + A * A), rootB = Math.sqrt(1 + B * B);
  return (A / rootA * Math.atan(B / rootA) + B / rootB * Math.atan(A / rootB)) / (2 * Math.PI);
}

const cube = { bounds: { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] }, size: [2, 2, 2], maxRayDistance: 8, raysPerProbe: 64 } as const;

test('the reference reads the sky through an opening by its view factor', () => {
  // An open black box under a sky: every +Y lobe is the sky times the cosine-weighted share of the opening, the
  // quantity a lobe holds, and every −Y lobe sees black. Measured worst error at 4,096 samples: 0.24%.
  const sky: Vec3 = [0.6, 0.75, 1.2];
  const open: DiffuseGiOptions = { ...cube, meshes: box([0, 0, 0], undefined, 3), lights: [], sky };
  const lobes = pathTrace(open, createDiffuseGi(open).bake(), { samples: 4096, seed: 1 }).irradiance;
  for (let p = 0; p < 8; p++) {
    const x = p & 1 ? 0.5 : -0.5, y = p & 2 ? 0.5 : -0.5, z = p & 4 ? 0.5 : -0.5, h = 1 - y;
    const view = corner(1 - x, 1 - z, h) + corner(1 + x, 1 - z, h) + corner(1 - x, 1 + z, h) + corner(1 + x, 1 + z, h);
    for (let c = 0; c < 3; c++) {
      const value = lobes[p * 18 + 6 + c], expected = sky[c] * view;
      assert.ok(Math.abs(value - expected) <= 0.01 * expected, `probe ${p} channel ${c}: ${value} against ${expected}`);
      assert.equal(lobes[p * 18 + 9 + c], 0);
    }
  }
});

test('the reference sums a glowing room\'s series', () => {
  // A closed room whose faces emit e and reflect half: paths of d vertices carry e/2^(d−1), every lobe e/(1 − 1/2).
  // A point drawn on the face next to the one a vertex lies on can be arbitrarily close to it, so single lobes scatter
  // widely (16% to 53% at 256 samples) and so do means; at 256 samples seeds 1 to 4 put the mean over all 144 values
  // at 0.986 to 1.010 of the series and the mean of two-vertex paths at 0.968 to 1.071 of e/2. Seed 1: 0.9965, 0.9918.
  const glow: Vec3 = [1, 0.5, 0.25];
  const closed: DiffuseGiOptions = { ...cube, meshes: box([0.5, 0.5, 0.5], glow), lights: [] };
  const reference = pathTrace(closed, createDiffuseGi(closed).bake(), { samples: 256, seed: 1 });
  const one = upToLength(reference, 1), two = upToLength(reference, 2);
  let total = 0, second = 0;
  for (let i = 0; i < 144; i++) {
    assert.equal(one[i], glow[i % 3]);
    total += reference.irradiance[i] / (2 * glow[i % 3]) / 144;
    second += (two[i] - one[i]) / (glow[i % 3] / 2) / 144;
  }
  assert.ok(Math.abs(total - 1) <= 0.03, `every path length: ${total} of the series`);
  assert.ok(Math.abs(second - 1) <= 0.1, `two vertices: ${second} of e/2`);
});

// The producer at 256 rays per probe, a quarter of the bench's, and a reference of 64 stratified first directions per
// lobe and seed, to keep the test fast. At these settings the two seeds differ by RMS 13.4% (max 72%) of the mean
// lobe, so their average errs by about half that, and the steps measure 91.6%, 59.1%, 24.4% and 8.1%: each falls by at
// least 16%, more than the seeds differ, which is the margin asserted. The final 8.1% is the producer's error at 256
// rays together with the reference's noise; bench/gi/cornell.ts measures the producer alone at 1,024 rays as 2.1%,
// with the reference's own error taken out. The ceiling is 23% above the measured value. The direct solve measures 5.7% from
// the reference's one-vertex paths, which hold the same integral. Seed pairs (3, 4), (5, 6) and (7, 8) give a final
// error of 7.8%, 7.8% and 8.3% and a direct solve of 5.6%, 5.6% and 5.9%.
const RAYS = 256, SAMPLES = 64;
const CEILING = 0.1, DIRECT = 0.07;

/** The producer at each step and the reference, measured once for the tests below. */
const measure = (() => {
  let result: { active: Uint8Array; offsets: Float32Array; noise: number; direct: number; errors: number[] } | undefined;
  return () => {
    if (result) return result;
    const room = { ...cornellRoom(), raysPerProbe: RAYS };
    const grids = STEPS.map(step => createDiffuseGi(stepOptions(room, step)).bake());
    const active = activeProbes(grids[3]);
    const [a, b] = [1, 2].map(seed => pathTrace(room, grids[3], { samples: SAMPLES, seed }));
    const reference = average(a.irradiance, b.irradiance), mean = difference(reference, reference, active).mean;
    // The direct solve and the reference's paths of one vertex estimate the same integral.
    const direct = createDiffuseGi({ ...room, bounces: 0 }).bake().irradiance;
    result = {
      active, offsets: grids[3].offsets!, noise: difference(a.irradiance, b.irradiance, active, mean).rms,
      direct: difference(direct, average(upToLength(a, 1), upToLength(b, 1)), active, mean).rms,
      errors: grids.map(grid => difference(grid.irradiance, reference, active, mean).rms),
    };
    return result;
  };
})();

test('every probe of the Cornell room traces from its lattice point, and the reference is as precise as stated', t => {
  const { active, offsets, noise, direct, errors } = measure();
  const show = (x: number) => `${(x * 100).toFixed(2)}%`;
  t.diagnostic(`RMS errors ${STEPS.map((step, i) => `${step.name} ${show(errors[i])}`).join(', ')}; direct solve ${show(direct)}; `
    + `seeds differ by ${show(noise)}`);
  // No probe lies inside a block.
  assert.equal(active.reduce((sum, v) => sum + v, 0), 125);
  assert.ok(offsets.every(v => v === 0));
  assert.ok(noise > 0.05 && noise < 0.2, `the reference's seeds differ by ${noise}`);
});

test('the direct solve matches the reference\'s paths of one vertex', () => {
  const { direct } = measure();
  assert.ok(direct <= DIRECT, `the direct solve differs from one-vertex paths by ${direct}`);
});

for (let i = 1; i < STEPS.length; i++) {
  test(`the error against the path trace falls at ${STEPS[i].name}`, () => {
    const { errors, noise } = measure();
    assert.ok(errors[i] < errors[i - 1] - noise, `${STEPS[i].name}: ${errors[i]} after ${errors[i - 1]}, seeds differ by ${noise}`);
  });
}

test('the error with every fix stays under the ceiling', () => {
  const { errors } = measure();
  assert.ok(errors[3] <= CEILING, `final error ${errors[3]} above ${CEILING}`);
});

// The walls on the grid's bounds (inset 0): 32 probes lie on an edge or corner of two or three walls, where a hit at
// the probe is lit from the probe's open side, as index.ts lights it (pathTrace). The reference traces those probes
// only, at 1,024 first directions per lobe and seed, and the errors are relative to their mean lobe. The seeds differ
// by 3.6%; the steps measure 87.1%, 68.6%, 19.6% and 12.3%, falling by 18.5%, 49.0% and 7.3%, each more than the seeds
// differ, which is the margin asserted. Seed pairs (3, 4), (5, 6) and (7, 8) give final errors of 12.3%, 12.2% and
// 12.1% with seeds differing by 3.3% to 3.6%. The ceiling is 22% above the measured value. The direct solve measures
// 3.1% from one-vertex paths (3.0% to 3.2% for the other pairs). Before the producer lit a hit at an edge from the open
// side, the steps measured 88.2%, 74.3%, 80.3% and 83.5% and the direct solve 63.5%. Lighting the hits at the two
// probes on the rim of the opening along their normal, as the reference did before (pathTrace), the direct solve
// measures 29.3% and the last step falls by less than the seeds differ. These tests take about 2.4 s of CPU, the rest
// of the file 1.7 s.
const EDGE_SAMPLES = 1024, EDGE_CEILING = 0.15, EDGE_DIRECT = 0.04;

const measureEdges = (() => {
  let result: { count: number; noise: number; direct: number; errors: number[] } | undefined;
  return () => {
    if (result) return result;
    const room = { ...cornellRoom(0), raysPerProbe: RAYS };
    const grids = STEPS.map(step => createDiffuseGi(stepOptions(room, step)).bake());
    const origins = probeOrigins(room, grids[3]);
    const edges = activeProbes(grids[3]).map((v, p) => (v && walls(origins[p * 3], origins[p * 3 + 1], origins[p * 3 + 2]) >= 2 ? 1 : 0));
    const [a, b] = [1, 2].map(seed => pathTrace(room, grids[3], { samples: EDGE_SAMPLES, seed, probes: edges }));
    const reference = average(a.irradiance, b.irradiance), mean = difference(reference, reference, edges).mean;
    const direct = createDiffuseGi({ ...room, bounces: 0 }).bake().irradiance;
    result = {
      count: edges.reduce((sum, v) => sum + v, 0), noise: difference(a.irradiance, b.irradiance, edges, mean).rms,
      direct: difference(direct, average(upToLength(a, 1), upToLength(b, 1)), edges, mean).rms,
      errors: grids.map(grid => difference(grid.irradiance, reference, edges, mean).rms),
    };
    return result;
  };
})();

test('with the walls on the grid\'s bounds, the probes on their edges match the reference\'s one-vertex paths', t => {
  const { count, noise, direct, errors } = measureEdges();
  const show = (x: number) => `${(x * 100).toFixed(2)}%`;
  t.diagnostic(`edge probes ${count}: RMS errors ${STEPS.map((step, i) => `${step.name} ${show(errors[i])}`).join(', ')}; `
    + `direct solve ${show(direct)}; seeds differ by ${show(noise)}`);
  assert.equal(count, 32);
  assert.ok(noise > 0.02 && noise < 0.06, `the reference's seeds differ by ${noise}`);
  assert.ok(direct <= EDGE_DIRECT, `the direct solve differs from one-vertex paths by ${direct} at the edge probes`);
});

for (let i = 1; i < STEPS.length; i++) {
  test(`with the walls on the grid's bounds, the error at the edge probes falls at ${STEPS[i].name}`, () => {
    const { errors, noise } = measureEdges();
    assert.ok(errors[i] < errors[i - 1] - noise, `${STEPS[i].name}: ${errors[i]} after ${errors[i - 1]}, seeds differ by ${noise}`);
  });
}

test('with the walls on the grid\'s bounds, the error at the edge probes stays under its ceiling', () => {
  const { errors } = measureEdges();
  assert.ok(errors[3] <= EDGE_CEILING, `final error ${errors[3]} above ${EDGE_CEILING}`);
});
