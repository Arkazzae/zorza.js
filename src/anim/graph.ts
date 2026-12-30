// Animation graphs: layered state machines whose states play clips or blend
// trees, described as plain data by the game and compiled once at load.
//
//   const graph = compileGraph({
//     params: { speed: 'float', seated: 'bool', next: 'trigger' },
//     layers: [{
//       states: {
//         idle: 'Idle',
//         move: { motion: { blend1d: 'speed', points: [{ at: 0, motion: 'Walk' }, { at: 1, motion: 'Run' }] } },
//         wave: { motion: 'Wave', loop: false },
//       },
//       transitions: [
//         { from: 'idle', to: 'move', when: ['speed > 0.1'], duration: 0.3, easing: 'smooth' },
//         { from: 'move', to: 'idle', when: ['speed <= 0.1'], duration: 0.3 },
//         { from: '*', to: 'wave', trigger: 'next', duration: 0.2 },
//         { from: 'wave', to: 'idle', exitTime: 0.9, duration: 0.4 },
//       ],
//     }, {
//       name: 'upper', blend: 'override', weight: 'upperWeight', mask: ['Spine'], states: { … },
//     }],
//     events: [{ clip: 'Walk', time: 0.4, name: 'step' }],
//     rootMotion: { joint: 'Hips', axes: 'xz' },
//   }, skeleton, clips)
//
// Runtime, per instance and frame, in three passes so each is a tight loop
// (the world runs every instance through one pass before the next):
//   advanceGraph  parameters → phases → events → root motion → contributions →
//                 transitions (a firing transition re-gathers the contributions)
//   sampleGraph   every contribution sampled into its own pose slot
//   blendGraph    slots combined per layer, layers applied in order
// A state's leaves share one normalised phase, so blend-tree children stay in
// step (walk/run sync); the phase advances by dt · speed / Σ wᵢ·durationᵢ.
// A blend2d node places its children on a plane driven by two parameters and
// blends by direction and radius (Blend2dDesc).
// An interrupted transition continues from a snapshot of the blended pose.
//
// Several clips at once on one skeleton (a file with one animation per object):
// one layer per clip, each after the first an override masked with
// clipMask(skeleton, clip), so every layer owns the joints its clip animates.
// Masks are per joint: where two clips animate one joint, the later layer sets
// all of it (translation, rotation and scale), even a path only the earlier
// clip animates.

import { fail } from '../core/assert.ts';
import { sampleClip, sampleClipAt, sampleJointChannel, sampleJointChannelAt, PATH_TRANSLATION, type AnimClip } from './clip.ts';
import { createMask, jointIndex, type MaskEntry, type Skeleton } from './skeleton.ts';
import {
  accumulatePoseAt, additiveDelta, applyAdditiveAt, blendPoseAt, copyPose, createPose, normalizePose, restPose, type Pose,
} from './pose.ts';
import { pushEvent, EVENT_CLIP, EVENT_STATE_ENTER, EVENT_STATE_EXIT, type AnimEventQueue } from './events.ts';

// ---------------------------------------------------------------------------
// Description (plain data from the game)

export type ParamType = 'float' | 'bool' | 'trigger';
export interface ParamDesc {
  type?: ParamType;
  value?: number;
}

/** A clip name, a clip with options, a 1D or 2D blend space or a weighted blend. */
export type MotionDesc = string | ClipMotionDesc | Blend1dDesc | Blend2dDesc | BlendDesc;
export interface ClipMotionDesc {
  clip: string;
  /**
   * Additive layers only: the pose deltas are taken against (default 'first': the clip's first frame). An additive
   * clip (createClip) already holds deltas: it takes 'none', which is then the default, and no other value does.
   */
  reference?: 'first' | 'rest' | 'none' | { clip: string; time?: number };
}
export interface Blend1dDesc {
  /** Float parameter that positions the blend. */
  blend1d: string;
  points: readonly { at: number; motion: MotionDesc }[];
}
/**
 * Directional 2D blend. Points may sit at any angle and radius; those on one
 * ray from the origin form a direction, and there must be at least two. At most
 * one point is at the origin (the centre).
 *
 * The angle of the input picks the two neighbouring directions, with weights
 * linear in angle. Along each of the two, the radius interpolates between the
 * centre and the points of that direction, and clamps beyond the outermost one.
 * Without a centre, inputs inside the innermost point take that point, and an
 * input exactly at the origin gives every direction's innermost point an equal
 * weight (the only place where the weights jump).
 *
 * A clip event name carried by several clips of the space is sent by the
 * heaviest of them only. Put the markers at the same normalised phases, or a
 * change of the heaviest clip between two of them can skip or repeat one.
 */
export interface Blend2dDesc {
  /** The two float parameters that position the input: [x, y]. */
  blend2d: readonly [string, string];
  points: readonly { at: readonly [number, number]; motion: MotionDesc }[];
}
export interface BlendDesc {
  /** Children with a constant weight or a parameter name; weights are normalised. */
  blend: readonly { weight: number | string; motion: MotionDesc }[];
}

export interface StateDesc {
  motion: MotionDesc;
  /** Playback rate multiplier: a number or a float parameter name (default 1). */
  speed?: number | string;
  /** Loop (default) or hold the last frame. */
  loop?: boolean;
}

export type Easing = 'linear' | 'smooth' | 'in' | 'out' | 'in-out';

/**
 * 'flag' (bool/trigger set), '!flag', 'speed > 0.5'; operators > >= < <= == !=.
 * Or the object form.
 */
export type ConditionDesc = string | { param: string; op?: '>' | '>=' | '<' | '<=' | '==' | '!='; value?: number };

export interface TransitionDesc {
  /** Source state(s); '*' = any state except the target. */
  from: string | readonly string[];
  to: string;
  /** Crossfade length in seconds (default 0.25; 0 = cut). */
  duration?: number;
  easing?: Easing;
  /** All must hold. */
  when?: readonly ConditionDesc[];
  /** Trigger parameter that must be set; it is consumed when the transition fires. */
  trigger?: string;
  /** Normalised source phase the transition waits for; alone (no conditions or trigger) it fires automatically there. */
  exitTime?: number;
  /** Normalised start phase in the target state (default 0). */
  offset?: number;
  /** Whether another transition may interrupt this one (default true). */
  interruptible?: boolean;
}

export interface LayerDesc {
  name?: string;
  /** How the layer combines with the layers below it (layer 0 is always the base). */
  blend?: 'override' | 'additive';
  /** 0..1, a number or a float parameter name (default 1). */
  weight?: number | string;
  /**
   * Joints the layer affects: createMask entries, or per-joint weights in
   * [0, 1] such as createMask and clipMask return; default all.
   */
  mask?: readonly (string | MaskEntry)[] | Float32Array;
  /** Default: the first state. */
  initial?: string;
  states: Record<string, StateDesc | MotionDesc>;
  transitions?: readonly TransitionDesc[];
}

export interface EventDesc {
  clip: string;
  /** Seconds into the clip. */
  time: number;
  name: string;
}

export interface RootMotionDesc {
  joint: string;
  /** Translation axes moved out of the pose into the root-motion delta (default 'xz'). */
  axes?: 'xz' | 'xyz';
}

export interface GraphDesc {
  params?: Record<string, ParamType | ParamDesc>;
  layers: readonly LayerDesc[];
  events?: readonly EventDesc[];
  rootMotion?: RootMotionDesc;
}

// ---------------------------------------------------------------------------
// Compiled graph (shared by every instance)

const NODE_CLIP = 0;
const NODE_BLEND1D = 1;
const NODE_BLEND = 2;
const NODE_BLEND2D = 3;

/** Closer than this to the origin, or to each other, two blend2d points coincide. */
const SAME_POINT = 1e-6;
/** Points whose angles differ by less than this (radians) share a direction. */
const SAME_ANGLE = 1e-5;
const TAU = 2 * Math.PI;

export const PARAM_FLOAT = 0;
export const PARAM_BOOL = 1;
export const PARAM_TRIGGER = 2;

const OP_GT = 0, OP_GE = 1, OP_LT = 2, OP_LE = 3, OP_EQ = 4, OP_NE = 5;
const OPS: Record<string, number> = { '>': OP_GT, '>=': OP_GE, '<': OP_LT, '<=': OP_LE, '==': OP_EQ, '!=': OP_NE };

export const EASE_LINEAR = 0, EASE_SMOOTH = 1, EASE_IN = 2, EASE_OUT = 3, EASE_IN_OUT = 4;
const EASINGS: Record<Easing, number> = { linear: EASE_LINEAR, smooth: EASE_SMOOTH, in: EASE_IN, out: EASE_OUT, 'in-out': EASE_IN_OUT };

/** Contribution leaf id of a transition snapshot. */
const SNAPSHOT = -1;
/** LayerRuntime.from values. */
const FROM_NONE = -1;
const FROM_SNAPSHOT = -2;

export interface GraphLeaf {
  readonly clip: AnimClip;
  /** Additive layers: the reference pose deltas are taken against. */
  readonly reference: Pose | null;
  /** Clip events: normalised times and ids into eventNames, sorted by time. */
  readonly eventPhase: Float32Array;
  readonly eventId: Int32Array;
  /** Root joint translation at the start and end of the clip (root motion). */
  readonly rootStart: Float32Array;
  readonly rootEnd: Float32Array;
}

/**
 * A blend2d node's geometry. Its children are ordered: the centre (if any),
 * then direction by direction in ascending angle, each by ascending radius.
 */
export interface Blend2dSpace {
  readonly paramY: number;
  readonly centre: boolean;
  /** Per direction: its angle, and its first child (one extra entry ends the last). */
  readonly angle: Float64Array;
  readonly start: Int32Array;
  /** Per child: distance from the origin. */
  readonly radius: Float64Array;
}

export interface GraphState {
  readonly name: string;
  readonly speed: number;
  readonly speedParam: number;
  readonly loop: boolean;
  /** Motion tree in pre-order: node 0 is the root. */
  readonly nodeType: Uint8Array;
  readonly nodeParam: Int16Array;
  readonly nodeLeaf: Int32Array;
  readonly childStart: Int32Array;
  readonly childCount: Int32Array;
  readonly children: Int32Array;
  /** Per child entry: blend1d position or blend constant weight; blend weight parameter (−1 constant). */
  readonly childValue: Float32Array;
  readonly childParam: Int16Array;
  /** Per node: the geometry of a blend2d node, else null. */
  readonly spaces: readonly (Blend2dSpace | null)[];
  /** Per leaf: the outermost blend2d node above it (−1 none); its leaves share their events. */
  readonly leafGroup: Int32Array;
  /** Global leaf ids of this state's clip nodes, in node order. */
  readonly leaves: Int32Array;
  /** Scratch: node weights and per-leaf weights (single-threaded; recomputed on use). */
  readonly nodeW: Float32Array;
  readonly leafW: Float32Array;
}

export interface GraphTransition {
  readonly to: number;
  readonly duration: number;
  readonly easing: number;
  readonly trigger: number;
  readonly condParam: Int16Array;
  readonly condOp: Uint8Array;
  readonly condValue: Float32Array;
  readonly exitTime: number;
  readonly offset: number;
  readonly interruptible: boolean;
}

export interface GraphLayer {
  readonly name: string;
  readonly additive: boolean;
  readonly weight: number;
  readonly weightParam: number;
  readonly mask: Float32Array | null;
  /**
   * Joints the layer can change (null = all): mask weight > 0, and for additive
   * layers only joints a clip animates or whose clip base differs from its reference.
   */
  readonly joints: Uint16Array | null;
  readonly initial: number;
  readonly states: readonly GraphState[];
  readonly transitions: readonly GraphTransition[];
  /** Per state, the transitions to check in declaration order (indices into transitions). */
  readonly outgoing: readonly Int32Array[];
  /** Upper bound of contributions per frame (both states of a transition plus a snapshot). */
  readonly maxContributions: number;
  readonly hasTransitions: boolean;
}

export interface AnimGraph {
  readonly skeleton: Skeleton;
  readonly paramNames: readonly string[];
  readonly paramType: Uint8Array;
  readonly paramDefault: Float32Array;
  readonly layers: readonly GraphLayer[];
  readonly leaves: readonly GraphLeaf[];
  readonly eventNames: readonly string[];
  /** Root-motion joint (−1 off) and whether y is extracted too. */
  readonly rootJoint: number;
  readonly rootY: boolean;
  /** Lookups for load-time setup (fail on unknown names). */
  param(name: string): number;
  event(name: string): number;
  layer(name: string): number;
  state(layer: number, name: string): number;
}

const CONDITION_RE = /^(!?)([A-Za-z_][\w.-]*)(?:\s*(>=|<=|==|!=|>|<)\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?))?$/;

/** Clips by name: an object, a Map, or an array (looked up by clip.name). */
export type ClipSet = Record<string, AnimClip> | ReadonlyMap<string, AnimClip> | readonly AnimClip[];

/** Sorts a blend2d node's points into children order and groups them into directions. */
function layoutBlend2d(
  desc: Blend2dDesc, paramY: number, where: string,
): { space: Blend2dSpace; motions: MotionDesc[] } {
  const points = desc.points.map((p) => {
    if (!(p.at.length === 2 && Number.isFinite(p.at[0]) && Number.isFinite(p.at[1]))) {
      fail(`graph: ${where}: blend2d point [${p.at.join(', ')}] needs two finite numbers`);
    }
    const x = p.at[0], y = p.at[1], r = Math.sqrt(x * x + y * y);
    let angle = r <= SAME_POINT ? 0 : Math.atan2(y, x);
    // −π and π are one direction.
    if (angle <= SAME_ANGLE - Math.PI) angle += TAU;
    return { x, y, r, angle, motion: p.motion };
  });
  const centres = points.filter((p) => p.r <= SAME_POINT);
  if (centres.length > 1) fail(`graph: ${where}: blend2d has more than one point at the origin`);
  const outer = points.filter((p) => p.r > SAME_POINT).sort((a, b) => a.angle - b.angle);
  const directions: (typeof outer)[] = [];
  for (const p of outer) {
    const last = directions[directions.length - 1];
    if (last && p.angle - last[0].angle < SAME_ANGLE) last.push(p);
    else directions.push([p]);
  }
  if (directions.length < 2) fail(`graph: ${where}: blend2d needs points in at least two directions from the origin`);
  const ordered = [...centres];
  const start = [ordered.length];
  for (const d of directions) {
    d.sort((a, b) => a.r - b.r);
    for (let i = 1; i < d.length; i++) {
      if (d[i].r - d[i - 1].r <= SAME_POINT) fail(`graph: ${where}: blend2d has two points at [${d[i].x}, ${d[i].y}]`);
    }
    ordered.push(...d);
    start.push(ordered.length);
  }
  return {
    space: {
      paramY, centre: centres.length === 1,
      angle: Float64Array.from(directions, (d) => d.reduce((min, p) => Math.min(min, p.angle), Infinity)),
      start: Int32Array.from(start), radius: Float64Array.from(ordered, (p) => p.r),
    },
    motions: ordered.map((p) => p.motion),
  };
}

function clipLookup(clips: ClipSet): (name: string) => AnimClip {
  let map: Map<string, AnimClip>;
  if (clips instanceof Map) map = clips as Map<string, AnimClip>;
  else if (Array.isArray(clips)) map = new Map((clips as readonly AnimClip[]).map((c) => [c.name, c]));
  else map = new Map(Object.entries(clips as Record<string, AnimClip>));
  return (name) => {
    const c = map.get(name);
    if (!c) fail(`graph: no clip named '${name}' (have ${[...map.keys()].join(', ')})`);
    return c;
  };
}

/** A layer's mask from its entries, or a copy of the per-joint weights it was given. */
function layerMask(skel: Skeleton, mask: NonNullable<LayerDesc['mask']>, lname: string): Float32Array {
  if (!(mask instanceof Float32Array)) return createMask(skel, mask);
  // One entry per joint, then optionally one per morph weight (a mask of joints only leaves the weights alone).
  if (mask.length !== skel.jointCount && mask.length !== skel.jointCount + skel.weightCount) {
    fail(`graph: layer '${lname}' mask has ${mask.length} weights for ${skel.jointCount} joints${skel.weightCount ? ` and ${skel.weightCount} morph weights` : ''}`);
  }
  for (let j = 0; j < mask.length; j++) {
    if (!(mask[j] >= 0 && mask[j] <= 1)) fail(`graph: layer '${lname}' mask weight ${mask[j]} of joint ${j} is not in [0, 1]`);
  }
  return Float32Array.from(mask);
}

/** @internal Refuses a layer without states and a state without a motion, which would end in a TypeError further on. */
export function checkLayers(layers: readonly LayerDesc[], where: string): void {
  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li] as LayerDesc | null | undefined, states: unknown = layer?.states;
    if (states === null || typeof states !== 'object') fail(`${where}: layer ${li} needs { states: { … } }`);
    for (const name in states) {
      const state = (states as Record<string, unknown>)[name];
      if (state === null || (typeof state !== 'string' && typeof state !== 'object')) fail(`${where}: layer ${li} state '${name}' needs a clip name or a motion`);
    }
  }
}

export function compileGraph(desc: GraphDesc, skel: Skeleton, clips: ClipSet): AnimGraph {
  checkLayers(desc.layers, 'graph');
  const getClip = clipLookup(clips);
  for (const c of new Set([...(Array.isArray(clips) ? clips : clips instanceof Map ? [...clips.values()] : Object.values(clips))])) {
    if ((c as AnimClip).jointCount !== skel.jointCount) fail(`graph: clip '${(c as AnimClip).name}' was built for another skeleton`);
  }
  // Parameters.
  const paramNames: string[] = [];
  const paramTypes: number[] = [];
  const paramDefaults: number[] = [];
  for (const [name, p] of Object.entries(desc.params ?? {})) {
    const d: ParamDesc = typeof p === 'string' ? { type: p } : p;
    const type = d.type ?? 'float';
    if (type !== 'float' && type !== 'bool' && type !== 'trigger') fail(`graph: parameter '${name}' has unknown type ${String(type)}`);
    paramNames.push(name);
    paramTypes.push(type === 'float' ? PARAM_FLOAT : type === 'bool' ? PARAM_BOOL : PARAM_TRIGGER);
    paramDefaults.push(d.value ?? 0);
  }
  const paramIndex = (name: string, where: string): number => {
    const i = paramNames.indexOf(name);
    if (i < 0) fail(`graph: ${where} uses undeclared parameter '${name}'`);
    return i;
  };
  // Events.
  const eventNames: string[] = [];
  for (const e of desc.events ?? []) if (!eventNames.includes(e.name)) eventNames.push(e.name);
  // Root motion.
  const rootJoint = desc.rootMotion ? jointIndex(skel, desc.rootMotion.joint) : -1;
  const rootY = desc.rootMotion?.axes === 'xyz';

  const leaves: GraphLeaf[] = [];
  const restReference = createPose(skel.jointCount, skel.weightCount);
  restPose(restReference, skel);
  const referenceCache = new Map<string, Pose>();
  // A new pose is no difference; subtracting it changes nothing but picks the w ≥ 0 rotations that adding needs.
  const noReference = createPose(skel.jointCount, skel.weightCount);
  const referenceOf = (clip: AnimClip, ref: ClipMotionDesc['reference']): Pose => {
    if (clip.additive) {
      if (ref !== undefined && ref !== 'none') fail(`graph: clip '${clip.name}' is additive and takes no reference but 'none'`);
      return noReference;
    }
    if (ref === 'none') fail(`graph: clip '${clip.name}': reference 'none' needs a clip made with createClip(…, { additive: true })`);
    if (ref === 'rest') return restReference;
    const src = ref === undefined || ref === 'first' ? clip : getClip(ref.clip);
    const time = ref === undefined || ref === 'first' ? 0 : ref.time ?? 0;
    const key = `${src.name}@${time}`;
    if (src.additive) fail(`graph: clip '${clip.name}': the reference clip '${src.name}' is additive and holds no pose`);
    let p = referenceCache.get(key);
    if (!p) {
      p = createPose(skel.jointCount, skel.weightCount);
      sampleClip(src, new Uint32Array(Math.max(1, src.cursorCount)), time, p, null);
      referenceCache.set(key, p);
    }
    return p;
  };
  const makeLeaf = (clip: AnimClip, additive: boolean, ref: ClipMotionDesc['reference']): number => {
    if (clip.additive && !additive) fail(`graph: clip '${clip.name}' is additive and plays on additive layers only`);
    const evs = (desc.events ?? []).filter((e) => e.clip === clip.name).slice().sort((a, b) => a.time - b.time);
    for (const e of evs) {
      if (!(e.time >= 0 && e.time <= clip.duration)) fail(`graph: event '${e.name}' at ${e.time} s lies outside clip '${clip.name}' (${clip.duration} s)`);
    }
    const rootStart = new Float32Array(3), rootEnd = new Float32Array(3);
    if (rootJoint >= 0) {
      sampleJointChannel(clip, rootJoint, PATH_TRANSLATION, 0, rootStart, 0);
      sampleJointChannel(clip, rootJoint, PATH_TRANSLATION, clip.duration, rootEnd, 0);
    }
    leaves.push({
      clip,
      reference: additive ? referenceOf(clip, ref) : null,
      eventPhase: Float32Array.from(evs.map((e) => (clip.duration > 0 ? e.time / clip.duration : 0))),
      eventId: Int32Array.from(evs.map((e) => eventNames.indexOf(e.name))),
      rootStart, rootEnd,
    });
    return leaves.length - 1;
  };

  const layers: GraphLayer[] = desc.layers.map((ld, li) => {
    const lname = ld.name ?? `layer${li}`;
    const additive = li > 0 && ld.blend === 'additive';
    const stateNames = Object.keys(ld.states);
    if (stateNames.length === 0) fail(`graph: layer '${lname}' has no states`);
    let maxLeaves = 1;
    const states: GraphState[] = stateNames.map((sname) => {
      const raw = ld.states[sname];
      const sd: StateDesc = typeof raw === 'string' || !('motion' in raw) ? { motion: raw as MotionDesc } : (raw as StateDesc);
      const where = `layer '${lname}' state '${sname}'`;
      const nodeType: number[] = [], nodeParam: number[] = [], nodeLeaf: number[] = [];
      const childLists: { node: number; value: number; param: number }[][] = [];
      const spaces: (Blend2dSpace | null)[] = [];
      const stateLeaves: number[] = [], leafGroups: number[] = [];
      const floatParam = (name: string): number => {
        const i = paramIndex(name, where);
        if (paramTypes[i] !== PARAM_FLOAT) fail(`graph: ${where}: blend2d parameter '${name}' is not a float`);
        return i;
      };
      const visit = (m: MotionDesc, group: number): number => {
        const id = nodeType.length;
        childLists.push([]);
        spaces.push(null);
        if (typeof m === 'string' || 'clip' in m) {
          const cm: ClipMotionDesc = typeof m === 'string' ? { clip: m } : m;
          nodeType.push(NODE_CLIP); nodeParam.push(-1);
          const leaf = makeLeaf(getClip(cm.clip), additive, cm.reference);
          nodeLeaf.push(leaf);
          stateLeaves.push(leaf);
          leafGroups.push(group);
          return id;
        }
        if ('blend1d' in m) {
          nodeType.push(NODE_BLEND1D); nodeParam.push(paramIndex(m.blend1d, where)); nodeLeaf.push(-1);
          if (m.points.length === 0) fail(`graph: ${where}: blend1d has no points`);
          const sorted = m.points.slice().sort((a, b) => a.at - b.at);
          for (let i = 1; i < sorted.length; i++) if (!(sorted[i].at > sorted[i - 1].at)) fail(`graph: ${where}: blend1d points must have distinct positions`);
          for (const p of sorted) {
            const child = visit(p.motion, group);
            childLists[id].push({ node: child, value: p.at, param: -1 });
          }
          return id;
        }
        if ('blend2d' in m) {
          if (m.blend2d.length !== 2) fail(`graph: ${where}: blend2d needs two parameter names`);
          nodeType.push(NODE_BLEND2D); nodeParam.push(floatParam(m.blend2d[0])); nodeLeaf.push(-1);
          const { space, motions } = layoutBlend2d(m, floatParam(m.blend2d[1]), where);
          spaces[id] = space;
          for (const motion of motions) {
            const child = visit(motion, group >= 0 ? group : id);
            childLists[id].push({ node: child, value: 0, param: -1 });
          }
          return id;
        }
        if ('blend' in m) {
          nodeType.push(NODE_BLEND); nodeParam.push(-1); nodeLeaf.push(-1);
          if (m.blend.length === 0) fail(`graph: ${where}: blend has no children`);
          for (const c of m.blend) {
            const child = visit(c.motion, group);
            const param = typeof c.weight === 'string' ? paramIndex(c.weight, where) : -1;
            childLists[id].push({ node: child, value: typeof c.weight === 'number' ? c.weight : 0, param });
          }
          return id;
        }
        return fail(`graph: ${where}: unknown motion ${JSON.stringify(m)}`);
      };
      visit(sd.motion, -1);
      maxLeaves = Math.max(maxLeaves, stateLeaves.length);
      const nodeCount = nodeType.length;
      const childStart = new Int32Array(nodeCount), childCount = new Int32Array(nodeCount);
      const flat: number[] = [], values: number[] = [], params: number[] = [];
      for (let i = 0; i < nodeCount; i++) {
        childStart[i] = flat.length;
        childCount[i] = childLists[i].length;
        for (const c of childLists[i]) { flat.push(c.node); values.push(c.value); params.push(c.param); }
      }
      const speed = typeof sd.speed === 'number' ? sd.speed : 1;
      return {
        name: sname, speed, speedParam: typeof sd.speed === 'string' ? paramIndex(sd.speed, where) : -1, loop: sd.loop !== false,
        nodeType: Uint8Array.from(nodeType), nodeParam: Int16Array.from(nodeParam), nodeLeaf: Int32Array.from(nodeLeaf),
        childStart, childCount, children: Int32Array.from(flat), childValue: Float32Array.from(values), childParam: Int16Array.from(params),
        spaces, leafGroup: Int32Array.from(leafGroups),
        leaves: Int32Array.from(stateLeaves), nodeW: new Float32Array(nodeCount), leafW: new Float32Array(stateLeaves.length),
      };
    });
    const stateIndex = (name: string, where: string): number => {
      const i = stateNames.indexOf(name);
      if (i < 0) fail(`graph: layer '${lname}' ${where}: no state '${name}' (have ${stateNames.join(', ')})`);
      return i;
    };
    const transitions: GraphTransition[] = [];
    const sources: (number[] | null)[] = [];
    for (const td of ld.transitions ?? []) {
      const where = `transition to '${td.to}'`;
      const to = stateIndex(td.to, where);
      const fromList = typeof td.from === 'string' ? [td.from] : td.from;
      sources.push(fromList.includes('*') ? null : fromList.map((f) => stateIndex(f, where)));
      const condParam: number[] = [], condOp: number[] = [], condValue: number[] = [];
      for (const c of td.when ?? []) {
        if (typeof c === 'string') {
          const m = CONDITION_RE.exec(c.trim());
          if (!m) fail(`graph: layer '${lname}' ${where}: cannot parse condition '${c}'`);
          const p = paramIndex(m[2], where);
          if (m[3]) {
            if (m[1]) fail(`graph: layer '${lname}' ${where}: '!' cannot combine with a comparison in '${c}'`);
            condParam.push(p); condOp.push(OPS[m[3]]); condValue.push(Number(m[4]));
          } else {
            condParam.push(p); condOp.push(m[1] ? OP_EQ : OP_NE); condValue.push(0);
          }
        } else {
          condParam.push(paramIndex(c.param, where));
          condOp.push(OPS[c.op ?? '!=']);
          condValue.push(c.value ?? 0);
        }
      }
      let trigger = -1;
      if (td.trigger !== undefined) {
        trigger = paramIndex(td.trigger, where);
        if (paramTypes[trigger] !== PARAM_TRIGGER) fail(`graph: layer '${lname}' ${where}: '${td.trigger}' is not a trigger parameter`);
      }
      const duration = td.duration ?? 0.25;
      if (!(duration >= 0)) fail(`graph: layer '${lname}' ${where}: duration must be ≥ 0`);
      const easing = EASINGS[td.easing ?? 'smooth'];
      if (easing === undefined) fail(`graph: layer '${lname}' ${where}: unknown easing '${td.easing}'`);
      const exitTime = td.exitTime ?? -1;
      if (td.exitTime !== undefined && !(td.exitTime >= 0 && td.exitTime <= 1)) fail(`graph: layer '${lname}' ${where}: exitTime must be in [0, 1]`);
      if (condParam.length === 0 && trigger < 0 && exitTime < 0) fail(`graph: layer '${lname}' ${where}: needs a condition, a trigger or an exit time`);
      transitions.push({
        to, duration, easing, trigger,
        condParam: Int16Array.from(condParam), condOp: Uint8Array.from(condOp), condValue: Float32Array.from(condValue),
        exitTime, offset: td.offset ?? 0, interruptible: td.interruptible !== false,
      });
    }
    const outgoing = states.map((_, s) => Int32Array.from(transitions.map((_, i) => i).filter((i) => {
      const src = sources[i];
      return transitions[i].to !== s && (src === null || src.includes(s));
    })));
    const hasTransitions = transitions.length > 0;
    let weightParam = -1;
    if (typeof ld.weight === 'string') weightParam = paramIndex(ld.weight, `layer '${lname}' weight`);
    const mask = li > 0 && ld.mask ? layerMask(skel, ld.mask, lname) : null;
    let joints: Uint16Array | null = null;
    if (li > 0) {
      const use = new Uint8Array(skel.jointCount);
      for (let j = 0; j < skel.jointCount; j++) use[j] = mask === null || mask[j] > 0 ? 1 : 0;
      if (additive) {
        const moves = new Uint8Array(skel.jointCount);
        for (const st of states) {
          for (const leafId of st.leaves) {
            const leaf = leaves[leafId], clip = leaf.clip, ref = leaf.reference as Pose;
            for (let j = 0; j < skel.jointCount; j++) {
              if (clip.animated[j]) { moves[j] = 1; continue; }
              let d = 0;
              for (let a = 0; a < 3; a++) d = Math.max(d, Math.abs(clip.baseT[j * 3 + a] - ref.t[j * 3 + a]), Math.abs(clip.baseS[j * 3 + a] - ref.s[j * 3 + a]));
              for (let a = 0; a < 4; a++) d = Math.max(d, Math.min(Math.abs(clip.baseR[j * 4 + a] - ref.r[j * 4 + a]), Math.abs(clip.baseR[j * 4 + a] + ref.r[j * 4 + a])));
              if (d > 1e-7) moves[j] = 1;
            }
          }
        }
        for (let j = 0; j < skel.jointCount; j++) use[j] &= moves[j];
      }
      const list: number[] = [];
      for (let j = 0; j < skel.jointCount; j++) if (use[j]) list.push(j);
      if (list.length < skel.jointCount) joints = Uint16Array.from(list);
    }
    return {
      name: lname, additive,
      weight: typeof ld.weight === 'number' ? ld.weight : 1, weightParam,
      mask, joints,
      initial: ld.initial !== undefined ? stateIndex(ld.initial, 'initial') : 0,
      states, transitions, outgoing,
      // Any state may be crossfaded to by the game (crossfade()), so size for two states and a snapshot.
      maxContributions: 2 * maxLeaves + 1,
      hasTransitions,
    };
  });
  if (layers.length === 0) fail('graph: no layers');
  for (const e of desc.events ?? []) getClip(e.clip);

  const find = (list: readonly string[], name: string, what: string): number => {
    const i = list.indexOf(name);
    if (i < 0) fail(`graph: no ${what} named '${name}'`);
    return i;
  };
  return {
    skeleton: skel,
    paramNames, paramType: Uint8Array.from(paramTypes), paramDefault: Float32Array.from(paramDefaults),
    layers, leaves, eventNames, rootJoint, rootY,
    param: (name) => find(paramNames, name, 'parameter'),
    event: (name) => find(eventNames, name, 'event'),
    layer: (name) => find(layers.map((l) => l.name), name, 'layer'),
    state: (layer, name) => {
      const l = layers[layer];
      if (!l) fail(`graph: no layer ${layer}`);
      return find(l.states.map((s) => s.name), name, `state in layer '${l.name}'`);
    },
  };
}

// ---------------------------------------------------------------------------
// Per-instance runtime

export interface LayerRuntime {
  /** Current (target) state and its normalised phase. */
  state: number;
  phase: number;
  /** The phase was set and nothing has advanced it: a clip event exactly there is still to be sent. */
  fresh: boolean;
  /** Transition source: FROM_NONE, FROM_SNAPSHOT or a state index. */
  from: number;
  fromPhase: number;
  elapsed: number;
  duration: number;
  easing: number;
  interruptible: boolean;
  /** Effective layer weight this frame. */
  weight: number;
  /** Eased weight of the transition target (1 when no transition runs). */
  alpha: number;
  /** Blended pose frozen when a transition was interrupted. */
  readonly snapshot: Pose | null;
  /** This frame's contributions: leaf (SNAPSHOT for the snapshot), weight, clip time. */
  count: number;
  readonly leaf: Int32Array;
  readonly w: Float32Array;
  readonly time: Float32Array;
  /** One pose per contribution; slot 0 is the layer result (the instance pose for layer 0). */
  readonly slots: readonly Pose[];
  prevCount: number;
  prevWeight: number;
  readonly prevLeaf: Int32Array;
  readonly prevW: Float32Array;
  readonly prevTime: Float32Array;
}

export interface GraphInstance {
  readonly graph: AnimGraph;
  /** Parameter values; write directly or through setParam/trigger. */
  readonly params: Float32Array;
  readonly layers: readonly LayerRuntime[];
  /** Cursor arrays per graph leaf. */
  readonly cursors: readonly Uint32Array[];
  /** Root motion of the last advance: model-space translation delta (x, y, z). */
  readonly rootDelta: Float32Array;
  /** Playback rate of the whole graph. */
  timeScale: number;
  /** Seconds the next advanceGraphStep advances (set by the caller). */
  dt: number;
  /** Crossfade request read by startCrossfade (duration s, easing code, start phase, interruptible). */
  xfDuration: number;
  xfEasing: number;
  xfOffset: number;
  xfInterruptible: boolean;
  /**
   * Scratch for values passed between the runtime functions: doubles given as
   * arguments to calls V8 does not inline are boxed (allocated), arrays are not.
   */
  readonly scratch: Float64Array;
}

/** Per-instance state; `out` becomes slot 0 of the base layer (the instance's local pose). Load time. */
export function createGraphInstance(graph: AnimGraph, out: Pose): GraphInstance {
  const n = graph.skeleton.jointCount, nw = graph.skeleton.weightCount;
  const layers: LayerRuntime[] = graph.layers.map((l, li) => {
    const m = l.maxContributions;
    const slots: Pose[] = [];
    for (let k = 0; k < m; k++) slots.push(li === 0 && k === 0 ? out : createPose(n, nw));
    return {
      // −0: double-represented fields from the start (see GraphInstance.scratch).
      state: l.initial, phase: -0, fresh: true, from: FROM_NONE, fromPhase: -0, elapsed: -0, duration: -0, easing: EASE_LINEAR, interruptible: true,
      weight: 0.5, alpha: 0.5,
      snapshot: createPose(n, nw),
      count: 0, leaf: new Int32Array(m), w: new Float32Array(m), time: new Float32Array(m), slots,
      prevCount: -1, prevWeight: -1, prevLeaf: new Int32Array(m), prevW: new Float32Array(m), prevTime: new Float32Array(m),
    };
  });
  const gi: GraphInstance = {
    graph, params: Float32Array.from(graph.paramDefault), layers,
    cursors: graph.leaves.map((leaf) => new Uint32Array(Math.max(1, leaf.clip.cursorCount))),
    rootDelta: new Float32Array(3), timeScale: 1,
    // Fractional initial values give these fields a double representation from the start (stored in place).
    dt: 1 / 60, xfDuration: 0.25, xfEasing: EASE_SMOOTH, xfOffset: 0.5, xfInterruptible: true,
    scratch: new Float64Array(16),
  };
  for (let li = 0; li < layers.length; li++) gatherContributions(gi, li);
  return gi;
}

/** Sets L.alpha, the eased weight of the transition target (1 without a transition). */
function layerAlpha(L: LayerRuntime): void {
  if (L.from === FROM_NONE) { L.alpha = 1; return; }
  const u = L.duration > 0 ? L.elapsed / L.duration : 1;
  if (u <= 0) { L.alpha = 0; return; }
  if (u >= 1) { L.alpha = 1; return; }
  switch (L.easing) {
    case EASE_SMOOTH: L.alpha = u * u * (3 - 2 * u); return;
    case EASE_IN: L.alpha = u * u; return;
    case EASE_OUT: L.alpha = 1 - (1 - u) * (1 - u); return;
    case EASE_IN_OUT: L.alpha = u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u); return;
    default: L.alpha = u;
  }
}

/**
 * Child weights of a blend2d node (nodeW[node] split over its children).
 * Arguments are integers and objects, and the maths stays in locals, so
 * nothing is boxed.
 */
function computeBlend2d(state: GraphState, space: Blend2dSpace, params: Float32Array, node: number): void {
  const nodeW = state.nodeW, children = state.children;
  const first = state.childStart[node], count = state.childCount[node];
  for (let c = 0; c < count; c++) nodeW[children[first + c]] = 0;
  let x = params[state.nodeParam[node]], y = params[space.paramY];
  let r = Math.sqrt(x * x + y * y);
  if (!(r >= 0)) { x = 0; y = 0; r = 0; } // a NaN parameter reads as rest
  const { angle, start, radius, centre } = space;
  const directions = angle.length, w = nodeW[node];
  if (r === 0 && !centre) {
    for (let d = 0; d < directions; d++) nodeW[children[first + start[d]]] = w / directions;
    return;
  }
  // atan2(±0, ±0) depends on the zeros' signs; at the origin any angle gives the centre everything.
  const theta = r === 0 ? 0 : Math.atan2(y, x);
  let a = directions - 1; // below the first angle: between the last direction and the first
  for (let d = 0; d < directions; d++) if (angle[d] <= theta) a = d;
  const b = (a + 1) % directions;
  let gap = angle[b] - angle[a], past = theta - angle[a];
  if (gap <= 0) gap += TAU;
  if (past < 0) past += TAU;
  // A direction stored just above π leaves an input just past it still negative.
  const u = past <= 0 ? 0 : past < gap ? past / gap : 1;
  for (let side = 0; side < 2; side++) {
    const d = side === 0 ? a : b, share = w * (side === 0 ? 1 - u : u);
    const lo = start[d], hi = start[d + 1] - 1;
    let k = lo;
    while (k <= hi && radius[k] <= r) k++;
    if (k > hi) {
      nodeW[children[first + hi]] += share;
    } else if (k > lo) {
      const t = (r - radius[k - 1]) / (radius[k] - radius[k - 1]);
      nodeW[children[first + k - 1]] += share * (1 - t);
      nodeW[children[first + k]] += share * t;
    } else if (centre) {
      const t = r / radius[lo];
      nodeW[children[first]] += share * (1 - t);
      nodeW[children[first + lo]] += share * t;
    } else {
      nodeW[children[first + lo]] += share;
    }
  }
}

/** Leaf weights of a state's blend tree from the current parameters (into state.leafW). */
function computeLeafWeights(state: GraphState, params: Float32Array): void {
  const nodeW = state.nodeW, types = state.nodeType;
  nodeW[0] = 1;
  let leaf = 0;
  for (let i = 0; i < types.length; i++) {
    const w = nodeW[i], type = types[i];
    if (type === NODE_CLIP) { state.leafW[leaf++] = w; continue; }
    const first = state.childStart[i], count = state.childCount[i];
    if (type === NODE_BLEND2D) {
      computeBlend2d(state, state.spaces[i] as Blend2dSpace, params, i);
    } else if (type === NODE_BLEND1D) {
      const x = params[state.nodeParam[i]] || 0; // a NaN parameter reads as 0, as in a blend2d
      for (let c = 0; c < count; c++) nodeW[state.children[first + c]] = 0;
      if (count === 1 || x <= state.childValue[first]) nodeW[state.children[first]] = w;
      else if (x >= state.childValue[first + count - 1]) nodeW[state.children[first + count - 1]] = w;
      else {
        let c = 0;
        while (c < count - 2 && x >= state.childValue[first + c + 1]) c++;
        const a = state.childValue[first + c], b = state.childValue[first + c + 1];
        const u = (x - a) / (b - a);
        nodeW[state.children[first + c]] = w * (1 - u);
        nodeW[state.children[first + c + 1]] = w * u;
      }
    } else {
      let sum = 0;
      for (let c = 0; c < count; c++) {
        const p = state.childParam[first + c];
        const v = p >= 0 ? params[p] : state.childValue[first + c];
        sum += v > 0 ? v : 0;
      }
      for (let c = 0; c < count; c++) {
        const p = state.childParam[first + c];
        const v = p >= 0 ? params[p] : state.childValue[first + c];
        nodeW[state.children[first + c]] = sum > 0 ? (w * (v > 0 ? v : 0)) / sum : c === 0 ? w : 0;
      }
    }
  }
}

/**
 * Normalised phase per second of a state (after computeLeafWeights) into
 * gi.scratch[0]: speed · timeScale / Σ leafW · duration (0 for empty clips).
 */
function phaseRate(gi: GraphInstance, state: GraphState): void {
  let d = 0;
  for (let i = 0; i < state.leaves.length; i++) d += state.leafW[i] * gi.graph.leaves[state.leaves[i]].clip.duration;
  const speed = state.speedParam >= 0 ? state.speed * gi.params[state.speedParam] : state.speed;
  const rate = d > 1e-6 ? (speed * gi.timeScale) / d : 0;
  // A speed parameter that is no number for one frame (a distance over a time step of 0) must not stay in the phase.
  gi.scratch[0] = rate > -Infinity && rate < Infinity ? rate : 0;
}

function conditionsHold(t: GraphTransition, params: Float32Array): boolean {
  for (let c = 0; c < t.condParam.length; c++) {
    const v = params[t.condParam[c]], x = t.condValue[c];
    switch (t.condOp[c]) {
      case OP_GT: if (!(v > x)) return false; break;
      case OP_GE: if (!(v >= x)) return false; break;
      case OP_LT: if (!(v < x)) return false; break;
      case OP_LE: if (!(v <= x)) return false; break;
      case OP_EQ: if (!(v === x)) return false; break;
      default: if (!(v !== x)) return false;
    }
  }
  return true;
}

/**
 * Starts a crossfade of layer `li` to `state` (what a firing transition does;
 * games call it to drive states directly). An active transition is frozen
 * into the layer snapshot first. Duration 0 cuts.
 */
export function crossfade(
  gi: GraphInstance, li: number, state: number, duration: number, easing: number, offset: number, interruptible: boolean,
  queue: AnimEventQueue | null, instanceId: number,
): void {
  gi.xfDuration = duration; gi.xfEasing = easing; gi.xfOffset = offset; gi.xfInterruptible = interruptible;
  startCrossfade(gi, li, state, queue, instanceId);
}

/** crossfade with its timing read from gi.xfDuration, xfEasing, xfOffset and xfInterruptible. */
export function startCrossfade(gi: GraphInstance, li: number, state: number, queue: AnimEventQueue | null, instanceId: number): void {
  const L = gi.layers[li];
  if (queue) {
    pushEvent(queue, EVENT_STATE_EXIT, L.state, instanceId, li);
    pushEvent(queue, EVENT_STATE_ENTER, state, instanceId, li);
  }
  if (!(gi.xfDuration > 0)) {
    L.from = FROM_NONE;
  } else if (L.from !== FROM_NONE && L.snapshot) {
    // Interrupted: freeze the current blend (the layer's current contributions) and fade from it.
    evaluateLayerInto(gi, li, L.snapshot);
    L.from = FROM_SNAPSHOT;
  } else {
    L.from = L.state;
    L.fromPhase = L.phase;
  }
  L.state = state;
  L.phase = gi.xfOffset;
  L.fresh = true;
  L.elapsed = 0;
  L.duration = gi.xfDuration;
  L.easing = gi.xfEasing;
  L.interruptible = gi.xfInterruptible;
}

/**
 * Logic pass: transitions, phases, clip events and root motion; leaves this
 * frame's contributions in every layer. Returns true when any contribution or
 * layer weight differs from the previous frame (the pose must be re-evaluated).
 */
export function advanceGraph(gi: GraphInstance, dt: number, queue: AnimEventQueue | null, instanceId: number): boolean {
  gi.dt = dt;
  return advanceGraphStep(gi, queue, instanceId);
}

/** advanceGraph by gi.dt. */
export function advanceGraphStep(gi: GraphInstance, queue: AnimEventQueue | null, instanceId: number): boolean {
  const graph = gi.graph, params = gi.params, dt = gi.dt, sc = gi.scratch;
  const rd = gi.rootDelta;
  rd[0] = 0; rd[1] = 0; rd[2] = 0;
  let changed = false;
  for (let li = 0; li < graph.layers.length; li++) {
    const layer = graph.layers[li], L = gi.layers[li];
    // Layer weight.
    let lw = layer.weightParam >= 0 ? params[layer.weightParam] * layer.weight : layer.weight;
    lw = li === 0 ? 1 : lw < 0 ? 0 : lw > 1 ? 1 : lw;
    L.weight = lw;
    // Phases.
    const state = layer.states[L.state];
    computeLeafWeights(state, params);
    phaseRate(gi, state);
    const p0 = L.phase;
    const p1 = p0 + dt * sc[0];
    L.phase = state.loop ? p1 - Math.floor(p1) : p1 < 0 ? 0 : p1 > 1 ? 1 : p1;
    const p1c = state.loop ? p1 : L.phase;
    let from: GraphState | null = null, f0 = 0, f1 = 0;
    if (L.from >= 0) {
      from = layer.states[L.from];
      computeLeafWeights(from, params);
      phaseRate(gi, from);
      f0 = L.fromPhase;
      f1 = f0 + dt * sc[0];
      L.fromPhase = from.loop ? f1 - Math.floor(f1) : f1 < 0 ? 0 : f1 > 1 ? 1 : f1;
      if (!from.loop) f1 = L.fromPhase;
    }
    if (L.from !== FROM_NONE) {
      L.elapsed += dt;
      if (L.elapsed >= L.duration) { L.from = FROM_NONE; from = null; }
    }
    layerAlpha(L);
    // Clip events of the current state.
    // In the order they were reached: forward from the first event past p0, backward from the last one before it,
    // so a frame that wraps sends the events before the wrap first.
    // The place a state starts at counts as reached with the first step off it.
    const fresh = L.fresh;
    if (p1c !== p0) L.fresh = false;
    if (queue && p1c !== p0) {
      const forward = p1c > p0;
      const start = state.loop ? p0 - Math.floor(p0) : p0;
      // On leaving a wrap backwards the first crossing is below 1. The markers at 0 and 1 belong
      // together at the *next* wrap, in that order. Forward the order there is 1 then 0.
      const f0 = state.loop && !forward && start === 0 ? 1 : start;
      for (let i = 0; i < state.leaves.length; i++) {
        if (!(state.leafW[i] > 0)) continue;
        const leaf = graph.leaves[state.leaves[i]], ne = leaf.eventPhase.length;
        if (ne === 0) continue;
        // A fresh start is separate from the periodic sequence, which excludes its starting point.
        if (fresh) {
          for (let k = 0; k < ne; k++) {
            const e = forward ? k : ne - 1 - k;
            if (leaf.eventPhase[e] !== p0 || (state.leafGroup[i] >= 0 && sentByHeavier(state, graph.leaves, i, leaf.eventId[e]))) continue;
            const slot = pushEvent(queue, EVENT_CLIP, leaf.eventId[e], instanceId, li);
            if (slot >= 0) queue.time[slot] = p0 * leaf.clip.duration;
          }
        }
        let first = 0;
        if (forward) { while (first < ne && leaf.eventPhase[first] <= f0) first++; }
        else {
          first = ne - 1;
          while (first >= 0 && leaf.eventPhase[first] >= f0) first--;
          first += ne;
        }
        const begin = queue.count;
        let repeats = 0;
        for (let k = 0; k < ne; k++) {
          const e = forward ? (first + k) % ne : (first - k) % ne;
          const x = leaf.eventPhase[e];
          const crossings = forward
            ? (state.loop ? Math.floor(p1c - x) - Math.floor(p0 - x) : (p0 < x && x <= p1c ? 1 : 0))
            : (state.loop ? Math.ceil(p0 - x) - Math.ceil(p1c - x) : (p1c <= x && x < p0 ? 1 : 0));
          if (crossings > 0 && !(state.leafGroup[i] >= 0 && sentByHeavier(state, graph.leaves, i, leaf.eventId[e]))) {
            const slot = pushEvent(queue, EVENT_CLIP, leaf.eventId[e], instanceId, li);
            if (slot >= 0) queue.time[slot] = x * leaf.clip.duration;
            repeats += crossings - 1;
          }
        }
        // Every further crossing repeats that first traversal in order. Copy it up to the queue's
        // capacity, then account for all remaining loops without walking them.
        for (let src = begin; repeats > 0 && queue.count < queue.capacity; src++, repeats--) {
          const slot = pushEvent(queue, EVENT_CLIP, queue.id[src], instanceId, li);
          queue.time[slot] = queue.time[src];
        }
        queue.dropped += repeats;
      }
    }
    // Root motion (base layer): Σ weight · displacement of each leaf over its phase interval.
    if (li === 0 && graph.rootJoint >= 0) {
      sc[1] = p0; sc[2] = p1c; sc[3] = L.alpha;
      addRootDelta(gi, state);
      if (from) { sc[1] = f0; sc[2] = f1; sc[3] = 1 - L.alpha; addRootDelta(gi, from); }
      if (!graph.rootY) rd[1] = 0;
    }
    if (gatherContributions(gi, li)) changed = true;
    // Transitions from the current state, on this frame's phase (so an exit time fires on
    // the frame that reaches it). A firing transition freezes this frame's blend if it
    // interrupts another, and the contributions are gathered again.
    if (L.from === FROM_NONE || L.interruptible) {
      const list = layer.outgoing[L.state];
      for (let i = 0; i < list.length; i++) {
        const t = layer.transitions[list[i]];
        if (t.to === L.state) continue;
        if (t.trigger >= 0 && params[t.trigger] === 0) continue;
        if (t.exitTime >= 0) {
          // Looping states: at or past the exit time in this loop, or crossed it during this
          // update (a wrap can step over it, and exitTime 1 is only ever crossed).
          const e = t.exitTime;
          const reached = L.phase >= e || (state.loop && Math.floor(p1 - e) !== Math.floor(p0 - e));
          if (!reached) continue;
        }
        if (!conditionsHold(t, params)) continue;
        if (t.trigger >= 0) params[t.trigger] = 0;
        gi.xfDuration = t.duration; gi.xfEasing = t.easing; gi.xfOffset = t.offset; gi.xfInterruptible = t.interruptible;
        startCrossfade(gi, li, t.to, queue, instanceId);
        gatherContributions(gi, li);
        changed = true;
        break;
      }
    }
  }
  return changed;
}

/** Whether a heavier leaf (ties: an earlier one) of leaf i's blend2d group has the event too, and so sends it. */
function sentByHeavier(state: GraphState, leaves: readonly GraphLeaf[], i: number, id: number): boolean {
  for (let j = 0; j < state.leaves.length; j++) {
    if (state.leafGroup[j] !== state.leafGroup[i]) continue;
    if (!(state.leafW[j] > state.leafW[i] || (j < i && state.leafW[j] === state.leafW[i]))) continue;
    const ids = leaves[state.leaves[j]].eventId;
    for (let k = 0; k < ids.length; k++) if (ids[k] === id) return true;
  }
  return false;
}

const rootA = new Float32Array(3);
const rootB = new Float32Array(3);

/** Adds the root displacement of a state's leaves over phases sc[1] → sc[2], weighted by sc[3]. */
function addRootDelta(gi: GraphInstance, state: GraphState): void {
  const graph = gi.graph, rd = gi.rootDelta, j = graph.rootJoint, sc = gi.scratch;
  const p0 = sc[1], p1 = sc[2], weight = sc[3];
  for (let i = 0; i < state.leaves.length; i++) {
    const w = state.leafW[i] * weight;
    if (!(w > 0)) continue;
    const leaf = graph.leaves[state.leaves[i]], clip = leaf.clip, D = clip.duration;
    const w0 = state.loop ? Math.floor(p0) : 0, w1 = state.loop ? Math.floor(p1) : 0;
    sc[4] = (p0 - w0) * D; sc[5] = (p1 - w1) * D;
    sampleJointChannelAt(clip, j, PATH_TRANSLATION, sc, 4, rootA, 0);
    sampleJointChannelAt(clip, j, PATH_TRANSLATION, sc, 5, rootB, 0);
    const loops = w1 - w0;
    for (let a = 0; a < 3; a++) rd[a] += w * (rootB[a] - rootA[a] + loops * (leaf.rootEnd[a] - leaf.rootStart[a]));
  }
}

/** Fills the layer's contribution list; returns true when it differs from the previous frame's. */
function gatherContributions(gi: GraphInstance, li: number): boolean {
  const graph = gi.graph, layer = graph.layers[li], L = gi.layers[li];
  let n = 0;
  layerAlpha(L);
  const alpha = L.alpha;
  if (L.from !== FROM_NONE) {
    if (L.from === FROM_SNAPSHOT) {
      L.leaf[n] = SNAPSHOT; L.w[n] = 1 - alpha; L.time[n] = 0; n++;
    } else {
      const from = layer.states[L.from];
      computeLeafWeights(from, gi.params);
      for (let i = 0; i < from.leaves.length; i++) {
        const w = from.leafW[i] * (1 - alpha);
        if (!(w > 1e-6)) continue;
        const leaf = from.leaves[i];
        L.leaf[n] = leaf; L.w[n] = w; L.time[n] = L.fromPhase * graph.leaves[leaf].clip.duration; n++;
      }
    }
  }
  const state = layer.states[L.state];
  computeLeafWeights(state, gi.params);
  for (let i = 0; i < state.leaves.length; i++) {
    const w = state.leafW[i] * alpha;
    if (!(w > 1e-6)) continue;
    const leaf = state.leaves[i];
    L.leaf[n] = leaf; L.w[n] = w; L.time[n] = L.phase * graph.leaves[leaf].clip.duration; n++;
  }
  L.count = n;
  let changed = n !== L.prevCount || L.weight !== L.prevWeight;
  for (let k = 0; k < n; k++) {
    if (L.leaf[k] !== L.prevLeaf[k] || L.w[k] !== L.prevW[k] || L.time[k] !== L.prevTime[k]) changed = true;
    L.prevLeaf[k] = L.leaf[k]; L.prevW[k] = L.w[k]; L.prevTime[k] = L.time[k];
  }
  L.prevCount = n;
  L.prevWeight = L.weight;
  return changed;
}

/** Sampling pass: every contribution of every active layer into its pose slot. */
export function sampleGraph(gi: GraphInstance): void {
  const graph = gi.graph, rj = graph.rootJoint;
  for (let li = 0; li < graph.layers.length; li++) {
    const L = gi.layers[li];
    if (li > 0 && !(L.weight > 0)) continue;
    const mask = graph.layers[li].mask;
    for (let k = 0; k < L.count; k++) {
      const leafId = L.leaf[k];
      if (leafId === SNAPSHOT) continue;
      const leaf = graph.leaves[leafId];
      const slot = L.slots[k];
      sampleClipAt(leaf.clip, gi.cursors[leafId], L.time, k, slot, mask);
      if (li === 0 && rj >= 0) {
        slot.t[rj * 3] = leaf.rootStart[0];
        if (graph.rootY) slot.t[rj * 3 + 1] = leaf.rootStart[1];
        slot.t[rj * 3 + 2] = leaf.rootStart[2];
      }
    }
  }
}

/** Combines the sampled slots of layer li into slots[0] (additive layers: into a delta pose). */
function combineLayer(gi: GraphInstance, li: number): Pose {
  const graph = gi.graph, layer = graph.layers[li], L = gi.layers[li];
  const dst = L.slots[0], joints = layer.joints;
  let W = 0;
  for (let k = 0; k < L.count; k++) {
    const leafId = L.leaf[k];
    const src = leafId === SNAPSHOT ? (L.snapshot as Pose) : L.slots[k];
    if (layer.additive && leafId !== SNAPSHOT) additiveDelta(src, src, graph.leaves[leafId].reference as Pose, joints);
    const w = L.w[k];
    if (k === 0) {
      if (src !== dst) copyPose(dst, src);
    } else {
      gi.scratch[6] = w / (W + w);
      accumulatePoseAt(dst, src, gi.scratch, 6, joints);
    }
    W += w;
  }
  if (L.count > 1) normalizePose(dst, joints);
  return dst;
}

/** Blending pass: layers combined and applied in order into the base slot (the instance pose). */
export function blendGraph(gi: GraphInstance): void {
  const graph = gi.graph;
  const base = gi.layers[0].slots[0];
  if (gi.layers[0].count === 0) restPose(base, graph.skeleton);
  else combineLayer(gi, 0);
  for (let li = 1; li < graph.layers.length; li++) {
    const L = gi.layers[li];
    if (!(L.weight > 0) || L.count === 0) continue;
    const layer = graph.layers[li];
    const pose = combineLayer(gi, li);
    gi.scratch[7] = L.weight;
    if (layer.additive) applyAdditiveAt(base, base, pose, gi.scratch, 7, layer.mask, layer.joints);
    else blendPoseAt(base, base, pose, gi.scratch, 7, layer.mask, layer.joints);
  }
}

/**
 * Samples and combines layer li's current contributions straight into
 * `target` (used to freeze an interrupted transition). The layer's last slot
 * is scratch here: slots are rewritten by the next sampling pass anyway.
 */
function evaluateLayerInto(gi: GraphInstance, li: number, target: Pose): void {
  const graph = gi.graph, layer = graph.layers[li], L = gi.layers[li];
  const scratch = L.slots[L.slots.length - 1];
  const rj = graph.rootJoint;
  let W = 0;
  for (let k = 0; k < L.count; k++) {
    const leafId = L.leaf[k];
    let src: Pose;
    if (leafId === SNAPSHOT) {
      src = L.snapshot as Pose;
    } else {
      src = k === 0 ? target : scratch;
      const leaf = graph.leaves[leafId];
      sampleClipAt(leaf.clip, gi.cursors[leafId], L.time, k, src, layer.mask);
      if (li === 0 && rj >= 0) {
        src.t[rj * 3] = leaf.rootStart[0];
        if (graph.rootY) src.t[rj * 3 + 1] = leaf.rootStart[1];
        src.t[rj * 3 + 2] = leaf.rootStart[2];
      }
      if (layer.additive) additiveDelta(src, src, leaf.reference as Pose, layer.joints);
    }
    const w = L.w[k];
    if (k === 0) { if (src !== target) copyPose(target, src); }
    else { gi.scratch[6] = w / (W + w); accumulatePoseAt(target, src, gi.scratch, 6, layer.joints); }
    W += w;
  }
  if (L.count > 1) normalizePose(target, layer.joints);
  if (L.count === 0) restPose(target, graph.skeleton);
}

/** Normalised phase of layer li's current state. */
export function layerPhase(gi: GraphInstance, li: number): number {
  return gi.layers[li].phase;
}

export { FROM_NONE, FROM_SNAPSHOT };
