// One physics run, identical in Node and in the browser: build the scene in
// an adapter, step it `steps` times at 1/60 s timing every step (and the ray
// casts separately), then evaluate the outcome checks and hash the final
// state. Scene construction is excluded from the step timings.

import { buildPhysicsScene, type PScene } from './scenes.ts';

/** Solver settings; each adapter reads the keys it understands (empty = the engine's documented defaults). */
export type Settings = Record<string, number>;

export interface PhysicsAdapter {
  readonly id: string;
  readonly version: string;
  /** What the engine offers for this benchmark. */
  readonly supports: { rays: boolean; ccd: boolean; joints: boolean; cylinder: string };
  /** Loads and instantiates the engine (WebAssembly compile for the competitors). */
  init(): Promise<void>;
  /** Builds the scene with the given settings; bodies keep their scene index. */
  build(scene: PScene, settings: Settings): void;
  step(): void;
  /** Casts `count` rays (origin xyz, unit dir xyz per ray in `rays`), writes the closest hit distance (or −1) per ray. */
  castRays(rays: Float64Array, count: number, maxDist: number, hits: Float64Array): void;
  /** Position xyz and rotation xyzw of scene body i. */
  pose(i: number, out: Float64Array): void;
  awake(i: number): boolean;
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
    for (let k = 0; k < 7; k++) { f[0] = pose[k]; h ^= u[0]; h = Math.imul(h, 0x01000193) >>> 0; }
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

export function runScene(a: PhysicsAdapter, sceneName: string, settings: Settings): RunResult {
  const scene = buildPhysicsScene(sceneName);
  const dynamicBodies = scene.bodies.filter(b => b.dynamic).length;
  const base = { engine: a.id, version: a.version, scene: sceneName, settings, steps: scene.steps, dynamicBodies };
  if ((scene.rays && !a.supports.rays) || (scene.joints.length && !a.supports.joints) || (sceneName === 'disc-ccd' && !a.supports.ccd)) {
    return { ...base, effective: {}, stepMs: [], rayMs: null, rayHits: 0, buildMs: 0, firstStepMs: 0, checks: {}, hash: '', awakeAtEnd: 0, supported: false,
      note: scene.rays ? 'no ray-cast query' : scene.joints.length ? 'no ball joints' : 'no continuous-collision option' };
  }
  const t0 = now();
  a.build(scene, settings);
  const t1 = now();
  const stepMs = new Array<number>(scene.steps);
  const rayMs = scene.rays ? new Array<number>(scene.steps) : null;
  const rays = new Float64Array((scene.rays?.count ?? 0) * 6), hits = new Float64Array(scene.rays?.count ?? 0), one = new Float64Array(6);
  let rayHits = 0, firstStepMs = 0;
  for (let s = 0; s < scene.steps; s++) {
    const a0 = now();
    a.step();
    const a1 = now();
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
    checks: evaluate(a, scene), hash: poseHash(a, scene), awakeAtEnd, supported: true,
  };
  a.dispose();
  return result;
}
