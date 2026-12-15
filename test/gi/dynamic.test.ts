import { test } from 'node:test';
import assert from 'node:assert/strict';
import { box } from '../../src/asset/primitives.ts';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiOptions, type DynamicDiffuseGi } from '../../src/gi/index.ts';

const light = { kind: 'point', position: [-10, 1, 1], intensity: 3, range: 2 } as const;
const right = { ...light, position: [10, 1, 1] };
const sun = { kind: 'directional', direction: [0, -1, 0], intensity: 3 } as const;
const floor = { ...box(30, 0.1, 5), position: [0, -0.05, 0], albedo: [0.9, 0.9, 0.9] };
const shutter = { ...box(5, 0.1, 5), position: [40, 7, 0], albedo: [0, 0, 0] };
const options: DiffuseGiOptions = {
  bounds: { min: [-10, 0.5, 0], max: [10, 0.7, 0.5] }, size: [11, 2, 2],
  maxRayDistance: 2, raysPerProbe: 64, lights: [light], meshes: [floor, shutter],
};

function finish(gi: DynamicDiffuseGi, reference: DiffuseGiOptions) {
  while (gi.pendingProbes) {
    const pending = gi.pendingProbes, step = gi.update(3);
    assert.equal(step.count, Math.min(3, pending));
    assert.equal(step.count, step.changed);
    assert.equal(step.complete, gi.pendingProbes === 0);
    assert.ok(step.rays <= step.count * gi.raysPerProbe * (1 + reference.lights.length));
  }
  assert.deepEqual(gi.grid, createDiffuseGi(reference).bake());
}

test('finite light movement retains clean neighbours and reports each discarded probe exactly once', () => {
  for (const stale of ['dark', 'keep'] as const) {
    const gi = createDynamicDiffuseGi({ ...options, stale });
    const grid = gi.bake(), before = grid.irradiance.slice();
    assert.ok(before[9] > 0);
    gi.setLight(0, right);
    assert.equal(gi.isProbeValid(0), false);
    assert.equal(gi.isProbeValid(5), true);
    assert.equal(gi.isProbeValid(10), false);
    const step = gi.update(0);
    assert.equal(step.count, 0);
    assert.equal(step.rays, 0);
    if (stale === 'dark') {
      assert.equal(grid.irradiance[9], 0);
      assert.equal(step.changed, gi.pendingProbes);
      assert.ok(step.rangeCount > 1);
      const reported: number[] = [];
      for (let r = 0; r < step.rangeCount; r++) {
        for (let i = 0; i < step.counts[r]; i++) reported.push(step.starts[r] + i);
      }
      assert.deepEqual(reported, Array.from({ length: 44 }, (_, i) => i).filter(i => !gi.isProbeValid(i)));
    } else {
      assert.deepEqual(grid.irradiance, before);
      assert.equal(step.changed, 0);
    }
    assert.equal(gi.update(0), step);
    assert.equal(step.changed, 0);
    finish(gi, { ...options, lights: [right] });
  }
});

test('old and new blocker poses affect shadow rays beyond the primary distance, including directional light', () => {
  for (const source of [sun, { ...light, range: 12, position: [-10, 10, 0] }]) {
    const scene = { ...options, lights: [source] };
    const gi = createDynamicDiffuseGi(scene);
    const open = gi.bake().irradiance[9];
    const closed = { ...shutter, position: [-10, 7, 0] };
    gi.setMeshTransform(1, closed.position);
    assert.ok(gi.pendingProbes > 0 && gi.pendingProbes < 44);
    finish(gi, { ...scene, meshes: [floor, closed] });
    assert.ok(gi.grid.irradiance[9] < open);
    gi.setMeshTransform(1, shutter.position);
    assert.ok(gi.pendingProbes > 0 && gi.pendingProbes < 44);
    finish(gi, scene);
  }
});

test('budget applies to the first update and repeated invalidation cannot starve the far end of the grid', () => {
  const gi = createDynamicDiffuseGi({ ...options, lights: [sun] });
  assert.equal(gi.pendingProbes, 44);
  for (let p = 0; p < 44; p++) {
    gi.setLight(0, { ...sun, intensity: p });
    const step = gi.update(1);
    assert.equal(step.count, 1);
    assert.equal(step.starts[0], p);
    assert.ok(step.rays <= 2 * gi.raysPerProbe);
    assert.equal(gi.isProbeValid(p), true);
  }
  gi.setLight(0, light);
  finish(gi, options);
});

test('repeated translations and rotations converge after pose history wraps during a partial solve', () => {
  const gi = createDynamicDiffuseGi(options);
  gi.bake();
  const rotation = [0, 0, Math.sin(0.65), Math.cos(0.65)];
  for (let i = 0; i < 21; i++) {
    gi.setMeshTransform(1, [i - 10, 1, 0], i % 2 ? [0, 0, 0, 1] : rotation);
    gi.update(1);
  }
  finish(gi, { ...options, meshes: [floor, { ...shutter, position: [10, 1, 0], rotation }] });
});

// An outdoor field under a low sun: the light travels down and towards −x and −z, so a shadow ray from the ground climbs
// 1 unit for every 0.6 it moves along +x and 0.45 along +z.
const lowSun = { kind: 'directional', direction: [-0.6, -1, -0.45], intensity: 3 } as const;
const ground = { ...box(48, 0.1, 48), position: [0, -0.05, 0], albedo: [0.8, 0.8, 0.8] };
const field: DiffuseGiOptions = {
  bounds: { min: [-16, 0.5, -16], max: [16, 2.5, 16] }, size: [9, 2, 9],
  maxRayDistance: 6, raysPerProbe: 64, lights: [lowSun], meshes: [ground],
};
type Box = readonly [number, number, number, number, number, number];

/** Probes within `reach` of any of the boxes along every axis. */
function near(boxes: readonly Box[], reach: number): number {
  const { bounds: { min, max }, size } = field, probes = size[0] * size[1] * size[2];
  let count = 0;
  for (let p = 0; p < probes; p++) {
    const cell = [p % size[0], Math.floor(p / size[0]) % size[1], Math.floor(p / (size[0] * size[1]))];
    const at = cell.map((c, a) => min[a] + c / (size[a] - 1) * (max[a] - min[a]));
    if (boxes.some(b => at.every((v, a) => v >= b[a] - reach && v <= b[a + 3] + reach))) count++;
  }
  return count;
}

test('an oblique sun clips shadow paths to the scene, so one moving mesh dirties only the probes near it', () => {
  // The crate is the tallest mesh, so a shadow ray leaves the scene at y = 1 within 0.6 of its start along x and z.
  // Every path then stays within maxRayDistance + 1 of its probe.
  const crate = { ...box(1, 1, 1), position: [12, 0.5, 12], albedo: [0.5, 0.5, 0.5] };
  const moved = { ...crate, position: [12, 0.5, 8] };
  const scene = { ...field, meshes: [ground, crate] };
  const gi = createDynamicDiffuseGi(scene);
  gi.bake();
  gi.setMeshTransform(1, moved.position);
  const bound = near([[11.5, 0, 11.5, 12.5, 1, 12.5], [11.5, 0, 7.5, 12.5, 1, 8.5]], field.maxRayDistance + 1);
  assert.equal(bound, 24);
  assert.ok(gi.pendingProbes > 0 && gi.pendingProbes <= bound, `${gi.pendingProbes} of 162 probes dirtied, at most ${bound} can see the crate`);
  finish(gi, { ...scene, meshes: [ground, moved] });
});

test('a mesh leaving the clip box re-queues the probes whose shadow rays left through a face it grew', () => {
  // A 6 × 6 panel lies on the ground in a corner, so the scene ends at y = 0.2 and sun rays are clipped there.
  const panel = { ...box(6, 0.2, 6), position: [12, 0.1, 12], albedo: [0.5, 0.5, 0.5] };
  const scene = { ...field, meshes: [ground, panel] };
  const corner: Box = [9, 0, 9, 15, 0.2, 15];

  // Lifted to y = 8, the panel shades the ground around (−4.8, −3.6). Probes at y = 0.5 there trace no path that
  // reaches y = 7.9, so only the growth of the top face can re-queue them.
  const lifted = { ...panel, position: [0, 8, 0] };
  const gi = createDynamicDiffuseGi(scene);
  const before = gi.bake().irradiance.slice();
  gi.setMeshTransform(1, lifted.position);
  finish(gi, { ...scene, meshes: [ground, lifted] });
  // The −Y lobe of a probe on the lower layer (y index 0) sees the shaded ground.
  const lower = Array.from({ length: 162 }, (_, p) => p).filter(p => Math.floor(p / 9) % 2 === 0);
  const shaded = lower.filter(p => gi.grid.irradiance[p * 18 + 9] < before[p * 18 + 9]);
  assert.ok(shaded.length > 0, 'the lifted panel shades probes on the lower layer');
  gi.setMeshTransform(1, panel.position);
  finish(gi, scene);

  // Dropped below the ground, the panel grows only the bottom face, which no sun ray leaves through.
  const sunk = { ...panel, position: [0, -20, 0] };
  const fresh = createDynamicDiffuseGi(scene);
  fresh.bake();
  fresh.setMeshTransform(1, sunk.position);
  const bound = near([corner], field.maxRayDistance + 1);
  assert.ok(fresh.pendingProbes > 0 && fresh.pendingProbes <= bound, `${fresh.pendingProbes} of 162 probes dirtied, at most ${bound} saw the panel`);
  finish(fresh, { ...scene, meshes: [ground, sunk] });
});

test('a sun ray cut at a side face re-queues its probe when a mesh grows that face', () => {
  // A sun 3° above the horizon along +x: a shadow ray climbs 1 in 20, so from ground east of x = 4 it leaves the
  // scene through the +x face at x = 24 before it reaches the crate's height.
  const grazing = { kind: 'directional', direction: [-1, -0.05, 0], intensity: 3 } as const;
  const crate = { ...box(1, 1, 1), position: [12, 0.5, 12], albedo: [0.5, 0.5, 0.5] };
  const scene = { ...field, lights: [grazing], meshes: [ground, crate] };
  // Beyond the ground's edge the crate shades the strip |z| ≤ 0.5 from x ≈ 10 to 24, which probes near x = 12 see
  // through paths that end at x ≤ 24.
  const east = { ...crate, position: [30, 0.5, 0] };
  const gi = createDynamicDiffuseGi(scene);
  const before = gi.bake().irradiance.slice();
  gi.setMeshTransform(1, east.position);
  assert.ok(gi.pendingProbes > 0 && gi.pendingProbes < 162, `${gi.pendingProbes} of 162 probes dirtied`);
  finish(gi, { ...scene, meshes: [ground, east] });
  assert.ok(gi.grid.irradiance.some((v, i) => v < before[i]), 'the crate beyond the edge shades probes');
  gi.setMeshTransform(1, crate.position);
  finish(gi, scene);
});

test('unchanged, rejected and irrelevant edits leave valid probes alone, full bake clears pending uploads', () => {
  const gi = createDynamicDiffuseGi({ ...options, stale: 'dark' });
  gi.bake();
  gi.setLight(0, light);
  gi.setMeshTransform(1, shutter.position);
  gi.setMeshTransform(1, [-10, 7, 0]);
  assert.throws(() => gi.setLight(0, { ...light, intensity: -1 }));
  assert.throws(() => gi.update(-1));
  assert.throws(() => gi.isProbeValid(44));
  assert.throws(() => createDynamicDiffuseGi({ ...options, stale: 'invalid' as 'keep' }));
  assert.equal(gi.pendingProbes, 0);
  assert.equal(gi.update().changed, 0);
  gi.setLight(0, right);
  assert.ok(gi.pendingProbes > 0);
  gi.bake();
  assert.equal(gi.pendingProbes, 0);
  assert.equal(gi.update().rangeCount, 0);
});
