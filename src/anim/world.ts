// The animation world: every animated instance, updated together in stages so
// each stage is one tight loop over all instances (and is timed on its own):
//
//   logic       graph parameters, transitions, phases, events, root motion
//   sample      every clip contribution into its pose slot
//   blend       slots combined per layer, layers applied in order
//   hierarchy   local pose → model-space matrices
//   procedural  look-at, two-bone IK, spring bones (in the order they were added)
//   output      model · inverse bind → the renderer's joint array, markJoints
//
// Work is skipped for instances the game marks invisible (their graphs still
// advance, so events and transitions keep time) and for instances whose
// contributions did not change since the last update (paused, holding the
// last frame) unless they have procedural layers or the game set `dirty`.
//
// An instance with an interval above 1 (setInterval) takes a new pose only every interval-th update and holds it
// between them; its graph, events and root motion advance on every update. A held instance writes nothing: its
// model matrices, version, joints and morph weights stay those of the pose last drawn, so attachments, picking,
// shadows and motion vectors (the renderer's copy of last frame's joints) agree with the picture. A change that
// falls on a held update waits for the next one due.
//
//   const world = createAnimWorld()
//   const actor = world.add(skeleton, { graph, sink: scene })      // allocates its joints
//   scene.add(mesh, { jointOffset: actor.jointOffset })
//   engine.start(scene, camera, dt => { world.setParam(actor, speed, 1); world.update(dt) })
//   world.remove(actor)                                             // gives its joints back
//
// Instance ids have the engine's handle shape (src/core/handle.ts): events
// name instances by id, and get(id) answers null once the instance is removed.
// A removed instance object is inert: every world call with it is a no-op.

import { fail } from '../core/assert.ts';
import { nextGeneration, SMALL_SLOT_MASK, SMALL_SPLIT } from '../core/handle-slots.ts';
import type { Skeleton } from './skeleton.ts';
import { copyPose, createPoseIn, restPose, POSE_FLOATS_PER_JOINT, type Pose } from './pose.ts';
import { computeModel, computeModelRange, writeSkin, writeSkinChanged } from './skinning.ts';
import {
  advanceGraphStep, blendGraph, createGraphInstance, crossfade as graphCrossfade, sampleGraph,
  EASE_LINEAR, EASE_SMOOTH, EASE_IN, EASE_OUT, EASE_IN_OUT, PARAM_TRIGGER,
  type AnimGraph, type Easing, type GraphInstance,
} from './graph.ts';
import { clearEvents, createEventQueue, dropEvents, moveEvents, type AnimEventQueue } from './events.ts';
import { createTwoBoneIK, solveTwoBoneIK, type TwoBoneIK, type TwoBoneIKDesc } from './ik.ts';
import { createLookAt, restartLookAt, solveLookAt, type LookAt, type LookAtDesc } from './look-at.ts';
import { applySpringChain, createSpringChain, resetSpringChain, stepSpringChain, type SpringChain, type SpringChainDesc } from './springs.ts';
import { rotateVec } from './rig.ts';

/** Where skinning matrices go: the engine's Scene has this shape. */
export interface JointSink {
  /** 12 floats per joint; may be replaced when joints are allocated, so it is read every update. */
  readonly joints: Float32Array;
  markJoints(first: number, count: number): void;
  allocateJoints?(count: number): number;
  /** Gives back joints from allocateJoints (called by remove for joints the world allocated). */
  freeJoints?(first: number, count: number): void;
}

/** An object whose mesh takes a range of the skeleton's morph weights. */
interface MorphTarget {
  readonly alive: boolean;
  setMorphWeights(weights: ArrayLike<number>, offset: number): void;
}

export interface AnimInstanceOptions {
  /** Graph to run; null/absent = the game writes `pose` itself and sets `dirty`. */
  graph?: AnimGraph | null;
  sink?: JointSink | null;
  /** First joint in sink.joints; allocated from the sink when absent and the sink can allocate. */
  jointOffset?: number;
  visible?: boolean;
}

const OP_IK = 0;
const OP_LOOK = 1;
const OP_SPRING = 2;

export interface AnimInstance {
  /** Handle-shaped id (slot and generation), used by events; world.get(id) finds the instance. */
  readonly id: number;
  /** False once removed. */
  readonly alive: boolean;
  /** Bumped whenever `model` is recomputed (attachments to joints watch it). */
  readonly version: number;
  /** The world's own change counter: bumped by every update that recomputed any pose. */
  readonly owner: { readonly version: number };
  /** The joints came from sink.allocateJoints, so remove gives them back. */
  readonly ownsJoints: boolean;
  readonly skeleton: Skeleton;
  readonly graph: GraphInstance | null;
  /** Local pose the stages work on: the graph's output, then the procedural edits. */
  readonly pose: Pose;
  /**
   * Without a graph, the game writes its local pose here (and sets `dirty`);
   * it is copied into `pose` before the procedural layers run, so they never
   * feed back into the game's pose. With a graph this is `pose` itself.
   */
  readonly input: Pose;
  /** Model-space 3×4 rows per joint after the procedural layers. */
  readonly model: Float64Array;
  /**
   * Instance world transform as the renderer stores it: px, py, pz, scale, qx, qy, qz, qw.
   * IK, look-at and spring targets are in world space and are converted with it.
   */
  readonly world: Float32Array;
  sink: JointSink | null;
  jointOffset: number;
  /** Visibility hook: invisible instances only advance their graph. */
  visible: boolean;
  /** Updates per new pose (setInterval); 1, the default, poses on every update. */
  readonly interval: number;
  /** Set when the game changed `pose` or anything that needs a re-evaluation; cleared by update. */
  dirty: boolean;
  readonly ik: TwoBoneIK[];
  readonly lookAts: LookAt[];
  readonly springs: SpringChain[];
  /** Procedural ops in order: kind (OP_*) and index into the lists above. */
  readonly opKind: number[];
  readonly opIndex: number[];
  /**
   * Scene instances whose morph weights this pose drives (bindMorph), each with the
   * first of the skeleton's morph weights that are its mesh's (TocMorph.firstWeight).
   */
  readonly morphTargets: { target: MorphTarget; firstWeight: number }[];
  /** Joints written on the last update (0 when skipped). */
  written: number;
  /** Scratch flags for subtree refresh after procedural edits. */
  readonly dirtyJoints: Uint8Array;
  wasVisible: boolean;
  evaluate: boolean;
  /** A change waits for the instance's next due update. */
  pending: boolean;
}

export interface AnimTimings {
  logic: number;
  sample: number;
  blend: number;
  hierarchy: number;
  procedural: number;
  output: number;
  total: number;
}

export interface AnimStats {
  instances: number;
  /** Instances whose pose was evaluated, skipped because invisible, or skipped because unchanged, on the last update. */
  evaluated: number;
  invisible: number;
  unchanged: number;
  /** Visible instances holding their pose over a change until a due update (setInterval). */
  held: number;
  jointsWritten: number;
  events: number;
  eventsDropped: number;
  /** CPU ms of the last update, and means over the last 240 updates. */
  ms: AnimTimings;
  mean: AnimTimings;
  updates: number;
}

export interface AnimWorldOptions {
  /** Event queue capacity (default 256). */
  eventCapacity?: number;
  /**
   * Compare each skinning matrix with the stored one and mark only the changed
   * joint range (default false: write and mark the whole instance range).
   */
  trackChanges?: boolean;
  /**
   * Time every stage with performance.now() (default true). Off, the update
   * makes no timer calls (Node's performance.now allocates on every call).
   */
  timings?: boolean;
}

export interface AnimWorld {
  readonly instances: readonly AnimInstance[];
  /** Replaced by setEventCapacity: read it after every update. */
  readonly events: AnimEventQueue;
  readonly stats: AnimStats;
  trackChanges: boolean;
  /** Bumped by every update that recomputed any instance's pose. */
  readonly version: number;
  add(skeleton: Skeleton, options?: AnimInstanceOptions): AnimInstance;
  /**
   * Removes an instance: it stops updating, its id stops resolving, and joints
   * the world allocated for it go back to the sink (freeJoints). O(1); no-op
   * when already removed. The object is never reused.
   */
  remove(inst: AnimInstance): void;
  /** The live instance with this id, or null. */
  get(id: number): AnimInstance | null;
  update(dt: number): void;
  setParam(inst: AnimInstance, param: number, value: number): void;
  trigger(inst: AnimInstance, param: number): void;
  /**
   * Game-driven crossfade of a layer to a state (no transition needed in the graph). Its events are in `events` after
   * the next update.
   */
  crossfade(inst: AnimInstance, layer: number, state: number, duration: number, easing?: Easing): void;
  setWorldTransform(inst: AnimInstance, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, scale: number): void;
  setVisible(inst: AnimInstance, visible: boolean): void;
  /**
   * Poses the instance on every `frames`-th update only (a whole number from 1, the default) and holds its pose
   * between them, the instances of one interval spread over the updates. The graph, its events and root motion still
   * advance on every update. An update poses the instance at once when `dirty` is set (so a graph-less instance,
   * whose game sets it with every pose, is never held), when it becomes visible again, and while it has IK, look-at
   * or spring chains. Set `dirty` for a fresh pose, after a camera cut for one.
   */
  setInterval(inst: AnimInstance, frames: number): void;
  addTwoBoneIK(inst: AnimInstance, desc: TwoBoneIKDesc): TwoBoneIK;
  addLookAt(inst: AnimInstance, desc: LookAtDesc): LookAt;
  addSpringChain(inst: AnimInstance, desc: SpringChainDesc): SpringChain;
  /** Root motion of the last update rotated and scaled into world space (x, y, z) into out. */
  rootMotionWorld(inst: AnimInstance, out: Float32Array): void;
  /**
   * Makes the instance's morph weights drive a scene instance (`target`, added from a mesh whose morph targets
   * are the skeleton's weights from `firstWeight` on: TocMorph.skeleton and firstWeight). From the next update
   * on, each update that evaluates the pose calls target.setMorphWeights(pose.w, firstWeight). Load time.
   */
  bindMorph(inst: AnimInstance, target: MorphTarget, firstWeight: number): void;
  /**
   * Runs `graph` on the instance from the next update on, from its initial states, in place of the graph it had (or
   * none): its id, joints, procedural layers and morph bindings stay. The graph must be compiled for the instance's
   * skeleton. Load time: it allocates the graph's per-instance state. No-op on a removed instance.
   */
  setGraph(inst: AnimInstance, graph: AnimGraph): void;
  /**
   * Replaces the event queue with an empty one of `capacity` events (at least the current one). Events already in
   * the queue are dropped, so call it between updates and their reading. Load time.
   */
  setEventCapacity(capacity: number): void;
}

/** Mutable view of the fields the world maintains. */
interface InstanceState {
  alive: boolean;
  version: number;
  /** Position in `instances`. */
  index: number;
}

const EASING_CODES: Record<Easing, number> = { linear: EASE_LINEAR, smooth: EASE_SMOOTH, in: EASE_IN, out: EASE_OUT, 'in-out': EASE_IN_OUT };
const RING = 240;

function timings(): AnimTimings {
  // −0 is a heap number, so V8 gives these fields a double representation from
  // the start and stores later values in place (a small-integer field would box them).
  return { logic: -0, sample: -0, blend: -0, hierarchy: -0, procedural: -0, output: -0, total: -0 };
}

export function createAnimWorld(options: AnimWorldOptions = {}): AnimWorld {
  const instances: AnimInstance[] = [];
  let events = createEventQueue(options.eventCapacity ?? 256);
  // What crossfade calls make between two updates; the next one moves it into `events`.
  let made = createEventQueue(events.capacity);
  // Id slots: the instance per slot, its generation, and freed slots oldest first (a ring).
  const slots: (AnimInstance | null)[] = [null];
  const gens: number[] = [0];
  let freeRing = new Int32Array(16), freeHead = 0, freeCount = 0;
  const clock = { version: 0 };
  const stats: AnimStats = {
    instances: 0, evaluated: 0, invisible: 0, unchanged: 0, held: 0, jointsWritten: 0, events: 0, eventsDropped: 0,
    ms: timings(), mean: timings(), updates: 0,
  };
  const ring = new Float64Array(RING * 7);
  const sums = new Float64Array(7);
  const tmp3 = new Float64Array(3);
  // The frame's dt, read by the per-instance stages (a double argument to a call V8
  // does not inline is boxed, i.e. allocated).
  const frameDt = new Float64Array(1);
  const timed = options.timings !== false;
  const now = (): number => (timed ? performance.now() : 0);
  let ringAt = 0;

  const add = (skel: Skeleton, opts: AnimInstanceOptions = {}): AnimInstance => {
    const n = skel.jointCount;
    const graph = opts.graph ?? null;
    if (graph && graph.skeleton !== skel) fail('anim: graph was compiled for another skeleton');
    const sink = opts.sink ?? null;
    let jointOffset = opts.jointOffset ?? -1;
    if (sink && jointOffset < 0) {
      if (!sink.allocateJoints) fail('anim: give jointOffset or a sink that can allocate joints');
      jointOffset = sink.allocateJoints(n);
    }
    // One block per instance for the local pose(s) (arrays stay contiguous), morph weights after the joints.
    const size = n * POSE_FLOATS_PER_JOINT + skel.weightCount;
    const block = new Float32Array(size * (graph ? 1 : 2));
    const pose = createPoseIn(block, 0, n, skel.weightCount);
    restPose(pose, skel);
    const input = graph ? pose : createPoseIn(block, size, n, skel.weightCount);
    if (input !== pose) restPose(input, skel);
    const model = new Float64Array(n * 12);
    computeModel(skel, pose, model);
    const world = new Float32Array(8);
    world[3] = 1; world[7] = 1;
    let slot: number;
    if (freeCount > 0) { slot = freeRing[freeHead]; freeHead = (freeHead + 1) % freeRing.length; freeCount--; }
    else { slot = slots.length; slots.push(null); gens.push(0); }
    if (slot > SMALL_SLOT_MASK) fail(`anim: more than ${SMALL_SLOT_MASK} instances`);
    const gen = nextGeneration(gens[slot], SMALL_SPLIT.genLimit);
    gens[slot] = gen;
    const inst = {
      id: (gen << SMALL_SPLIT.slotBits) | slot, alive: true, version: 0, owner: clock, ownsJoints: sink !== null && (opts.jointOffset ?? -1) < 0,
      index: instances.length,
      skeleton: skel, graph: graph ? createGraphInstance(graph, pose) : null,
      pose, input, model, world, sink, jointOffset: Math.max(0, jointOffset), visible: opts.visible !== false, dirty: true,
      ik: [], lookAts: [], springs: [], opKind: [], opIndex: [], morphTargets: [], written: 0,
      dirtyJoints: new Uint8Array(n), wasVisible: false, evaluate: true, interval: 1, pending: false,
    } satisfies AnimInstance & InstanceState;
    slots[slot] = inst;
    instances.push(inst);
    stats.instances = instances.length;
    clock.version++;
    return inst;
  };

  const remove = (instance: AnimInstance): void => {
    const inst = instance as AnimInstance & InstanceState;
    if (!inst.alive) return;
    const slot = inst.id & SMALL_SLOT_MASK;
    if (slots[slot] !== inst) return;
    inst.alive = false;
    // Swap-remove from the update list.
    const last = instances[instances.length - 1] as AnimInstance & InstanceState;
    instances[inst.index] = last;
    last.index = inst.index;
    instances.pop();
    slots[slot] = null;
    if (freeCount === freeRing.length) {
      const ring = new Int32Array(freeRing.length * 2);
      for (let i = 0; i < freeCount; i++) ring[i] = freeRing[(freeHead + i) % freeRing.length];
      freeRing = ring; freeHead = 0;
    }
    freeRing[(freeHead + freeCount) % freeRing.length] = slot;
    freeCount++;
    if (inst.ownsJoints && inst.sink !== null && inst.sink.freeJoints) inst.sink.freeJoints(inst.jointOffset, inst.skeleton.jointCount);
    stats.instances = instances.length;
    clock.version++;
  };

  const get = (id: number): AnimInstance | null => {
    const slot = id & SMALL_SLOT_MASK;
    const inst = id > 0 && slot < slots.length ? slots[slot] : null;
    return inst !== null && inst.id === id ? inst : null;
  };

  /** True when joint j or an ancestor was edited and its descendants are not refreshed yet. */
  const stale = (skel: Skeleton, flags: Uint8Array, j: number): boolean => {
    for (let a = j; a >= 0; a = skel.parents[a]) if (flags[a] !== 0) return true;
    return false;
  };

  // Procedural ops edit a few joints and refresh their own chains; descendants
  // off those chains are refreshed once at the end, or earlier only when a
  // later op reads a joint below an edited one (look-at on the spine, then arm IK).
  const runProcedural = (inst: AnimInstance): void => {
    const skel = inst.skeleton, pose = inst.pose, model = inst.model, flags = inst.dirtyJoints;
    const n = skel.jointCount;
    let pending = n;
    for (let k = 0; k < inst.opKind.length; k++) {
      const kind = inst.opKind[k], idx = inst.opIndex[k];
      if (kind === OP_IK) {
        const ik = inst.ik[idx];
        if (!ik.enabled || !(ik.weight > 0)) continue;
        if (pending < n && stale(skel, flags, ik.end)) { computeModelRange(skel, pose, model, pending, flags); flags.fill(0, pending); pending = n; }
        solveTwoBoneIK(skel, pose, model, ik, inst.world);
        flags[ik.root] = 1; flags[ik.mid] = 1; flags[ik.end] = 1;
        if (ik.root < pending) pending = ik.root;
      } else if (kind === OP_LOOK) {
        const la = inst.lookAts[idx];
        if (!la.enabled || !(la.weight > 0)) { restartLookAt(la); continue; }
        if (pending < n && stale(skel, flags, la.chain[la.chain.length - 1])) { computeModelRange(skel, pose, model, pending, flags); flags.fill(0, pending); pending = n; }
        la.dt = frameDt[0];
        solveLookAt(skel, pose, model, la, inst.world);
        for (let i = 0; i < la.chain.length; i++) flags[la.chain[i]] = 1;
        if (la.chain[0] < pending) pending = la.chain[0];
      } else {
        const sc = inst.springs[idx];
        // Its particles stay behind in the world while it is off.
        if (!sc.enabled) { resetSpringChain(sc); continue; }
        let flush = pending < n && stale(skel, flags, sc.joints[sc.count - 1]);
        for (let c = 0; c < sc.colliderJoint.length && !flush; c++) flush = pending < n && stale(skel, flags, sc.colliderJoint[c]);
        if (flush) { computeModelRange(skel, pose, model, pending, flags); flags.fill(0, pending); pending = n; }
        sc.dt = frameDt[0];
        stepSpringChain(sc, model, inst.world);
        applySpringChain(skel, pose, model, sc, inst.world);
        for (let i = 0; i < sc.count; i++) flags[sc.joints[i]] = 1;
        if (sc.joints[0] < pending) pending = sc.joints[0];
      }
    }
    if (pending < n) {
      computeModelRange(skel, pose, model, pending, flags);
      flags.fill(0, pending);
    }
  };

  const update = (dt: number): void => {
    clearEvents(events);
    moveEvents(made, events);
    frameDt[0] = dt;
    const t0 = now();
    let evaluated = 0, invisible = 0, unchanged = 0, held = 0, written = 0;
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      // Fresh: this update must pose the instance, whatever its interval.
      let changed = inst.dirty, fresh = changed;
      if (inst.graph) {
        inst.graph.dt = frameDt[0];
        if (advanceGraphStep(inst.graph, events, inst.id)) changed = true;
      }
      if (inst.opKind.length > 0) changed = true;
      if (inst.visible && !inst.wasVisible) {
        changed = true; fresh = true;
        for (let s = 0; s < inst.springs.length; s++) resetSpringChain(inst.springs[s]);
        for (let s = 0; s < inst.lookAts.length; s++) restartLookAt(inst.lookAts[s], false);
      }
      inst.wasVisible = inst.visible;
      let hold = false;
      if (inst.interval > 1 || inst.pending) {
        changed = changed || inst.pending;
        // The phase is the id slot's, which a removal does not move, so each interval's instances stay spread.
        hold = inst.visible && changed && !fresh && inst.opKind.length === 0
          && (stats.updates + (inst.id & SMALL_SLOT_MASK)) % inst.interval !== 0;
        inst.pending = hold;
      }
      inst.evaluate = inst.visible && changed && !hold;
      inst.dirty = false;
      inst.written = 0;
      if (!inst.visible) invisible++;
      else if (!changed) unchanged++;
      else if (hold) held++;
      else evaluated++;
    }
    const t1 = now();
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      if (!inst.evaluate) continue;
      if (inst.graph) sampleGraph(inst.graph);
      else copyPose(inst.pose, inst.input);
    }
    const t2 = now();
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      if (inst.evaluate && inst.graph) blendGraph(inst.graph);
    }
    const t3 = now();
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i] as AnimInstance & InstanceState;
      if (inst.evaluate) { computeModel(inst.skeleton, inst.pose, inst.model); inst.version++; }
    }
    if (evaluated > 0) clock.version++;
    const t4 = now();
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      if (inst.evaluate && inst.opKind.length > 0) runProcedural(inst);
    }
    const t5 = now();
    const track = world.trackChanges;
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      const sink = inst.sink;
      if (!inst.evaluate) continue;
      if (sink !== null) {
        const joints = sink.joints;
        if (track) {
          const range = writeSkinChanged(inst.skeleton, inst.model, joints, inst.jointOffset);
          if (range > 0) {
            const first = Math.floor(range / 65536), count = range - first * 65536;
            sink.markJoints(inst.jointOffset + first, count);
            inst.written = count;
          }
        } else {
          writeSkin(inst.skeleton, inst.model, joints, inst.jointOffset);
          sink.markJoints(inst.jointOffset, inst.skeleton.jointCount);
          inst.written = inst.skeleton.jointCount;
        }
        written += inst.written;
      }
      // Morph weights of the bound scene instances; the scene uploads only those that changed.
      const mt = inst.morphTargets;
      for (let k = 0; k < mt.length; k++) {
        const binding = mt[k];
        if (binding.target.alive) binding.target.setMorphWeights(inst.pose.w, binding.firstWeight);
      }
    }
    const t6 = now();
    // Explicit fields, no keyed access: a generic load of a double field boxes it.
    const ms = stats.ms, base = ringAt * 7;
    const a0 = t1 - t0, a1 = t2 - t1, a2 = t3 - t2, a3 = t4 - t3, a4 = t5 - t4, a5 = t6 - t5, a6 = t6 - t0;
    ms.logic = a0; ms.sample = a1; ms.blend = a2; ms.hierarchy = a3; ms.procedural = a4; ms.output = a5; ms.total = a6;
    sums[0] += a0 - ring[base]; ring[base] = a0;
    sums[1] += a1 - ring[base + 1]; ring[base + 1] = a1;
    sums[2] += a2 - ring[base + 2]; ring[base + 2] = a2;
    sums[3] += a3 - ring[base + 3]; ring[base + 3] = a3;
    sums[4] += a4 - ring[base + 4]; ring[base + 4] = a4;
    sums[5] += a5 - ring[base + 5]; ring[base + 5] = a5;
    sums[6] += a6 - ring[base + 6]; ring[base + 6] = a6;
    ringAt = (ringAt + 1) % RING;
    stats.updates++;
    const inv = 1 / (stats.updates < RING ? stats.updates : RING);
    const mean = stats.mean;
    mean.logic = sums[0] * inv; mean.sample = sums[1] * inv; mean.blend = sums[2] * inv; mean.hierarchy = sums[3] * inv;
    mean.procedural = sums[4] * inv; mean.output = sums[5] * inv; mean.total = sums[6] * inv;
    stats.evaluated = evaluated; stats.invisible = invisible; stats.unchanged = unchanged; stats.held = held;
    stats.jointsWritten = written; stats.events = events.count; stats.eventsDropped = events.dropped;
  };

  const world: AnimWorld = {
    instances, stats, trackChanges: options.trackChanges === true,
    get events() { return events; },
    get version() { return clock.version; },
    add, update, remove, get,
    setParam(inst, param, value) {
      if (!inst.graph) return;
      inst.graph.params[param] = value;
    },
    trigger(inst, param) {
      if (!inst.graph || !inst.alive) return;
      if (inst.graph.graph.paramType[param] !== PARAM_TRIGGER) fail(`anim: parameter ${param} is not a trigger`);
      inst.graph.params[param] = 1;
    },
    crossfade(inst, layer, state, duration, easing = 'smooth') {
      if (!inst.alive) return;
      if (!inst.graph) fail('anim: instance has no graph');
      const L = inst.graph.graph.layers[layer];
      if (!L || !(state >= 0 && state < L.states.length)) fail(`anim: no state ${state} in layer ${layer}`);
      // Not into `events`: the next update clears it before the game reads it, and a loop over it may be what calls this.
      graphCrossfade(inst.graph, layer, state, duration, EASING_CODES[easing], 0, true, made, inst.id);
    },
    setWorldTransform(inst, px, py, pz, qx, qy, qz, qw, scale) {
      const w = inst.world;
      w[0] = px; w[1] = py; w[2] = pz; w[3] = scale; w[4] = qx; w[5] = qy; w[6] = qz; w[7] = qw;
    },
    setVisible(inst, visible) {
      inst.visible = visible;
    },
    setInterval(inst, frames) {
      if (!inst.alive) return;
      if (!(Number.isSafeInteger(frames) && frames >= 1)) fail(`anim: interval ${frames} is not a whole number of at least 1`);
      (inst as { interval: number }).interval = frames;
    },
    addTwoBoneIK(inst, desc) {
      const ik = createTwoBoneIK(inst.skeleton, desc);
      inst.ik.push(ik);
      inst.opKind.push(OP_IK); inst.opIndex.push(inst.ik.length - 1);
      return ik;
    },
    addLookAt(inst, desc) {
      const la = createLookAt(inst.skeleton, desc);
      inst.lookAts.push(la);
      inst.opKind.push(OP_LOOK); inst.opIndex.push(inst.lookAts.length - 1);
      return la;
    },
    addSpringChain(inst, desc) {
      const sc = createSpringChain(inst.skeleton, desc);
      inst.springs.push(sc);
      inst.opKind.push(OP_SPRING); inst.opIndex.push(inst.springs.length - 1);
      return sc;
    },
    bindMorph(inst, target, firstWeight) {
      if (!inst.alive) return;
      if (!(Number.isInteger(firstWeight) && firstWeight >= 0 && firstWeight < inst.skeleton.weightCount)) {
        fail(`anim: skeleton '${inst.skeleton.name}' has no morph weight ${firstWeight} (it has ${inst.skeleton.weightCount})`);
      }
      inst.morphTargets.push({ target, firstWeight });
      inst.dirty = true;
    },
    setGraph(inst, graph) {
      if (!inst.alive) return;
      if (graph.skeleton !== inst.skeleton) fail('anim: graph was compiled for another skeleton');
      (inst as { graph: GraphInstance | null }).graph = createGraphInstance(graph, inst.pose);
      // What a crossfade since the last update made names states of the graph that is gone.
      dropEvents(made, inst.id);
      inst.dirty = true;
    },
    setEventCapacity(capacity) {
      if (!(Number.isSafeInteger(capacity) && capacity >= events.capacity)) fail(`anim: event capacity ${capacity} is not a whole number of at least ${events.capacity}`);
      events = createEventQueue(capacity);
      // Events of crossfade calls are not in the queue yet: they stay for the next update.
      const kept = createEventQueue(capacity);
      moveEvents(made, kept);
      made = kept;
    },
    rootMotionWorld(inst, out) {
      const w = inst.world;
      if (!inst.graph) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
      const d = inst.graph.rootDelta;
      rotateVec(w, 4, d, 0, tmp3, 0);
      out[0] = tmp3[0] * w[3]; out[1] = tmp3[1] * w[3]; out[2] = tmp3[2] * w[3];
    },
  };
  return world;
}
