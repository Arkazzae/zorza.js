// Physics benchmark: milliseconds per fixed step for four scenes, split into
// the active phase (from the first contact until every dynamic body sleeps)
// and the settled phase (everything asleep), with the time per phase of the
// step (broad phase, narrow phase, solver, …) from World.setClock.
// Wall-clock and process CPU time are both reported; CPU time is less
// sensitive to other load on the machine. Work per step (narrow-phase pair
// calls, constraints prepared, constraint visits in the velocity passes, and
// passes; World.counters) is deterministic, so it shows progress exactly
// even when the times are noisy.
//
//   node tools/bench-physics.ts [--scene name] [--steps n] [--json] [--options '<WorldOptions json>']
//
// Acceptance scenes: pour (200 thin cylinders poured onto a rimmed table) and
// bin (1,000 boxes falling into a bin). Additional: columns and pen (gentler
// versions, matching the pile tests and the cross-engine comparison under
// bench/physics), resting (2,000 resting bodies with sleeping off, so they
// never settle), rays (100 ray casts per step among 1,000 bodies), float (200
// mixed bodies dropped into a pool of water) and float-calm (200 floating
// bodies apart in still water with sleeping off: the water's steady cost).
import { parseArgs } from 'node:util';
import { World, PHASE_COUNT, PHASE_NAMES } from '../src/physics/world.ts';
import type { WorldOptions } from '../src/physics/config.ts';
import * as S from '../src/physics/shapes.ts';
import { createWaterVolume } from '../src/physics/water.ts';
import { RayHit } from '../src/physics/queries.ts';
import { BF_AWAKE, BODY_DYNAMIC } from '../src/physics/store.ts';
import { COUNT_CONSTRAINTS, COUNT_NARROW, COUNT_PASSES, COUNT_SIZE, COUNT_VISITS } from '../src/physics/solver.ts';

const { values } = parseArgs({ options: { scene: { type: 'string' }, steps: { type: 'string' }, json: { type: 'boolean' }, options: { type: 'string' } } });
const extra: WorldOptions = values.options ? JSON.parse(values.options) : {};

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const yaw = (a: number): number[] => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
/** Small random tilt about a horizontal axis. */
function tilt(r: () => number, max: number): number[] {
  const a = (r() - 0.5) * 2 * max, th = r() * Math.PI * 2, s = Math.sin(a / 2);
  return [Math.cos(th) * s, 0, Math.sin(th) * s, Math.cos(a / 2)];
}
/** A 1 m table 4 cm thick with a 4 cm rim. */
function discTable(w: World): void {
  w._createBody({ type: 'static', shape: S.boxShape(1, 0.04, 1), position: [0, -0.02, 0], friction: 0.5 });
  const rail = S.boxShape(1, 0.04, 0.04);
  w._createBody({ type: 'static', shape: rail, position: [0, 0.02, 0.5] });
  w._createBody({ type: 'static', shape: rail, position: [0, 0.02, -0.5] });
  w._createBody({ type: 'static', shape: rail, position: [0.5, 0.02, 0], quaternion: yaw(Math.PI / 2) });
  w._createBody({ type: 'static', shape: rail, position: [-0.5, 0.02, 0], quaternion: yaw(Math.PI / 2) });
}

interface Built { world: World; tick?: (i: number) => void; rays?: () => void }
/** `fromStart`: measured from the first step, for a scene without contacts. */
interface Scene { name: string; description: string; steps: number; fromStart?: boolean; build: () => Built }

const scenes: Scene[] = [
  {
    name: 'pour', description: 'acceptance: 200 thin cylinders poured in random orientations from 15–25 cm onto a rimmed table', steps: 1200,
    build: () => {
      const w = new World({ ...extra });
      discTable(w);
      const disc = S.cylinderShape(0.0195, 0.0033);
      const r = rng(3);
      let made = 0;
      const tick = (i: number): void => {
        if (made >= 200 || i % 6 !== 0) return;
        for (let k = 0; k < 10 && made < 200; k++, made++) {
          const q = [r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5];
          const l = Math.hypot(...q);
          w._createBody({ shape: disc, mass: 0.0115, friction: 0.5, restitution: 0.2, position: [(r() - 0.5) * 0.12, 0.15 + r() * 0.1, (r() - 0.5) * 0.12], quaternion: q.map(x => x / l), velocity: [0, -1, 0] });
        }
      };
      return { world: w, tick };
    },
  },
  {
    name: 'bin', description: 'acceptance: 1,000 boxes (0.5 m) falling into an 8 m bin (about five layers deep)', steps: 1200,
    build: () => {
      const w = new World({ maxBodies: 1100, ...extra });
      w._createBody({ type: 'static', shape: S.boxShape(20, 1, 20), position: [0, -0.5, 0] });
      const wall = S.boxShape(0.5, 4, 8);
      w._createBody({ type: 'static', shape: wall, position: [-4, 2, 0] });
      w._createBody({ type: 'static', shape: wall, position: [4, 2, 0] });
      w._createBody({ type: 'static', shape: wall, position: [0, 2, -4], quaternion: yaw(Math.PI / 2) });
      w._createBody({ type: 'static', shape: wall, position: [0, 2, 4], quaternion: yaw(Math.PI / 2) });
      const box = S.boxShape(0.5, 0.5, 0.5);
      let i = 0;
      for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) for (let z = 0; z < 10; z++) {
        w._createBody({ shape: box, position: [x * 0.75 - 3.4 + (y % 2) * 0.1, 1 + y * 0.8, z * 0.75 - 3.4], quaternion: yaw(Math.sin(i++ * 0.7)) });
      }
      return { world: w };
    },
  },
  {
    name: 'columns', description: 'additional: 200 thin cylinders (r 19.5 mm, h 3.3 mm, 11.5 g) dropped in ten columns onto a table with a rim', steps: 600,
    build: () => {
      const w = new World({ ...extra });
      discTable(w);
      const disc = S.cylinderShape(0.0195, 0.0033);
      const r = rng(200);
      for (let i = 0; i < 200; i++) {
        const col = i % 10, row = Math.floor(i / 10);
        w._createBody({ shape: disc, mass: 0.0115, friction: 0.5, restitution: 0.2, position: [((col % 5) - 2) * 0.05 + (r() - 0.5) * 0.004, 0.03 + row * 0.022, (Math.floor(col / 5) - 0.5) * 0.05 + (r() - 0.5) * 0.004], quaternion: tilt(r, 0.3) });
      }
      return { world: w };
    },
  },
  {
    name: 'pen', description: 'additional: 1,000 boxes (0.5 m, 10 kg) dropped as a 10×10×10 block into a walled 10.5 m pen', steps: 600,
    build: () => {
      const w = new World({ maxBodies: 1100, ...extra });
      w._createBody({ type: 'static', shape: S.boxShape(20, 1, 20), position: [0, -0.5, 0] });
      w._createBody({ type: 'static', shape: S.boxShape(0.5, 4, 10.5), position: [5.25, 2, 0] });
      w._createBody({ type: 'static', shape: S.boxShape(0.5, 4, 10.5), position: [-5.25, 2, 0] });
      w._createBody({ type: 'static', shape: S.boxShape(10.5, 4, 0.5), position: [0, 2, 5.25] });
      w._createBody({ type: 'static', shape: S.boxShape(10.5, 4, 0.5), position: [0, 2, -5.25] });
      const r = rng(1001), box = S.boxShape(0.5, 0.5, 0.5);
      for (let y = 0; y < 10; y++) for (let z = 0; z < 10; z++) for (let x = 0; x < 10; x++) {
        w._createBody({ shape: box, mass: 10, friction: 0.5, position: [(x - 4.5) * 0.85 + (r() - 0.5) * 0.1, 1 + y * 0.85, (z - 4.5) * 0.85 + (r() - 0.5) * 0.1], quaternion: yaw(r() * Math.PI) });
      }
      return { world: w };
    },
  },
  {
    name: 'resting', description: '2,000 resting bodies (boxes, spheres, capsules, cylinders; sleeping off, so always active)', steps: 300,
    build: () => {
      const w = new World({ maxBodies: 2100, enableSleep: false, ...extra });
      w._createBody({ type: 'static', shape: S.boxShape(80, 1, 80), position: [0, -0.5, 0] });
      const shapes = [S.boxShape(0.4, 0.4, 0.4), S.sphereShape(0.2), S.capsuleShape(0.15, 0.3), S.cylinderShape(0.2, 0.4)];
      const lift = [0.2, 0.2, 0.15, 0.2];
      const rot = [[0, 0, 0, 1], [0, 0, 0, 1], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [0, 0, 0, 1]];
      for (let i = 0; i < 2000; i++) {
        const k = i % 4, x = i % 50, z = Math.floor(i / 50);
        w._createBody({ shape: shapes[k], position: [x * 0.6 - 15, lift[k], z * 0.6 - 12], quaternion: rot[k] });
      }
      for (let s = 0; s < 120; s++) w.fixedStep();
      return { world: w };
    },
  },
  {
    name: 'float', description: '200 mixed bodies (400 to 900 kg/m³) dropped into a walled 8 × 8 m pool of water 2 m deep', steps: 1200,
    build: () => {
      const w = new World({ maxBodies: 256, ...extra });
      w._createBody({ type: 'static', shape: S.boxShape(10, 1, 10), position: [0, -2.5, 0] });
      const long = S.boxShape(9, 4, 0.5), side = S.boxShape(0.5, 4, 9);
      for (const at of [-4.25, 4.25]) {
        w._createBody({ type: 'static', shape: long, position: [0, -1, at] });
        w._createBody({ type: 'static', shape: side, position: [at, -1, 0] });
      }
      createWaterVolume(w, { kind: 'box', min: [-4, -2, -4], max: [4, 0, 4] });
      const r = rng(21);
      const shapes = [S.boxShape(0.4, 0.4, 0.4), S.sphereShape(0.2), S.capsuleShape(0.15, 0.3), S.cylinderShape(0.2, 0.4)];
      for (let i = 0; i < 200; i++) {
        const shape = shapes[i % 4];
        w._createBody({ shape, mass: shape.volume * (400 + 500 * r()), position: [(i % 8) * 0.9 - 3.15, 0.5 + Math.floor(i / 64) * 0.8, (Math.floor(i / 8) % 8) * 0.9 - 3.15], quaternion: tilt(r, 1) });
      }
      return { world: w };
    },
  },
  {
    name: 'float-calm', description: '200 floating bodies apart in still water, sleeping off', steps: 300, fromStart: true,
    build: () => {
      const w = new World({ maxBodies: 256, enableSleep: false, ...extra });
      createWaterVolume(w, { kind: 'plane' });
      const shapes = [S.boxShape(0.4, 0.4, 0.4), S.sphereShape(0.2), S.capsuleShape(0.15, 0.3), S.cylinderShape(0.2, 0.4)];
      for (let i = 0; i < 200; i++) {
        const shape = shapes[i % 4];
        w._createBody({ shape, mass: shape.volume * 500, position: [(i % 20) * 1.5, 0, Math.floor(i / 20) * 1.5] });
      }
      for (let s = 0; s < 300; s++) w.fixedStep();
      return { world: w };
    },
  },
  {
    name: 'rays', description: '100 ray casts per step among 1,000 bodies (time includes the step)', steps: 300,
    build: () => {
      const w = new World({ maxBodies: 1100, ...extra });
      w._createBody({ type: 'static', shape: S.boxShape(40, 1, 40), position: [0, -0.5, 0] });
      const r = rng(9);
      const shapes = [S.boxShape(0.4, 0.4, 0.4), S.sphereShape(0.2), S.capsuleShape(0.1, 0.3), S.cylinderShape(0.2, 0.3)];
      for (let i = 0; i < 1000; i++) w._createBody({ shape: shapes[i % 4], position: [(r() - 0.5) * 30, 0.3 + r() * 6, (r() - 0.5) * 30] });
      const hit = new RayHit();
      const rr = rng(11);
      const rays = (): void => {
        for (let k = 0; k < 100; k++) {
          const x = (rr() - 0.5) * 30, z = (rr() - 0.5) * 30;
          w.rayCast(x, 8, z, (rr() - 0.5) * 0.4, -1, (rr() - 0.5) * 0.4, 20, hit);
        }
      };
      return { world: w, rays };
    },
  },
];

function percentile(sorted: number[], p: number): number {
  return sorted.length === 0 ? NaN : sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

interface Work { narrowPhase: number; constraints: number; visits: number; passes: number }
interface PhaseStats { steps: number; wallMedian: number; wallP95: number; cpuMedian: number; cpuP95: number; breakdown: Record<string, number>; work: Work }

function phaseStats(wall: number[], cpu: number[], parts: Float64Array, work: Float64Array): PhaseStats {
  const ws = [...wall].sort((a, b) => a - b), cs = [...cpu].sort((a, b) => a - b);
  const breakdown: Record<string, number> = {};
  for (let k = 0; k < PHASE_COUNT; k++) breakdown[PHASE_NAMES[k]] = wall.length > 0 ? parts[k] / wall.length : 0;
  const n = wall.length > 0 ? wall.length : 1;
  return {
    steps: wall.length, wallMedian: percentile(ws, 0.5), wallP95: percentile(ws, 0.95), cpuMedian: percentile(cs, 0.5), cpuP95: percentile(cs, 0.95), breakdown,
    work: { narrowPhase: work[COUNT_NARROW] / n, constraints: work[COUNT_CONSTRAINTS] / n, visits: work[COUNT_VISITS] / n, passes: work[COUNT_PASSES] / n },
  };
}

function dynamicAwake(w: World): number {
  const B = w.bodies;
  let n = 0;
  // Slots, not handles: read the store's flags directly.
  for (let b = 0; b < B.high; b++) if (B.live[b] && B.type[b] === BODY_DYNAMIC && (B.flags[b] & BF_AWAKE)) n++;
  return n;
}

const fmt = (x: number): string => (Number.isFinite(x) ? x.toFixed(3) : '–');
const selected = scenes.filter(s => !values.scene || s.name === values.scene);
const results: Record<string, unknown> = {};
for (const sc of selected) {
  // Warm up the JIT on a copy of the scene, then time a fresh one.
  { const warm = sc.build(); for (let i = 0; i < 240; i++) { warm.tick?.(i); warm.world.fixedStep(); warm.rays?.(); } }
  const { world, tick, rays } = sc.build();
  const steps = values.steps ? Number(values.steps) : sc.steps;
  const before = new Float64Array(PHASE_COUNT);
  const activeParts = new Float64Array(PHASE_COUNT), settledParts = new Float64Array(PHASE_COUNT);
  const workBefore = new Float64Array(COUNT_SIZE), activeWork = new Float64Array(COUNT_SIZE), settledWork = new Float64Array(COUNT_SIZE);
  const aw: number[] = [], ac: number[] = [], sw: number[] = [], sc_: number[] = [];
  let firstContact = sc.fromStart ? 0 : -1, asleepAt = -1;
  world.setClock(() => performance.now());
  for (let i = 0; i < steps; i++) {
    tick?.(i);
    before.set(world.timings);
    workBefore.set(world.counters);
    const c0 = process.cpuUsage(), t0 = performance.now();
    world.fixedStep();
    rays?.();
    const t1 = performance.now(), c1 = process.cpuUsage(c0);
    const awake = dynamicAwake(world);
    if (firstContact < 0 && world.contacts.mmeta[1] > 0) firstContact = i;
    if (firstContact < 0) continue;
    const settled = awake === 0;
    if (settled && asleepAt < 0) asleepAt = i;
    if (!settled) asleepAt = -1;
    const wallList = settled ? sw : aw, cpuList = settled ? sc_ : ac, parts = settled ? settledParts : activeParts;
    wallList.push(t1 - t0);
    cpuList.push((c1.user + c1.system) / 1000);
    for (let k = 0; k < PHASE_COUNT; k++) parts[k] += world.timings[k] - before[k];
    const work = settled ? settledWork : activeWork;
    for (let k = 0; k < COUNT_SIZE; k++) work[k] += world.counters[k] - workBefore[k];
  }
  const st = world.stats;
  const r = {
    description: sc.description, steps,
    active: phaseStats(aw, ac, activeParts, activeWork), settled: phaseStats(sw, sc_, settledParts, settledWork),
    allAsleepAtSecond: asleepAt >= 0 ? asleepAt / 60 : null,
    bodies: st.bodies, awake: st.awakeBodies, pairs: st.contacts, manifolds: st.manifolds,
  };
  results[sc.name] = r;
  if (!values.json) {
    console.log(`${sc.name.padEnd(8)} ${sc.description}`);
    console.log(`         ${steps} steps, ${r.bodies} bodies, ${r.awake} awake at end, ${r.pairs} pairs, ${r.manifolds} manifolds; all asleep from ${r.allAsleepAtSecond === null ? 'never' : r.allAsleepAtSecond.toFixed(2) + ' s'}`);
    for (const [label, p] of [['active ', r.active], ['settled', r.settled]] as const) {
      if (p.steps === 0) { console.log(`         ${label}: no steps`); continue; }
      console.log(`         ${label}: ${p.steps} steps | wall median ${fmt(p.wallMedian)} ms, p95 ${fmt(p.wallP95)} ms | cpu median ${fmt(p.cpuMedian)} ms, p95 ${fmt(p.cpuP95)} ms`);
      console.log(`                  mean per phase: ${Object.entries(p.breakdown).map(([k, v]) => `${k} ${v.toFixed(3)}`).join(', ')} ms`);
      console.log(`                  work per step: ${p.work.narrowPhase.toFixed(0)} narrow-phase pairs, ${p.work.constraints.toFixed(0)} constraints prepared, ${p.work.visits.toFixed(0)} constraint visits in ${p.work.passes.toFixed(0)} passes`);
    }
  }
}
if (values.json) console.log(JSON.stringify(results, null, 2));
