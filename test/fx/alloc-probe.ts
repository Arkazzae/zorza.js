// Run with --expose-gc (test/fx/alloc.test.ts does): the particle frame (spawning from a stream and bursts with
// every spawn shape, a sorted kind placed and sorted on the CPU, a bouncing kind, an emitter following a moving
// instance, the uploads and the draws' encoding) in steady state, measured on the JS heap. Node's performance.now
// allocates per call, so it is replaced by a function that does not; prints one JSON line.

import { installFakeWebGpu } from '../render/fakes.ts';
import { createEngine, lookAt, type ParticleKindDesc } from '../../src/engine.ts';
import type { ParticleSystem } from '../../src/fx/particles.ts';
import type { MaterialDesc, MeshDesc } from '../../src/render/content-types.ts';
import type { RenderTargets } from '../../src/render/targets.ts';

const gc = (globalThis as { gc?: () => void }).gc!;
const mesh: MeshDesc = {
  name: 'cube', layout: 'static', vertexCount: 4, vertices: new Uint8Array(96), indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer),
  indexFormat: 'uint16', aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
};
const material: MaterialDesc = {
  name: 'm', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [0, 0, 0], roughnessFactor: 0.5, metallicFactor: 0,
  normalScale: 1, occlusionStrength: 1, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false,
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
const has = (name: string): boolean => use.some(k => k.name === name);
const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
const scene = await engine.createScene({ meshes: [mesh], textures: [], materials: [material], statics: [], lights: [] }, { particles: use });
const p = scene.particles!;
if (has('fire')) p.addEmitter('fire', { position: [-2, 0.5, 0] });
if (has('smoke')) p.addEmitter('smoke', { position: [-2, 1.5, 0] });
const sparks = has('sparks') ? p.addEmitter('sparks', { position: [2, 1, 0] }) : 0;
const burst = has('burst') ? p.addEmitter('burst', { position: [0, 2, -2] }) : 0;
const cube = scene.spawn('cube');
if (has('trail')) p.addEmitter('trail', { attach: cube });
const camera = engine.createCamera();
lookAt(camera, 0, 2, 8, 0, 1, 0);
// One real frame for the targets, then the particle frame alone (the fake's command encoders record and allocate).
engine.frame(scene, camera, 16);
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
  // The game's calls (doubles passed to the API are boxed at that boundary, as for every engine call): PROBE_API=0 leaves them out.
  if (api) scene.setTransform(cube, Math.cos(a) * 3, 1, Math.sin(a) * 3, 0, 0, 0, 1, 1);
  if (f % 30 === 0) p.burst(burst, 200 * scale);
  if (api) p.setEmitterTransform(sparks, 2, 1, 0, 0, Math.sin(0.1 * Math.sin(a)), 0, Math.cos(0.1 * Math.sin(a)));
  time.frame = f; time.time = f / 60;
  fx.prepare(camera, time);
  fx.encode(nullPass, targets, false);
  sink[0] += fx.draws + fx.uploadBytes;
};
for (let f = 0; f < 3000; f++) step(f);
gc(); gc();
const before = process.memoryUsage().heapUsed;
const frames = 6000;
let spawned = 0;
for (let f = 3000; f < 3000 + frames; f++) { step(f); spawned += engine.stats.particles.spawned; }
const after = process.memoryUsage().heapUsed;
gc(); gc();
const retained = process.memoryUsage().heapUsed - before;
performance.now = realNow;
console.log(JSON.stringify({
  bytesPerFrame: (after - before) / frames, retainedBytes: retained, frames, spawnedPerFrame: spawned / frames,
  live: engine.stats.particles.live, sorted: engine.stats.particles.sorted, draws: fx.draws, sink: sink[0] > 0,
}));
engine.destroy();
fake.restore();
