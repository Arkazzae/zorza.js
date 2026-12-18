// A ray that leaves the scene returns the sky. An open box checks the +Y lobe against the view factor of its opening,
// a closed box must keep every bit, and a changed sky re-queues only the probes that saw it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { box } from '../../src/asset/primitives.ts';
import { GridLookup } from '../../src/gi/lookup.ts';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiGrid, type DiffuseGiMesh, type DiffuseGiOptions } from '../../src/gi/index.ts';

const BLACK = [0, 0, 0];
const sky = [0.6, 0.75, 1.2];

/** A room with inner faces at ±1 around `x`: black slabs 0.1 thick, with or without a ceiling. */
function room(x: number, closed: boolean, albedo = BLACK): DiffuseGiMesh[] {
  const slabs: DiffuseGiMesh[] = [
    { ...box(2.2, 0.1, 2.2), position: [x, -1.05, 0], albedo },
    { ...box(0.1, 2, 2.2), position: [x - 1.05, 0, 0], albedo },
    { ...box(0.1, 2, 2.2), position: [x + 1.05, 0, 0], albedo },
    { ...box(2, 2, 0.1), position: [x, 0, -1.05], albedo },
    { ...box(2, 2, 0.1), position: [x, 0, 1.05], albedo },
  ];
  if (closed) slabs.push({ ...box(2.2, 0.1, 2.2), position: [x, 1.05, 0], albedo });
  return slabs;
}

/**
 * Cosine-weighted fraction of the upper hemisphere of a point that a parallel rectangle covers, height h above it,
 * with one corner straight above it and sides a and b (the classic differential-element view factor).
 */
function corner(a: number, b: number, h: number): number {
  const A = a / h, B = b / h, rootA = Math.sqrt(1 + A * A), rootB = Math.sqrt(1 + B * B);
  return (A / rootA * Math.atan(B / rootA) + B / rootB * Math.atan(A / rootB)) / (2 * Math.PI);
}

const open: DiffuseGiOptions = {
  bounds: { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] }, size: [2, 2, 2],
  maxRayDistance: 4, raysPerProbe: 1024, meshes: room(0, false), lights: [], sky,
};

test('the +Y lobe in an open black box is the sky times the view factor of the opening', () => {
  const grid = createDiffuseGi(open).bake();
  for (let p = 0; p < 8; p++) {
    const x = p & 1 ? 0.5 : -0.5, y = p & 2 ? 0.5 : -0.5, z = p & 4 ? 0.5 : -0.5, h = 1 - y;
    // The opening spans ±1 at y = 1: four rectangles meet straight above the probe.
    const view = corner(1 - x, 1 - z, h) + corner(1 + x, 1 - z, h) + corner(1 - x, 1 + z, h) + corner(1 + x, 1 + z, h);
    for (let c = 0; c < 3; c++) {
      const solved = grid.irradiance[p * 18 + 6 + c], expected = sky[c] * view;
      // 1,024 directions resolve the sharp edge of the opening to within a few percent.
      assert.ok(Math.abs(solved - expected) <= 0.03 * expected, `probe ${p} channel ${c}: ${solved} against ${expected}`);
      // Every downward ray hits a black face.
      assert.equal(grid.irradiance[p * 18 + 9 + c], 0);
    }
  }
  // A ray that finds nothing within maxRayDistance has left the scene: far from any face, every lobe is the sky.
  const far = createDiffuseGi({ ...open, meshes: room(20, false) }).bake();
  for (let i = 0; i < far.irradiance.length; i++) {
    assert.ok(Math.abs(far.irradiance[i] - sky[i % 3]) <= 1e-6 * sky[i % 3], `${far.irradiance[i]} at ${i}`);
  }
});

// The solved field alone: whether a grid replaces the ambient is fixed when its producer is made.
const field = (grid: DiffuseGiGrid) => ({ irradiance: grid.irradiance, visibility: grid.visibility });

test('a closed box keeps every bit under any sky, and the default sky is black', () => {
  const lit: DiffuseGiOptions = {
    ...open, raysPerProbe: 64, meshes: room(0, true, [0.6, 0.5, 0.4]),
    lights: [{ kind: 'point', position: [0.2, 0.6, -0.1], intensity: 2 }],
  };
  const reference = field(createDiffuseGi({ ...lit, sky: undefined }).bake());
  assert.ok(reference.irradiance.some(v => v > 0));
  assert.deepEqual(field(createDiffuseGi(lit).bake()), reference);
  const gi = createDiffuseGi({ ...lit, sky: BLACK });
  assert.deepEqual(field(gi.bake()), reference);
  gi.setSky([5, 5, 5]);
  assert.deepEqual(field(gi.bake()), reference);
  assert.notDeepEqual(field(createDiffuseGi(open).bake()), field(createDiffuseGi({ ...open, sky: undefined }).bake()));
});

test('a changed sky re-queues only the probes that saw it, and both producers converge to a fresh bake', () => {
  // Two probes on each side sit in a closed room at x = −2, the other four in an open room at x = 2.
  const scene: DiffuseGiOptions = {
    bounds: { min: [-2, -0.5, -0.5], max: [2, 0.5, 0.5] }, size: [2, 2, 2], maxRayDistance: 4, raysPerProbe: 64,
    meshes: [...room(-2, true, [0.6, 0.5, 0.4]), ...room(2, false, [0.6, 0.5, 0.4])],
    lights: [{ kind: 'directional', direction: [0.3, -1, 0.2], intensity: 2 }, { kind: 'point', position: [-2, 0.5, 0], intensity: 2 }],
  };
  const dusk = [0.3, 0.2, 0.1];
  for (const stale of ['keep', 'dark'] as const) {
    const gi = createDynamicDiffuseGi({ ...scene, stale });
    const before = gi.bake().irradiance.slice();
    gi.setSky(BLACK);
    assert.equal(gi.pendingProbes, 0);
    assert.throws(() => gi.setSky([1, -1, 0]), /GI sky radiance contains an invalid component/);
    assert.throws(() => gi.setSky([1, 1]), /GI sky radiance must have three components/);
    assert.equal(gi.pendingProbes, 0);
    gi.setSky(dusk);
    const stalled = [0, 1, 2, 3, 4, 5, 6, 7].filter(p => !gi.isProbeValid(p));
    assert.deepEqual(stalled, [1, 3, 5, 7]);
    const step = gi.update(0);
    assert.equal(step.changed, stale === 'dark' ? 4 : 0);
    assert.deepEqual(gi.grid.irradiance.subarray(0, 18), before.subarray(0, 18));
    while (gi.pendingProbes) gi.update(1);
    assert.deepEqual(field(gi.grid), field(createDiffuseGi({ ...scene, sky: dusk }).bake()));
    assert.ok(gi.grid.irradiance[1 * 18 + 6] > before[1 * 18 + 6]);
  }

  const plain = createDiffuseGi(scene);
  plain.bake();
  plain.setSky(dusk);
  assert.equal(plain.pendingProbes, 8);
  while (plain.pendingProbes) plain.update(3);
  assert.deepEqual(field(plain.grid), field(createDiffuseGi({ ...scene, sky: dusk }).bake()));
  assert.throws(() => createDiffuseGi({ ...scene, sky: [0, Infinity, 0] }), /GI sky radiance contains an invalid component/);
});

test('a grid given a sky replaces an ambient equal to that sky, so an unoccluded receiver reads the sky once', () => {
  // A white plate facing +z under a uniform sky. Above it every probe's +z lobe sees only sky, and the plate turns the
  // probes below it away. The scene's ambient stands for the same sky: E/π = L on every side.
  const sky = [0.25, 0.5, 0.125];
  const plate: DiffuseGiMesh = { positions: [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], indices: [0, 1, 2, 0, 2, 3],
    albedo: [1, 1, 1] };
  const scene: DiffuseGiOptions = { bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, size: [2, 2, 2], maxRayDistance: 4,
    raysPerProbe: 64, meshes: [plate], lights: [] };
  const solved = createDiffuseGi({ ...scene, sky }).bake();
  assert.equal(solved.includesSky, true);
  assert.equal('includesSky' in createDiffuseGi(scene).bake(), false);
  const read = (grid: DiffuseGiGrid) => {
    const out = new Float64Array(4);
    new GridLookup(grid).sample(grid.irradiance, Float64Array.from([0.1, -0.2, 0, 0, 0, 1, 0, 0, 1]), out);
    return sky.map((ambient, c) => ambient * (1 - out[3]) + out[c]);
  };
  assert.deepEqual(read(solved), sky);
  // The same field without the flag adds the sky to the ambient: twice the unoccluded value.
  assert.deepEqual(read({ ...solved, includesSky: false }), sky.map(v => 2 * v));
});

test('directional sky agrees with the exact cosine-weighted hemisphere integral along every axis', () => {
  // For normal n along one of the six axes, E[(n·w)^2] under cosine sampling is 1/2.
  // The opposite lobe is invisible and each signed transverse component contributes 1/8.
  for (let side = 0; side < 6; side++) {
    const sky = new Float32Array(18);
    sky.set([1, 0.5, 2], side * 3);
    const grid = createDiffuseGi({ ...open, meshes: [], sky }).bake();
    for (let i = 0; i < grid.irradiance.length; i++) {
      const lobe = Math.floor(i / 3) % 6;
      const weight = lobe === side ? 0.5 : lobe === (side ^ 1) ? 0 : 0.125;
      assert.ok(Math.abs(grid.irradiance[i] - weight * sky[side * 3 + i % 3]) < 0.001, `side ${side}, component ${i}`);
    }
  }
});

test('directional sky edits are atomic, reuse cached misses and converge with bounces', () => {
  const sky = Float64Array.from({ length: 18 }, (_, i) => 0.01 * i);
  const scene = { ...open, sky, bounces: 2, raysPerProbe: 128 };
  const gi = createDynamicDiffuseGi(scene);
  gi.bake();
  gi.setSky(sky);
  assert.equal(gi.pendingProbes, 0);
  sky[0] = 4;
  sky[17] = NaN;
  assert.throws(() => gi.setSky(sky), /invalid component/);
  assert.equal(gi.pendingProbes, 0);
  sky[17] = 0.17;
  gi.setSky(sky);
  assert.ok(gi.pendingProbes > 0);
  for (let i = 0; i < 32 && gi.pendingProbes; i++) assert.equal(gi.update(2).rays, 0);
  assert.equal(gi.pendingProbes, 0);
  assert.deepEqual(field(gi.grid), field(createDiffuseGi(scene).bake()));
  assert.throws(() => createDiffuseGi({ ...scene, sky: new Float32Array(17) }), /six RGB/);
});
