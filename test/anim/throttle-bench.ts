// Animation throttle bench (not a test): a crowd of 40-joint characters at mixed distances, every pose against the
// throttle's held ones. CPU ms of the animation update (and of the throttle's own), the bytes the renderer would
// upload (the real markJoints' one dirty range), the pose error of held and of blended poses in pixels of a 1080-line
// view, and the CPU cost of blending. Full rate runs twice per round, the second as the control for the noise.
//
//   node test/anim/throttle-bench.ts [--counts 200,1000] [--frames 300] [--runs 5]

import { parseArgs } from 'node:util';
import { compileGraph, createAnimThrottle, createAnimWorld, createClip, createSkeleton, type AnimInstance, type JointSink } from '../../src/anim/index.ts';
import { createCamera, lookAt } from '../../src/scene-contract/camera.ts';
import { markJoints, type JointState } from '../../src/render/dynamic-draws.ts';
import { humanoid40, humanoidClip, skeletonData } from './fixtures.ts';

const { values } = parseArgs({
  options: { counts: { type: 'string', default: '200,1000' }, frames: { type: 'string', default: '300' }, runs: { type: 'string', default: '5' } },
});
const FRAMES = Number(values.frames), RUNS = Number(values.runs), DT = 1 / 60, LINES = 1080;

const spec = humanoid40();
const skeleton = createSkeleton(skeletonData(spec));
const clips = [humanoidClip(spec, 'A', 2, 30, 0), humanoidClip(spec, 'B', 1.6, 30, 1.3)].map((c) => createClip(skeleton, c));
const graph = compileGraph({
  params: { x: { type: 'float', value: 0.5 } },
  layers: [{ states: { s: { motion: { blend1d: 'x', points: [{ at: 0, motion: 'A' }, { at: 1, motion: 'B' }] } } } }],
}, skeleton, clips);
const camera = createCamera({ position: [0, 3, 0], target: [0, 1, -20] });
camera.aspect = 16 / 9;
lookAt(camera, 0, 3, 0, 0, 1, -20);
const focal = LINES / (2 * Math.tan(camera.fovY / 2));
const JOINTS = skeleton.jointCount;

function crowd(count: number, throttled: boolean) {
  const state = { joints: new Float32Array(count * JOINTS * 12), jointHigh: 0, jointDirtyFirst: 0, jointDirtyEnd: 0 } as unknown as JointState;
  let high = 0;
  const sink: JointSink = {
    joints: state.joints,
    markJoints: (first, n) => markJoints(state, first, n),
    allocateJoints: (n) => { const first = high; high += n; return first; },
  };
  const world = createAnimWorld({ timings: false });
  const throttle = throttled ? createAnimThrottle() : null;
  const instances: AnimInstance[] = [];
  const distance = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const inst = world.add(skeleton, { graph, sink });
    inst.graph!.layers[0].phase = (i * 0.618034) % 1;
    // Uniform in distance from 4 to 80 m, inside the view's width there.
    const d = 4 + 76 * ((i * 0.7548777) % 1), x = (((i * 0.5698403) % 1) - 0.5) * d;
    world.setWorldTransform(inst, x, 0, -d, 0, 0, 0, 1, 1);
    distance[i] = Math.hypot(x, 3 - 0.9, d);
    instances.push(inst);
    throttle?.add(inst);
  }
  let bytes = 0;
  const frame = (): void => {
    throttle?.update(camera);
    world.update(DT);
    bytes += (state.jointDirtyEnd - state.jointDirtyFirst) * 48;
    state.jointDirtyFirst = state.jointDirtyEnd = 0;
  };
  return { world, instances, distance, frame, bytes: () => bytes, resetBytes: () => { bytes = 0; } };
}

const median = (xs: number[]): number => xs.slice().sort((a, b) => a - b)[xs.length >> 1];

function time(count: number): void {
  const full = crowd(count, false), control = crowd(count, false), held = crowd(count, true);
  const all = [full, held, control];
  for (const c of all) { for (let f = 0; f < 120; f++) c.frame(); c.resetBytes(); }
  const ms: number[][] = all.map(() => []);
  let posed = 0, peak = 0, least = count;
  for (let run = 0; run < RUNS; run++) {
    for (let k = 0; k < all.length; k++) {
      const t0 = performance.now();
      for (let f = 0; f < FRAMES; f++) all[k].frame();
      ms[k].push((performance.now() - t0) / FRAMES);
    }
  }
  for (let f = 0; f < 120; f++) {
    held.frame();
    const n = held.world.stats.evaluated;
    posed += n; if (n > peak) peak = n; if (n < least) least = n;
  }
  const share = [0, 0, 0, 0, 0];
  for (const i of held.instances) share[i.interval]++;
  const per = (c: ReturnType<typeof crowd>, frames: number): string => (c.bytes() / frames / 1024).toFixed(0);
  console.log(`\n${count} instances, ${JOINTS} joints, two-clip blend; at intervals 1/2/3/4: ${share.slice(1).join('/')}`);
  console.log(`  update ms/frame (median of ${RUNS} interleaved runs): full ${median(ms[0]).toFixed(3)}, throttled ${median(ms[1]).toFixed(3)}, full again (control) ${median(ms[2]).toFixed(3)}`);
  console.log(`  posed per frame when throttled: mean ${(posed / 120).toFixed(1)}, min ${least}, max ${peak} of ${count}`);
  console.log(`  uploaded KiB/frame (one dirty range): full ${per(full, RUNS * FRAMES)}, throttled ${per(held, RUNS * FRAMES + 120)}; the posed instances alone would be ${(posed / 120 * JOINTS * 48 / 1024).toFixed(0)}`);
}

/** Held and blended poses against the full-rate ones, joint by joint, as pixels at each instance's distance. */
function error(count: number): void {
  const full = crowd(count, false), held = crowd(count, true);
  const history: Float64Array[][] = [];
  const kept = 10;
  const errors: number[][][] = [[[], [], [], [], []], [[], [], [], [], []]];
  for (let f = 0; f < 240; f++) {
    full.frame(); held.frame();
    history.push(full.instances.map((i) => Float64Array.from(i.model)));
    if (history.length > kept) history.shift();
    if (history.length < kept) continue;
    const now = history[kept - 1];
    for (let i = 0; i < count; i++) {
      const inst = held.instances[i], n = inst.interval;
      if (n === 1) continue;
      // How many updates old the held pose is: the history entry it equals.
      let age = 0;
      while (age < n && history[kept - 1 - age][i].some((v, k) => v !== inst.model[k])) age++;
      if (age === n) continue;
      const a = history[kept - 1 - age - n][i], b = history[kept - 1 - age][i], t = age / n;
      let worstHeld = 0, worstBlend = 0;
      for (let j = 0; j < JOINTS; j++) {
        let dh = 0, db = 0;
        for (const k of [j * 12 + 3, j * 12 + 7, j * 12 + 11]) {
          dh += (inst.model[k] - now[i][k]) ** 2;
          db += (a[k] + (b[k] - a[k]) * t - now[i][k]) ** 2;
        }
        worstHeld = Math.max(worstHeld, Math.sqrt(dh));
        worstBlend = Math.max(worstBlend, Math.sqrt(db));
      }
      const px = focal / held.distance[i];
      errors[0][n].push(worstHeld * px);
      errors[1][n].push(worstBlend * px);
    }
  }
  console.log('  pose error against full rate, the farthest joint of an instance, px at 1080 lines:');
  for (const [name, set] of [['held', errors[0]], ['blended', errors[1]]] as const) {
    const row = [2, 3, 4].filter((n) => set[n].length > 0).map((n) => {
      const s = set[n].sort((a, b) => a - b);
      return `interval ${n}: mean ${(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2)}, p99 ${s[Math.floor(s.length * 0.99)].toFixed(2)}, max ${s[s.length - 1].toFixed(2)}`;
    });
    console.log(`    ${name.padEnd(8)} ${row.join('; ')}`);
  }
}

/** What blending would add each frame: a lerp of every held instance's joint rows into the palette. */
function blendCost(count: number): void {
  const a = new Float32Array(count * JOINTS * 12).fill(1), b = new Float32Array(a.length).fill(2), out = new Float32Array(a.length);
  const ms: number[] = [];
  for (let run = 0; run < RUNS + 2; run++) {
    const t0 = performance.now();
    for (let f = 0; f < 100; f++) {
      const t = (f % 4) / 4;
      for (let k = 0; k < out.length; k++) out[k] = a[k] + (b[k] - a[k]) * t;
    }
    ms.push((performance.now() - t0) / 100);
  }
  console.log(`  blending would add about ${median(ms).toFixed(3)} ms/frame for ${count} instances (a lerp of the joint rows), and upload every one of them`);
}

for (const count of values.counts.split(',').map(Number)) {
  time(count);
  error(count);
  blendCost(count);
}
console.log(`\nnode ${process.version}`);
