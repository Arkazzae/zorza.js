// Particles (ARCHITECTURE §18). A scene declares kinds of emitter when it is built (SceneOptions.particles: what
// decides a pipeline and a parameter block), so every pipeline and buffer exists before its first frame; emitters of
// those kinds are added and removed at run time without compiling or allocating anything. Each emitter owns a ring
// of `capacity` particles in its kind's record buffer. A frame spawns new particles on the CPU (rate, bursts, the
// spawn shape, the velocity cone, the emitter's own velocity) and uploads only their records; the vertex shader
// computes where every live particle is in closed form (shaders/particles.wgsl.ts), so a particle that is alive costs
// no JavaScript. Only emitters of sorted kinds are placed and sorted on the CPU every frame, far to near.
//
// The draw of an emitter is one instanced draw of its window [tail, head): tail moves past particles older than the
// kind's longest life, so a particle whose own life is shorter is drawn as a degenerate quad until then. Emitters are
// culled against the camera with the box of their particles' start points over the last two lifetimes, grown by the
// farthest a particle can travel, and drawn far to near by the centre of that box, after the scene's blended items.
//
// The particle clock is the scene's (Particles.time, scaled by Particles.timeScale, so a game or a test can hold it),
// kept in double precision and sent to the GPU modulo PARTICLE_PERIOD with each spawn time, so motion keeps 0.12 ms
// steps however long the game runs. Handles follow ARCHITECTURE §15 (src/core/handle.ts).

import { EngineError, fail } from '../core/assert.ts';
import { handleSplit, nextGeneration } from '../core/handle.ts';
import { PARTICLE_RECORD_FLOATS, ParticleFrameStruct } from '../../shaders/particles.wgsl.ts';
import { liveSlot, type DynamicSet } from '../render/dynamic-draws.ts';
import type { FrameTime, Renderer, RenderScene, SceneEffects } from '../render/renderer.ts';
import type { RenderTargets } from '../render/targets.ts';
import type { ParticleStats } from '../render/stats.ts';
import { createKeySorter, sortKeys, type KeySorter } from '../render/sort.ts';
import type { Camera } from '../scene/camera.ts';
import { compileKind, MAX_LIFE, PARTICLE_PERIOD, SHAPE_BOX, SHAPE_CONE, SHAPE_DISC, SHAPE_SPHERE, type Kind, type ParticleKindDesc } from './particle-kinds.ts';
import { createParticleGpu, depthGroupFor, softCapable, type ParticleGpu } from './particle-gpu.ts';
import { MOTION_IO, particleMotionIo, pcg, unit } from './particle-motion.ts';

export type { ParticleKindDesc, ParticleRange, ParticleShape, ParticleColorKey, ParticleSizeKey } from './particle-kinds.ts';

/** How an emitter starts (Particles.addEmitter). */
export interface EmitterOptions {
  /** Particles per second (default the kind's rate). */
  readonly rate?: number;
  /** World position and rotation (unit quaternion [x, y, z, w]); default the origin, unrotated. */
  readonly position?: ArrayLike<number>;
  readonly rotation?: ArrayLike<number>;
  /** Follow this scene instance (a handle), at `offset` in its frame: [px, py, pz] or [px, py, pz, qx, qy, qz, qw]. */
  readonly attach?: number;
  readonly offset?: ArrayLike<number>;
}

/**
 * A scene's particles (Scene.particles): its kinds, declared in SceneOptions.particles, and the emitters of those
 * kinds, added and removed at any time. Emitter handles have the §15 shape; 0 is never a live handle, and every call
 * with a dead handle does nothing. Allocation-free.
 */
export interface Particles {
  /** The kinds' names, in SceneOptions.particles order. */
  readonly kinds: readonly string[];
  /** The index of a kind by name (an EngineError for an unknown name). */
  kindIndex(name: string): number;
  /**
   * Adds an emitter of a kind (index or name) and returns its handle, or 0 when every emitter of the kind is in use
   * (its maxEmitters; a removed emitter is in use until its last particle dies, unless it was removed at once).
   */
  addEmitter(kind: number | string, options?: EmitterOptions): number;
  /**
   * Removes an emitter: its handle is dead at once and it spawns nothing more. Its particles live out their lives
   * (its slot is free when the last one dies), or with `immediate` vanish now and the slot is free now.
   */
  removeEmitter(emitter: number, immediate?: boolean): boolean;
  isEmitterAlive(emitter: number): boolean;
  /**
   * Moves the emitter (position, unit quaternion). New particles start along the path from its last position, and
   * inherit its velocity (the move over the frame's time) by the kind's `inherit`; the first call after addEmitter
   * places it without a path.
   */
  setEmitterTransform(emitter: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number): void;
  setEmitterPosition(emitter: number, px: number, py: number, pz: number): void;
  /** Particles per second from now on (0 stops the stream; bursts still spawn). */
  setEmitterRate(emitter: number, rate: number): void;
  /** Stops the stream (setEmitterRate(emitter, 0)); the particles alive finish their lives. */
  stopEmitter(emitter: number): void;
  /** Spawns `count` particles at once in the next frame, at the emitter's position. */
  burst(emitter: number, count: number): void;
  /**
   * Makes the emitter follow an instance of the scene at `offset` ([px, py, pz] or with a rotation [qx, qy, qz, qw]
   * after it) in the instance's frame (scaled by its uniform scale). When the instance is removed, the emitter is
   * removed too, its particles living out their lives. False for a dead emitter or instance.
   */
  attachEmitter(emitter: number, instance: number, offset?: ArrayLike<number>): boolean;
  /** Stops following; the emitter stays where it is. */
  detachEmitter(emitter: number): boolean;
  /** Multiplies the frame time the particle clock advances by (default 1; 0 holds every particle where it is and spawns nothing). */
  timeScale: number;
  /** The particle clock (s). */
  readonly time: number;
  /** Emitters that exist (removed ones whose particles still live included). */
  readonly emitters: number;
}

/** Bucket width of the live count (s). */
const BUCKET = 1 / 240;
const FREE = 0;
const LIVE = 1;
const DRAINING = 2;
/** Emitter pose: position, rotation. */
const POSE = 7;
/** Per emitter two boxes of start points, the current lifetime's and the last one's: min xyz, max xyz, fastest start speed. */
const BOX = 14;
const EMPTY_MIN = 3e38;

/** The state of a scene's particles (ParticleSystem.debug: tools and tests). */
export interface SystemState {
  readonly device: GPUDevice;
  readonly gpu: ParticleGpu;
  readonly kinds: readonly Kind[];
  readonly dyn: DynamicSet;
  readonly stats: ParticleStats;
  /** Emitter slots 1 … slots. */
  readonly slots: number;
  readonly slotBits: number;
  readonly slotMask: number;
  readonly genLimit: number;
  readonly kindOf: Uint16Array;
  readonly localOf: Uint32Array;
  /** First global slot of each kind. */
  readonly kindBase: Int32Array;
  readonly state: Uint8Array;
  readonly gen: Uint32Array;
  readonly handle: Int32Array;
  /** Particles spawned into the ring since the emitter was made (head) and the first one possibly alive (tail). */
  readonly head: Float64Array;
  readonly tail: Float64Array;
  readonly rate: Float64Array;
  readonly acc: Float64Array;
  readonly bursts: Float64Array;
  readonly pose: Float64Array;
  readonly prev: Float64Array;
  readonly placed: Uint8Array;
  readonly vel: Float64Array;
  readonly attached: Int32Array;
  readonly offset: Float64Array;
  readonly rng: Uint32Array;
  readonly box: Float64Array;
  readonly period: Float64Array;
  /** Free emitters of each kind, oldest first: a ring per kind at kindBase. */
  readonly freeRing: Int32Array;
  readonly freeFirst: Int32Array;
  readonly freeCount: Int32Array;
  /** Emitters that exist, dense, and each one's index in it. */
  readonly list: Int32Array;
  readonly listIndex: Int32Array;
  listCount: number;
  /** CPU copies of each kind's records, and their spawn times in double precision. */
  readonly records: Float32Array[];
  readonly recordBits: Uint32Array[];
  readonly spawned: Float64Array[];
  /** Sorted kinds: the order uploaded, per emitter at local × capacity. */
  readonly order: (Uint32Array | null)[];
  readonly sorter: KeySorter | null;
  /** This frame's draws: emitter, first instance, instance count, distance². */
  readonly drawSlot: Int32Array;
  readonly drawFirst: Uint32Array;
  readonly drawCount: Uint32Array;
  readonly drawDist: Float64Array;
  drawN: number;
  /** Live count: particles per bucket of death time, the last bucket passed, and the count. */
  readonly buckets: Uint32Array;
  bucketDone: number;
  live: number;
  now: number;
  serial: number;
  readonly clockData: Float32Array;
  /** Scratch: particleMotionIo's input and output, and the axes across a direction (spawnOne). */
  readonly io: Float64Array;
  /**
   * Scratch: spawnOne's two fractional arguments (how far back along the frame's path, the spawn time), passed
   * through an array because V8 boxes a fractional number passed to a call it does not inline.
   */
  readonly args: Float64Array;
  /** Scratch of drawRandoms: RANDOMS uniforms in [0, 1), then the particle's seed and the first hash of it (u32 in `hashes`). */
  readonly rnd: Float64Array;
  readonly hashes: Uint32Array;
}

/** Uniforms a spawn draws: start point 0–2, cone 3–4, speed 5. */
const RANDOMS = 6;

/** A scene's particles: the renderer's hook (SceneEffects) and the game's API. */
export interface ParticleSystem extends SceneEffects {
  readonly api: Particles;
  /** The kinds as compiled (tools and tests). */
  readonly kinds: readonly Kind[];
  /** Pipeline names its kinds use (tools and tests). */
  readonly pipelines: readonly string[];
  /** Its state (tools and tests), null once released. */
  readonly debug: SystemState | null;
  /** Drops every reference to the scene's objects (scene.destroy; the GPU objects are the scene scope's). */
  release(): void;
}

/**
 * Builds a scene's particles from its kinds (load time: compiles their pipelines, creates their buffers in the
 * scene's scope). Fails with an EngineError naming the kind and field on a description it cannot draw.
 */
export async function createParticles(r: Renderer, rs: RenderScene, descs: readonly ParticleKindDesc[]): Promise<ParticleSystem> {
  if (!Array.isArray(descs)) fail('SceneOptions.particles must be an array of particle kinds');
  if (descs.length === 0) fail('SceneOptions.particles must declare at least one kind');
  const soft = softCapable(r);
  const kinds = descs.map((d, i) => compileKind(d, i, rs.textures.length, rs.fog !== null, soft));
  const names = new Set<string>();
  for (const k of kinds) {
    if (names.has(k.name)) fail(`SceneOptions.particles: two kinds are named ${k.name}`);
    names.add(k.name);
  }
  const slots = kinds.reduce((n, k) => n + k.maxEmitters, 0);
  const split = handleSplit(slots);
  const gpu = await createParticleGpu(r, rs, kinds);
  const kindBase = new Int32Array(kinds.length);
  const kindOf = new Uint16Array(slots + 1), localOf = new Uint32Array(slots + 1);
  const freeRing = new Int32Array(slots + 1), freeFirst = new Int32Array(kinds.length), freeCount = new Int32Array(kinds.length);
  let base = 1;
  for (const k of kinds) {
    kindBase[k.index] = base;
    for (let e = 0; e < k.maxEmitters; e++) { kindOf[base + e] = k.index; localOf[base + e] = e; freeRing[base + e] = e; }
    freeCount[k.index] = k.maxEmitters;
    base += k.maxEmitters;
  }
  const sortedCapacity = kinds.reduce((n, k) => (k.features.sorted ? Math.max(n, k.capacity) : n), 0);
  const maxLife = kinds.reduce((n, k) => Math.max(n, k.lifeMax), 0);
  const st: SystemState = {
    device: r.device, gpu, kinds, dyn: rs.dynamic, stats: r.stats.particles,
    slots, slotBits: split.slotBits, slotMask: (1 << split.slotBits) - 1, genLimit: split.genLimit,
    kindOf, localOf, kindBase,
    state: new Uint8Array(slots + 1), gen: new Uint32Array(slots + 1), handle: new Int32Array(slots + 1),
    head: new Float64Array(slots + 1), tail: new Float64Array(slots + 1),
    rate: new Float64Array(slots + 1), acc: new Float64Array(slots + 1), bursts: new Float64Array(slots + 1),
    pose: new Float64Array((slots + 1) * POSE), prev: new Float64Array((slots + 1) * 3), placed: new Uint8Array(slots + 1),
    vel: new Float64Array((slots + 1) * 3), attached: new Int32Array(slots + 1), offset: new Float64Array((slots + 1) * POSE),
    rng: new Uint32Array(slots + 1), box: new Float64Array((slots + 1) * BOX), period: new Float64Array(slots + 1),
    freeRing, freeFirst, freeCount,
    list: new Int32Array(slots), listIndex: new Int32Array(slots + 1).fill(-1), listCount: 0,
    records: kinds.map(k => new Float32Array(k.maxEmitters * k.capacity * PARTICLE_RECORD_FLOATS)),
    recordBits: [], spawned: kinds.map(k => new Float64Array(k.maxEmitters * k.capacity)),
    order: kinds.map(k => (k.features.sorted ? new Uint32Array(k.maxEmitters * k.capacity) : null)),
    sorter: sortedCapacity > 0 ? createKeySorter(sortedCapacity) : null,
    drawSlot: new Int32Array(slots), drawFirst: new Uint32Array(slots), drawCount: new Uint32Array(slots), drawDist: new Float64Array(slots), drawN: 0,
    buckets: new Uint32Array(Math.ceil(Math.min(maxLife, MAX_LIFE) / BUCKET) + 4), bucketDone: 0, live: 0,
    now: 0, serial: 0,
    clockData: new Float32Array(ParticleFrameStruct.size / 4), io: new Float64Array(MOTION_IO), args: new Float64Array(2),
    rnd: new Float64Array(RANDOMS + 1), hashes: new Uint32Array(8),
  };
  for (const rec of st.records) st.recordBits.push(new Uint32Array(rec.buffer));
  return makeSystem(st, gpu.pipelineNames);
}

function makeSystem(initial: SystemState, pipelines: readonly string[]): ParticleSystem {
  let s: SystemState | null = initial;
  const kindNames = initial.kinds.map(k => k.name);
  let timeScale = 1;

  const slotOf = (st: SystemState, h: number): number => {
    const slot = h & st.slotMask;
    return h > 0 && slot >= 1 && slot <= st.slots && st.handle[slot] === h && st.state[slot] === LIVE ? slot : -1;
  };

  const kindIndex = (name: string): number => {
    const i = kindNames.indexOf(name);
    if (i < 0) throw new EngineError(`no particle kind named ${name} (have ${kindNames.join(', ')})`);
    return i;
  };

  const api: Particles = {
    kinds: kindNames,
    kindIndex,
    get timeScale() { return timeScale; },
    set timeScale(v: number) { timeScale = Number.isFinite(v) && v >= 0 ? v : timeScale; },
    get time() { return s !== null ? s.now : 0; },
    get emitters() { return s !== null ? s.listCount : 0; },
    addEmitter(kind, options) {
      const st = s ?? fail('addEmitter: the scene was destroyed');
      const k = typeof kind === 'string' ? kindIndex(kind) : kind;
      if (!(Number.isInteger(k) && k >= 0 && k < st.kinds.length)) fail(`addEmitter: no particle kind ${kind}`);
      if (st.freeCount[k] === 0) return 0;
      const local = st.freeRing[st.kindBase[k] + st.freeFirst[k]];
      st.freeFirst[k] = (st.freeFirst[k] + 1) % st.kinds[k].maxEmitters;
      st.freeCount[k]--;
      const slot = st.kindBase[k] + local;
      const g = nextGeneration(st.gen[slot], st.genLimit);
      st.gen[slot] = g;
      const h = g * (st.slotMask + 1) + slot;
      st.handle[slot] = h;
      st.state[slot] = LIVE;
      st.head[slot] = 0; st.tail[slot] = 0;
      st.rate[slot] = options?.rate ?? st.kinds[k].rate;
      if (!(Number.isFinite(st.rate[slot]) && st.rate[slot] >= 0)) st.rate[slot] = 0;
      st.acc[slot] = 0; st.bursts[slot] = 0;
      const p = slot * POSE, pos = options?.position, rot = options?.rotation;
      st.pose[p] = pos ? pos[0] : 0; st.pose[p + 1] = pos ? pos[1] : 0; st.pose[p + 2] = pos ? pos[2] : 0;
      st.pose[p + 3] = rot ? rot[0] : 0; st.pose[p + 4] = rot ? rot[1] : 0; st.pose[p + 5] = rot ? rot[2] : 0; st.pose[p + 6] = rot ? rot[3] : 1;
      st.placed[slot] = 0;
      st.vel[slot * 3] = 0; st.vel[slot * 3 + 1] = 0; st.vel[slot * 3 + 2] = 0;
      st.attached[slot] = 0;
      st.rng[slot] = pcg(Math.imul(++st.serial, 0x9e3779b9) >>> 0);
      emptyBox(st, slot, 0); emptyBox(st, slot, 7);
      st.period[slot] = st.now;
      st.listIndex[slot] = st.listCount;
      st.list[st.listCount++] = slot;
      if (options?.attach !== undefined && !attach(st, slot, options.attach, options.offset)) {
        // An emitter added on a dead instance starts free, where the options put it.
      }
      return h;
    },
    removeEmitter(h, immediate = false) {
      if (s === null) return false;
      const slot = slotOf(s, h);
      if (slot < 0) return false;
      remove(s, slot, immediate);
      return true;
    },
    isEmitterAlive(h) { return s !== null && slotOf(s, h) >= 0; },
    setEmitterTransform(h, px, py, pz, qx, qy, qz, qw) {
      if (s === null) return;
      const slot = slotOf(s, h);
      if (slot < 0) return;
      const p = slot * POSE, pose = s.pose;
      pose[p] = px; pose[p + 1] = py; pose[p + 2] = pz; pose[p + 3] = qx; pose[p + 4] = qy; pose[p + 5] = qz; pose[p + 6] = qw;
      if (s.placed[slot] === 0) placeNow(s, slot);
    },
    setEmitterPosition(h, px, py, pz) {
      if (s === null) return;
      const slot = slotOf(s, h);
      if (slot < 0) return;
      const p = slot * POSE, pose = s.pose;
      pose[p] = px; pose[p + 1] = py; pose[p + 2] = pz;
      if (s.placed[slot] === 0) placeNow(s, slot);
    },
    setEmitterRate(h, rate) {
      if (s === null) return;
      const slot = slotOf(s, h);
      if (slot >= 0 && Number.isFinite(rate) && rate >= 0) {
        s.rate[slot] = rate;
        if (rate === 0) s.acc[slot] = 0;
      }
    },
    stopEmitter(h) { api.setEmitterRate(h, 0); },
    burst(h, count) {
      if (s === null) return;
      const slot = slotOf(s, h);
      if (slot >= 0 && count > 0) s.bursts[slot] += Math.floor(count);
    },
    attachEmitter(h, instance, offset) {
      if (s === null) return false;
      const slot = slotOf(s, h);
      return slot >= 0 && attach(s, slot, instance, offset);
    },
    detachEmitter(h) {
      if (s === null) return false;
      const slot = slotOf(s, h);
      if (slot < 0 || s.attached[slot] === 0) return false;
      s.attached[slot] = 0;
      return true;
    },
  };

  const system: ParticleSystem = {
    api,
    kinds: initial.kinds,
    pipelines,
    wantsDepth: false, draws: 0, triangles: 0, uploadBytes: 0, ms: 0,
    prepare(camera: Camera, t: FrameTime): void {
      if (s === null) return;
      const t0 = performance.now();
      s.args[0] = t.dt * timeScale;
      prepareFrame(s, system as Mutable, camera);
      (system as Mutable).ms = performance.now() - t0;
    },
    encode(p: GPURenderPassEncoder, targets: RenderTargets, depth: boolean): void {
      if (s !== null) encodeDraws(s, p, targets, depth);
    },
    release(): void {
      s = null;
    },
    get debug() { return s; },
  };
  return system;
}

type Mutable = { -readonly [K in keyof SceneEffects]: SceneEffects[K] };

function emptyBox(st: SystemState, slot: number, at: number): void {
  const b = slot * BOX + at;
  st.box[b] = EMPTY_MIN; st.box[b + 1] = EMPTY_MIN; st.box[b + 2] = EMPTY_MIN;
  st.box[b + 3] = -EMPTY_MIN; st.box[b + 4] = -EMPTY_MIN; st.box[b + 5] = -EMPTY_MIN;
  st.box[b + 6] = 0;
}

/** The first placement: no path from the origin, no velocity. */
function placeNow(st: SystemState, slot: number): void {
  const p = slot * POSE, q = slot * 3;
  st.prev[q] = st.pose[p]; st.prev[q + 1] = st.pose[p + 1]; st.prev[q + 2] = st.pose[p + 2];
  st.vel[q] = 0; st.vel[q + 1] = 0; st.vel[q + 2] = 0;
  st.placed[slot] = 1;
}

function attach(st: SystemState, slot: number, instance: number, offset: ArrayLike<number> | undefined): boolean {
  if (liveSlot(st.dyn, instance) < 0) return false;
  st.attached[slot] = instance;
  const o = slot * POSE, off = st.offset;
  off[o] = offset && offset.length >= 3 ? offset[0] : 0;
  off[o + 1] = offset && offset.length >= 3 ? offset[1] : 0;
  off[o + 2] = offset && offset.length >= 3 ? offset[2] : 0;
  const rotated = offset !== undefined && offset.length >= 7;
  off[o + 3] = rotated ? offset[3] : 0; off[o + 4] = rotated ? offset[4] : 0; off[o + 5] = rotated ? offset[5] : 0; off[o + 6] = rotated ? offset[6] : 1;
  followInstance(st, slot);
  if (st.placed[slot] === 0) placeNow(st, slot);
  return true;
}

/** Writes an attached emitter's pose from its instance's transform; false when the instance is gone. */
function followInstance(st: SystemState, slot: number): boolean {
  const inst = liveSlot(st.dyn, st.attached[slot]);
  if (inst < 0) return false;
  const t = st.dyn.transforms, i = inst * 8, o = slot * POSE, off = st.offset, pose = st.pose;
  const sc = t[i + 3], qx = t[i + 4], qy = t[i + 5], qz = t[i + 6], qw = t[i + 7];
  // Position: instance position + its rotation of the scaled offset.
  const vx = off[o] * sc, vy = off[o + 1] * sc, vz = off[o + 2] * sc;
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  pose[o] = t[i] + vx + qw * tx + (qy * tz - qz * ty);
  pose[o + 1] = t[i + 1] + vy + qw * ty + (qz * tx - qx * tz);
  pose[o + 2] = t[i + 2] + vz + qw * tz + (qx * ty - qy * tx);
  // Rotation: instance rotation · offset rotation.
  const bx = off[o + 3], by = off[o + 4], bz = off[o + 5], bw = off[o + 6];
  pose[o + 3] = qw * bx + qx * bw + qy * bz - qz * by;
  pose[o + 4] = qw * by - qx * bz + qy * bw + qz * bx;
  pose[o + 5] = qw * bz + qx * by - qy * bx + qz * bw;
  pose[o + 6] = qw * bw - qx * bx - qy * by - qz * bz;
  return true;
}

/** Takes a particle that dies at `death` out of the live count, unless its bucket is passed already. */
function countDeath(st: SystemState, death: number): void {
  const b = Math.floor(death / BUCKET);
  if (b <= st.bucketDone) return;
  const i = b % st.buckets.length;
  if (st.buckets[i] > 0) { st.buckets[i]--; st.live--; }
}

/** Takes an emitter out of the game's hands: draining until its last particle dies, or freed now. */
function remove(st: SystemState, slot: number, immediate: boolean): void {
  st.handle[slot] = 0;
  st.attached[slot] = 0;
  st.bursts[slot] = 0;
  if (immediate) {
    const k = st.kinds[st.kindOf[slot]], cap = k.capacity, base = st.localOf[slot] * cap, spawned = st.spawned[k.index], bits = st.recordBits[k.index];
    for (let i = st.tail[slot]; i < st.head[slot]; i++) {
      const r = base + (i % cap);
      countDeath(st, spawned[r] + k.lifeMin + (k.lifeMax - k.lifeMin) * unit(pcg(bits[r * PARTICLE_RECORD_FLOATS + 7])));
    }
    st.tail[slot] = st.head[slot];
    free(st, slot);
  } else {
    st.state[slot] = DRAINING;
  }
}

function free(st: SystemState, slot: number): void {
  st.state[slot] = FREE;
  st.handle[slot] = 0;
  const k = st.kindOf[slot], max = st.kinds[k].maxEmitters;
  st.freeRing[st.kindBase[k] + (st.freeFirst[k] + st.freeCount[k]) % max] = st.localOf[slot];
  st.freeCount[k]++;
  // Out of the dense list: the last one takes its place.
  const at = st.listIndex[slot], last = st.list[--st.listCount];
  st.list[at] = last; st.listIndex[last] = at;
  st.listIndex[slot] = -1;
}

/**
 * The randoms of one spawn from the emitter's stream (a Weyl sequence through the PCG hash): RANDOMS uniforms into
 * st.rnd, the particle's seed into st.hashes[0] and the first hash of the seed (its lifetime) into st.hashes[1], and
 * that lifetime's share into st.rnd[RANDOMS]. The hash is written out here rather than called: a call V8 does not
 * inline would box every u32 above 2^30 and every fraction it returns, per particle.
 */
function drawRandoms(st: SystemState, slot: number): void {
  let w = st.rng[slot];
  const rnd = st.rnd, hashes = st.hashes;
  for (let i = 0; i <= RANDOMS; i++) {
    w = (w + 0x9e3779b9) >>> 0;
    const state = (Math.imul(w, 747796405) + 2891336453) >>> 0;
    const word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
    const h = ((word >>> 22) ^ word) >>> 0;
    if (i < RANDOMS) rnd[i] = (h >>> 8) / 16777216;
    else hashes[0] = h;
  }
  st.rng[slot] = w;
  // h0 = pcg(seed): the shader's lifetime random.
  const state = (Math.imul(hashes[0], 747796405) + 2891336453) >>> 0;
  const word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
  const h0 = ((word >>> 22) ^ word) >>> 0;
  hashes[1] = h0;
  rnd[RANDOMS] = (h0 >>> 8) / 16777216;
}

/**
 * Spawns one particle into the emitter's ring at its head: start point from the shape at the emitter's pose (its
 * position moved back along the frame's path by st.args[0] of it), direction from the cone, speed from the range, the
 * emitter's velocity by `inherit`; st.args[1] is the spawn time on the particle clock.
 */
function spawnOne(st: SystemState, slot: number, k: Kind): void {
  const back = st.args[0], at = st.args[1];
  const cap = k.capacity;
  drawRandoms(st, slot);
  const rnd = st.rnd;
  const ri = st.localOf[slot] * cap + (st.head[slot] % cap);
  // Start point in the emitter's frame.
  let ox = 0, oy = 0, oz = 0;
  const shape = k.shape;
  if (shape === SHAPE_SPHERE) {
    const z = 2 * rnd[0] - 1, phi = 6.283185307179586 * rnd[1], rr = Math.sqrt(Math.max(0, 1 - z * z));
    const radius = k.surface ? k.shapeA : k.shapeA * Math.cbrt(rnd[2]);
    ox = rr * Math.cos(phi) * radius; oy = rr * Math.sin(phi) * radius; oz = z * radius;
  } else if (shape === SHAPE_BOX) {
    ox = (2 * rnd[0] - 1) * k.shapeA; oy = (2 * rnd[1] - 1) * k.shapeB; oz = (2 * rnd[2] - 1) * k.shapeC;
  } else if (shape === SHAPE_DISC || shape === SHAPE_CONE) {
    const rho = k.shapeA * Math.sqrt(rnd[0]), phi = 6.283185307179586 * rnd[1];
    const c = rho * Math.cos(phi), sn = rho * Math.sin(phi);
    ox = c * k.across1[0] + sn * k.across2[0]; oy = c * k.across1[1] + sn * k.across2[1]; oz = c * k.across1[2] + sn * k.across2[2];
  }
  // The axis the direction spreads around, and two axes across it.
  let ax = k.dir[0], ay = k.dir[1], az = k.dir[2];
  let ux = k.across1[0], uy = k.across1[1], uz = k.across1[2], wx = k.across2[0], wy = k.across2[1], wz = k.across2[2];
  let own = false;
  if (k.radial) {
    const l = Math.sqrt(ox * ox + oy * oy + oz * oz);
    if (l > 1e-12) { ax = ox / l; ay = oy / l; az = oz / l; own = true; }
  } else if (shape === SHAPE_CONE && k.shapeA > 0) {
    // Tilted outward in proportion to the distance from the centre: tan(angle) at the rim.
    const s = k.shapeB / k.shapeA;
    ax += ox * s; ay += oy * s; az += oz * s;
    const l = Math.sqrt(ax * ax + ay * ay + az * az);
    ax /= l; ay /= l; az /= l;
    own = true;
  }
  if (own && k.spreadSpan > 0) {
    const io = st.io;
    io[0] = ax; io[1] = ay; io[2] = az;
    acrossInto(io);
    ux = io[3]; uy = io[4]; uz = io[5]; wx = io[6]; wy = io[7]; wz = io[8];
  }
  let dx = ax, dy = ay, dz = az;
  if (k.spreadSpan > 0) {
    const ct = 1 - rnd[3] * k.spreadSpan, stheta = Math.sqrt(Math.max(0, 1 - ct * ct)), phi = 6.283185307179586 * rnd[4];
    const c = stheta * Math.cos(phi), sn = stheta * Math.sin(phi);
    dx = ax * ct + ux * c + wx * sn; dy = ay * ct + uy * c + wy * sn; dz = az * ct + uz * c + wz * sn;
  }
  const speed = k.speedMin + (k.speedMax - k.speedMin) * rnd[5];
  dx *= speed; dy *= speed; dz *= speed;
  // Into the world: rotate offset and velocity by the emitter's rotation.
  const p = slot * POSE, pose = st.pose, q3 = slot * 3;
  const qx = pose[p + 3], qy = pose[p + 4], qz = pose[p + 5], qw = pose[p + 6];
  let tx = 2 * (qy * oz - qz * oy), ty = 2 * (qz * ox - qx * oz), tz = 2 * (qx * oy - qy * ox);
  const rox = ox + qw * tx + (qy * tz - qz * ty), roy = oy + qw * ty + (qz * tx - qx * tz), roz = oz + qw * tz + (qx * ty - qy * tx);
  tx = 2 * (qy * dz - qz * dy); ty = 2 * (qz * dx - qx * dz); tz = 2 * (qx * dy - qy * dx);
  const inh = k.inherit;
  const vx = dx + qw * tx + (qy * tz - qz * ty) + inh * st.vel[q3];
  const vy = dy + qw * ty + (qz * tx - qx * tz) + inh * st.vel[q3 + 1];
  const vz = dz + qw * tz + (qx * ty - qy * tx) + inh * st.vel[q3 + 2];
  const bx = pose[p] + (st.prev[q3] - pose[p]) * back, by = pose[p + 1] + (st.prev[q3 + 1] - pose[p + 1]) * back, bz = pose[p + 2] + (st.prev[q3 + 2] - pose[p + 2]) * back;
  const px = bx + rox, py = by + roy, pz = bz + roz;
  const rec = st.records[k.index], o = ri * PARTICLE_RECORD_FLOATS;
  rec[o] = px; rec[o + 1] = py; rec[o + 2] = pz; rec[o + 3] = at - PARTICLE_PERIOD * Math.floor(at / PARTICLE_PERIOD);
  rec[o + 4] = vx; rec[o + 5] = vy; rec[o + 6] = vz;
  st.recordBits[k.index][o + 7] = st.hashes[0];
  st.spawned[k.index][ri] = at;
  // The live count: the bucket of its death time, unless that is passed already.
  const bucket = Math.floor((at + k.lifeMin + (k.lifeMax - k.lifeMin) * rnd[RANDOMS]) / BUCKET);
  if (bucket > st.bucketDone) { st.buckets[bucket % st.buckets.length]++; st.live++; }
  // The box of start points of this lifetime, and its fastest start.
  const b = slot * BOX, box = st.box;
  if (px < box[b]) box[b] = px; if (py < box[b + 1]) box[b + 1] = py; if (pz < box[b + 2]) box[b + 2] = pz;
  if (px > box[b + 3]) box[b + 3] = px; if (py > box[b + 4]) box[b + 4] = py; if (pz > box[b + 5]) box[b + 5] = pz;
  const v2 = vx * vx + vy * vy + vz * vz;
  if (v2 > box[b + 6] * box[b + 6]) box[b + 6] = Math.sqrt(v2);
  st.head[slot]++;
}

/** io[0..2] a unit axis → io[3..5], io[6..8] two unit axes across it. */
function acrossInto(io: Float64Array): void {
  const dx = io[0], dy = io[1], dz = io[2];
  const wx = Math.abs(dx) < 0.9 ? 1 : 0, wy = 1 - wx;
  let x = wy * dz, y = -wx * dz, z = wx * dy - wy * dx;
  const l = Math.sqrt(x * x + y * y + z * z);
  x /= l; y /= l; z /= l;
  io[3] = x; io[4] = y; io[5] = z;
  io[6] = dy * z - dz * y; io[7] = dz * x - dx * z; io[8] = dx * y - dy * x;
}

/** Uploads ring positions [from, to) of an emitter's records: one write, or two across the wrap. */
function uploadRange(st: SystemState, slot: number, k: Kind, from: number, to: number): number {
  const n = to - from;
  if (n <= 0) return 0;
  const cap = k.capacity, base = st.localOf[slot] * cap, start = from % cap, bytesPer = PARTICLE_RECORD_FLOATS * 4;
  const first = Math.min(n, cap - start);
  const buffer = st.gpu.kinds[k.index].records, data = st.records[k.index].buffer;
  st.device.queue.writeBuffer(buffer, (base + start) * bytesPer, data, (base + start) * bytesPer, first * bytesPer);
  if (n > first) st.device.queue.writeBuffer(buffer, base * bytesPer, data, base * bytesPer, (n - first) * bytesPer);
  return n * bytesPer;
}

/** The frame's work (dt, the scaled frame time, in st.args[0]): clock, attachments, spawning, uploads, the live count, culling and sorting. Allocation-free. */
function prepareFrame(st: SystemState, out: Mutable, camera: Camera): void {
  const dt = st.args[0];
  st.now += dt;
  const now = st.now;
  // The live count: the buckets of death times this frame passed, drained before anything spawns. A particle spawned
  // now dies at most the longest life ahead, so its bucket lies within the ring past bucketDone whatever dt was.
  const target = Math.floor(now / BUCKET), nb = st.buckets.length;
  if (target - st.bucketDone >= nb) {
    st.buckets.fill(0);
    st.live = 0;
  } else {
    for (let bi = st.bucketDone + 1; bi <= target; bi++) {
      const i = bi % nb;
      st.live -= st.buckets[i];
      st.buckets[i] = 0;
    }
  }
  st.bucketDone = target;
  let spawnedCount = 0, dropped = 0, uploadBytes = 0, sorted = 0, drawn = 0, triangles = 0, wantsDepth = false;
  st.drawN = 0;
  const planes = camera.planes, cx = camera.position[0], cy = camera.position[1], cz = camera.position[2];
  // Emitters sort by distance from the eye, or along the view axis under the orthographic projection.
  const ortho = camera.proj[15] !== 0, ax = -camera.view[2], ay = -camera.view[6], az = -camera.view[10];
  for (let li = st.listCount - 1; li >= 0; li--) {
    const slot = st.list[li];
    const k = st.kinds[st.kindOf[slot]];
    const cap = k.capacity;
    const q3 = slot * 3, p = slot * POSE;
    if (st.attached[slot] !== 0 && !followInstance(st, slot)) {
      // Its instance was removed: so is the emitter, its particles living out their lives.
      st.handle[slot] = 0; st.attached[slot] = 0; st.bursts[slot] = 0; st.state[slot] = DRAINING;
    }
    if (st.placed[slot] === 0) placeNow(st, slot);
    if (dt > 0) {
      st.vel[q3] = (st.pose[p] - st.prev[q3]) / dt;
      st.vel[q3 + 1] = (st.pose[p + 1] - st.prev[q3 + 1]) / dt;
      st.vel[q3 + 2] = (st.pose[p + 2] - st.prev[q3 + 2]) / dt;
    }
    // Past every particle older than the kind's longest life (its spawn times rise along the ring).
    const spawnedAt = st.spawned[k.index], base = st.localOf[slot] * cap;
    while (st.tail[slot] < st.head[slot] && spawnedAt[base + (st.tail[slot] % cap)] + k.lifeMax <= now) st.tail[slot]++;
    // A new lifetime: the box of the one before it is the last one's.
    if (now - st.period[slot] >= k.lifeMax) {
      const b = slot * BOX;
      for (let i = 0; i < 7; i++) st.box[b + 7 + i] = st.box[b + i];
      emptyBox(st, slot, 0);
      st.period[slot] = now;
    }
    const from = st.head[slot];
    if (st.state[slot] === LIVE) {
      let n = 0;
      const rate = st.rate[slot];
      if (dt > 0 && rate > 0) {
        const acc = st.acc[slot] + rate * dt;
        n = Math.floor(acc);
        st.acc[slot] = acc - n;
      }
      const burst = st.bursts[slot];
      st.bursts[slot] = 0;
      let room = cap - (st.head[slot] - st.tail[slot]);
      const stream = Math.min(n, room);
      room -= stream;
      const bursts = Math.min(burst, room);
      dropped += n - stream + burst - bursts;
      // The stream's particles at their times inside the frame, oldest first, along the emitter's path.
      const frac = st.acc[slot], args = st.args;
      for (let j = 0; j < stream; j++) {
        const age = (frac + (n - 1 - j)) / rate;
        args[0] = Math.min(1, age / dt); args[1] = now - age;
        spawnOne(st, slot, k);
      }
      args[0] = 0; args[1] = now;
      for (let j = 0; j < bursts; j++) spawnOne(st, slot, k);
      spawnedCount += stream + bursts;
    }
    uploadBytes += uploadRange(st, slot, k, from, st.head[slot]);
    st.prev[q3] = st.pose[p]; st.prev[q3 + 1] = st.pose[p + 1]; st.prev[q3 + 2] = st.pose[p + 2];
    if (st.state[slot] === DRAINING && st.tail[slot] === st.head[slot]) { free(st, slot); continue; }
    const count = st.head[slot] - st.tail[slot];
    if (count === 0) continue;
    // Cull: the start boxes of the last two lifetimes, grown by the farthest a particle travels and its half size.
    const b = slot * BOX, box = st.box;
    const speed = Math.max(box[b + 6], box[b + 13]);
    const g = Math.sqrt(k.motion.gx * k.motion.gx + k.motion.gy * k.motion.gy + k.motion.gz * k.motion.gz), L = k.lifeMax;
    const reach = speed * L + 0.5 * g * L * L + 1.8 * k.motion.turbulence + k.halfSizeMax + 0.5 * k.stretch * (speed + g * L);
    const x0 = Math.min(box[b], box[b + 7]) - reach, y0 = Math.min(box[b + 1], box[b + 8]) - reach, z0 = Math.min(box[b + 2], box[b + 9]) - reach;
    const x1 = Math.max(box[b + 3], box[b + 10]) + reach, y1 = Math.max(box[b + 4], box[b + 11]) + reach, z1 = Math.max(box[b + 5], box[b + 12]) + reach;
    let inside = true;
    for (let pl = 0; pl < 5 && inside; pl++) {
      const a = planes[pl * 4], bb = planes[pl * 4 + 1], c = planes[pl * 4 + 2], d = planes[pl * 4 + 3];
      if (a * (a >= 0 ? x1 : x0) + bb * (bb >= 0 ? y1 : y0) + c * (c >= 0 ? z1 : z0) + d < 0) inside = false;
    }
    if (!inside) continue;
    let first = st.localOf[slot] * 2 * cap + (st.tail[slot] % cap), drawCount = count;
    if (k.features.sorted) {
      drawCount = sortEmitter(st, slot, k, camera);
      sorted += count;
      first = st.localOf[slot] * 2 * cap;
      if (drawCount > 0) uploadBytes += uploadOrder(st, slot, k, drawCount);
    }
    if (drawCount === 0) continue;
    if (k.features.soft) wantsDepth = true;
    const mx = 0.5 * (x0 + x1) - cx, my = 0.5 * (y0 + y1) - cy, mz = 0.5 * (z0 + z1) - cz;
    const dist = ortho ? mx * ax + my * ay + mz * az : mx * mx + my * my + mz * mz;
    // Far to near: insertion among the few emitters in view.
    let j = st.drawN++;
    while (j > 0 && st.drawDist[j - 1] < dist) {
      st.drawSlot[j] = st.drawSlot[j - 1]; st.drawFirst[j] = st.drawFirst[j - 1]; st.drawCount[j] = st.drawCount[j - 1]; st.drawDist[j] = st.drawDist[j - 1];
      j--;
    }
    st.drawSlot[j] = slot; st.drawFirst[j] = first; st.drawCount[j] = drawCount; st.drawDist[j] = dist;
    drawn += drawCount;
    triangles += 2 * drawCount;
  }
  if (st.listCount > 0) {
    st.clockData[0] = now - PARTICLE_PERIOD * Math.floor(now / PARTICLE_PERIOD);
    st.clockData[1] = PARTICLE_PERIOD;
    st.device.queue.writeBuffer(st.gpu.clock, 0, st.clockData.buffer, 0, ParticleFrameStruct.size);
    uploadBytes += ParticleFrameStruct.size;
  }
  const s = st.stats;
  s.emitters = st.listCount; s.live = st.live; s.drawn = drawn; s.spawned = spawnedCount; s.dropped = dropped;
  s.sorted = sorted; s.draws = st.drawN; s.uploadBytes = uploadBytes;
  out.wantsDepth = wantsDepth; out.draws = st.drawN; out.triangles = triangles; out.uploadBytes = uploadBytes;
}

/**
 * Places a sorted emitter's live particles (the CPU mirror of the shader's motion) and orders their ring positions
 * far to near into its region of the kind's order. Returns how many are alive. O(window) per frame.
 */
function sortEmitter(st: SystemState, slot: number, k: Kind, camera: Camera): number {
  const sorter = st.sorter!, keys = sorter.keys, values = sorter.values;
  const cap = k.capacity, base = st.localOf[slot] * cap, rec = st.records[k.index], bits = st.recordBits[k.index], spawnedAt = st.spawned[k.index];
  const cx = camera.position[0], cy = camera.position[1], cz = camera.position[2];
  // Squared distance from the eye, or depth along the view axis under the orthographic projection (from 0 on:
  // the key needs a non-negative float, and a particle behind the camera position is clipped anyway).
  const ortho = camera.proj[15] !== 0, ax = -camera.view[2], ay = -camera.view[6], az = -camera.view[10];
  const io = st.io, now = st.now, lifeMin = k.lifeMin, lifeRange = k.lifeMax - k.lifeMin;
  let n = 0;
  // Integer loop over the window (its absolute counters are doubles): ring position from tail mod capacity on.
  const count = st.head[slot] - st.tail[slot];
  let ring = st.tail[slot] % cap;
  for (let j = 0; j < count; j++, ring = ring + 1 === cap ? 0 : ring + 1) {
    const r = base + ring, o = r * PARTICLE_RECORD_FLOATS;
    const age = now - spawnedAt[r];
    seedChain(st.hashes, bits, o + 7);
    if (age >= lifeMin + lifeRange * ((st.hashes[2] >>> 8) / 16777216)) continue;
    const h5 = st.hashes[7];
    io[9] = rec[o]; io[10] = rec[o + 1]; io[11] = rec[o + 2]; io[12] = rec[o + 4]; io[13] = rec[o + 5]; io[14] = rec[o + 6];
    io[7] = age; io[8] = h5;
    particleMotionIo(io, k.motion);
    if (io[6] === 0) continue;
    const dx = io[0] - cx, dy = io[1] - cy, dz = io[2] - cz;
    KEY_F[0] = ortho ? Math.max(0, dx * ax + dy * ay + dz * az) : dx * dx + dy * dy + dz * dz;
    // Far first: larger distances sort lower (the bits of a non-negative float rise with it).
    keys[n] = (0xffffffff - KEY_U[0]) >>> 0;
    values[n] = ring;
    n++;
  }
  sortKeys(sorter, n);
  const order = st.order[k.index]!;
  for (let j = 0; j < n; j++) order[base + j] = values[j];
  return n;
}

/**
 * The vertex shader's chain h0 … h5 of the seed at bits[at] into out[2 … 7], the hash written out (see drawRandoms).
 */
function seedChain(out: Uint32Array, bits: Uint32Array, at: number): void {
  let h = bits[at];
  for (let i = 2; i < 8; i++) {
    const state = (Math.imul(h, 747796405) + 2891336453) >>> 0;
    const word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
    h = ((word >>> 22) ^ word) >>> 0;
    out[i] = h;
  }
}

/** One word seen as a float32 and as its bits: a sort key from a squared distance. */
const KEY_WORD = new ArrayBuffer(4);
const KEY_F = new Float32Array(KEY_WORD);
const KEY_U = new Uint32Array(KEY_WORD);

function uploadOrder(st: SystemState, slot: number, k: Kind, n: number): number {
  const at = st.localOf[slot] * k.capacity * 4;
  st.device.queue.writeBuffer(st.gpu.kinds[k.index].order!, at, st.order[k.index]!.buffer, at, n * 4);
  return n * 4;
}

/** The frame's draws at the end of the main pass (forward-pass.ts LateDraws). */
function encodeDraws(st: SystemState, p: GPURenderPassEncoder, t: RenderTargets, depth: boolean): void {
  const n = st.drawN;
  if (n === 0) return;
  const gpu = st.gpu;
  p.setBindGroup(0, gpu.frameGroup);
  const softOk = depth && t.sceneDepthView !== null && gpu.depthLayout !== null;
  let lastKind = -1, lastPipeline: GPURenderPipeline | null = null, depthBound = false;
  for (let i = 0; i < n; i++) {
    const slot = st.drawSlot[i], k = st.kindOf[slot], kg = gpu.kinds[k];
    const soft = softOk && kg.softPipeline !== null;
    if (soft && !depthBound) {
      p.setBindGroup(2, depthGroupFor(gpu, t.sceneDepthView!));
      depthBound = true;
    }
    const pipeline = soft ? kg.softPipeline! : kg.pipeline;
    if (pipeline !== lastPipeline) { p.setPipeline(pipeline); lastPipeline = pipeline; }
    if (k !== lastKind) { p.setBindGroup(1, kg.group); lastKind = k; }
    p.draw(4, st.drawCount[i], 0, st.drawFirst[i]);
  }
}
