// Run by alloc.test.ts as `node --expose-gc test/anim/alloc-probe.ts`: builds a
// world that exercises every runtime path (raw and reduced clips, transitions
// and interrupt snapshots, 1D and 2D blends, override and additive layers, events,
// root motion, IK, look-at, springs, invisibility, held poses and the throttle), warms it up, then runs
// thousands of updates and prints the heap growth and the GC count as JSON.

import { GCProfiler } from 'node:v8';
import { reportProbeProgress } from '../support/probe-process.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip } from '../../src/anim/clip.ts';
import { compileGraph } from '../../src/anim/graph.ts';
import { createAnimWorld } from '../../src/anim/world.ts';
import { createAnimThrottle } from '../../src/anim/throttle.ts';
import { createCamera, lookAt } from '../../src/scene-contract/camera.ts';
import { compressClip } from '../../src/anim/compress.ts';
import { humanoid40, humanoidClip, skeletonData, testSink } from './fixtures.ts';

const gc = (globalThis as unknown as { gc?: () => void }).gc;
if (!gc) throw new Error('run with --expose-gc');

const spec = humanoid40(), data = skeletonData(spec), skel = createSkeleton(data);
const rawA = humanoidClip(spec, 'A', 2, 30, 0), rawB = humanoidClip(spec, 'B', 1.6, 30, 1.1);
const redA = compressClip(data, rawA);
const clips = [
  createClip(skel, { ...redA.fields, name: 'A', skeleton: 0, duration: rawA.duration }),
  createClip(skel, rawB),
];
const graph = compileGraph({
  params: { go: 'trigger', x: 'float', y: 'float', add: { type: 'float', value: 0.6 } },
  layers: [
    {
      states: { a: 'A', mix: { motion: { blend1d: 'x', points: [{ at: 0, motion: 'A' }, { at: 1, motion: 'B' }] } }, once: { motion: 'B', loop: false }, plane: { motion: {
        blend2d: ['x', 'y'], points: [{ at: [0, 0], motion: 'A' }, { at: [0, 1], motion: 'B' }, { at: [1, 0], motion: 'A' }, { at: [0, -0.5], motion: 'B' }, { at: [0, -1], motion: 'A' }],
      } } },
      transitions: [
        { from: 'a', to: 'mix', trigger: 'go', duration: 0.5 },
        { from: 'mix', to: 'plane', trigger: 'go', duration: 0.5 },
        { from: 'plane', to: 'once', trigger: 'go', duration: 0.5 },
        { from: 'once', to: 'a', exitTime: 0.8, duration: 0.3 },
      ],
    },
    { blend: 'override', weight: 0.7, mask: ['Spine1'], states: { b: 'B' } },
    { blend: 'additive', weight: 'add', states: { a: { motion: { clip: 'A', reference: 'first' } } } },
  ],
  events: [{ clip: 'A', time: 0.5, name: 'half' }, { clip: 'B', time: 0.2, name: 'b' }],
  rootMotion: { joint: 'Hips', axes: 'xz' },
}, skel, clips);

const timings = process.argv.includes('--timings');
const world = createAnimWorld({ eventCapacity: 64, timings });
const sink = testSink(64 * skel.jointCount, false);
const count = 48;
const triggers: number[] = [];
const throttle = createAnimThrottle();
const camera = createCamera();
camera.aspect = 16 / 9;
lookAt(camera, 0, 2, 4, 20, 1, 0);
const views = [camera];
for (let i = 0; i < count; i++) {
  const inst = world.add(skel, { graph, sink });
  inst.graph!.layers[0].phase = (i * 0.37) % 1;
  if (i % 3 === 0) {
    world.addLookAt(inst, { chain: [{ joint: 'Spine2' }, { joint: 'Neck' }, { joint: 'Head' }] }).target.set([1, 1.5, 1]);
    world.addTwoBoneIK(inst, { root: 'UpperArm.R', mid: 'Forearm.R', end: 'Hand.R' }).target.set([-0.3, 1.1, 0.4]);
    world.addSpringChain(inst, { joints: ['Thigh.L', 'Shin.L', 'Foot.L', 'Toe.L'], stiffness: 50 });
  }
  triggers.push(graph.param('go'));
  throttle.add(inst);
}
const go = graph.param('go'), x = graph.param('x'), y = graph.param('y');
let frame = 0;
const step = (): void => {
  frame++;
  const dt = 1 / 144 + ((frame * 7919) % 100) / 100 * (1 / 30 - 1 / 144);
  for (let i = 0; i < world.instances.length; i++) {
    const inst = world.instances[i];
    if ((frame + i * 13) % 97 === 0) world.trigger(inst, go);
    // A second trigger 5 frames later interrupts the crossfade (snapshot path).
    if ((frame + i * 13) % 97 === 5) world.trigger(inst, go);
    world.setParam(inst, x, 0.5 + 0.5 * Math.sin(frame * 0.01 + i));
    world.setParam(inst, y, Math.cos(frame * 0.013 + i));
    inst.visible = (frame + i) % 200 > 20;
    world.setWorldTransform(inst, i, 0, Math.sin(frame * 0.02), 0, 0, 0, 1, 1);
  }
  throttle.update(views);
  world.update(dt);
  sink.dirtyFirst = 0; sink.dirtyEnd = 0;
};

// Inside a function, so the loop itself is optimised (top-level loops run unoptimised and box).
function run(n: number): void {
  for (let i = 0; i < n; i++) step();
}
run(2000);
run(2000);
reportProbeProgress('warmed up: 4000 updates');
if (!world.instances.some((inst) => inst.interval > 1)) throw new Error('nothing was throttled');
gc();
await new Promise((r) => setTimeout(r, 20));
// The profiler records each collection as it ends, on the main thread, so the count holds the window's collections
// and no other. (Performance entries arrive later, from the event loop: on a loaded machine the 20 ms timer can fire
// before the entry of the collection above is delivered, and that collection was counted as one in the window.)
const profiler = new GCProfiler();
profiler.start();
const before = process.memoryUsage().heapUsed;
const updates = 5000;
run(updates);
const after = process.memoryUsage().heapUsed;
const gcsDuringRun = profiler.stop()?.statistics.length ?? 0;
gc();
const retained = process.memoryUsage().heapUsed;
process.stdout.write(JSON.stringify({
  timings, updates, instances: count, bytesPerUpdate: (after - before) / updates, retainedBytes: retained - before, gcs: gcsDuringRun,
  events: world.stats.events, transitionsAndInterrupts: frame,
}) + '\n');
