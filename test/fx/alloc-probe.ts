// Run with --expose-gc (test/fx/alloc.test.ts does): the particle frame (spawning from a stream and bursts with
// every spawn shape, a sorted kind placed and sorted on the CPU, a bouncing kind, an emitter following a moving
// instance, the uploads and the draws' encoding) in steady state, measured on the JS heap once V8 has settled on it.
// Node's performance.now allocates per call, so it is replaced by a function that does not; prints one JSON line.

import { installFakeWebGpu } from '../render/fakes.ts';
import { measureFrameAllocations } from '../support/frame-allocations.ts';
import { reportProbeProgress } from '../support/probe-process.ts';
import { createEngine, lookAt, type ParticleKindDesc } from '../../src/engine.ts';
import type { ParticleSystem } from '../../src/fx/particles.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import type { RenderTargets } from '../../src/render/targets.ts';

const gc = (globalThis as { gc?: () => void }).gc!;
const mesh: MeshDesc = {
  name: 'cube', layout: 'static', vertexCount: 4, vertices: new Uint8Array(96), indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer),
  indexFormat: 'uint16', aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
};
const material: MaterialDesc = {
  name: 'm', roughness: 0.5,
};
const kinds: ParticleKindDesc[] = [
  { name: 'fire', capacity: 2000, rate: 900, life: [0.5, 1.5], shape: { kind: 'disc', radius: 0.3 }, speed: [1, 2], spread: 0.3, gravity: [0, 2, 0], drag: 1, size: 0.3 },
  { name: 'smoke', capacity: 1000, rate: 200, life: [2, 4], shape: { kind: 'cone', radius: 0.2, angle: 0.3 }, speed: 1, spread: 0.2, size: 1, blend: 'premultiplied', sort: true, turbulence: { amplitude: 0.2, frequency: 0.5 } },
  { name: 'sparks', capacity: 1500, rate: 300, life: 2, shape: { kind: 'sphere', radius: 0.1 }, speed: [2, 5], spread: 1, gravity: [0, -9.81, 0], ground: { bounce: 0.5 }, align: 'velocity', stretch: 0.02, size: 0.05 },
  { name: 'burst', capacity: 800, life: 1, shape: { kind: 'box', size: [1, 1, 1] }, radial: true, speed: 3, size: 0.1 },
  { name: 'trail', capacity: 600, rate: 300, life: 1, shape: { kind: 'sphere', radius: 0.1, surface: true }, inherit: 0.5, size: 0.1 },
];

// PROBE_KINDS=a,b limits the run to those kinds; PROBE_SCALE=n multiplies every rate, burst and capacity by n.
const only = (process.env.PROBE_KINDS ?? '').split(',').filter(Boolean);
const scale = Number(process.env.PROBE_SCALE ?? 1);
const use = (only.length > 0 ? kinds.filter(k => only.includes(k.name)) : kinds)
  .map(k => ({ ...k, capacity: k.capacity * scale, rate: (k.rate ?? 0) * scale }));
const moving = process.env.PROBE_MOVING === '1';
if (moving) use.push({ name: 'moving', capacity: 1, maxEmitters: 100, life: 1, size: 1, rate: 0 });
const has = (name: string): boolean => use.some(k => k.name === name);
const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
const scene = await engine.createScene({ meshes: [mesh], textures: [], materials: [material], statics: [], lights: [] }, { particles: use });
const movers = Array.from({ length: moving ? 100 : 0 }, () => scene.addEmitter('moving'));
if (has('fire')) scene.addEmitter('fire', { position: [-2, 0.5, 0] });
if (has('smoke')) scene.addEmitter('smoke', { position: [-2, 1.5, 0] });
const sparks = has('sparks') ? scene.addEmitter('sparks', { position: [2, 1, 0] }) : null;
const burst = has('burst') ? scene.addEmitter('burst', { position: [0, 2, -2] }) : null;
const cube = scene.add('cube');
if (has('trail')) scene.addEmitter('trail', { parent: cube });
const camera = engine.createCamera();
lookAt(camera, 0, 2, 8, 0, 1, 0);
// One real frame for the targets, then the particle frame alone (the fake's command encoders record and allocate).
engine.frame(scene, camera, 16);
reportProbeProgress('engine and scene ready');
const fx = scene.internal.effects as ParticleSystem;
const time = { time: 0, dt: 1 / 60, frame: 0 };
const nullPass = { setPipeline() {}, setBindGroup() {}, draw() {} } as unknown as GPURenderPassEncoder;
// Without part A's depth the encode reads no target.
const targets = null as unknown as RenderTargets;
const realNow = performance.now;
performance.now = () => 0;
const sink = new Float64Array(1);
const api = process.env.PROBE_API !== '0';
const step = (f: number): void => {
  const a = f * 0.02;
  for (let i = 0; i < movers.length; i++) movers[i].position.set(a + i, a, i - a);
  // The game's calls (doubles passed to the API are boxed at that boundary, as for every engine call): PROBE_API=0 leaves them out.
  if (api) cube.position.set(Math.cos(a) * 3, 1, Math.sin(a) * 3);
  if (f % 30 === 0) burst?.burst(200 * scale);
  if (api) sparks?.quaternion.set(0, Math.sin(0.1 * Math.sin(a)), 0, Math.cos(0.1 * Math.sin(a)));
  time.frame = f; time.time = f / 60;
  fx.prepare(camera, time);
  fx.encode(nullPass, targets, false);
  sink[0] += fx.draws + fx.uploadBytes;
};
// Windows of frames until V8 has settled on the frame (test/support/frame-allocations.ts): under load an optimizing
// compile can land late, and a window before it allocates what the settled frame does not. The warm-up is this
// probe's own, so retainedBytes counts from the steady state, and four windows long: after 3000 frames the sorted
// kind still allocated 20-30 B a frame, after 8000 under 8.
const frames = 2000;
let frame = 0, spawned = 0;
const run = (n: number): void => {
  spawned = 0;
  for (const end = frame + n; frame < end; frame++) { step(frame); spawned += engine.stats.particles.spawned; }
};
run(4 * frames);
reportProbeProgress(`warmed up: ${4 * frames} frames`);
gc(); gc();
const before = process.memoryUsage().heapUsed;
const settled = measureFrameAllocations(run, 32, { frames, warmups: 0, settleMs: 30_000 });
gc(); gc();
const retained = process.memoryUsage().heapUsed - before;
performance.now = realNow;
console.log(JSON.stringify({
  bytesPerFrame: settled.perFrame, settled: settled.settled, window: settled.window, windows: settled.windows,
  retainedBytes: retained, frames, spawnedPerFrame: spawned / frames,
  live: engine.stats.particles.live, sorted: engine.stats.particles.sorted, draws: fx.draws, sink: sink[0] > 0,
}));
engine.destroy();
fake.restore();
