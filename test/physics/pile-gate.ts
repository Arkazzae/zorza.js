// Multi-seed gate for the physics module (a tool, not a test file: `node --test`
// does not pick it up). Runs N seeds of each pile and stack scene on one engine
// build and reports distributions: overlap after settling (independent ruler,
// overlap-ruler.ts, and the engine's own manifolds), bodies awake, time from the last impact to
// everything asleep, stack outcome, bodies lost, and the exact work per active
// step (World.counters). Work, not milliseconds, is the cost measure: it is
// deterministic, so it does not depend on other load on the machine.
// Sleep is reported three ways: everything asleep; the heap asleep (no awake
// island of more than 4 bodies, whatever single bodies still do), with each
// body still awake classed as travelling, wobbling in place or still
// (Tracker.restState); and every fall asleep checked for a body that was
// still moving or had nothing under it (Tracker.sleeps). The `slow` scene
// holds slow motion that must keep going.
//
//   node test/physics/pile-gate.ts [--seeds 24] [--jobs n] [--scene a,b] [--root dir]
//        [--options '<WorldOptions json>'] [--json out.json] [--label name]
//   node test/physics/pile-gate.ts --compare base.json variant.json
//
// --root: an engine tree (a directory with src/physics), default this repository.
// Seed definitions (what a seed changes in each scene): each scene's
// seedText, printed in the --json output.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Shape } from '../../src/physics/shapes.ts';
import { measureOverlaps, worldSolids } from './overlap-ruler.ts';
import { H } from './helpers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);

interface Cli { seeds?: string; jobs?: string; scene?: string; root?: string; options?: string; json?: string; label?: string; worker?: boolean; seed?: string; compare?: boolean }

function cli(): Cli {
  return parseArgs({
    options: {
      seeds: { type: 'string' }, jobs: { type: 'string' }, scene: { type: 'string' }, root: { type: 'string' },
      options: { type: 'string' }, json: { type: 'string' }, label: { type: 'string' }, worker: { type: 'boolean' },
      seed: { type: 'string' }, compare: { type: 'boolean' },
    },
    allowPositionals: true,
  }).values as Cli;
}

// ---- engine loading -----------------------------------------------------------

interface SceneShapes {
  box(hx: number, hy: number, hz: number): Shape;
  cylinder(halfHeight: number, radius: number): Shape;
  sphere(radius: number): Shape;
}

interface Engine {
  World: any; S: SceneShapes;
  EVENT_CONTACT_BEGIN: number; BODY_DYNAMIC: number; BF_AWAKE: number;
  /** Manifold layout (store.ts) for reading the engine's own contact points. */
  MS: number; M_COUNT: number; M_POINTS: number; PS: number; P_SEP: number; KF_SENSOR: number; KF_TOUCHING: number; KF_DISABLED: number;
}

async function loadEngine(root: string): Promise<Engine> {
  const m = (f: string) => import(pathToFileURL(resolve(root, 'src/physics', f)).href);
  const [W, S, E, St, Sv] = await Promise.all([m('world.ts'), m('shapes.ts'), m('events.ts'), m('store.ts'), m('solver.ts')]);
  watchStages(Sv.ContactSolver?.prototype);
  watchSleep(W.World.prototype);
  // The scene data uses half extents so the same gate can compare earlier trees via --root.
  const shapes: SceneShapes = typeof S.boxShape === 'function' ? {
    box: (hx, hy, hz) => S.boxShape(2 * hx, 2 * hy, 2 * hz),
    cylinder: (halfHeight, radius) => S.cylinderShape(radius, 2 * halfHeight),
    sphere: S.sphereShape,
  } : S as SceneShapes;
  return {
    World: W.World, S: shapes, EVENT_CONTACT_BEGIN: E.EVENT_CONTACT_BEGIN, BODY_DYNAMIC: St.BODY_DYNAMIC, BF_AWAKE: St.BF_AWAKE,
    MS: St.MS, M_COUNT: St.M_COUNT, M_POINTS: St.M_POINTS, PS: St.PS, P_SEP: St.P_SEP, KF_SENSOR: St.KF_SENSOR,
    KF_TOUCHING: St.KF_TOUCHING, KF_DISABLED: St.KF_DISABLED,
  };
}

// ---- scene helpers (same as the tests and tools/bench-physics.ts) ----------------

/** mulberry32, as test/physics/helpers.ts. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const yaw = (a: number): number[] => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
function tilt(r: () => number, max: number): number[] {
  const a = (r() - 0.5) * 2 * max, th = r() * Math.PI * 2, s = Math.sin(a / 2);
  return [Math.cos(th) * s, 0, Math.sin(th) * s, Math.cos(a / 2)];
}
const DISC_R = 0.0195, DISC_H = 0.00165, DISC_MASS = 0.0115;

function discTable(E: Engine, w: any, cx: number): void {
  const S = E.S;
  w._createBody({ type: 'static', shape: S.box(0.5, 0.02, 0.5), position: [cx, -0.02, 0], friction: 0.5 });
  const rail = S.box(0.5, 0.02, 0.02);
  w._createBody({ type: 'static', shape: rail, position: [cx, 0.02, 0.5] });
  w._createBody({ type: 'static', shape: rail, position: [cx, 0.02, -0.5] });
  w._createBody({ type: 'static', shape: rail, position: [cx + 0.5, 0.02, 0], quaternion: yaw(Math.PI / 2) });
  w._createBody({ type: 'static', shape: rail, position: [cx - 0.5, 0.02, 0], quaternion: yaw(Math.PI / 2) });
}

/** 200 discs in ten columns, 22 mm apart vertically, tilted up to 0.3 rad (piles.test.ts pourDiscs). */
function columnDiscs(E: Engine, w: any, cx: number, seed: number, restitution: number): number[] {
  const r = rng(seed), disc = E.S.cylinder(DISC_H, DISC_R), out: number[] = [];
  for (let i = 0; i < 200; i++) {
    const col = i % 10, row = Math.floor(i / 10);
    out.push(w._createBody({
      shape: disc, mass: DISC_MASS, friction: 0.5, restitution,
      position: [cx + ((col % 5) - 2) * 0.05 + (r() - 0.5) * 0.004, 0.03 + row * 0.022, (Math.floor(col / 5) - 0.5) * 0.05 + (r() - 0.5) * 0.004],
      quaternion: tilt(r, 0.3),
    }));
  }
  return out;
}

// ---- measurements ---------------------------------------------------------------

/**
 * Overlap after settling, by two rulers. The independent one
 * (overlap-ruler.ts: exact for box pairs, numerical for curved pairs, from the
 * final poses alone) is the measure; the engine's own manifolds (the
 * separations of its last narrow phase) are a second column, so that
 * disagreements stay visible. The cold-cache narrow phase the pile tests used
 * reported false deep overlaps (6.6 mm, 29.8 mm) and is no longer used.
 */
function overlaps(E: Engine, w: any): { deepest: number; over01: number; over05: number; over1: number; pairs: number; ownDeepest: number; ownOver01: number } {
  const { solids, dynamic } = worldSolids(w, E.BODY_DYNAMIC);
  const r = measureOverlaps(solids, dynamic);
  const K = w.contacts, M = K.mdata;
  let ownDeepest = 0, ownOver01 = 0;
  for (let k = 0; k < K.high; k++) {
    if (!K.live[k] || (K.flags[k] & E.KF_SENSOR)) continue;
    let own = 0;
    for (let m = K.manifold[k]; m >= 0; m = K.mnext[m]) {
      const mo = m * E.MS;
      for (let j = 0; j < M[mo + E.M_COUNT]; j++) { const sep = M[mo + E.M_POINTS + j * E.PS + E.P_SEP]; if (-sep > own) own = -sep; }
    }
    if (own > ownDeepest) ownDeepest = own;
    if (own > 1e-4) ownOver01++;
  }
  return { deepest: r.maxDepth, over01: r.over['0.1mm'], over05: r.over['0.5mm'], over1: r.over['1mm'], pairs: r.pairsExamined, ownDeepest, ownOver01 };
}

/**
 * Velocity-pass stages (World.solve runs of passes between beginStage calls)
 * with constraints, and those ending with the pass residual above the
 * tolerance (cap or budget reached). Reads the solver's public fields; only
 * for builds that have beginStage.
 */
const STAGES = { on: false, active: false, stages: 0, above: 0, cur: null as null | { n: number; res: number; tol: number; visited: number } };
function watchStages(P: any): void {
  if (!P || typeof P.beginStage !== 'function') return;
  STAGES.on = true;
  const close = (): void => {
    const c = STAGES.cur;
    STAGES.cur = null;
    if (!c || c.n === 0 || !STAGES.active) return;
    STAGES.stages++;
    if (c.res > c.tol && c.visited > 0) STAGES.above++;
  };
  const ob = P.beginStage, os = P.store, ov = P.solve;
  P.beginStage = function (this: any) { close(); ob.call(this); };
  P.store = function (this: any, K: any) { close(); os.call(this, K); };
  P.solve = function (this: any, ...args: any[]) {
    ov.apply(this, args);
    STAGES.cur = { n: this.count, res: this.res[0], tol: this.prm[5], visited: this.visited };
  };
}

/**
 * The velocities bodies have when the engine decides who falls asleep: the
 * end of the step's last substep, before sleeping zeroes them (World's
 * updateSleep, wrapped as watchStages wraps the solver). The tracker that is
 * stepping a world receives them.
 */
const SLEEP = { tracker: null as null | { beforeSleep(w: any): void } };
function watchSleep(P: any): void {
  if (!P || typeof P.updateSleep !== 'function') return;
  const ou = P.updateSleep;
  P.updateSleep = function (this: any, ...args: any[]) { SLEEP.tracker?.beforeSleep(this); return ou.apply(this, args); };
}

/** Handle of the body in slot b (engine trees from before handles had generations use the slot itself). */
function handleOf(w: any, b: number): number {
  return w.bodies.handle ? w.bodies.handle[b] : b;
}

function awakeOf(E: Engine, w: any, ids: number[] | null): number {
  const B = w.bodies;
  let n = 0;
  if (ids) { for (const b of ids) if (H(w).isAwake(b)) n++; return n; }
  for (let b = 0; b < B.high; b++) if (B.live[b] && B.type[b] === E.BODY_DYNAMIC && H(w).isAwake(handleOf(w, b))) n++;
  return n;
}

function lostOf(E: Engine, w: any, minY: number): number {
  const B = w.bodies, p = [0, 0, 0];
  let n = 0;
  for (let b = 0; b < B.high; b++) if (B.live[b] && B.type[b] === E.BODY_DYNAMIC) { H(w).getPosition(handleOf(w, b), p); if (!(p[1] > minY)) n++; }
  return n;
}

/** Steps of pose history kept per body for the motion measures (1 s at 60 Hz). */
const RING = 60;

/**
 * How far a body went between two poses (slot b; ring rows of 7: position,
 * rotation): the distance its centre moved plus the angle it turned times its
 * extent, the measure the engine's own bounded-movement sleep test uses.
 */
function travel(R: Float64Array, i: number, j: number, ext: number): number {
  const dx = R[i] - R[j], dy = R[i + 1] - R[j + 1], dz = R[i + 2] - R[j + 2];
  let dot = R[i + 3] * R[j + 3] + R[i + 4] * R[j + 4] + R[i + 5] * R[j + 5] + R[i + 6] * R[j + 6];
  if (dot < 0) dot = -dot;
  const s2 = 1 - dot * dot;
  return Math.sqrt(dx * dx + dy * dy + dz * dz) + (s2 > 0 ? 2 * Math.sqrt(s2) : 0) * ext;
}

/**
 * Movement a body may show over `seconds` and still count as at rest: the
 * engine's bounded-movement allowance (min(0.1 × thickness, 0.5 mm) plus
 * creep at a fifth of the sleep threshold). A body that went further is
 * going somewhere (rolling, sliding, spinning), not jittering in place.
 */
function allowance(B: any, b: number, seconds: number): number {
  const tol = 0.1 * B.thickness[b];
  return (tol < 5e-4 ? tol : 5e-4) + 0.2 * B.sleepThreshold[b] * seconds;
}

/** Touching contact of b with the smallest separation: [touching (0/1), smallest separation (m; Infinity: no contact points)]. */
function support(E: Engine, w: any, b: number, out: number[]): number[] {
  const B = w.bodies, K = w.contacts, M = K.mdata;
  let touching = 0, gap = Infinity;
  for (let e = B.contactHead[b]; e >= 0; e = K.edgeNext[e]) {
    const k = e >> 1;
    if (!K.live[k] || (K.flags[k] & (E.KF_SENSOR | E.KF_DISABLED))) continue;
    if (K.flags[k] & E.KF_TOUCHING) touching = 1;
    for (let m = K.manifold[k]; m >= 0; m = K.mnext[m]) {
      const mo = m * E.MS;
      for (let j = 0; j < M[mo + E.M_COUNT]; j++) { const s = M[mo + E.M_POINTS + j * E.PS + E.P_SEP]; if (s < gap) gap = s; }
    }
  }
  out[0] = touching; out[1] = gap;
  return out;
}

/**
 * Steps a world, tracking impacts (begin events faster than 5 cm/s, as the
 * pile tests), the step from which every dynamic body stays asleep, the
 * work counters over the active steps (from the first contact while any
 * dynamic body is awake, as tools/bench-physics.ts), the last second of
 * every body's poses, and every fall asleep (how fast the body still went
 * and whether anything held it up).
 */
class Tracker {
  lastImpact = -1; asleepFrom = -1; firstContact = -1; active = 0; step = 0;
  readonly work = [0, 0, 0, 0];
  /** Constraint visits of each active step. */
  readonly stepVisits: number[] = [];
  /**
   * Falls asleep (an awake dynamic body asleep after the next step): count;
   * with no touching contact (asleep in mid-air); largest smallest-separation
   * to anything it had a contact with (m; Infinity: no contact at all);
   * with its last velocity (when the engine put it to sleep, see watchSleep) above its sleep
   * threshold, linear or ω·extent; the largest such speed (m/s); travelled
   * beyond the at-rest allowance over the 0.5 s before (asleep mid-slide);
   * the largest such travel per second (m/s).
   */
  readonly sleeps = { events: 0, unsupported: 0, worstGap: 0, fast: 0, worstLastSpeed: 0, moving: 0, worstNetSpeed: 0 };
  private readonly before: Float64Array | null;
  private readonly E: Engine;
  private readonly w: any;
  private readonly cap: number;
  /** RING × capacity rows of 7 (position, rotation) per slot. */
  private readonly ring: Float64Array;
  /** Steps recorded into the ring. */
  private filled = 0;
  private readonly wasAwake: Uint8Array;
  private readonly lastVel: Float64Array;
  private readonly sup = [0, 0];
  constructor(E: Engine, w: any) {
    this.E = E; this.w = w; this.before = w.counters ? new Float64Array(w.counters.length) : null;
    this.cap = w.bodies.capacity ?? w.bodies.live.length;
    this.ring = new Float64Array(RING * this.cap * 7);
    this.wasAwake = new Uint8Array(this.cap);
    this.lastVel = new Float64Array(6 * this.cap);
  }
  run(n: number, tick?: (i: number) => void, each?: () => boolean | void): void {
    const w = this.w, E = this.E;
    for (let i = 0; i < n; i++) {
      tick?.(this.step);
      if (this.before) this.before.set(w.counters);
      STAGES.active = this.firstContact >= 0 || w.contacts.mmeta[1] > 0;
      SLEEP.tracker = this;
      w.step(1 / 60);
      SLEEP.tracker = null;
      const ev = w.events;
      for (let e = 0; e < ev.count; e++) if (ev.type[e] === E.EVENT_CONTACT_BEGIN && ev.speed[e] > 0.05) this.lastImpact = this.step;
      const awake = awakeOf(E, w, null);
      if (this.firstContact < 0 && w.contacts.mmeta[1] > 0) this.firstContact = this.step;
      if (this.firstContact >= 0 && awake > 0) {
        this.active++;
        if (this.before) { for (let k = 0; k < 4; k++) this.work[k] += w.counters[k] - this.before[k]; this.stepVisits.push(w.counters[2] - this.before[2]); }
      }
      if (awake === 0) { if (this.asleepFrom < 0) this.asleepFrom = this.step; } else this.asleepFrom = -1;
      this.record();
      this.step++;
      if (each && each() === true) break;
    }
  }
  /** True once the engine's sleep pass has reported velocities (see watchSleep). */
  private sleepHook = false;
  /** Velocities of the awake dynamic bodies just before the engine decides who falls asleep. */
  beforeSleep(w: any): void {
    if (w !== this.w) return;
    this.sleepHook = true;
    const B = w.bodies, V = B.vel, LV = this.lastVel;
    for (let b = 0; b < B.high; b++) if (B.live[b] && B.type[b] === this.E.BODY_DYNAMIC && (B.flags[b] & this.E.BF_AWAKE)) for (let k = 0; k < 6; k++) LV[6 * b + k] = V[6 * b + k];
  }
  /** Ring offset of slot b's pose `lag` steps before the last recorded one. */
  private at(lag: number, b: number): number { return (((this.filled - 1 - lag) % RING) * this.cap + b) * 7; }
  /** Poses into the ring, then falls asleep since the step before. */
  private record(): void {
    const w = this.w, E = this.E, B = w.bodies, R = this.ring, high = B.high;
    const base = ((this.filled % RING) * this.cap) * 7;
    for (let b = 0; b < high; b++) {
      const o = base + 7 * b;
      R[o] = B.pos[3 * b]; R[o + 1] = B.pos[3 * b + 1]; R[o + 2] = B.pos[3 * b + 2];
      R[o + 3] = B.rot[4 * b]; R[o + 4] = B.rot[4 * b + 1]; R[o + 5] = B.rot[4 * b + 2]; R[o + 6] = B.rot[4 * b + 3];
    }
    this.filled++;
    const S = this.sleeps, V = B.vel, LV = this.lastVel;
    for (let b = 0; b < high; b++) {
      if (!B.live[b] || B.type[b] !== E.BODY_DYNAMIC) { this.wasAwake[b] = 0; continue; }
      const aw = (B.flags[b] & E.BF_AWAKE) !== 0;
      if (this.wasAwake[b] && !aw) {
        S.events++;
        const o = 6 * b, ext = B.extent[b], thr = B.sleepThreshold[b];
        const lin = Math.hypot(LV[o], LV[o + 1], LV[o + 2]), ang = Math.hypot(LV[o + 3], LV[o + 4], LV[o + 5]) * ext;
        const last = lin > ang ? lin : ang;
        if (last > thr) S.fast++;
        if (last > S.worstLastSpeed) S.worstLastSpeed = last;
        const lag = Math.min(30, this.filled - 1);
        if (lag > 0) {
          const d = travel(R, this.at(0, b), this.at(lag, b), ext);
          if (d > allowance(B, b, lag / 60)) S.moving++;
          if (d * 60 / lag > S.worstNetSpeed) S.worstNetSpeed = d * 60 / lag;
        }
        const [touching, gap] = support(E, w, b, this.sup);
        if (!touching) S.unsupported++;
        if (gap > S.worstGap) S.worstGap = gap;
        if (process.env.GATE_DEBUG && (!touching || last > thr || (lag > 0 && travel(R, this.at(0, b), this.at(lag, b), ext) > allowance(B, b, lag / 60)))) {
          process.stderr.write(`fell asleep at step ${this.step}: slot ${b} at y ${(B.pos[3 * b + 1] * 1e3).toFixed(2)} mm, last speed ${(lin * 1e3).toFixed(1)} mm/s, ω·extent ${(ang * 1e3).toFixed(1)} mm/s, touching ${touching}, gap ${(gap * 1e3).toFixed(3)} mm\n`);
        }
      }
      this.wasAwake[b] = aw ? 1 : 0;
      // Trees without updateSleep: the end of the step before (misses the step a body falls asleep in).
      if (aw && !this.sleepHook) for (let k = 0; k < 6; k++) LV[6 * b + k] = V[6 * b + k];
    }
  }
  /**
   * What is still awake at the end, and why. Islands are the engine's
   * (touching contacts between awake dynamic bodies; these scenes have no
   * joints): the heap sleeps when no awake island is larger than a few
   * bodies, whatever single bodies still do. Each awake body is one of:
   * travelling (went beyond the at-rest allowance over the last second:
   * rolling, sliding or spinning away), wobbling (not travelling, but its
   * pose left the bound min(0.1 × thickness, 0.5 mm) within the last 0.5 s:
   * rocking or creeping in place), or still (within that bound: awake only
   * because its island or its sleep timer is). Jammed: a touching contact
   * deeper than the engine's overlap sleep block limit (a twentieth of the
   * thinner body, at most 0.1 mm).
   */
  restState(): { travelling: number; wobbling: number; still: number; jammed: number; islands: number; largestIsland: number } {
    const w = this.w, E = this.E, B = w.bodies, K = w.contacts, high = B.high, M = K.mdata;
    const lag = Math.min(RING - 1, this.filled - 1), half = Math.min(30, lag);
    const uf = new Int32Array(high), size = new Int32Array(high), jam = new Uint8Array(high);
    const awake = (b: number): boolean => B.live[b] && B.type[b] === E.BODY_DYNAMIC && (B.flags[b] & E.BF_AWAKE) !== 0;
    const find = (x: number): number => { while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; } return x; };
    for (let b = 0; b < high; b++) uf[b] = b;
    const slop = w.config?.contactSlop ?? 1e-5;
    for (let k = 0; k < K.meta[0]; k++) {
      if (!K.live[k] || !(K.flags[k] & E.KF_TOUCHING) || (K.flags[k] & (E.KF_SENSOR | E.KF_DISABLED))) continue;
      const a = K.bodyA[k], b = K.bodyB[k];
      let lim = 0.05 * Math.min(B.thickness[a], B.thickness[b]);
      if (lim > 1e-4) lim = 1e-4;
      if (lim < 4 * slop) lim = 4 * slop;
      for (let m = K.manifold[k]; m >= 0; m = K.mnext[m]) {
        const mo = m * E.MS;
        for (let j = 0; j < M[mo + E.M_COUNT]; j++) if (M[mo + E.M_POINTS + j * E.PS + E.P_SEP] < -lim) { jam[a] = 1; jam[b] = 1; }
      }
      if (!awake(a) || !awake(b)) continue;
      const ra = find(a), rb = find(b);
      if (ra !== rb) uf[ra < rb ? rb : ra] = ra < rb ? ra : rb;
    }
    let travelling = 0, wobbling = 0, still = 0, jammed = 0, islands = 0, largestIsland = 0;
    for (let b = 0; b < high; b++) if (awake(b)) size[find(b)]++;
    for (let b = 0; b < high; b++) {
      if (!awake(b)) continue;
      if (find(b) === b) { islands++; if (size[b] > largestIsland) largestIsland = size[b]; }
      if (jam[b]) jammed++;
      const ext = B.extent[b], net = lag > 0 ? travel(this.ring, this.at(0, b), this.at(lag, b), ext) : 0;
      let peak = 0;
      for (let t = 0; t < half; t++) { const d = travel(this.ring, this.at(t, b), this.at(half, b), ext); if (d > peak) peak = d; }
      const kind = lag > 0 && net > allowance(B, b, lag / 60) ? 'travelling' : peak > allowance(B, b, 0) ? 'wobbling' : 'still';
      if (kind === 'travelling') travelling++; else if (kind === 'wobbling') wobbling++; else still++;
      if (process.env.GATE_DEBUG) process.stderr.write(`awake slot ${b}: island ${find(b)} (${size[find(b)]} bodies), ${kind}${jam[b] ? ', jammed' : ''}: travel ${(net * 1e3).toFixed(2)} mm over ${lag} steps, peak excursion ${(peak * 1e3).toFixed(2)} mm over ${half}\n`);
    }
    return { travelling, wobbling, still, jammed, islands, largestIsland };
  }
  /** Seconds from the last impact to everything asleep (and staying so); Infinity: not asleep at the end. */
  sleepDelay(): number { return this.asleepFrom < 0 ? Infinity : Math.max(0, this.asleepFrom - Math.max(this.lastImpact, 0)) / 60; }
  workPerStep(): Record<string, number | null> {
    if (!this.before) return { narrowPhase: null, constraints: null, visits: null, passes: null, visitsMedianStep: null, visitsP90Step: null, visitsPerManifold: null, stagesAboveTol: null };
    const n = this.active > 0 ? this.active : 1;
    const sv = [...this.stepVisits].sort((a, b) => a - b), at = (p: number): number => (sv.length ? sv[Math.min(sv.length - 1, Math.floor(p * sv.length))] : 0);
    return {
      narrowPhase: this.work[0] / n, constraints: this.work[1] / n, visits: this.work[2] / n, passes: this.work[3] / n, visitsMedianStep: at(0.5), visitsP90Step: at(0.9),
      // Constraints are prepared once per collision substep (twice per step): visits per manifold per step.
      visitsPerManifold: this.work[1] > 0 ? (2 * this.work[2]) / this.work[1] : 0,
      stagesAboveTol: STAGES.on ? (STAGES.stages > 0 ? STAGES.above / STAGES.stages : 0) : null,
    };
  }
}

type Record_ = Record<string, number | boolean | null>;

function pileRecord(E: Engine, w: any, t: Tracker, lostY: number): Record_ {
  const o = overlaps(E, w);
  const rs = t.restState(), s = t.sleeps;
  return {
    deepestMm: o.deepest * 1e3, pairsOver01: o.over01, pairsOver05: o.over05, pairsOver1: o.over1,
    ownDeepestMm: o.ownDeepest * 1e3, ownPairsOver01: o.ownOver01,
    awakeAtEnd: awakeOf(E, w, null), sleepDelayS: t.sleepDelay(), lost: lostOf(E, w, lostY), activeSteps: t.active,
    awakeTravelling: rs.travelling, awakeWobbling: rs.wobbling, awakeStill: rs.still, awakeJammed: rs.jammed, awakeIslands: rs.islands, largestAwakeIsland: rs.largestIsland,
    sleepEvents: s.events, sleptUnsupported: s.unsupported, sleptGapMm: s.worstGap * 1e3, sleptFast: s.fast, sleptLastSpeedMm: s.worstLastSpeed * 1e3,
    sleptMoving: s.moving, sleptNetSpeedMm: s.worstNetSpeed * 1e3,
    ...t.workPerStep(),
  };
}

// ---- scenes -----------------------------------------------------------------------

interface SceneDef { name: string; seedText: string; run: (E: Engine, seed: number, opts: object) => Record_ }

export const SCENES: SceneDef[] = [
  {
    name: 'pour', seedText: 'rng(3 + seed) draws, per disc in creation order: orientation (4 draws, normalised), x, height, z (as tools/bench-physics.ts; seed 0 is the bench scene)',
    run: (E, seed, opts) => {
      const w = new E.World({ ...opts });
      discTable(E, w, 0);
      const disc = E.S.cylinder(DISC_H, DISC_R), r = rng(3 + seed);
      let made = 0;
      const tick = (i: number): void => {
        if (made >= 200 || i % 6 !== 0) return;
        for (let k = 0; k < 10 && made < 200; k++, made++) {
          const q = [r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5];
          const l = Math.hypot(...q);
          w._createBody({ shape: disc, mass: DISC_MASS, friction: 0.5, restitution: 0.2, position: [(r() - 0.5) * 0.12, 0.15 + r() * 0.1, (r() - 0.5) * 0.12], quaternion: q.map(x => x / l), velocity: [0, -1, 0] });
        }
      };
      const t = new Tracker(E, w);
      t.run(1200, tick);
      return pileRecord(E, w, t, -0.1);
    },
  },
  {
    name: 'bin', seedText: 'seed 0: the original offset-layer stress fixture (no randomness). seed k > 0: rng(k) draws, per box in creation order: yaw uniform in [0, 2π), x offset and z offset uniform in ±5 cm (added to the stress grid position)',
    run: (E, seed, opts) => {
      const w = new E.World({ maxBodies: 1100, ...opts });
      const S = E.S;
      w._createBody({ type: 'static', shape: S.box(10, 0.5, 10), position: [0, -0.5, 0] });
      const wall = S.box(0.25, 2, 4);
      w._createBody({ type: 'static', shape: wall, position: [-4, 2, 0] });
      w._createBody({ type: 'static', shape: wall, position: [4, 2, 0] });
      w._createBody({ type: 'static', shape: wall, position: [0, 2, -4], quaternion: yaw(Math.PI / 2) });
      w._createBody({ type: 'static', shape: wall, position: [0, 2, 4], quaternion: yaw(Math.PI / 2) });
      const box = S.box(0.25, 0.25, 0.25), r = rng(seed);
      let i = 0;
      for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) for (let z = 0; z < 10; z++) {
        let a = Math.sin(i++ * 0.7), dx = 0, dz = 0;
        if (seed > 0) { a = r() * 2 * Math.PI; dx = (r() - 0.5) * 0.1; dz = (r() - 0.5) * 0.1; }
        w._createBody({ shape: box, position: [x * 0.75 - 3.4 + (y % 2) * 0.1 + dx, 1 + y * 0.8, z * 0.75 - 3.4 + dz], quaternion: yaw(a) });
      }
      const t = new Tracker(E, w);
      t.run(1200);
      return pileRecord(E, w, t, -0.5);
    },
  },
  {
    name: 'columns', seedText: 'rng(200 + seed) draws, per disc in creation order: x jitter, z jitter (±2 mm), tilt angle (±0.3 rad), tilt direction (as piles.test.ts pourDiscs; seed 0 is the bench scene and the 200-disc pile test)',
    run: (E, seed, opts) => {
      const w = new E.World({ ...opts });
      discTable(E, w, 0);
      columnDiscs(E, w, 0, 200 + seed, 0.2);
      const t = new Tracker(E, w);
      t.run(900);
      return pileRecord(E, w, t, -0.1);
    },
  },
  {
    name: 'pen', seedText: 'rng(1001 + seed) draws, per box in creation order: x jitter, z jitter (±5 cm), yaw in [0, π) (as the pen test; seed 0 is the bench scene and the pen test)',
    run: (E, seed, opts) => {
      const w = new E.World({ maxBodies: 1100, ...opts });
      const S = E.S;
      w._createBody({ type: 'static', shape: S.box(10, 0.5, 10), position: [0, -0.5, 0] });
      w._createBody({ type: 'static', shape: S.box(0.25, 2, 5.25), position: [5.25, 2, 0] });
      w._createBody({ type: 'static', shape: S.box(0.25, 2, 5.25), position: [-5.25, 2, 0] });
      w._createBody({ type: 'static', shape: S.box(5.25, 2, 0.25), position: [0, 2, 5.25] });
      w._createBody({ type: 'static', shape: S.box(5.25, 2, 0.25), position: [0, 2, -5.25] });
      const r = rng(1001 + seed), box = S.box(0.25, 0.25, 0.25);
      for (let y = 0; y < 10; y++) for (let z = 0; z < 10; z++) for (let x = 0; x < 10; x++) {
        w._createBody({ shape: box, mass: 10, friction: 0.5, position: [(x - 4.5) * 0.85 + (r() - 0.5) * 0.1, 1 + y * 0.85, (z - 4.5) * 0.85 + (r() - 0.5) * 0.1], quaternion: yaw(r() * Math.PI) });
      }
      const t = new Tracker(E, w);
      t.run(900);
      return pileRecord(E, w, t, -0.5);
    },
  },
  {
    name: 'wake', seedText: 'pile A: columns discs with rng(13 + 1000·seed), pile B: rng(17 + 1000·seed), restitution 0 (as the wake test; seed 0 is that test). The dropped disc is not random',
    run: (E, seed, opts) => {
      const w = new E.World({ ...opts });
      discTable(E, w, 0); discTable(E, w, 1.5);
      const a = columnDiscs(E, w, 0, 13 + 1000 * seed, 0), b = columnDiscs(E, w, 1.5, 17 + 1000 * seed, 0);
      const t = new Tracker(E, w);
      // As the test: settle until 4 s after the last impact (at most 1200 steps), then up to 900 steps until both piles sleep.
      t.run(1200, undefined, () => t.step - 1 - Math.max(t.lastImpact, 0) > 240);
      if (awakeOf(E, w, a) + awakeOf(E, w, b) > 0) t.run(900, undefined, () => awakeOf(E, w, a) + awakeOf(E, w, b) === 0);
      const asleepBefore = awakeOf(E, w, a) + awakeOf(E, w, b) === 0;
      const overlapBefore = overlaps(E, w).deepest * 1e3;
      const drop = w._createBody({ shape: E.S.cylinder(DISC_H, DISC_R), mass: DISC_MASS, friction: 0.5, position: [0, 0.12, 0], velocity: [0, -0.5, 0] });
      let wokeA = 0, wokeB = 0;
      const dropStep = t.step;
      t.run(60, undefined, () => { wokeA = Math.max(wokeA, awakeOf(E, w, a)); wokeB = Math.max(wokeB, awakeOf(E, w, b)); });
      // As the test: settle until 3 s after the last impact of this phase (at most 600 steps).
      const settleStart = t.step;
      t.run(600, undefined, () => t.step - 1 - Math.max(t.lastImpact, settleStart) > 180);
      void dropStep;
      const asleepAfter = awakeOf(E, w, a) + (H(w).isAwake(drop) ? 1 : 0) === 0;
      const rec = pileRecord(E, w, t, -0.1);
      return { ...rec, asleepBeforeDrop: asleepBefore, deepestBeforeDropMm: overlapBefore, wokeStruck: wokeA, wokeOther: wokeB, asleepAfterDrop: asleepAfter };
    },
  },
  {
    name: 'slow', seedText: 'no randomness: seed k sets the speed v = 1 + 0.5·k cm/s (rim speed for the spinner) and the slope excess 0.008 + 0.001·k rad',
    run: (E, seed, opts) => {
      // Slow motion that must keep going (and so stay awake): a sphere of
      // 10 cm and one of 2 cm rolling at v, a cylinder (5 cm radius) rolling
      // on its side at v, a sphere spinning in place with rim speed v, and a
      // box on a slope just steeper than its friction angle. A sleep
      // criterion that waits for motion to show over a window must not stop
      // these. v below a fifth of the sleep threshold (1 cm/s) is creep the
      // engine lets sleep by design; the criterion counts from 1.5 cm/s.
      const w = new E.World({ ...opts });
      const S = E.S, v = 0.01 + 0.005 * seed, mu = 0.5, theta = Math.atan(mu) + 0.008 + 0.001 * seed;
      w._createBody({ type: 'static', shape: S.box(20, 0.5, 20), position: [0, -0.5, 0], friction: mu });
      const q = [0, 0, Math.sin(theta / 2), Math.cos(theta / 2)];
      w._createBody({ type: 'static', shape: S.box(3, 0.1, 1), quaternion: q, position: [0, 3, 10], friction: mu });
      const side = [Math.sin(Math.PI / 4), 0, 0, Math.cos(Math.PI / 4)];
      const a = 9.81 * (Math.sin(theta) - mu * Math.cos(theta));
      const bodies = [
        { kind: 'sphere 10 cm', id: w._createBody({ shape: S.sphere(0.1), position: [-8, 0.1, 0], velocity: [v, 0, 0], angularVelocity: [0, 0, -v / 0.1], friction: mu }), want: (_t: number) => v, spin: 0 },
        { kind: 'sphere 2 cm', id: w._createBody({ shape: S.sphere(0.02), position: [-6, 0.02, 0], velocity: [v, 0, 0], angularVelocity: [0, 0, -v / 0.02], friction: mu }), want: (_t: number) => v, spin: 0 },
        { kind: 'cylinder on its side', id: w._createBody({ shape: S.cylinder(0.1, 0.05), position: [-4, 0.05, 0], quaternion: side, velocity: [v, 0, 0], angularVelocity: [0, 0, -v / 0.05], friction: mu }), want: (_t: number) => v, spin: 0 },
        { kind: 'spinning sphere', id: w._createBody({ shape: S.sphere(0.05), position: [-2, 0.05, 0], angularVelocity: [0, v / 0.05, 0], friction: mu }), want: (_t: number) => v, spin: 0.05 },
        { kind: 'box on slope', id: w._createBody({ shape: S.box(0.1, 0.1, 0.1), quaternion: q, position: [-Math.sin(theta) * 0.2 + 1.5 * Math.cos(theta), 3 + Math.cos(theta) * 0.2 + 1.5 * Math.sin(theta), 10], friction: mu }), want: (t: number) => a * t, spin: 0 },
      ];
      const t = new Tracker(E, w);
      const steps = 300;
      t.run(steps);
      const rec = pileRecord(E, w, t, -0.5);
      // Retained: speed at the end (rim speed for the spinner) over the expected one, worst body.
      let worst = Infinity, asleep = 0;
      const u = [0, 0, 0];
      for (const b of bodies) {
        if (b.spin) { H(w).getAngularVelocity(b.id, u); } else H(w).getLinearVelocity(b.id, u);
        const s = Math.hypot(u[0], u[1], u[2]) * (b.spin || 1), want = b.want(steps / 60);
        if (s / want < worst) worst = s / want;
        if (!H(w).isAwake(b.id)) asleep++;
        if (process.env.GATE_DEBUG) process.stderr.write(`slow v ${(v * 100).toFixed(1)} cm/s: ${b.kind} at ${(s * 100).toFixed(2)} cm/s of ${(want * 100).toFixed(2)} expected, ${H(w).isAwake(b.id) ? 'awake' : 'asleep'}\n`);
      }
      return { ...rec, speedCmS: v * 100, slowWorstRetained: worst, slowAsleep: asleep, slowKeepsGoing: v < 0.0149 || (worst > 0.8 && asleep === 0) };
    },
  },
  ...[40, 60].map((n): SceneDef => ({
    name: `stack${n}`, seedText: `seed 0: ${n} discs each turned by 0.7 rad more than the one below (as the 40-disc stack test). seed k > 0: rng(4000 + k) draws, per disc bottom to top: yaw uniform in [0, 2π), x offset, z offset uniform in ±0.2 mm`,
    run: (E, seed, opts) => {
      const w = new E.World({ maxBodies: 128, ...opts });
      w._createBody({ type: 'static', shape: E.S.box(1, 0.02, 1), position: [0, -0.02, 0], friction: 0.5 });
      const disc = E.S.cylinder(DISC_H, DISC_R), r = rng(4000 + seed), ids: number[] = [], start: number[][] = [];
      for (let i = 0; i < n; i++) {
        let a = i * 0.7, dx = 0, dz = 0;
        if (seed > 0) { a = r() * 2 * Math.PI; dx = (r() - 0.5) * 4e-4; dz = (r() - 0.5) * 4e-4; }
        const p = [dx, DISC_H + i * 2 * DISC_H, dz];
        ids.push(w._createBody({ shape: disc, mass: DISC_MASS, friction: 0.5, position: p, quaternion: yaw(a) }));
        start.push(p);
      }
      const t = new Tracker(E, w), p = [0, 0, 0];
      let drift = 0, slept = -1;
      t.run(600, undefined, () => {
        for (let i = 0; i < n; i++) { H(w).getPosition(ids[i], p); drift = Math.max(drift, Math.hypot(p[0] - start[i][0], p[2] - start[i][2])); }
        if (slept < 0 && awakeOf(E, w, ids) === 0) slept = t.step - 1;
      });
      H(w).getPosition(ids[n - 1], p);
      const sag = start[n - 1][1] - p[1];
      const rec = pileRecord(E, w, t, -0.1);
      // Criteria of the 40-disc test: sag < 1 mm, drift < 2 mm, asleep within 120 steps.
      return { ...rec, driftMm: drift * 1e3, sagMm: sag * 1e3, sleptStep: slept < 0 ? Infinity : slept, stands: sag < 1e-3 && drift < 2e-3 };
    },
  })),
  {
    name: 'boxes10', seedText: 'seed 0: ten 1 m boxes stacked exactly, no rotation (as the 10-box stack test, sleeping off). seed k > 0: rng(6000 + k) draws, per box bottom to top: yaw uniform in [0, 2π), x offset, z offset uniform in ±2 mm',
    run: (E, seed, opts) => {
      const w = new E.World({ enableSleep: false, ...opts });
      w._createBody({ type: 'static', shape: E.S.box(20, 0.5, 20), position: [0, -0.5, 0] });
      const r = rng(6000 + seed), ids: number[] = [], start: number[][] = [];
      for (let i = 0; i < 10; i++) {
        let a = 0, dx = 0, dz = 0;
        if (seed > 0) { a = r() * 2 * Math.PI; dx = (r() - 0.5) * 4e-3; dz = (r() - 0.5) * 4e-3; }
        const p = [dx, 0.5 + i, dz];
        ids.push(w._createBody({ shape: E.S.box(0.5, 0.5, 0.5), position: p, quaternion: yaw(a) }));
        start.push(p);
      }
      const t = new Tracker(E, w);
      t.run(600);
      let drift = 0, height = 0, up = 1;
      const p = [0, 0, 0], q = [0, 0, 0, 1];
      for (let i = 0; i < 10; i++) {
        H(w).getPosition(ids[i], p); H(w).getRotation(ids[i], q);
        drift = Math.max(drift, Math.hypot(p[0] - start[i][0], p[2] - start[i][2]));
        height = Math.max(height, Math.abs(p[1] - start[i][1]));
        up = Math.min(up, 1 - 2 * (q[0] * q[0] + q[2] * q[2]));
      }
      const rec = pileRecord(E, w, t, -0.5);
      // Criteria of the 10-box test: drift < 5 mm, height within 5 mm, upright (up·y > 0.9999).
      return { ...rec, driftMm: drift * 1e3, sagMm: height * 1e3, upY: up, stands: drift < 5e-3 && height < 5e-3 && up > 0.9999 };
    },
  },
];

// ---- summary ------------------------------------------------------------------------

interface Result { scene: string; seed: number; record: Record_; seconds: number }

function quantile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  if (lo === hi || !Number.isFinite(sorted[hi]) || !Number.isFinite(sorted[lo])) return sorted[Math.round(i)];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/** Measures shown per scene: [key, label, larger is worse]. */
const MEASURES: [string, string][] = [
  ['deepestMm', 'deepest overlap, ruler (mm)'], ['pairsOver01', 'pairs > 0.1 mm'], ['pairsOver05', 'pairs > 0.5 mm'], ['pairsOver1', 'pairs > 1 mm'],
  ['ownDeepestMm', 'deepest, engine manifolds (mm)'], ['ownPairsOver01', 'pairs > 0.1 mm, engine manifolds'],
  ['stagesAboveTol', 'stages ending above tolerance'], ['visitsPerManifold', 'visits per manifold per step'],
  ['awakeAtEnd', 'awake at end'],
  ['largestAwakeIsland', 'largest awake island at end'], ['awakeIslands', 'awake islands at end'],
  ['awakeTravelling', 'awake at end: travelling (rolling away)'], ['awakeWobbling', 'awake at end: wobbling in place'],
  ['awakeStill', 'awake at end: still'], ['awakeJammed', 'awake at end: jammed (deep contact)'],
  ['sleepDelayS', 'last impact → asleep (s)'], ['lost', 'bodies lost'],
  ['sleepEvents', 'falls asleep'], ['sleptUnsupported', 'falls asleep with no touching contact'], ['sleptGapMm', 'fall asleep: largest gap to support (mm)'],
  ['sleptFast', 'falls asleep at last speed > threshold'], ['sleptLastSpeedMm', 'fall asleep: largest last speed (mm/s)'],
  ['sleptMoving', 'falls asleep after travelling > allowance'], ['sleptNetSpeedMm', 'fall asleep: largest travel / s before (mm/s)'],
  ['driftMm', 'stack drift (mm)'], ['sagMm', 'stack sag / height error (mm)'], ['sleptStep', 'stack asleep at step'],
  ['slowWorstRetained', 'slow motion: worst speed kept / expected'], ['slowAsleep', 'slow motion: bodies asleep at end'],
  ['deepestBeforeDropMm', 'overlap before drop, ruler (mm)'], ['wokeStruck', 'struck pile woke (bodies)'], ['wokeOther', 'other pile woke (bodies)'],
  ['activeSteps', 'active steps'], ['narrowPhase', 'narrow-phase pairs / step'], ['constraints', 'constraints / step'], ['visits', 'constraint visits / step'], ['visitsMedianStep', 'visits, median active step'], ['visitsP90Step', 'visits, 90th pct active step'], ['passes', 'passes / step'],
];

/** Criteria: [label, predicate], shown as the fraction of seeds meeting them. */
function criteria(scene: string): [string, (r: Record_) => boolean][] {
  const c: [string, (r: Record_) => boolean][] = [['overlap ≤ 0.1 mm', r => (r.deepestMm as number) <= 0.1], ['overlap ≤ 0.1 mm, engine manifolds', r => (r.ownDeepestMm as number) <= 0.1], ['no body lost', r => r.lost === 0]];
  if (scene !== 'boxes10' && scene !== 'slow') {
    c.push(['asleep at end', r => r.awakeAtEnd === 0]);
    // The heap's islands, apart from single bodies still awake (a few discs
    // on their rims no longer count as the heap not sleeping).
    c.push(['heap asleep (no awake island of more than 4 bodies at end)', r => (r.largestAwakeIsland as number) <= 4]);
  }
  if (scene !== 'boxes10') {
    c.push(['no body fell asleep without a touching contact', r => r.sleptUnsupported === 0]);
    c.push(['no body fell asleep faster than its sleep threshold', r => r.sleptFast === 0]);
    c.push(['no body fell asleep moving (travel > allowance)', r => r.sleptMoving === 0]);
  }
  if (scene !== 'boxes10' && scene !== 'slow') c.push(['asleep ≤ 3 s after last impact', r => (r.sleepDelayS as number) <= 3]);
  if (scene === 'columns') c.push(['asleep ≤ 8 s after last impact (what the pile test checks)', r => (r.sleepDelayS as number) <= 8]);
  if (scene.startsWith('stack')) { c.push(['stands (sag < 1 mm, drift < 2 mm)', r => r.stands === true]); c.push(['asleep within 120 steps', r => (r.sleptStep as number) < 120]); }
  if (scene === 'boxes10') c.push(['stands (drift, height < 5 mm, upright)', r => r.stands === true]);
  if (scene === 'slow') c.push(['slow motion keeps going (from 1.5 cm/s: > 80 % of the expected speed, awake)', r => r.slowKeepsGoing === true]);
  if (scene === 'wake') {
    c.push(['both piles asleep before the drop', r => r.asleepBeforeDrop === true]);
    c.push(['struck pile woke, other did not', r => (r.wokeStruck as number) > 0 && r.wokeOther === 0]);
    c.push(['struck pile asleep again', r => r.asleepAfterDrop === true]);
    c.push(['whole wake test passes', r => r.asleepBeforeDrop === true && (r.wokeStruck as number) > 0 && r.wokeOther === 0 && r.asleepAfterDrop === true && (r.deepestMm as number) <= 0.1]);
  }
  return c;
}

function fmt(x: number): string {
  if (!Number.isFinite(x)) return x > 0 ? 'never' : '–';
  const a = Math.abs(x);
  return a >= 1000 ? x.toFixed(0) : a >= 100 ? x.toFixed(1) : a >= 1 ? x.toFixed(2) : x.toFixed(3);
}

function summarize(results: Result[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const sc of SCENES) {
    const rs = results.filter(r => r.scene === sc.name).sort((a, b) => a.seed - b.seed);
    if (rs.length === 0) continue;
    const measures: Record<string, unknown> = {};
    for (const [key, label] of MEASURES) {
      const xs = rs.map(r => r.record[key]).filter((x): x is number => typeof x === 'number');
      if (xs.length === 0) continue;
      const s = [...xs].sort((a, b) => a - b);
      measures[key] = { label, median: quantile(s, 0.5), p10: quantile(s, 0.1), p90: quantile(s, 0.9), worst: s[s.length - 1], best: s[0] };
    }
    const crit: Record<string, number> = {};
    for (const [label, f] of criteria(sc.name)) crit[label] = rs.filter(r => f(r.record)).length / rs.length;
    out[sc.name] = { seeds: rs.length, seedDefinition: sc.seedText, measures, criteria: crit, seconds: rs.reduce((a, r) => a + r.seconds, 0) };
  }
  return out;
}

function printSummary(sum: Record<string, any>, label: string): void {
  console.log(`\n=== gate: ${label}`);
  for (const [name, s] of Object.entries(sum)) {
    console.log(`\n${name} (${s.seeds} seeds, ${s.seconds.toFixed(0)} s of worker time)`);
    console.log(`  ${'measure'.padEnd(46)} ${'median'.padStart(9)} ${'p10'.padStart(9)} ${'p90'.padStart(9)} ${'worst'.padStart(9)}`);
    for (const m of Object.values(s.measures) as any[]) console.log(`  ${m.label.padEnd(46)} ${fmt(m.median).padStart(9)} ${fmt(m.p10).padStart(9)} ${fmt(m.p90).padStart(9)} ${fmt(m.worst).padStart(9)}`);
    for (const [c, f] of Object.entries(s.criteria) as [string, number][]) console.log(`  ${(c + ':').padEnd(60)} ${(100 * f).toFixed(0).padStart(3)} % of seeds`);
  }
}

// ---- statistics for --compare ----------------------------------------------------------

/** Two-sided Mann–Whitney U test (normal approximation with tie correction); returns p. Infinite values rank highest. */
function mannWhitney(a: number[], b: number[]): number {
  const all = [...a.map(x => ({ x, g: 0 })), ...b.map(x => ({ x, g: 1 }))].sort((p, q) => (p.x === q.x ? 0 : p.x < q.x ? -1 : 1));
  const n = all.length, ranks = new Array<number>(n);
  let tie = 0;
  for (let i = 0; i < n;) {
    let j = i;
    while (j + 1 < n && all[j + 1].x === all[i].x) j++;
    const r = (i + j) / 2 + 1, t = j - i + 1;
    for (let k = i; k <= j; k++) ranks[k] = r;
    tie += t * t * t - t;
    i = j + 1;
  }
  let ra = 0;
  for (let i = 0; i < n; i++) if (all[i].g === 0) ra += ranks[i];
  const n1 = a.length, n2 = b.length, u = ra - (n1 * (n1 + 1)) / 2, mu = (n1 * n2) / 2;
  const sigma = Math.sqrt((n1 * n2 / 12) * (n + 1 - tie / (n * (n - 1))));
  if (!(sigma > 0)) return 1;
  const z = (Math.abs(u - mu) - 0.5) / sigma;
  return Math.min(1, 2 * (1 - normalCdf(z)));
}
function normalCdf(z: number): number {
  // Abramowitz–Stegun 26.2.17.
  const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989422804014327 * Math.exp(-z * z / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}
/** Two-sided Fisher exact test on successes ka/na vs kb/nb; returns p. */
function fisher(ka: number, na: number, kb: number, nb: number): number {
  const K = ka + kb, N = na + nb;
  const lf = (x: number): number => { let s = 0; for (let i = 2; i <= x; i++) s += Math.log(i); return s; };
  const lp = (k: number): number => lf(K) + lf(N - K) + lf(na) + lf(nb) - lf(N) - lf(k) - lf(K - k) - lf(na - k) - lf(nb - K + k);
  const p0 = lp(ka);
  let p = 0;
  for (let k = Math.max(0, K - nb); k <= Math.min(K, na); k++) { const q = lp(k); if (q <= p0 + 1e-9) p += Math.exp(q); }
  return Math.min(1, p);
}

function compare(fa: string, fb: string): void {
  const revive = (_k: string, v: unknown): unknown => (v === 'Infinity' ? Infinity : v);
  const A = JSON.parse(readFileSync(fa, 'utf8'), revive), B = JSON.parse(readFileSync(fb, 'utf8'), revive);
  console.log(`compare: ${A.label} (A) vs ${B.label} (B); p: two-sided Mann–Whitney (measures) or Fisher (criteria); * p < 0.05, ** p < 0.01; "outside" = B's median outside A's 10–90 % range`);
  for (const sc of SCENES) {
    const ra: Result[] = A.results.filter((r: Result) => r.scene === sc.name), rb: Result[] = B.results.filter((r: Result) => r.scene === sc.name);
    if (ra.length === 0 || rb.length === 0) continue;
    console.log(`\n${sc.name} (${ra.length} vs ${rb.length} seeds)`);
    for (const [key, label] of MEASURES) {
      const xa = ra.map(r => r.record[key]).filter((x): x is number => typeof x === 'number');
      const xb = rb.map(r => r.record[key]).filter((x): x is number => typeof x === 'number');
      if (xa.length === 0 || xb.length === 0) continue;
      const sa = [...xa].sort((a, b) => a - b), sb = [...xb].sort((a, b) => a - b);
      const ma = quantile(sa, 0.5), mb = quantile(sb, 0.5), p = mannWhitney(xa, xb);
      const outside = mb < quantile(sa, 0.1) || mb > quantile(sa, 0.9);
      const mark = p < 0.01 ? '**' : p < 0.05 ? '*' : '';
      console.log(`  ${label.padEnd(46)} A ${fmt(ma).padStart(8)} [${fmt(quantile(sa, 0.1))}, ${fmt(quantile(sa, 0.9))}]  B ${fmt(mb).padStart(8)} [${fmt(quantile(sb, 0.1))}, ${fmt(quantile(sb, 0.9))}]  p ${p.toFixed(3)} ${mark}${outside ? ' outside' : ''}`);
    }
    for (const [label, f] of criteria(sc.name)) {
      const ka = ra.filter(r => f(r.record)).length, kb = rb.filter(r => f(r.record)).length, p = fisher(ka, ra.length, kb, rb.length);
      const mark = p < 0.01 ? '**' : p < 0.05 ? '*' : '';
      console.log(`  ${(label + ':').padEnd(60)} A ${ka}/${ra.length}  B ${kb}/${rb.length}  p ${p.toFixed(3)} ${mark}`);
    }
  }
}

// ---- main -----------------------------------------------------------------------------

async function worker(): Promise<void> {
  const values = cli();
  const root = resolve(values.root ?? resolve(HERE, '../..'));
  const E = await loadEngine(root);
  const sc = SCENES.find(s => s.name === values.scene);
  if (!sc) throw new Error(`unknown scene ${values.scene}`);
  const t0 = performance.now();
  const record = sc.run(E, Number(values.seed), values.options ? JSON.parse(values.options) : {});
  const res: Result = { scene: sc.name, seed: Number(values.seed), record, seconds: (performance.now() - t0) / 1000 };
  process.stdout.write(JSON.stringify(res, (_k, v) => (v === Infinity ? 'Infinity' : v)) + '\n');
}

function runWorker(args: string[]): Promise<Result> {
  return new Promise((ok, fail) => {
    const p = spawn(process.execPath, [SELF, '--worker', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    // setEncoding decodes across reads, so a character split between two reads survives.
    p.stdout.setEncoding('utf8').on('data', (c: string) => { out += c; });
    p.on('close', code => {
      if (code !== 0) { fail(new Error(`worker ${args.join(' ')} exited with ${code}`)); return; }
      ok(JSON.parse(out.trim().split('\n').pop()!, (_k, v) => (v === 'Infinity' ? Infinity : v)));
    });
  });
}

async function main(): Promise<void> {
  const values = cli();
  if (values.compare) { compare(process.argv[process.argv.length - 2], process.argv[process.argv.length - 1]); return; }
  const seeds = Number(values.seeds ?? 24);
  const jobs = Math.max(1, Number(values.jobs ?? Math.max(1, availableParallelism() - 2)));
  const names = values.scene ? values.scene.split(',') : SCENES.map(s => s.name);
  const root = resolve(values.root ?? resolve(HERE, '../..'));
  const label = values.label ?? root;
  // Longest first, so the pool ends together.
  const cost: Record<string, number> = { bin: 6, pour: 5, wake: 4, pen: 3, columns: 2 };
  const queue: string[][] = [];
  for (const n of [...names].sort((a, b) => (cost[b] ?? 1) - (cost[a] ?? 1))) for (let s = 0; s < seeds; s++) {
    const args = ['--root', root, '--scene', n, '--seed', String(s)];
    if (values.options) args.push('--options', values.options);
    queue.push(args);
  }
  const results: Result[] = [];
  const t0 = performance.now();
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (next < queue.length) {
      const args = queue[next++];
      results.push(await runWorker(args));
      done++;
      if (process.stderr.isTTY) process.stderr.write(`\r${done}/${queue.length} runs, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
    }
  }));
  if (process.stderr.isTTY) process.stderr.write('\n');
  const sum = summarize(results) as Record<string, any>;
  const wall = (performance.now() - t0) / 1000;
  printSummary(sum, `${label} — ${seeds} seeds, ${jobs} jobs, ${wall.toFixed(0)} s${values.options ? ', options ' + values.options : ''}`);
  if (values.json) writeFileSync(values.json, JSON.stringify({ label, root, options: values.options ?? null, seeds, wallSeconds: wall, summary: sum, results }, (_k, v) => (v === Infinity ? 'Infinity' : v), 1));
}

// Only when run directly (the pass diagnostic imports SCENES).
if (import.meta.main) { if (cli().worker) await worker(); else await main(); }
