// Piles: how much the bodies overlap after settling, whether everything falls
// asleep after the last impact and stays asleep, and whether a body dropped on
// a sleeping pile wakes only that pile.
//
// A pile's outcome is chaotic: moving one disc of the wake test's pile by
// 10⁻¹² m at the start moves its deepest overlap from 0.069 to 0.116 mm. So the
// three pile tests run seeds 0, 1 and 2 of the scenes of test/physics/pile-gate.ts
// (seed 0 is the single seed these tests used before) and assert bounds taken from
// the distribution over 72 seeds of the same scenes (2026-12-29). The 72 seeds,
// not these tests, judge a change that alters the simulation. Overlap in the pile tests is measured by the
// independent ruler (overlap-ruler.ts) from the final poses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, H, S, rng, DISC_R, DISC_H, DISC_MASS } from './helpers.ts';
import { measureOverlaps, worldSolids } from './overlap-ruler.ts';

const DISC = { r: DISC_R, hh: DISC_H, mass: DISC_MASS };
import { Convex } from '../../src/physics/convex.ts';
import { ManifoldBuilder, NP, NP_FACE_TOL, NP_ID_BASE, NP_SPEC } from '../../src/physics/manifold.ts';
import { collideConvexPair } from '../../src/physics/narrowphase.ts';
import { EVENT_CONTACT_BEGIN } from '../../src/physics/events.ts';
import { BODY_DYNAMIC } from '../../src/physics/store.ts';

/** Deepest overlap (m, ≥ 0) over all pairs the broad phase reports, from a cold-cache narrow phase. */
function deepestOverlap(w: World): { depth: number; pairs: number } {
  const K = w.contacts, A = new Convex(), B = new Convex(), mb = new ManifoldBuilder();
  const cache = new Float64Array(4);
  let depth = 0, pairs = 0;
  for (let k = 0; k < K.high; k++) {
    if (!K.live[k]) continue;
    pairs++;
    w.setProxy(A, K.colliderA[k]); w.setProxy(B, K.colliderB[k]);
    NP[NP_SPEC] = 0.001; NP[NP_FACE_TOL] = w.config.faceTolerance; NP[NP_ID_BASE] = 0;
    cache.fill(0); mb.reset();
    collideConvexPair(A, B, cache, 0, mb);
    for (let j = 0; j < mb.count; j++) if (-mb.sep[j] > depth) depth = -mb.sep[j];
  }
  return { depth, pairs };
}

/** Deepest overlap (m) and pairs over 0.1 mm by the independent ruler, from the final poses. */
function rulerOverlap(w: World): { depth: number; over: number } {
  const { solids, dynamic } = worldSolids(w);
  const r = measureOverlaps(solids, dynamic);
  return { depth: r.maxDepth, over: r.over['0.1mm'] };
}

/** Seeds of the pile tests (pile-gate.ts seed numbers). */
const SEEDS = [0, 1, 2];

/** Awake bodies among the n created one after another from `first` (a handle; consecutive slots from its slot on). */
function dynamicAwake(w: World, first: number, n: number): number {
  const s0 = w.slotOf(first);
  let a = 0;
  for (let s = s0; s < s0 + n; s++) if (H(w).isAwake(w.bodies.handle[s])) a++;
  return a;
}

const yaw = (a: number): number[] => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
function tilt(r: () => number, max: number): number[] {
  const a = (r() - 0.5) * 2 * max, th = r() * Math.PI * 2, s = Math.sin(a / 2);
  return [Math.cos(th) * s, 0, Math.sin(th) * s, Math.cos(a / 2)];
}

/**
 * Runs until `quiet` seconds after the last impact (a begin event faster than
 * 5 cm/s), at most `maxSteps`; returns the step of the last impact.
 */
function settle(w: World, maxSteps: number, quiet: number, tick?: (i: number) => void): number {
  let last = 0;
  for (let i = 0; i < maxSteps; i++) {
    tick?.(i);
    w.step(1 / 60);
    const E = w.events;
    for (let e = 0; e < E.count; e++) if (E.type[e] === EVENT_CONTACT_BEGIN && E.speed[e] > 0.05) last = i;
    if (i - last > quiet * 60) break;
  }
  return last;
}

function discTable(w: World, cx: number): void {
  w._createBody({ type: 'static', shape: S.boxShape(1, 0.04, 1), position: [cx, -0.02, 0], friction: 0.5 });
  const rail = S.boxShape(1, 0.04, 0.04);
  w._createBody({ type: 'static', shape: rail, position: [cx, 0.02, 0.5] });
  w._createBody({ type: 'static', shape: rail, position: [cx, 0.02, -0.5] });
  w._createBody({ type: 'static', shape: rail, position: [cx + 0.5, 0.02, 0], quaternion: yaw(Math.PI / 2) });
  w._createBody({ type: 'static', shape: rail, position: [cx - 0.5, 0.02, 0], quaternion: yaw(Math.PI / 2) });
}

/** 200 discs in ten columns, 22 mm apart vertically, tilted up to 0.3 rad. */
function pourDiscs(w: World, cx: number, seed: number, restitution: number): number {
  const r = rng(seed);
  const disc = S.cylinderShape(DISC.r, 2 * DISC.hh);
  let first = -1;
  for (let i = 0; i < 200; i++) {
    const col = i % 10, row = Math.floor(i / 10);
    const b = w._createBody({
      shape: disc, mass: DISC.mass, friction: 0.5, restitution,
      position: [cx + ((col % 5) - 2) * 0.05 + (r() - 0.5) * 0.004, 0.03 + row * 0.022, (Math.floor(col / 5) - 0.5) * 0.05 + (r() - 0.5) * 0.004],
      quaternion: tilt(r, 0.3),
    });
    if (first < 0) first = b;
  }
  return first;
}

// Over 72 seeds: deepest overlap median 0.058 mm, 90th percentile 0.085 mm, over
// 0.1 mm on 6 seeds, worst 1.43 mm; all 72 asleep within 8 s of the last impact.
// Any one seed can pass 0.1 mm by chance, so the middle of the three is held to it.
test('200 thin cylinders poured onto a rimmed table, 3 seeds: median overlap at most 0.1 mm and none over 1 mm, asleep within 8 s of the last impact and staying asleep', () => {
  const depths: number[] = [];
  for (const seed of SEEDS) {
    const w = new World();
    discTable(w, 0);
    const first = pourDiscs(w, 0, 200 + seed, 0.2);
    settle(w, 1200, 5);
    // Quiet for 5 s after the last impact, then fully asleep within 3 s more, and still asleep 2 s on.
    let asleepAt = -1;
    for (let i = 0; i <= 180 && asleepAt < 0; i++) { if (dynamicAwake(w, first, 200) === 0) asleepAt = i; else w.step(1 / 60); }
    assert.ok(dynamicAwake(w, first, 200) === 0, `seed ${seed}: ${dynamicAwake(w, first, 200)} discs still awake 8 s after the last impact`);
    const o = rulerOverlap(w);
    assert.ok(o.depth <= 1e-3, `seed ${seed}: deepest overlap ${(o.depth * 1e3).toFixed(3)} mm`);
    depths.push(o.depth);
    for (let i = 0; i < 120; i++) w.step(1 / 60);
    assert.equal(dynamicAwake(w, first, 200), 0, `seed ${seed}: the pile stays asleep`);
  }
  const median = depths.sort((a, b) => a - b)[1];
  assert.ok(median <= 1e-4, `median of the deepest overlaps ${(median * 1e3).toFixed(3)} mm`);
});

// Over 72 seeds: deepest overlap of these restitution-0 piles median 0.085 mm,
// 90th percentile 0.46 mm, worst 1.29 mm; the struck pile wakes alone and sleeps
// again on 68 of 72 seeds.
test('a disc dropped on a sleeping pile wakes only that pile, which sleeps again; another pile stays asleep (3 seeds, overlap at most 1.5 mm)', () => {
  for (const seed of SEEDS) {
    const w = new World();
    discTable(w, 0);
    discTable(w, 1.5);
    const a = pourDiscs(w, 0, 13 + 1000 * seed, 0);
    const b = pourDiscs(w, 1.5, 17 + 1000 * seed, 0);
    settle(w, 1200, 4);
    for (let i = 0; i < 900 && dynamicAwake(w, a, 200) + dynamicAwake(w, b, 200) > 0; i++) w.step(1 / 60);
    assert.equal(dynamicAwake(w, a, 200) + dynamicAwake(w, b, 200), 0, `seed ${seed}: both piles asleep`);
    const drop = w._createBody({ shape: S.cylinderShape(DISC.r, 2 * DISC.hh), mass: DISC.mass, friction: 0.5, position: [0, 0.12, 0], velocity: [0, -0.5, 0] });
    let wokeA = 0, wokeB = 0;
    for (let i = 0; i < 60; i++) { w.step(1 / 60); wokeA = Math.max(wokeA, dynamicAwake(w, a, 200)); wokeB = Math.max(wokeB, dynamicAwake(w, b, 200)); }
    assert.ok(wokeA > 0, `seed ${seed}: the struck pile woke`);
    assert.equal(wokeB, 0, `seed ${seed}: the other pile stayed asleep`);
    settle(w, 600, 3);
    assert.equal(dynamicAwake(w, a, 200) + (H(w).isAwake(drop) ? 1 : 0), 0, `seed ${seed}: the struck pile and the dropped disc sleep again`);
    const o = rulerOverlap(w);
    assert.ok(o.depth <= 1.5e-3, `seed ${seed}: deepest overlap ${(o.depth * 1e3).toFixed(3)} mm`);
  }
});

// Over 72 seeds: deepest overlap at most 0.045 mm; asleep 2.75 s (median) and
// at most 4.23 s after the last impact (75 % within 3 s).
test('1,000 boxes dropped into a pen, 3 seeds: no overlap over 0.1 mm, asleep within 6 s of the last impact', () => {
  for (const seed of SEEDS) {
    const w = new World({ maxBodies: 1100 });
    w._createBody({ type: 'static', shape: S.boxShape(20, 1, 20), position: [0, -0.5, 0] });
    w._createBody({ type: 'static', shape: S.boxShape(0.5, 4, 10.5), position: [5.25, 2, 0] });
    w._createBody({ type: 'static', shape: S.boxShape(0.5, 4, 10.5), position: [-5.25, 2, 0] });
    w._createBody({ type: 'static', shape: S.boxShape(10.5, 4, 0.5), position: [0, 2, 5.25] });
    w._createBody({ type: 'static', shape: S.boxShape(10.5, 4, 0.5), position: [0, 2, -5.25] });
    const r = rng(1001 + seed), box = S.boxShape(0.5, 0.5, 0.5);
    let first = -1;
    for (let y = 0; y < 10; y++) for (let z = 0; z < 10; z++) for (let x = 0; x < 10; x++) {
      const b = w._createBody({ shape: box, mass: 10, friction: 0.5, position: [(x - 4.5) * 0.85 + (r() - 0.5) * 0.1, 1 + y * 0.85, (z - 4.5) * 0.85 + (r() - 0.5) * 0.1], quaternion: yaw(r() * Math.PI) });
      if (first < 0) first = b;
    }
    settle(w, 1200, 6);
    assert.equal(dynamicAwake(w, first, 1000), 0, `seed ${seed}: ${dynamicAwake(w, first, 1000)} boxes awake 6 s after the last impact`);
    const o = rulerOverlap(w);
    assert.ok(o.depth <= 1e-4, `seed ${seed}: deepest overlap ${(o.depth * 1e3).toFixed(3)} mm`);
  }
});

test('a stack of 40 thin cylinders (each turned) stands and sleeps', () => {
  const w = new World({ maxBodies: 128 });
  w._createBody({ type: 'static', shape: S.boxShape(2, 0.04, 2), position: [0, -0.02, 0], friction: 0.5 });
  const disc = S.cylinderShape(DISC.r, 2 * DISC.hh);
  const ids: number[] = [];
  for (let i = 0; i < 40; i++) ids.push(w._createBody({ shape: disc, mass: DISC.mass, friction: 0.5, position: [0, DISC.hh + i * 2 * DISC.hh, 0], quaternion: yaw(i * 0.7) }));
  let drift = 0, sleptAt = -1;
  const p = [0, 0, 0];
  for (let s = 0; s < 600; s++) {
    w.step(1 / 60);
    for (const b of ids) { H(w).getPosition(b, p); drift = Math.max(drift, Math.hypot(p[0], p[2])); }
    if (sleptAt < 0 && ids.every(b => !H(w).isAwake(b))) sleptAt = s;
  }
  H(w).getPosition(ids[39], p);
  const sag = DISC.hh + 39 * 2 * DISC.hh - p[1];
  assert.ok(sag < 1e-3, `top sank ${(sag * 1e3).toFixed(2)} mm`);
  assert.ok(drift < 2e-3, `drifted ${(drift * 1e3).toFixed(2)} mm`);
  assert.ok(sleptAt >= 0 && sleptAt < 120, `slept at step ${sleptAt}`);
});

test('bodies spawned overlapping separate gently, without gaining energy', () => {
  const w = new World();
  w._createBody({ type: 'static', shape: S.boxShape(10, 1, 10), position: [0, -0.5, 0], friction: 0.5 });
  const ids: number[] = [];
  // A box 5 cm into the floor, two pairs of boxes overlapping 5 cm, discs overlapping 0.5 mm.
  ids.push(w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [-2, 0.15, 0] }));
  ids.push(w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0, 0.2, 0] }), w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0, 0.55, 0] }));
  ids.push(w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [1, 0.2, 0] }), w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [1.35, 0.2, 0] }));
  for (let i = 0; i < 5; i++) ids.push(w._createBody({ shape: S.cylinderShape(DISC.r, 2 * DISC.hh), mass: DISC.mass, position: [2, DISC.hh + i * (2 * DISC.hh - 0.0005), 0] }));
  let maxSpeed = 0;
  const B = w.bodies;
  for (let s = 0; s < 240; s++) {
    w.step(1 / 60);
    for (const b of ids) { const o = 6 * w.slotOf(b); maxSpeed = Math.max(maxSpeed, Math.hypot(B.vel[o], B.vel[o + 1], B.vel[o + 2])); }
  }
  // Pushing apart moves bodies no faster than the push limit and leaves them at rest.
  assert.ok(maxSpeed <= 1.0, `fastest ${maxSpeed.toFixed(3)} m/s`);
  assert.ok(ids.every(b => !H(w).isAwake(b)), 'all at rest and asleep');
  assert.ok(deepestOverlap(w).depth <= 1e-4, `left ${(deepestOverlap(w).depth * 1e3).toFixed(3)} mm`);
  // Nothing ends higher than resting on what is under it (no launch): the tallest is the upper box at 0.6 m.
  const p = [0, 0, 0];
  for (const b of ids) { H(w).getPosition(b, p); assert.ok(p[1] < 0.61, `a body ended at y = ${p[1]}`); }
  void BODY_DYNAMIC;
});
