// Bounces from the previous field: every generation lights each hit by albedo × the field the receiver would read
// there. A closed emissive room sums the geometric series exactly, a dark room behind a wall stays dark, and the
// spatial producer reaches the bits of a fresh bake with the same number of generations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { box } from '../../src/asset/primitives.ts';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiMesh, type DiffuseGiOptions } from '../../src/gi/index.ts';
import { ProbeSchedule } from '../../src/gi/schedule.ts';

/** Single-sided quads facing into the box [lo, hi], one mesh per face; `skip` leaves faces out (0 −x … 5 +z). */
function room(lo: readonly number[], hi: readonly number[], albedo: readonly number[], emission?: readonly number[], skip: number[] = []): DiffuseGiMesh[] {
  const faces: DiffuseGiMesh[] = [];
  for (let a = 0; a < 3; a++) for (const side of [0, 1]) {
    if (skip.includes(a * 2 + side)) continue;
    const u = (a + 1) % 3, v = (a + 2) % 3;
    const corner = (i: number, j: number) => {
      const p = [0, 0, 0];
      p[a] = side ? hi[a] : lo[a]; p[u] = i ? hi[u] : lo[u]; p[v] = j ? hi[v] : lo[v];
      return p;
    };
    // (u, v, a) is right-handed, so 0-1-2 faces +a: keep it on the low face, reverse it on the high one.
    faces.push({ positions: [corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)].flat(),
      indices: side ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3], albedo, emission });
  }
  return faces;
}

const half = [0.5, 0.5, 0.5];
const emitter: DiffuseGiOptions = {
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, size: [3, 3, 3], maxRayDistance: 4, raysPerProbe: 128,
  meshes: room([-1, -1, -1], [1, 1, 1], half, [1, 1, 1]), lights: [],
};

test('bounces default to none, keep every bit at zero and refuse counts outside 0 to 8', () => {
  const lit = { ...emitter, meshes: room([-1, -1, -1], [1, 1, 1], [0.6, 0.5, 0.4]),
    lights: [{ kind: 'point', position: [0.3, 0.4, -0.2], intensity: 3 }] } as const;
  assert.deepEqual(createDiffuseGi({ ...lit, bounces: 0 }).bake(), createDiffuseGi(lit).bake());
  assert.deepEqual(createDynamicDiffuseGi({ ...lit, bounces: 0 }).bake(), createDiffuseGi(lit).bake());
  for (const bounces of [-1, 9, 1.5, NaN]) {
    assert.throws(() => createDiffuseGi({ ...lit, bounces }), /GI bounces must be an integer from 0 to 8/);
  }
});

test('a closed emissive room of albedo 0.5 sums the series 1 + 1/2 + … and converges on 2', () => {
  // Every face emits 1 and reflects half, so generation n sees 2 − 2^−n everywhere. The sums are exact in the
  // sources' eight mantissa bits, so only the gather's own rounding remains.
  for (let bounces = 0; bounces <= 8; bounces++) {
    const expected = 2 - 0.5 ** bounces;
    const grid = createDiffuseGi({ ...emitter, bounces }).bake();
    for (const value of grid.irradiance) assert.ok(Math.abs(value - expected) <= 1e-6, `${bounces} bounces: ${value} against ${expected}`);
    if (bounces >= 4) assert.ok(Math.abs(expected - 2) <= 0.05 * 2);
  }
});

test('bounced light leaks less than 2% into a dark room behind a wall', () => {
  // Room A (x from −1 to 1) is lit; room B (1.25 to 3.25) has no light or emission. Probes every 0.6 along x skip the
  // wall, and probes of A sit 0.45 behind B's wall face, where the receiver's side test drops them. Floor and ceiling
  // points beside the wall still read probes across it, which six lobe-averaged distance moments cannot always see
  // through: 0.5% of A's brightest lobe reaches B. Without bounces B is exactly black.
  const lit = room([-1, -1, -1], [1, 1, 1], [0.8, 0.8, 0.8]), dark = room([1.25, -1, -1], [3.25, 1, 1], [0.8, 0.8, 0.8]);
  const scene: DiffuseGiOptions = {
    bounds: { min: [-1, -1, -1], max: [3.2, 1, 1] }, size: [8, 3, 3], maxRayDistance: 6, raysPerProbe: 128,
    meshes: [...lit, ...dark], lights: [{ kind: 'point', position: [0, 0.3, 0.1], intensity: 6 }], bounces: 4,
  };
  const direct = createDiffuseGi({ ...scene, bounces: 0 }).bake();
  for (let p = 0; p < 72; p++) if (p % 8 >= 4) for (let i = 0; i < 18; i++) assert.equal(direct.irradiance[p * 18 + i], 0);
  const grid = createDiffuseGi(scene).bake();
  let brightest = 0, leaked = 0;
  for (let p = 0; p < 72; p++) {
    const inB = p % 8 >= 4;
    for (let i = 0; i < 18; i++) {
      const value = grid.irradiance[p * 18 + i];
      if (inB) leaked = Math.max(leaked, value); else brightest = Math.max(brightest, value);
    }
  }
  assert.ok(brightest > 0.5, `room A reaches ${brightest}`);
  assert.ok(leaked > 0 && leaked <= 0.02 * brightest, `room B reaches ${leaked} against ${brightest} in room A`);
});

test('the spatial producer reaches the bits of a fresh bake through moves, lights and sky, within its budget', () => {
  // An open-topped room under a sky, a lamp and a crate.
  const crate: DiffuseGiMesh = { ...box(0.5, 0.5, 0.5), position: [0.6, 0.4, 0.3], albedo: [0.7, 0.3, 0.2] };
  const lamp = { kind: 'point', position: [-1.3, 1.5, 0.2], intensity: 4, range: 6 } as const;
  const scene: DiffuseGiOptions = {
    bounds: { min: [-2, 0, -1], max: [2, 2, 1] }, size: [5, 3, 3], maxRayDistance: 6, raysPerProbe: 64,
    meshes: [...room([-2, 0, -1], [2, 2, 1], [0.6, 0.6, 0.6], undefined, [3]), crate], lights: [lamp],
    sky: [0.2, 0.3, 0.5], bounces: 3,
  };
  const gi = createDynamicDiffuseGi(scene), budget = 5;
  const mirror = gi.bake().irradiance.slice();
  const run = (steps: number) => {
    let units = 0;
    for (let i = 0; i < steps && gi.pendingProbes > 0; i++) {
      const step = gi.update(budget);
      assert.ok(step.count <= budget && step.count > 0);
      units += step.count;
      for (let r = 0; r < step.rangeCount; r++) {
        const from = step.starts[r] * 18, to = from + step.counts[r] * 18;
        mirror.set(gi.grid.irradiance.subarray(from, to), from);
      }
    }
    return units;
  };

  gi.setMeshTransform(5, [-0.7, 0.45, -0.35]);
  run(6);
  gi.setLight(0, { ...lamp, position: [1.2, 1.4, -0.4] });
  run(6);
  gi.setSky([0.4, 0.35, 0.3]);
  const units = run(Infinity);
  assert.equal(gi.pendingProbes, 0);
  const final = { ...scene, meshes: [...scene.meshes.slice(0, 5), { ...crate, position: [-0.7, 0.45, -0.35] }],
    lights: [{ ...lamp, position: [1.2, 1.4, -0.4] }], sky: [0.4, 0.35, 0.3] };
  const fresh = createDiffuseGi(final).bake();
  assert.deepEqual(gi.grid, fresh);
  // Every changed probe was reported in a range.
  assert.deepEqual(mirror, fresh.irradiance);
  assert.ok(units > 0);
});

test('a change in one room re-solves and re-gathers only that room\'s probes', () => {
  // Two closed rooms 1.625 apart; probes every 0.8 along x: three planes in A (x ≤ 0.6), two in the gap, three in B
  // (x ≥ 3). Gap probes see only the rooms' backs, so they gather nothing and B's changes cannot reach A through them.
  const lit = room([-1, -1, -1], [1, 1, 1], [0.8, 0.8, 0.8]), dark = room([2.625, -1, -1], [4.625, 1, 1], [0.8, 0.8, 0.8]);
  const crate: DiffuseGiMesh = { ...box(0.3, 0.3, 0.3), position: [3.5, -0.5, 0.35], albedo: [0.5, 0.5, 0.5] };
  const scene: DiffuseGiOptions = {
    bounds: { min: [-1, -1, -1], max: [4.6, 1, 1] }, size: [8, 3, 3], maxRayDistance: 6, raysPerProbe: 64,
    meshes: [...lit, ...dark, crate], lights: [{ kind: 'point', position: [0, 0.3, 0.1], intensity: 6 }],
    sky: [0.1, 0.1, 0.1], bounces: 2,
  };
  const gi = createDynamicDiffuseGi(scene);
  gi.bake();
  gi.setMeshTransform(12, [3.8, -0.4, -0.3]);
  let units = 0;
  while (gi.pendingProbes > 0) units += gi.update(8).count;
  // Room A holds 27 of the 72 probes. The gap probes' misses run 6 units into open space, so their path boxes reach
  // the crate and they are solved again too: at most one solve and two gathers for each of the other 45.
  assert.ok(units > 0 && units <= 3 * 45, `${units} solves and gathers, against ${3 * 72} for the whole field`);
  assert.deepEqual(gi.grid, createDiffuseGi({ ...scene, meshes: [...lit, ...dark, { ...crate, position: [3.8, -0.4, -0.3] }] }).bake());
});

test('a change reaches probes beyond its rays through the bounce generations alone', () => {
  // A corridor 8 long with rays of 2.5: moving a crate at the +x end re-solves only the probes within reach of it,
  // and the rest change only because their bounce points read those probes, one cell further per generation.
  const crate: DiffuseGiMesh = { ...box(0.4, 0.6, 0.6), position: [3.3, 0.3, 0.2], albedo: [0.9, 0.9, 0.9] };
  const scene: DiffuseGiOptions = {
    bounds: { min: [-4, 0, -1], max: [4, 2, 1] }, size: [9, 3, 3], maxRayDistance: 2.5, raysPerProbe: 64,
    meshes: [...room([-4, 0, -1], [4, 2, 1], [0.8, 0.8, 0.8]), crate],
    lights: [{ kind: 'point', position: [2.6, 1.5, 0.1], intensity: 6, range: 3 }, { kind: 'point', position: [-3, 1.4, -0.2], intensity: 2, range: 3 }],
    bounces: 3,
  };
  const gi = createDynamicDiffuseGi(scene);
  const before = gi.bake().irradiance.slice();
  gi.setMeshTransform(6, [2.9, 0.3, -0.25]);
  const solved = [...Array(81).keys()].filter(p => !gi.isProbeValid(p));
  assert.ok(solved.every(p => p % 9 >= 4), 'only probes at x ≥ 0 trace again');
  while (gi.pendingProbes > 0) gi.update(8);
  const fresh = createDiffuseGi({ ...scene, meshes: [...scene.meshes.slice(0, 6), { ...crate, position: [2.9, 0.3, -0.25] }] }).bake();
  assert.deepEqual(gi.grid, fresh);
  // The far end changed although none of its rays can reach the crate.
  const far = [...Array(81).keys()].filter(p => p % 9 <= 1);
  assert.ok(far.some(p => fresh.irradiance.subarray(p * 18, p * 18 + 18).some((v, i) => v !== before[p * 18 + i])));
});

test('a solved probe re-queues its neighbours at the first generation, or at all when its distance moments changed', () => {
  // 4 × 2 × 2 probes one unit apart, each with its bounce points at its own position. Probe 0's cell support reaches
  // the probes at x = 0 and 1: itself and seven neighbours.
  const grid = { bounds: { min: [0, 0, 0], max: [3, 1, 1] }, size: [4, 2, 2], irradiance: new Float32Array(16 * 18),
    visibility: new Float32Array(16 * 12), maxRayDistance: 4 } as const;
  const schedule = new ProbeSchedule(grid, 'keep', 3), at = new Float64Array(3);
  const solveAll = () => schedule.solve(16, p => {
    at[0] = p % 4; at[1] = Math.floor(p / 4) % 2; at[2] = Math.floor(p / 8);
    schedule.begin(p, at);
    schedule.surface(at);
  });
  solveAll();
  schedule.baked();
  schedule.solved(0, true, false);
  assert.equal(schedule.gathers, 3 + 7);
  schedule.baked();
  schedule.solved(0, false, true);
  assert.equal(schedule.gathers, 3 + 7 * 3);
  schedule.baked();
  schedule.solved(0, false, false);
  assert.equal(schedule.gathers, 3);
});
