// Particles (ARCHITECTURE §18) under the fake WebGPU of test/render/fakes.ts: kinds compile at load into one
// pipeline per feature set (soft twins only where the tier has scene depth), and a scene without particles creates
// nothing of them; spawning writes only the new records, one write or two across the ring's wrap, and the draw's
// instance range maps through the shader's index arithmetic onto exactly the ring positions alive; bursts and the
// stream; emitter handles (§15 shape), removal draining or at once, reuse, attachment to an instance; the sorted
// kinds' order far to near; soft emitters in view split the main pass; culling; the curves; validation; teardown to
// the byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu, type FakeWebGpu } from '../render/fakes.ts';
import { createEngine, lookAt, type Camera, type Engine, type ParticleKindDesc, type Scene, type SceneContent, type Tier } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import type { ParticleSystem } from '../../src/fx/particles.ts';
import { compileKind, PARTICLE_PERIOD } from '../../src/fx/particle-kinds.ts';
import { CURVE_SAMPLES, PARTICLE_RECORD_FLOATS, ParticleKindStruct } from '../../shaders/particles.wgsl.ts';
import { f32Index } from '../../src/render/struct-layout.ts';
import { MOTION_IO, particleMotion, pcg } from '../../src/fx/particle-motion.ts';
import { bindNativeS5, nativeS5Kinds } from '../../bench/adapters/zorza-s5.ts';
import { buildClosedFormParticles, checkS5Frame, PARTICLES_PER_PLUME, PLUME_EMITTERS, plumeRecords } from '../../bench/shared/closed-form-particles.ts';

function mesh(name: string): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1],
    submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  };
}

const material: MaterialDesc = {
  name: 'm', roughnessFactor: 0.5,
};

function content(): SceneContent {
  return {
    meshes: [mesh('floor'), mesh('cube')], textures: [], materials: [material],
    statics: [{ mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }], lights: [],
  };
}

interface Draw { pass: string; pipeline: string; first: number; count: number; vertices: number }
interface Write { label: string; offset: number; size: number }
interface Rig { fake: FakeWebGpu; engine: Engine; camera: Camera; draws: Draw[]; writes: Write[]; passes: string[] }

async function rig(tier: Tier = 'high'): Promise<Rig> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier, fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 2, 8, 0, 1, 0);
  const draws: Draw[] = [], writes: Write[] = [], passes: string[] = [];
  const device = fake.device()! as unknown as { createCommandEncoder: () => GPUCommandEncoder; queue: { writeBuffer: (...a: unknown[]) => void } };
  const make = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = () => {
    const enc = make() as unknown as Record<string, (...a: unknown[]) => unknown>;
    const begin = enc.beginRenderPass;
    enc.beginRenderPass = (desc: unknown) => {
      const label = (desc as GPURenderPassDescriptor).label ?? '';
      passes.push(label);
      const pass = begin(desc) as Record<string, (...a: unknown[]) => unknown>;
      let pipeline = '';
      const setPipeline = pass.setPipeline, draw = pass.draw;
      pass.setPipeline = (p: unknown) => { pipeline = (p as { label: string }).label; return setPipeline(p); };
      pass.draw = (vertices: unknown, count: unknown, firstVertex: unknown, first: unknown) => {
        if (pipeline.startsWith('particles')) draws.push({ pass: label, pipeline, first: first as number, count: count as number, vertices: vertices as number });
        return draw(vertices, count, firstVertex, first);
      };
      return pass;
    };
    return enc as unknown as GPUCommandEncoder;
  };
  const write = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (b: unknown, offset: unknown, data: unknown, dataOffset: unknown, size: unknown) => {
    const label = (b as { label: string }).label;
    if (label.startsWith('particles')) writes.push({ label, offset: offset as number, size: size as number });
    write(b, offset, data, dataOffset, size);
  };
  return { fake, engine, camera, draws, writes, passes };
}

let now = 0;
function frame(r: Rig, scene: Scene): void {
  r.draws.length = 0; r.writes.length = 0; r.passes.length = 0;
  r.engine.frame(scene, r.camera, (now += 1000 / 60));
}

const system = (scene: Scene): ParticleSystem => scene.internal.effects as ParticleSystem;

const fire: ParticleKindDesc = { name: 'fire', capacity: 8, maxEmitters: 2, life: 1, size: 0.2 };

test('S5 native particle rings match reference spawn records and seek without respawning', async () => {
  const r = await rig();
  try {
    const spec = buildClosedFormParticles(true).closedFormParticles!;
    const scene = await r.engine.createScene(content(), { particles: nativeS5Kinds(spec.soft) });
    const binding = bindNativeS5(scene, spec);
    binding.sync(0);
    frame(r, scene);
    checkS5Frame(binding.work(), 0, true);
    assert.equal(r.engine.stats.particles.spawned, PLUME_EMITTERS * PARTICLES_PER_PLUME + 1);
    assert.ok(r.draws.some(draw => draw.pipeline.includes('.soft.') && draw.count === 1));
    const state = system(scene).debug!;
    for (let emitter = 0; emitter < PLUME_EMITTERS; emitter++) {
      const shared = plumeRecords(spec.sources, emitter);
      for (const particle of [0, 1, 123, PARTICLES_PER_PLUME - 1]) {
        const o = (emitter * PARTICLES_PER_PLUME + particle) * PARTICLE_RECORD_FLOATS;
        const record = state.records[0];
        assert.deepEqual([record[o], record[o + 1], record[o + 2], record[o + 5]], [...shared.subarray(particle * 4, particle * 4 + 4)]);
      }
    }
    for (const tick of [60, 180, 420, 60, 960]) {
      binding.sync(tick);
      frame(r, scene);
      checkS5Frame(binding.work(), tick, true);
      assert.equal(r.engine.stats.particles.spawned, 0);
      assert.equal(r.engine.stats.particles.live, PLUME_EMITTERS * PARTICLES_PER_PLUME + 1);
    }
  } finally { r.engine.destroy(); r.fake.restore(); }
});

test('a scene without particles compiles, allocates and draws nothing of them', async () => {
  const r = await rig();
  const plain = await r.engine.createScene(content());
  assert.equal(plain.particles, null);
  assert.equal(plain.internal.effects, null);
  for (let f = 0; f < 3; f++) frame(r, plain);
  assert.equal(r.draws.length, 0);
  assert.equal(r.writes.length, 0);
  assert.deepEqual(r.engine.stats.particles, { emitters: 0, live: 0, drawn: 0, spawned: 0, dropped: 0, sorted: 0, draws: 0, uploadBytes: 0 });
  assert.equal(r.engine.stats.cpuMs.particles, 0);
  assert.equal(r.engine.stats.opaqueColor, 0);
  r.engine.destroy(); r.fake.restore();
});

test('the stream spawns rate × dt a frame, uploads only the new records, one write or two across the wrap', async () => {
  const r = await rig();
  // 2.5 particles a frame living 2.4 frames: the ring of 8 never fills.
  const scene = await r.engine.createScene(content(), { particles: [{ ...fire, rate: 150, life: 0.04 }] });
  const p = scene.particles!;
  const e = p.addEmitter('fire');
  assert.ok(e > 0);
  const recordBytes = PARTICLE_RECORD_FLOATS * 4;
  let head = 0, wraps = 0;
  for (let f = 0; f < 40; f++) {
    frame(r, scene);
    const spawned = r.engine.stats.particles.spawned;
    // 150 / 60 = 2.5 a frame: 2 and 3 alternately.
    assert.ok(spawned === 2 || spawned === 3, `frame ${f}: ${spawned}`);
    const recs = r.writes.filter(w => w.label === 'particles.fire.records');
    const total = recs.reduce((n, w) => n + w.size, 0);
    assert.equal(total, spawned * recordBytes);
    // Ring positions written: from head mod 8, wrapping into position 0 when they pass the end.
    const start = head % 8;
    if (start + spawned > 8) {
      wraps++;
      assert.equal(recs.length, 2);
      assert.deepEqual(recs.map(w => w.offset), [start * recordBytes, 0]);
    } else {
      assert.equal(recs.length, 1);
      assert.equal(recs[0].offset, start * recordBytes);
    }
    head += spawned;
  }
  assert.ok(wraps > 5);
  r.engine.destroy(); r.fake.restore();
});

test('the draw\'s instances map, through the shader\'s index arithmetic, onto exactly the live window of the ring', async () => {
  const r = await rig();
  const scene = await r.engine.createScene(content(), { particles: [{ ...fire, capacity: 16, maxEmitters: 3, rate: 300, life: [0.03, 0.06] }] });
  const p = scene.particles!;
  const a = p.addEmitter('fire', { position: [-1, 1, 0] }), b = p.addEmitter('fire', { position: [1, 1, 0] });
  assert.ok(a > 0 && b > 0);
  const st = system(scene).debug!;
  let wrapped = 0;
  for (let f = 0; f < 50; f++) {
    frame(r, scene);
    assert.equal(r.draws.length, 2);
    for (const d of r.draws) {
      assert.equal(d.vertices, 4);
      // The vertex shader: slot = ii / (2 cap); local = ii − slot · 2 cap; ring = local mod cap.
      const cap = 16, span = 2 * cap;
      const rings = new Set<number>();
      let local = -1;
      for (let ii = d.first; ii < d.first + d.count; ii++) {
        const s = Math.floor(ii / span), l = ii - s * span;
        if (local < 0) local = s; else assert.equal(s, local, 'one emitter per draw');
        rings.add(l >= cap ? l - cap : l);
        if (l >= cap) wrapped++;
      }
      // They are the window [tail, head) of that emitter's ring, each once.
      const slot = local + 1, window = new Set<number>();
      for (let i = st.tail[slot]; i < st.head[slot]; i++) window.add(i % cap);
      assert.deepEqual([...rings].sort((x, y) => x - y), [...window].sort((x, y) => x - y));
      assert.equal(rings.size, d.count);
    }
  }
  assert.ok(wrapped > 0, 'windows across the wrap were drawn');
  r.engine.destroy(); r.fake.restore();
});

test('bursts spawn in the next frame; beyond the ring they are dropped and counted', async () => {
  const r = await rig();
  const scene = await r.engine.createScene(content(), { particles: [fire] });
  const p = scene.particles!;
  const e = p.addEmitter('fire');
  frame(r, scene);
  assert.equal(r.engine.stats.particles.spawned, 0);
  p.burst(e, 5);
  frame(r, scene);
  assert.equal(r.engine.stats.particles.spawned, 5);
  assert.equal(r.engine.stats.particles.live, 5);
  assert.equal(r.engine.stats.particles.drawn, 5);
  p.burst(e, 10);
  frame(r, scene);
  // Room for 3 more of the ring's 8.
  assert.equal(r.engine.stats.particles.spawned, 3);
  assert.equal(r.engine.stats.particles.dropped, 7);
  assert.equal(r.engine.stats.particles.live, 8);
  // After a lifetime (1 s) every particle is gone and the window is empty.
  for (let f = 0; f < 62; f++) frame(r, scene);
  assert.equal(r.engine.stats.particles.live, 0);
  assert.equal(r.engine.stats.particles.drawn, 0);
  assert.equal(r.draws.length, 0);
  p.burst(e, 8);
  frame(r, scene);
  assert.equal(r.engine.stats.particles.spawned, 8);
  r.engine.destroy(); r.fake.restore();
});

test('the live count holds at any frame time: 30 Hz, the clock\'s 0.1 s steps, a fast time scale', async () => {
  for (const dt of [1 / 30, 0.1]) {
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: dt });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 8, 0, 1, 0);
    const scene = await engine.createScene(content(), { particles: [{ name: 'k', capacity: 400, life: 2, size: 0.1 }] });
    const p = scene.particles!;
    const e = p.addEmitter('k');
    let t = 0;
    const step = (): void => engine.frame(scene, camera, (t += 1000 * dt));
    step();
    p.burst(e, 300);
    step();
    // Every particle lives 2 s: all of them are counted until then, none after.
    for (let age = dt; age < 2 - 2 * dt; age += dt) {
      assert.equal(engine.stats.particles.live, 300, `dt ${dt}, age ${age.toFixed(3)}`);
      step();
    }
    for (let k = 0; k < Math.ceil(0.2 / dt) + 2; k++) step();
    assert.equal(engine.stats.particles.live, 0);
    // The same with the particle clock running five times as fast.
    p.timeScale = 5;
    p.burst(e, 100);
    step();
    assert.equal(engine.stats.particles.live, 100);
    engine.destroy(); fake.restore();
  }
});

test('emitter handles: the §15 shape, dead at removal, the slot draining or freed at once, reused oldest first', async () => {
  const r = await rig();
  const scene = await r.engine.createScene(content(), { particles: [fire] });
  const p = scene.particles!;
  const a = p.addEmitter('fire'), b = p.addEmitter('fire');
  assert.ok(a > 0 && b > 0 && a !== b);
  assert.equal(p.addEmitter('fire'), 0, 'maxEmitters 2: no third');
  assert.equal(p.emitters, 2);
  p.burst(a, 4); p.burst(b, 4);
  frame(r, scene);
  assert.equal(r.engine.stats.particles.live, 8);
  // Removal drains: the handle is dead, the particles live on, the slot is busy until they die.
  assert.equal(p.removeEmitter(a), true);
  assert.equal(p.isEmitterAlive(a), false);
  assert.equal(p.removeEmitter(a), false);
  p.burst(a, 3); p.setEmitterRate(a, 100); p.setEmitterPosition(a, 1, 2, 3);
  frame(r, scene);
  assert.equal(r.engine.stats.particles.spawned, 0, 'a dead handle does nothing');
  assert.equal(r.engine.stats.particles.live, 8);
  assert.equal(p.emitters, 2);
  assert.equal(p.addEmitter('fire'), 0, 'the drained slot is still busy');
  // Immediate removal: the particles vanish and the slot is free now.
  p.removeEmitter(b, true);
  assert.equal(p.emitters, 1);
  frame(r, scene);
  assert.equal(r.engine.stats.particles.live, 4);
  const mask = system(scene).debug!.slotMask;
  const c = p.addEmitter('fire');
  assert.ok(c > 0 && c !== b, 'reused slot, new generation');
  assert.equal(c & mask, b & mask, 'b\'s slot was the one free');
  // After a's particles die its slot frees itself.
  for (let f = 0; f < 62; f++) frame(r, scene);
  assert.equal(r.engine.stats.particles.live, 0);
  assert.equal(p.emitters, 1);
  const d = p.addEmitter('fire');
  assert.equal(d & mask, a & mask);
  assert.equal(p.isEmitterAlive(a), false, 'a stale handle stays dead after its slot is reused');
  assert.equal(p.isEmitterAlive(d), true);
  assert.throws(() => p.addEmitter('smoke'), /no particle kind named smoke/);
  r.engine.destroy(); r.fake.restore();
});

test('an emitter attached to an instance follows it, inherits its velocity, and is removed with it', async () => {
  const r = await rig();
  const scene = await r.engine.createScene(content(), { particles: [{ ...fire, capacity: 512, rate: 600, inherit: 1, life: 0.5 }] });
  const p = scene.particles!;
  const cube = scene.spawn('cube');
  scene.setTransform(cube, 2, 1, 0, 0, 0, 0, 1, 1);
  const e = p.addEmitter('fire', { attach: cube, offset: [0, 0.5, 0] });
  frame(r, scene);
  // Move the cube 0.1 m along x a frame: 6 m/s.
  for (let f = 1; f <= 10; f++) {
    scene.setTransform(cube, 2 + 0.1 * f, 1, 0, 0, 0, 0, 1, 1);
    frame(r, scene);
  }
  // The records the CPU kept: the last particles start near the cube, with its velocity.
  const rec = recordsOf(scene, 0);
  const last = latest(scene, 0, e);
  const o = last * PARTICLE_RECORD_FLOATS;
  assert.ok(Math.abs(rec[o] - 3) < 0.11 && Math.abs(rec[o + 1] - 1.5) < 1e-6, `start ${rec[o]}, ${rec[o + 1]}`);
  assert.ok(Math.abs(rec[o + 4] - 6) < 1e-3, `inherited velocity ${rec[o + 4]}`);
  scene.despawn(cube);
  frame(r, scene);
  assert.equal(p.isEmitterAlive(e), false, 'removed with its instance');
  assert.equal(r.engine.stats.particles.spawned, 0);
  assert.ok(r.engine.stats.particles.live > 0, 'its particles live on');
  r.engine.destroy(); r.fake.restore();
});

/** The CPU copy of a kind's records (internal: the system's state through its prepare closure is private, so read the GPU-bound copy). */
function recordsOf(scene: Scene, kind: number): Float32Array {
  return system(scene).debug!.records[kind];
}

/** Ring index (within the kind) of the newest particle of an emitter. */
function latest(scene: Scene, kind: number, emitter: number): number {
  const d = system(scene).debug!;
  const slot = emitter & d.slotMask;
  const cap = d.kinds[kind].capacity;
  return d.localOf[slot] * cap + ((d.head[slot] - 1) % cap);
}

test('a sorted kind draws each emitter\'s live particles far to near (along the view axis under orthographic), and only they are drawn', async () => {
  const r = await rig();
  const smoke: ParticleKindDesc = {
    name: 'smoke', capacity: 200, maxEmitters: 1, rate: 120, life: [1, 2], speed: [0.5, 2], spread: 1.2, size: 0.5, gravity: [0, 0.5, 0], drag: 0.3,
    blend: 'premultiplied', sort: true,
  };
  const scene = await r.engine.createScene(content(), { particles: [smoke] });
  const p = scene.particles!;
  p.addEmitter('smoke', { position: [0, 0.5, 0] });
  let orderWrites = 0;
  for (let f = 0; f < 150; f++) {
    frame(r, scene);
    orderWrites += r.writes.filter(w => w.label === 'particles.smoke.order').length;
  }
  const s = r.engine.stats.particles;
  assert.equal(r.draws.length, 1);
  assert.equal(r.draws[0].count, s.drawn);
  assert.ok(s.sorted >= s.drawn && s.drawn > 100);
  assert.ok(orderWrites >= 140);
  // The uploaded order, re-placed with the mirror: `metric` of the particle never rises along it.
  const d = system(scene).debug!;
  const io = new Float64Array(MOTION_IO);
  const check = (drawn: number, metric: (x: number, y: number, z: number) => number, what: string): void => {
    const order = d.order[0]!, rec = d.records[0], spawned = d.spawned[0];
    let last = Infinity;
    for (let j = 0; j < drawn; j++) {
      const ring = order[j], o = ring * PARTICLE_RECORD_FLOATS;
      let h = new Uint32Array(rec.buffer, o * 4 + 28, 1)[0];
      for (let k = 0; k < 6; k++) h = pcg(h);
      particleMotion(io, d.kinds[0].motion, rec[o], rec[o + 1], rec[o + 2], rec[o + 4], rec[o + 5], rec[o + 6], d.now - spawned[ring], h);
      const m = metric(io[0], io[1], io[2]);
      assert.ok(m <= last + 1e-4, `${what}, order ${j}: ${m} after ${last}`);
      last = m;
    }
  };
  const eye = r.camera.position;
  check(s.drawn, (x, y, z) => Math.hypot(x - eye[0], y - eye[1], z - eye[2]), 'distance to the camera');
  // Under an orthographic camera every view ray is parallel: the order follows depth along the view axis.
  r.camera.projection = 'orthographic';
  for (let f = 0; f < 3; f++) frame(r, scene);
  const v = r.camera.view;
  check(r.engine.stats.particles.drawn, (x, y, z) => -((x - eye[0]) * v[2] + (y - eye[1]) * v[6] + (z - eye[2]) * v[10]), 'depth along the view axis');
  r.engine.destroy(); r.fake.restore();
});

test('soft emitters in view split the main pass on tiers with scene depth; elsewhere they draw without', async () => {
  const soft: ParticleKindDesc = { name: 'mist', capacity: 32, maxEmitters: 1, rate: 60, life: 1, size: 1, blend: 'premultiplied', soft: 0.5 };
  for (const tier of ['high', 'medium', 'low'] as Tier[]) {
    const r = await rig(tier);
    const scene = await r.engine.createScene(content(), { particles: [soft] });
    const ps = system(scene);
    const softPipelines = ps.pipelines.filter(n => n.includes('.soft'));
    const p = scene.particles!;
    const e = p.addEmitter('mist', { position: [0, 1, 0] });
    for (let f = 0; f < 5; f++) frame(r, scene);
    if (tier === 'high') {
      assert.equal(softPipelines.length, 1);
      assert.equal(r.engine.stats.opaqueColor, 1, 'split');
      assert.equal(r.engine.stats.opaqueDepth, 1, 'part A\'s depth made');
      assert.equal(r.engine.stats.opaqueColorBytes, 0, 'soft depth alone needs no opaque colour target');
      assert.ok(r.draws.length === 1 && r.draws[0].pass === 'forward B' && r.draws[0].pipeline.includes('.soft'));
      r.engine.resize(131, 73, 1);
      frame(r, scene);
      assert.equal(r.engine.stats.opaqueDepth, 1, 'soft depth resolves at the new size');
      assert.equal(r.engine.stats.opaqueColorBytes, 0, 'resize still needs no opaque colour target');
      scene.internal.split.show = true;
      frame(r, scene);
      assert.ok(r.engine.stats.opaqueColorBytes > 0, 'an explicit colour request still captures');
      scene.internal.split.show = false;
      // Out of view: no draw, no split, once the box of the last lifetime no longer holds the old start points.
      p.setEmitterPosition(e, 0, 1, 60);
      for (let f = 0; f < 130; f++) frame(r, scene);
      assert.equal(r.draws.length, 0);
      assert.equal(r.engine.stats.opaqueColor, 0);
    } else {
      assert.equal(softPipelines.length, 0, `${tier}: no soft pipeline`);
      assert.equal(r.engine.stats.opaqueColor, 0);
      assert.ok(r.draws.length === 1 && r.draws[0].pass === 'forward' && !r.draws[0].pipeline.includes('.soft'));
    }
    r.engine.destroy(); r.fake.restore();
  }
});

test('emitters are culled with the reach of their particles and drawn far to near', async () => {
  const r = await rig();
  const scene = await r.engine.createScene(content(), { particles: [{ ...fire, capacity: 64, maxEmitters: 3, rate: 60, speed: 1, life: 1 }] });
  const p = scene.particles!;
  const near = p.addEmitter('fire', { position: [0, 1, 4] }), far = p.addEmitter('fire', { position: [0, 1, -20] });
  const behind = p.addEmitter('fire', { position: [0, 1, 30] });
  for (let f = 0; f < 10; f++) frame(r, scene);
  assert.equal(r.draws.length, 2, 'the one behind the camera is not drawn');
  const slotOf = (h: number): number => h & system(scene).debug!.slotMask;
  const drawnSlot = (d: Draw): number => Math.floor(d.first / 128) + 1;
  assert.deepEqual(r.draws.map(drawnSlot), [slotOf(far), slotOf(near)]);
  void behind;
  r.engine.destroy(); r.fake.restore();
});

test('curves: keys sampled at CURVE_SAMPLES points, held before the first key and after the last', () => {
  const k = compileKind({
    name: 'c', capacity: 1, life: 1, size: [1, 2],
    color: [[0.25, 1, 0, 0, 1], [0.75, 0, 0, 1, 0.5]], sizeOverLife: [[0, 0], [1, 3]],
  }, 0, 0, false, false);
  const C = f32Index(ParticleKindStruct, 'colors'), S = f32Index(ParticleKindStruct, 'sizes');
  for (let i = 0; i < CURVE_SAMPLES; i++) {
    const t = i / (CURVE_SAMPLES - 1);
    const s = Math.min(1, Math.max(0, (t - 0.25) / 0.5));
    assert.ok(Math.abs(k.params[C + i * 4] - (1 - s)) < 1e-6);
    assert.ok(Math.abs(k.params[C + i * 4 + 2] - s) < 1e-6);
    assert.ok(Math.abs(k.params[C + i * 4 + 3] - (1 - 0.5 * s)) < 1e-6);
    assert.ok(Math.abs(k.params[S + i] - 3 * t) < 1e-6);
  }
  // A single colour holds over the life.
  const plain = compileKind({ name: 'p', capacity: 1, life: 1, size: 1, color: [2, 1, 0.5, 0.25] }, 0, 0, false, false);
  for (let i = 0; i < CURVE_SAMPLES; i++) assert.deepEqual([...plain.params.subarray(C + i * 4, C + i * 4 + 4)], [2, 1, 0.5, 0.25]);
  // The shader's sampling (curveColor): linear between samples, so a key between samples is approximated within
  // the curve's change over one sample interval.
  assert.ok(1 / (CURVE_SAMPLES - 1) < 0.033);
});

test('validation at load names the kind and the field', () => {
  const bad: [Partial<ParticleKindDesc>, RegExp][] = [
    [{ capacity: 0 }, /capacity/],
    [{ life: 300 }, /life must be above 0 and at most 256/],
    [{ ground: { bounce: 0.5 }, drag: 1 }, /bouncing ground needs drag 0/],
    [{ ground: { bounce: 0.99 } }, /ground.bounce must be in \[0, 0.95\]/],
    [{ sort: true }, /additive particles need no order/],
    [{ texture: 3 }, /texture 3 is not one of the scene's 0 textures/],
    [{ sheet: { columns: 2, rows: 2 } }, /sprite sheet needs a texture/],
    [{ size: undefined }, /size must be given/],
    [{ shape: { kind: 'cone', radius: 1, angle: 2 } }, /angle must be in \[0, π\/2\)/],
    [{ color: [[0.5, 1, 1, 1, 1], [0.2, 1, 1, 1, 1]] }, /key times must rise/],
  ];
  for (const [d, message] of bad) {
    assert.throws(() => compileKind({ name: 'k', capacity: 4, life: 1, size: 1, ...d } as ParticleKindDesc, 2, 0, false, false), (e: Error) => {
      assert.match(e.message, /particle kind 2 \(k\)/);
      assert.match(e.message, message);
      return true;
    });
  }
});

test('the GPU\'s age across the clock\'s period: spawn and now on either side of the wrap', () => {
  // The shader: age = now − t0, + period when negative, both f32 values of the clock modulo the period.
  const wrap = (t: number): number => Math.fround(t - PARTICLE_PERIOD * Math.floor(t / PARTICLE_PERIOD));
  for (const [spawn, at] of [[1023.9, 1024.4], [1023.99, 1025], [2047.5, 2048.25], [5000.123, 5003.5], [100000.01, 100000.51]]) {
    let age = Math.fround(wrap(at) - wrap(spawn));
    if (age < 0) age = Math.fround(age + PARTICLE_PERIOD);
    assert.ok(Math.abs(age - (at - spawn)) < 2.5e-4, `${spawn} → ${at}: ${age}`);
  }
});

for (const lostDeviceNoOps of [false, true]) {
  test(`engine.destroy while a scene's particle pipelines compile (a destroyed device ${lostDeviceNoOps ? 'no-ops' : 'throws'}): createScene rejects, nothing stays`, async () => {
    const fake = installFakeWebGpu({ slowPipelines: true, lostDeviceNoOps });
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      const device = fake.device()! as unknown as { createRenderPipelineAsync: (d: { label?: string }) => Promise<unknown> };
      const make = device.createRenderPipelineAsync.bind(device);
      let particlePipelines = 0;
      device.createRenderPipelineAsync = (d) => { if ((d.label ?? '').startsWith('particles')) particlePipelines++; return make(d); };
      const loading = engine.createScene(content(), { particles: [fire, { name: 'mist', capacity: 8, life: 1, size: 1, blend: 'premultiplied', soft: 1 }] });
      for (let k = 0; k < 200 && particlePipelines === 0; k++) await new Promise(ok => setTimeout(ok, 0));
      assert.ok(particlePipelines > 0, 'the particle pipelines were requested');
      engine.destroy();
      await assert.rejects(loading, /destroyed while the scene was loading/);
      assert.equal(fake.live.size, 0, [...fake.live].map(x => `${x.kind} ${x.label}`).join(', '));
      assert.deepEqual([engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes], [0, 0, 0]);
      // A device that throws once destroyed makes the build fail where it next touches it (the renderer's build alike);
      // the engine reports the destroy, not that error.
    } finally {
      fake.restore();
    }
  });
}

test('teardown: the scene\'s particle buffers are released to the byte; its Particles object is inert', async () => {
  const r = await rig();
  const before = r.engine.stats.bufferBytes;
  const scene = await r.engine.createScene(content(), { particles: [fire, { name: 'smoke', capacity: 100, life: 2, size: 1, blend: 'premultiplied', sort: true, soft: 1 }] });
  const p = scene.particles!;
  const e = p.addEmitter('smoke');
  p.burst(e, 50);
  for (let f = 0; f < 5; f++) frame(r, scene);
  assert.ok(r.engine.stats.bufferBytes > before);
  scene.destroy();
  assert.equal(r.engine.stats.bufferBytes, before);
  assert.equal([...r.fake.live].filter(o => o.label.startsWith('particles')).length, 0);
  assert.equal(p.isEmitterAlive(e), false);
  assert.equal(p.emitters, 0);
  p.burst(e, 5); p.setEmitterTransform(e, 0, 0, 0, 0, 0, 0, 1);
  assert.throws(() => p.addEmitter('smoke'), /scene was destroyed/);
  r.engine.destroy();
  assert.equal(r.fake.misuse.length, 0);
  r.fake.restore();
});
