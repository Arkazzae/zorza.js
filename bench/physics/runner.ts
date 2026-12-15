// One physics run, identical in Node and in the browser: build the scene in
// an adapter, step it `steps` times at 1/60 s timing every step (and the ray
// casts separately), then evaluate the outcome checks and hash the final
// state. Scene construction is excluded from the step timings.

import { buildPhysicsScene, type PScene } from './scenes.ts';
import { characterCourse, ragdollErrors, surfaceChecks } from './coverage.ts';
import { measureOverlaps, solidOf, type OverlapSummary } from './overlap.ts';
import type { PairMotion } from './pair-motion.ts';
import { rayAccuracyProbe, type RayAccuracy } from './ray-accuracy.ts';
import { classifyBodyLoss, wallExitHeight, type BodyLoss } from './retention.ts';

/** Solver settings; each adapter reads the keys it understands (empty = the engine's documented defaults). */
export type Settings = Record<string, number>;

export interface StepDiagnostics {
  narrow: number;
  constraints: number;
  visits: number;
  passes: number;
  manifolds: number;
  phasesMs: Record<string, number>;
  pairMotion?: PairMotion;
}

export interface PhysicsAdapter {
  readonly id: string;
  readonly version: string;
  /** What the engine offers for this benchmark. */
  readonly supports: { rays: boolean; ccd: boolean; joints: boolean; cylinder: string };
  /** Loads and instantiates the engine (WebAssembly compile for the competitors). */
  init(): Promise<void>;
  /** Builds the scene with the given settings; bodies keep their scene index. Bodies with a spawnStep are left out. */
  build(scene: PScene, settings: Settings): void;
  /** Adds scene body i (one with a spawnStep) to the running world. Scenes that need it are unsupported without it. */
  spawn?(i: number): void;
  /** A scene the adapter cannot represent faithfully must be marked unsupported. */
  unsupported?(scene: PScene): string | null;
  moveCharacter?(dx: number, dy: number, dz: number): void;
  characterState?(out: Float64Array): void;
  step(): void;
  /** Casts `count` rays (origin xyz, unit dir xyz per ray in `rays`), writes the closest hit distance (or −1) per ray. */
  castRays(rays: Float64Array, count: number, maxDist: number, hits: Float64Array): void;
  /** Position xyz and rotation xyzw of scene body i. */
  pose(i: number, out: Float64Array): void;
  awake(i: number): boolean;
  /** Enables diagnostics for a separate, untimed simulation. Take one sample after each step. */
  instrument?(pairs: boolean): () => StepDiagnostics;
  /** Settings actually in force, for the report. */
  describe(settings: Settings): Record<string, unknown>;
  dispose(): void;
}

export interface RunResult {
  engine: string;
  version: string;
  scene: string;
  settings: Settings;
  effective: Record<string, unknown>;
  steps: number;
  /** ms per step (without rays). */
  stepMs: number[];
  /** ms per step spent in the ray casts (rays scene). */
  rayMs: number[] | null;
  rayHits: number;
  buildMs: number;
  firstStepMs: number;
  checks: Record<string, unknown>;
  hash: string;
  awakeAtEnd: number;
  dynamicBodies: number;
  supported: boolean;
  /** False for unsupported scenes and short diagnostic runs. */
  complete: boolean;
  note?: string;
}

const now = (): number => performance.now();

/** FNV-1a over the float32 bits of every dynamic body's final pose. */
function poseHash(a: PhysicsAdapter, scene: PScene): string {
  const pose = new Float64Array(7), f = new Float32Array(1), u = new Uint32Array(f.buffer);
  let h = 0x811c9dc5;
  for (let i = 0; i < scene.bodies.length; i++) {
    if (!scene.bodies[i].dynamic) continue;
    a.pose(i, pose);
    if (!pose.every(Number.isFinite)) throw new Error(`non-finite pose for body ${i}`);
    for (let k = 0; k < 7; k++) { f[0] = pose[k]; h ^= u[0]; h = Math.imul(h, 0x01000193) >>> 0; }
  }
  if (scene.character) {
    a.characterState!(pose);
    for (let k = 0; k < 4; k++) { f[0] = pose[k]; h ^= u[0]; h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return h.toString(16).padStart(8, '0');
}

function rotateY(q: Float64Array): [number, number, number] {
  // Body's local +Y in world space.
  const x = q[3], y = q[4], z = q[5], w = q[6];
  return [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)];
}

function evaluate(a: PhysicsAdapter, scene: PScene): Record<string, unknown> {
  const pose = new Float64Array(7);
  if (scene.check === 'surface') return surfaceChecks(a, scene, false);
  if (scene.check === 'ragdoll') {
    const rotations = new Float64Array(4 * scene.bodies.length);
    let lost = 0;
    for (let i = 0; i < scene.bodies.length; i++) {
      if (!scene.bodies[i].dynamic) continue;
      a.pose(i, pose);
      if (!pose.every(Number.isFinite)) throw new Error(`non-finite pose for body ${i}`);
      rotations.set(pose.subarray(3), 4 * i);
      if (pose[1] < -1) lost++;
    }
    return { lostThroughFloor: lost, ...ragdollErrors(scene, rotations) };
  }
  if (scene.check === 'stack') {
    // Stands: the top element is within `drift` of its start sideways, the stack lost less than
    // two elements of height (sinking and interpenetration included) and nothing tilted past 10°.
    const n = scene.watch.length, el = scene.element!;
    let maxSag = 0, maxTilt = 0;
    for (let k = 0; k < n; k++) {
      a.pose(scene.watch[k], pose);
      const p0 = scene.bodies[scene.watch[k]].p;
      const sag = p0[1] - pose[1];
      if (sag > maxSag) maxSag = sag;
      const up = rotateY(pose);
      maxTilt = Math.max(maxTilt, Math.acos(Math.min(1, Math.abs(up[1]))));
    }
    a.pose(scene.watch[n - 1], pose);
    const p0 = scene.bodies[scene.watch[n - 1]].p;
    const drift = Math.hypot(pose[0] - p0[0], pose[2] - p0[2]);
    const asleep = scene.watch.every(i => !a.awake(i));
    const stands = drift < el.drift && maxSag < 2 * el.height && maxTilt < (10 * Math.PI) / 180;
    return { stands, topDriftMm: +(drift * 1000).toFixed(3), maxSagMm: +(maxSag * 1000).toFixed(3), maxTiltDeg: +(maxTilt * 180 / Math.PI).toFixed(3), asleep, pass: stands };
  }
  if (scene.check === 'tunnel') {
    a.pose(scene.watch[0], pose);
    const plate = scene.plate!;
    const tunnelled = pose[0] > plate.x + plate.half;
    return { tunnelled, discX: +pose[0].toFixed(4), pass: !tunnelled };
  }
  if (scene.check === 'chain') {
    // Largest joint separation: anchors at ±halfLength along each link's local y.
    const hl = scene.link!.halfLength;
    let maxGap = 0;
    const ends: number[][] = [];
    for (const i of scene.watch) {
      a.pose(i, pose);
      const up = rotateY(pose);
      ends.push([pose[0] - up[0] * hl, pose[1] - up[1] * hl, pose[2] - up[2] * hl, pose[0] + up[0] * hl, pose[1] + up[1] * hl, pose[2] + up[2] * hl]);
    }
    for (let k = 1; k < ends.length; k++) {
      const g = Math.hypot(ends[k][0] - ends[k - 1][3], ends[k][1] - ends[k - 1][4], ends[k][2] - ends[k - 1][5]);
      if (g > maxGap) maxGap = g;
    }
    return { maxJointGapMm: +(maxGap * 1000).toFixed(3) };
  }
  // Sanity check for the piles: dynamic bodies that ended more than 1 m below the floor fell through it.
  let lost = 0;
  for (let i = 0; i < scene.bodies.length; i++) {
    if (!scene.bodies[i].dynamic) continue;
    a.pose(i, pose);
    if (pose[1] < -1) lost++;
  }
  return { lostThroughFloor: lost };
}

/** Why this adapter cannot run this scene, or null. */
function unsupportedReason(a: PhysicsAdapter, scene: PScene): string | null {
  const reason = a.unsupported?.(scene);
  if (reason) return reason;
  if (scene.character && (!a.moveCharacter || !a.characterState)) return 'no supported character controller';
  if (scene.rays && !a.supports.rays) return 'no ray-cast query';
  if (scene.joints.length && !a.supports.joints) return 'no ball joints';
  if (scene.name === 'disc-ccd' && !a.supports.ccd) return 'no continuous-collision option';
  if (scene.bodies.some(b => b.spawnStep) && !a.spawn) return 'the adapter cannot add bodies during the run';
  return null;
}

/** Step → scene indices of the bodies that join just before it. */
function spawnSchedule(scene: PScene): Map<number, number[]> {
  const m = new Map<number, number[]>();
  scene.bodies.forEach((b, i) => { if (b.spawnStep) { const l = m.get(b.spawnStep) ?? []; l.push(i); m.set(b.spawnStep, l); } });
  return m;
}

function sceneWithSteps(name: string, seed: number, steps?: number): { scene: PScene; complete: boolean } {
  const scene = buildPhysicsScene(name, seed);
  if (steps === undefined) return { scene, complete: true };
  if (!Number.isSafeInteger(steps) || steps < 1 || steps > scene.steps) throw new Error(`steps must be an integer in 1..${scene.steps}`);
  if (scene.bodies.some(b => (b.spawnStep ?? 0) >= steps)) throw new Error('steps must include every scheduled spawn');
  return { scene: { ...scene, steps }, complete: steps === scene.steps };
}

export function runScene(a: PhysicsAdapter, sceneName: string, settings: Settings, seed = 1, steps?: number): RunResult {
  const { scene, complete } = sceneWithSteps(sceneName, seed, steps);
  const dynamicBodies = scene.bodies.filter(b => b.dynamic).length;
  const base = { engine: a.id, version: a.version, scene: sceneName, settings, steps: scene.steps, dynamicBodies };
  const unsupported = unsupportedReason(a, scene);
  if (unsupported) {
    return { ...base, effective: {}, stepMs: [], rayMs: null, rayHits: 0, buildMs: 0, firstStepMs: 0, checks: {}, hash: '', awakeAtEnd: 0, supported: false, complete: false, note: unsupported };
  }
  const spawns = spawnSchedule(scene);
  const t0 = now();
  a.build(scene, settings);
  const course = scene.character && characterCourse(a, scene.character);
  const t1 = now();
  const stepMs = new Array<number>(scene.steps);
  const rayMs = scene.rays ? new Array<number>(scene.steps) : null;
  const rays = new Float64Array((scene.rays?.count ?? 0) * 6), hits = new Float64Array(scene.rays?.count ?? 0), one = new Float64Array(6);
  let rayHits = 0, firstStepMs = 0;
  for (let s = 0; s < scene.steps; s++) {
    // Bodies joining before this step: scene set-up, not step time.
    for (const i of spawns.get(s) ?? []) a.spawn!(i);
    const a0 = now();
    course?.move();
    a.step();
    const a1 = now();
    course?.observe();
    stepMs[s] = a1 - a0;
    if (s === 0) firstStepMs = a1 - a0;
    if (scene.rays && rayMs) {
      for (let i = 0; i < scene.rays.count; i++) { scene.rays.ray(s, i, one); rays.set(one, i * 6); }
      const r0 = now();
      a.castRays(rays, scene.rays.count, scene.rays.maxDist, hits);
      rayMs[s] = now() - r0;
      for (let i = 0; i < scene.rays.count; i++) if (hits[i] >= 0) rayHits++;
    }
  }
  let awakeAtEnd = 0;
  for (let i = 0; i < scene.bodies.length; i++) if (scene.bodies[i].dynamic && a.awake(i)) awakeAtEnd++;
  const result: RunResult = {
    ...base, effective: a.describe(settings), stepMs, rayMs, rayHits, buildMs: t1 - t0, firstStepMs,
    checks: course?.result() ?? evaluate(a, scene), hash: poseHash(a, scene), awakeAtEnd, supported: true, complete,
  };
  if (!complete) delete result.checks.pass;
  a.dispose();
  return result;
}

// ---------------------------------------------------------------------------
// Settle analysis: a second run of the same scene (same engine, same settings,
// deterministic) that reads every body's pose after every step, outside any
// timing. The timing run's steps are split into phases with its per-step
// results.

/** A body's velocity change in one step above this (m/s) is an impact (free fall changes it by g·dt = 0.16 m/s). */
export const IMPACT_DV = 0.3;
/** At rest, engine-independent: every body slower than these, from that step to the end. */
export const REST_LINEAR = 0.005;
export const REST_ANGULAR = 0.05;

export interface SettleResult {
  engine: string;
  scene: string;
  seed: number;
  settings: Settings;
  /** Settings in force (adapter describe()). */
  effective: Record<string, unknown>;
  supported: boolean;
  /** False for unsupported scenes and short diagnostic runs. */
  complete: boolean;
  note?: string;
  steps: number;
  dynamicBodies: number;
  /** Step after which the last body joined (0 without spawning). */
  lastSpawnStep: number;
  /** Per step (after it): 1 when every dynamic body reports asleep, by the engine's own state. */
  allAsleep: number[];
  /** Per step: dynamic bodies awake (engine state), largest linear and angular speed (finite differences of poses), largest one-step velocity change. */
  awake: number[];
  maxLinear: number[];
  maxAngular: number[];
  maxDv: number[];
  /** First and last step with an impact (a velocity change above IMPACT_DV), or −1. */
  firstImpact: number;
  lastImpact: number;
  /** First step from which every body is asleep (engine state) to the end, or −1 (never). */
  asleepFrom: number;
  /** First step from which every body is slower than REST_LINEAR and REST_ANGULAR to the end, or −1 (never). */
  restFrom: number;
  awakeAtEnd: number;
  finalMaxLinear: number;
  finalMaxAngular: number;
  /**
   * Where bodies ended up that are not resting inside the container: entirely below the floor's top
   * (through it), with the centre below the floor's top (sunk into it), fully past an outer wall face
   * or a floor edge. The height of the last outward centre crossing of the inner wall face
   * distinguishes the two wall categories.
   */
  lost: BodyLoss;
  overlapsAtEnd: OverlapSummary;
  overlapsAtStart: OverlapSummary;
  checks: Record<string, unknown>;
  /** Largest separation at any of the chain's ball joints after any fixed step. */
  peakJointGapMm: number | null;
  rayAccuracy?: RayAccuracy;
  work?: StepDiagnostics & { steps: number };
  hash: string;
}

/** Rotate a joint anchor offset by a body's orientation or its inverse. */
function rotateOffset(v: readonly number[], q: ArrayLike<number>, inverse = false): number[] {
  const [x, y, z] = v, sign = inverse ? -1 : 1;
  const qx = q[0] * sign, qy = q[1] * sign, qz = q[2] * sign, qw = q[3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  return [x + qw * tx + qy * tz - qz * ty, y + qw * ty + qz * tx - qx * tz, z + qw * tz + qx * ty - qy * tx];
}

/** Overlaps of the scene as defined: each group of bodies that join together, at their initial poses, with the static bodies. */
function skipConnected(scene: PScene): ((a: number, b: number) => boolean) | undefined {
  const n = scene.bodies.length;
  const pairs = new Set(scene.joints.filter(j => j.noContact).map(j => Math.min(j.a, j.b) * n + Math.max(j.a, j.b)));
  return pairs.size ? (i, j) => pairs.has(Math.min(i, j) * n + Math.max(i, j)) : undefined;
}

export function initialOverlaps(scene: PScene): OverlapSummary {
  const groups = [...new Set(scene.bodies.filter(b => b.dynamic).map(b => b.spawnStep ?? 0))];
  const total = measureOverlaps([], []);
  for (const g of groups) {
    const r = measureOverlaps(scene.bodies.map(b => (b.shape.kind !== 'heightfield' && b.shape.kind !== 'mesh' && (!b.dynamic || (b.spawnStep ?? 0) === g) ? solidOf(b.shape, [...b.p, ...b.q]) : null)), scene.bodies.map(b => b.dynamic), skipConnected(scene));
    total.pairsExamined += r.pairsExamined;
    for (const k of ['0.1mm', '0.5mm', '1mm'] as const) { total.over[k] += r.over[k]; total.flatOver[k] += r.flatOver[k]; }
    total.flatMaxDepth = Math.max(total.flatMaxDepth, r.flatMaxDepth);
    if (r.maxDepth > total.maxDepth) { total.maxDepth = r.maxDepth; total.deepest = r.deepest; }
  }
  return total;
}

/**
 * Angle (rad) of the rotation from quaternion a[o..o+3] to b[3..6], from the relative quaternion
 * conj(a)·b as 2·atan2(|xyz|, |w|): exact zero for identical inputs (an acos of the dot product
 * reads float32 rounding as motion).
 */
function rotationAngle(a: Float64Array, o: number, b: Float64Array): number {
  const ax = -a[o], ay = -a[o + 1], az = -a[o + 2], aw = a[o + 3];
  const bx = b[3], by = b[4], bz = b[5], bw = b[6];
  const x = aw * bx + ax * bw + ay * bz - az * by;
  const y = aw * by - ax * bz + ay * bw + az * bx;
  const z = aw * bz + ax * by - ay * bx + az * bw;
  const w = aw * bw - ax * bx - ay * by - az * bz;
  return 2 * Math.atan2(Math.hypot(x, y, z), Math.abs(w));
}

export function analyzeScene(a: PhysicsAdapter, sceneName: string, settings: Settings, seed = 1, diagnostics?: 'phases' | 'pairs', stepLimit?: number): SettleResult {
  const { scene, complete } = sceneWithSteps(sceneName, seed, stepLimit);
  const n = scene.bodies.length, steps = scene.steps;
  const dyn = scene.bodies.map(b => b.dynamic);
  const dynamicBodies = dyn.filter(Boolean).length;
  const lastSpawnStep = Math.max(0, ...scene.bodies.map(b => b.spawnStep ?? 0));
  const res: SettleResult = {
    engine: a.id, scene: sceneName, seed, settings, effective: {}, supported: true, complete, steps, dynamicBodies, lastSpawnStep,
    allAsleep: [], awake: [], maxLinear: [], maxAngular: [], maxDv: [], firstImpact: -1, lastImpact: -1, asleepFrom: -1, restFrom: -1,
    awakeAtEnd: 0, finalMaxLinear: 0, finalMaxAngular: 0, lost: { throughFloor: 0, sunkIntoFloor: 0, throughWall: 0, overWall: 0, fellOff: 0 },
    overlapsAtEnd: measureOverlaps([], []), overlapsAtStart: initialOverlaps(scene), checks: {}, peakJointGapMm: null, hash: '',
  };
  const why = unsupportedReason(a, scene);
  if (why) return { ...res, supported: false, complete: false, note: why };
  a.build(scene, settings);
  const course = scene.character && characterCourse(a, scene.character);
  res.effective = a.describe(settings);
  const sample = diagnostics ? a.instrument?.(diagnostics === 'pairs') : undefined;
  const work: StepDiagnostics[] = [];
  const anchors = scene.joints.map(j => [j.a, j.b].map(i => {
    const b = scene.bodies[i];
    return rotateOffset(j.anchor.map((v, k) => v - b.p[k]), b.q, true);
  }));
  let peakGap = 0, peakSwingError = 0, peakTwistError = 0;
  const spawns = spawnSchedule(scene);
  const alive = scene.bodies.map(b => !b.spawnStep);
  const seen = new Int32Array(n);
  const P = new Float64Array(n * 3), Q = new Float64Array(n * 4), V = new Float64Array(n * 3);
  const pose = new Float64Array(7);
  const dt = 1 / 60;
  // Height of the last outward centre crossing (NaN while inside the walls).
  const c = scene.container;
  const wall = c?.wall;
  const crossY = new Float64Array(n).fill(NaN);
  const rayProbe = scene.rays ? rayAccuracyProbe(scene, a.castRays.bind(a)) : undefined;
  for (let s = 0; s < steps; s++) {
    for (const i of spawns.get(s) ?? []) { a.spawn!(i); alive[i] = true; }
    course?.move();
    a.step();
    course?.observe();
    if (sample) work.push(sample());
    let awake = 0, maxLin = 0, maxAng = 0, maxDv = 0;
    for (let i = 0; i < n; i++) {
      if (!dyn[i] || !alive[i]) continue;
      if (a.awake(i)) awake++;
      a.pose(i, pose);
      if (!pose.every(Number.isFinite)) throw new Error(`non-finite pose for body ${i} at step ${s}`);
      if (seen[i] > 0) {
        const vx = (pose[0] - P[3 * i]) / dt, vy = (pose[1] - P[3 * i + 1]) / dt, vz = (pose[2] - P[3 * i + 2]) / dt;
        maxLin = Math.max(maxLin, Math.hypot(vx, vy, vz));
        maxAng = Math.max(maxAng, rotationAngle(Q, 4 * i, pose) / dt);
        if (seen[i] > 1) maxDv = Math.max(maxDv, Math.hypot(vx - V[3 * i], vy - V[3 * i + 1], vz - V[3 * i + 2]));
        V[3 * i] = vx; V[3 * i + 1] = vy; V[3 * i + 2] = vz;
      }
      if (wall) {
        crossY[i] = seen[i]
          ? wallExitHeight(wall.innerHalf, crossY[i], P, pose, 3 * i)
          : wallExitHeight(wall.innerHalf, crossY[i], scene.bodies[i].p, pose);
      }
      P[3 * i] = pose[0]; P[3 * i + 1] = pose[1]; P[3 * i + 2] = pose[2];
      Q[4 * i] = pose[3]; Q[4 * i + 1] = pose[4]; Q[4 * i + 2] = pose[5]; Q[4 * i + 3] = pose[6];
      seen[i]++;
    }
    for (const [j, joint] of scene.joints.entries()) {
      const gap = [joint.a, joint.b].map((i, k) => {
        const q = dyn[i] ? Q.subarray(4 * i, 4 * i + 4) : scene.bodies[i].q;
        const p = dyn[i] ? P.subarray(3 * i, 3 * i + 3) : scene.bodies[i].p;
        return rotateOffset(anchors[j][k], q).map((v, axis) => v + p[axis]);
      });
      peakGap = Math.max(peakGap, Math.hypot(gap[0][0] - gap[1][0], gap[0][1] - gap[1][1], gap[0][2] - gap[1][2]));
    }
    if (scene.check === 'ragdoll') {
      const { swingError, twistError } = ragdollErrors(scene, Q);
      peakSwingError = Math.max(peakSwingError, swingError);
      peakTwistError = Math.max(peakTwistError, twistError);
    }
    rayProbe?.observe(s, P);
    res.allAsleep.push(s >= lastSpawnStep && awake === 0 ? 1 : 0);
    res.awake.push(awake);
    res.maxLinear.push(+maxLin.toPrecision(4));
    res.maxAngular.push(+maxAng.toPrecision(4));
    res.maxDv.push(+maxDv.toPrecision(4));
    if (maxDv > IMPACT_DV) { if (res.firstImpact < 0) res.firstImpact = s; res.lastImpact = s; }
  }
  for (let s = steps - 1; s >= 0 && res.allAsleep[s]; s--) res.asleepFrom = s;
  for (let s = steps - 1; s >= 0 && res.maxLinear[s] < REST_LINEAR && res.maxAngular[s] < REST_ANGULAR; s--) res.restFrom = s;
  res.awakeAtEnd = res.awake[steps - 1];
  res.finalMaxLinear = res.maxLinear[steps - 1];
  res.finalMaxAngular = res.maxAngular[steps - 1];
  const solids = scene.bodies.map((b, i) => {
    if (b.shape.kind === 'heightfield' || b.shape.kind === 'mesh') return null;
    if (!b.dynamic) return solidOf(b.shape, [...b.p, ...b.q]);
    a.pose(i, pose);
    return solidOf(b.shape, pose);
  });
  if (c) {
    for (let i = 0; i < n; i++) {
      if (!dyn[i]) continue;
      const loss = classifyBodyLoss(solids[i]!, c, crossY[i]);
      if (loss) res.lost[loss]++;
    }
  }
  res.overlapsAtEnd = measureOverlaps(solids, dyn, skipConnected(scene));
  if (scene.check === 'surface') {
    const checks = surfaceChecks(a, scene, true);
    res.lost.throughFloor = checks.below;
    res.lost.fellOff = checks.outside;
    res.checks = checks;
  } else res.checks = course?.result() ?? evaluate(a, scene);
  if (scene.check === 'ragdoll') Object.assign(res.checks, { peakSwingError, peakTwistError });
  res.peakJointGapMm = anchors.length ? peakGap * 1000 : null;
  res.rayAccuracy = rayProbe?.accuracy;
  if (work.length) {
    const total: StepDiagnostics & { steps: number } = { steps: 0, narrow: 0, constraints: 0, visits: 0, passes: 0, manifolds: 0, phasesMs: {} };
    for (let s = Math.max(0, res.firstImpact); s < work.length; s++) {
      if (res.allAsleep[s]) continue;
      total.steps++;
      for (const key of ['narrow', 'constraints', 'visits', 'passes', 'manifolds'] as const) total[key] += work[s][key];
      for (const [phase, ms] of Object.entries(work[s].phasesMs)) total.phasesMs[phase] = (total.phasesMs[phase] ?? 0) + ms;
      const pairs = work[s].pairMotion;
      if (pairs) {
        const sum = total.pairMotion ??= { narrowCalls: 0, repeated: 0, below: pairs.below.map(() => 0) };
        sum.narrowCalls += pairs.narrowCalls;
        sum.repeated += pairs.repeated;
        for (let i = 0; i < pairs.below.length; i++) sum.below[i] += pairs.below[i];
      }
    }
    res.work = total;
  }
  if (!complete) delete res.checks.pass;
  res.hash = poseHash(a, scene);
  a.dispose();
  return res;
}
