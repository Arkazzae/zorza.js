// Directional 2D blending (the blend2d motion of the animation graph). The
// expected weights follow from the geometry of the points, worked out by hand.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip, type AnimClip } from '../../src/anim/clip.ts';
import { createPose } from '../../src/anim/pose.ts';
import {
  advanceGraph, blendGraph, compileGraph, createGraphInstance, sampleGraph, type Blend2dDesc, type GraphDesc, type MotionDesc,
} from '../../src/anim/graph.ts';
import { createEventQueue, clearEvents, EVENT_CLIP } from '../../src/anim/events.ts';
import { close, sampledClip } from './fixtures.ts';

const skel = createSkeleton({
  names: ['root'], parents: [-1], restTranslation: [0, 0, 0], restRotation: [0, 0, 0, 1], restScale: [1, 1, 1],
});

/** A clip whose root travels (vx, 0, vz) metres per second. */
const travel = (name: string, duration: number, vx: number, vz: number): AnimClip =>
  createClip(skel, sampledClip(name, duration, 30, [{ joint: 0, path: 0, value: (t) => [vx * t, 0, vz * t] }]));

// Durations differ so that shared events and phases cannot come from equal clips.
const clips = [
  travel('Idle', 2, 0, 0), travel('Forward', 1, 0, 1), travel('Right', 2, -1, 0), travel('Back', 1, 0, -1),
  travel('Left', 1, 1, 0), travel('Run', 0.5, 0, 3),
];

const R2 = Math.SQRT1_2;
const FIVE: Blend2dDesc['points'] = [
  { at: [0, 0], motion: 'Idle' }, { at: [0, 1], motion: 'Forward' }, { at: [1, 0], motion: 'Right' },
  { at: [0, -1], motion: 'Back' }, { at: [-1, 0], motion: 'Left' },
];

function build(motion: MotionDesc, extra: Partial<GraphDesc> = {}) {
  const graph = compileGraph({
    params: { x: 'float', y: 'float', k: 'float' }, layers: [{ states: { move: { motion } } }], ...extra,
  }, skel, clips);
  const gi = createGraphInstance(graph, createPose(1));
  const queue = createEventQueue(64);
  const step = (x: number, y: number, dt = 0): void => {
    gi.params[0] = x; gi.params[1] = y;
    clearEvents(queue);
    advanceGraph(gi, dt, queue, 0);
    sampleGraph(gi);
    blendGraph(gi);
  };
  /** This frame's weight per clip name. */
  const weights = (): Record<string, number> => {
    const L = gi.layers[0], out: Record<string, number> = {};
    for (let i = 0; i < L.count; i++) {
      const name = graph.leaves[L.leaf[i]].clip.name;
      out[name] = (out[name] ?? 0) + L.w[i];
    }
    return out;
  };
  return { graph, gi, queue, step, weights };
}

const five = () => build({ blend2d: ['x', 'y'], points: FIVE });

function expectWeights(got: Record<string, number>, want: Record<string, number>, msg = ''): void {
  for (const name of new Set([...Object.keys(got), ...Object.keys(want)])) {
    close(got[name] ?? 0, want[name] ?? 0, 2e-6, `${msg} ${name}`);
  }
}

test('rest is idle alone, the unit diagonal is half forward and half right, and the radius blends to the centre', () => {
  const { step, weights } = five();
  step(0, 0);
  assert.deepEqual(weights(), { Idle: 1 });
  step(-0, -0);
  assert.deepEqual(weights(), { Idle: 1 });
  step(R2, R2);
  expectWeights(weights(), { Forward: 0.5, Right: 0.5 });
  step(0, 0.25);
  expectWeights(weights(), { Forward: 0.25, Idle: 0.75 });
  // 30° from +x towards +y: two thirds right, one third forward, at radius 0.6.
  step(0.6 * Math.cos(Math.PI / 6), 0.6 * Math.sin(Math.PI / 6));
  expectWeights(weights(), { Idle: 0.4, Right: 0.4, Forward: 0.2 });
  // Beyond the outermost radius the input clamps, also at infinity.
  step(5, 5);
  expectWeights(weights(), { Forward: 0.5, Right: 0.5 });
  step(0, -Infinity);
  expectWeights(weights(), { Back: 1 });
  step(NaN, 1);
  expectWeights(weights(), { Idle: 1 });
  // Both sides of the atan2 seam (±π, straight left) agree.
  step(-0.5, 0);
  expectWeights(weights(), { Left: 0.5, Idle: 0.5 });
  step(-0.5, -0);
  expectWeights(weights(), { Left: 0.5, Idle: 0.5 });
});

/** Walks the input along a path and checks the weights at every step against a per-step bound. */
function sweep(rig: ReturnType<typeof build>, at: (i: number) => [number, number], steps: number, bound: number): number {
  let prev: Record<string, number> | null = null, worst = 0;
  for (let i = 0; i <= steps; i++) {
    const [x, y] = at(i);
    rig.step(x, y);
    const w = rig.weights();
    let sum = 0;
    for (const v of Object.values(w)) { assert.ok(v >= 0 && v <= 1 + 1e-6, `weight ${v}`); sum += v; }
    close(sum, 1, 1e-5, `sum at ${x},${y}`);
    if (prev) for (const n of new Set([...Object.keys(w), ...Object.keys(prev)])) worst = Math.max(worst, Math.abs((w[n] ?? 0) - (prev[n] ?? 0)));
    prev = w;
  }
  assert.ok(worst <= bound, `largest jump ${worst} > ${bound}`);
  return worst;
}

test('sweeps around the circle and through the origin are continuous, non-negative and sum to 1', (t) => {
  const rig = five(), steps = 2000, da = (2 * Math.PI) / steps;
  // Directions are π/2 apart, so a weight changes by at most Δangle / (π/2) per step (plus float noise).
  for (const r of [0.01, 0.5, 1, 2]) {
    for (const dir of [1, -1]) {
      const worst = sweep(rig, (i) => [r * Math.cos(dir * i * da), r * Math.sin(dir * i * da)], steps, da / (Math.PI / 2) + 1e-6);
      t.diagnostic(`radius ${r}, direction ${dir}: largest jump ${worst.toFixed(6)} per ${da.toFixed(5)} rad`);
    }
  }
  // Straight through zero along both axes and both diagonals: at most Δr / inner radius (1) per step.
  for (const [ux, uy] of [[1, 0], [0, 1], [R2, R2], [R2, -R2]]) {
    sweep(rig, (i) => [ux * (-1.5 + i * 0.0015), uy * (-1.5 + i * 0.0015)], steps, 0.0015 + 1e-6);
  }
});

test('uneven angles and several radii per direction interpolate along angle and radius', (t) => {
  // Walk and run forward, a right point at half the radius of the walk, one point behind-left.
  const rig = build({
    blend2d: ['x', 'y'],
    points: [
      { at: [0, 2], motion: 'Run' }, { at: [0.5, 0], motion: 'Right' }, { at: [0, 0], motion: 'Idle' },
      { at: [0, 1], motion: 'Forward' }, { at: [-1, -1], motion: 'Back' },
    ],
  });
  rig.step(0, 1.5);
  expectWeights(rig.weights(), { Forward: 0.5, Run: 0.5 });
  rig.step(0, 7);
  expectWeights(rig.weights(), { Run: 1 });
  // Half way in angle between right (0°) and forward (90°) at radius 1.5: the right side clamps.
  rig.step(1.5 * R2, 1.5 * R2);
  expectWeights(rig.weights(), { Right: 0.5, Forward: 0.25, Run: 0.25 });
  // Forward (90°) to behind-left (225°) is a 135° gap: 135° is a third of it.
  rig.step(-R2, R2);
  expectWeights(rig.weights(), { Forward: 2 / 3, Back: (1 / 3) * R2, Idle: (1 / 3) * (1 - R2) });
  // Smallest gap π/2, inner radii 0.5 (right), 1 (forward), √2 (back).
  const steps = 4000, da = (2 * Math.PI) / steps;
  for (const r of [0.25, 0.75, 1.5, 3]) {
    const worst = sweep(rig, (i) => [r * Math.cos(i * da), r * Math.sin(i * da)], steps, da / (Math.PI / 2) + 1e-6);
    t.diagnostic(`radius ${r}: largest jump ${worst.toFixed(6)}`);
  }
  // The radial slope is at most 1 / 0.5.
  for (const a of [0, 1, Math.PI / 2, 2.5, 4, 5.5]) {
    sweep(rig, (i) => [i * 0.001 * Math.cos(a), i * 0.001 * Math.sin(a)], 3000, 0.002 + 1e-5);
  }
});

test('without a centre the radius only normalises, and the origin shares the innermost points equally', () => {
  const { step, weights } = build({ blend2d: ['x', 'y'], points: FIVE.slice(1) });
  step(0.01, 0.01);
  expectWeights(weights(), { Forward: 0.5, Right: 0.5 });
  step(0, -0.001);
  expectWeights(weights(), { Back: 1 });
  step(0, 0);
  expectWeights(weights(), { Forward: 0.25, Right: 0.25, Back: 0.25, Left: 0.25 });
  step(-0, -0);
  expectWeights(weights(), { Forward: 0.25, Right: 0.25, Back: 0.25, Left: 0.25 });
});

test('points on one ray share a direction even when their angles differ by rounding', () => {
  const { step, weights } = build({
    blend2d: ['x', 'y'],
    points: [{ at: [0.3, 0.4], motion: 'Forward' }, { at: [0.9, 1.2], motion: 'Run' }, { at: [-1, 0], motion: 'Left' }],
  });
  step(0.6, 0.8); // radius 1, between 0.5 and 1.5
  expectWeights(weights(), { Forward: 0.5, Run: 0.5 });
});

test('a direction just past the ±π seam gives no negative weight', () => {
  const { step, gi } = build({
    blend2d: ['x', 'y'], points: [{ at: [-1, -5e-6], motion: 'Left' }, { at: [0, 1], motion: 'Forward' }, { at: [0, -1], motion: 'Back' }],
  });
  step(-1, -1e-7);
  const state = gi.graph.layers[0].states[0];
  for (const w of state.leafW) assert.ok(w >= 0, `leaf weight ${w}`);
});

test('nests inside blend and blend1d', () => {
  const space: Blend2dDesc = { blend2d: ['x', 'y'], points: FIVE };
  const mixed = build({ blend: [{ weight: 3, motion: space }, { weight: 1, motion: 'Run' }] });
  mixed.step(R2, R2);
  expectWeights(mixed.weights(), { Forward: 0.375, Right: 0.375, Run: 0.25 });
  const line = build({ blend1d: 'k', points: [{ at: 0, motion: space }, { at: 1, motion: 'Run' }] });
  line.gi.params[2] = 0.5;
  line.step(0, 0.5);
  expectWeights(line.weights(), { Idle: 0.25, Forward: 0.25, Run: 0.5 });
  // Points may themselves be blends.
  const inner = build({
    blend2d: ['x', 'y'],
    points: [{ at: [0, 1], motion: { blend1d: 'k', points: [{ at: 0, motion: 'Forward' }, { at: 1, motion: 'Run' }] } }, { at: [1, 0], motion: 'Right' }],
  });
  inner.gi.params[2] = 0.5;
  inner.step(R2, R2);
  expectWeights(inner.weights(), { Forward: 0.25, Run: 0.25, Right: 0.5 });
});

test('phases are shared and root motion follows the blended direction', () => {
  const rig = build({ blend2d: ['x', 'y'], points: FIVE }, { rootMotion: { joint: 'root', axes: 'xz' } });
  // Half Forward (1 s, +1 m in z) and half Right (2 s, −2 m in x): a cycle lasts 1.5 s,
  // so 0.15 s is 0.1 of it: z = 0.5 · 0.1 · 1 and x = 0.5 · 0.1 · −2.
  let x = 0, z = 0;
  for (let i = 0; i < 15; i++) {
    rig.step(R2, R2, 0.15);
    close(rig.gi.rootDelta[0], -0.1, 1e-5, `x at ${i}`);
    close(rig.gi.rootDelta[2], 0.05, 1e-5, `z at ${i}`);
    x += rig.gi.rootDelta[0]; z += rig.gi.rootDelta[2];
    const L = rig.gi.layers[0];
    close(L.time[0] / rig.graph.leaves[L.leaf[0]].clip.duration, L.time[1] / rig.graph.leaves[L.leaf[1]].clip.duration, 1e-6, 'sync');
  }
  close(x, -1.5, 1e-4); close(z, 0.75, 1e-4);
  rig.step(0, -1, 0.1);
  close(rig.gi.rootDelta[0], 0, 1e-6);
  close(rig.gi.rootDelta[2], -0.1, 1e-5);
  rig.step(0, 0, 0.1);
  close(rig.gi.rootDelta[0], 0, 1e-6); close(rig.gi.rootDelta[2], 0, 1e-6);
});

/** Names of the clip events over one second of 1/32 s steps, with the input fixed. */
function eventsOf(rig: ReturnType<typeof build>, x: number, y: number, seconds: number): string[] {
  const names: string[] = [];
  for (let i = 0; i < seconds * 32; i++) {
    rig.step(x, y, 1 / 32);
    for (let e = 0; e < rig.queue.count; e++) if (rig.queue.kind[e] === EVENT_CLIP) names.push(rig.graph.eventNames[rig.queue.id[e]]);
  }
  return names;
}

test('one footstep per marker, sent by the heaviest clip that has it', () => {
  // Two steps a cycle, at normalised phases 0.25 and 0.75 in both clips; a swish only in Right.
  const events = [
    { clip: 'Forward', time: 0.25, name: 'step' }, { clip: 'Forward', time: 0.75, name: 'step' },
    { clip: 'Right', time: 0.5, name: 'step' }, { clip: 'Right', time: 1.5, name: 'step' },
    { clip: 'Right', time: 1, name: 'swish' },
  ];
  const rig = build({ blend2d: ['x', 'y'], points: FIVE }, { events });
  // The diagonal cycle lasts 1.5 s: 3 s are two cycles.
  const got = eventsOf(rig, R2, R2, 3);
  assert.deepEqual(got, ['step', 'swish', 'step', 'step', 'swish', 'step']);
  // The same markers in a weighted blend keep sending one event per clip.
  const plain = build({ blend: [{ weight: 1, motion: 'Forward' }, { weight: 1, motion: 'Right' }] }, { events });
  assert.equal(eventsOf(plain, 0, 0, 3).filter((n) => n === 'step').length, 8);
  // Markers at different phases: the heavier clip's alone, so still two per cycle.
  const apart = build({ blend2d: ['x', 'y'], points: FIVE }, {
    events: [
      { clip: 'Forward', time: 0.25, name: 'step' }, { clip: 'Forward', time: 0.75, name: 'step' },
      { clip: 'Right', time: 0.6, name: 'step' }, { clip: 'Right', time: 1.6, name: 'step' },
    ],
  });
  assert.equal(eventsOf(apart, 0.5, 0.8, 3).length, 4);
});

test('descriptions of a bad blend2d fail at load', () => {
  const compile = (motion: unknown, params: GraphDesc['params'] = { x: 'float', y: 'float' }) => () =>
    compileGraph({ params, layers: [{ states: { s: { motion: motion as MotionDesc } } }] }, skel, clips);
  const of = (...at: [number, number][]) => ({ blend2d: ['x', 'y'], points: at.map((p) => ({ at: p, motion: 'Forward' })) });
  assert.throws(compile(of([0, 1], [1, 0], [0, 1])), /state 's': blend2d has two points at \[0, 1\]/);
  assert.throws(compile(of([0, 0], [0, 1], [1, 0], [0, 0])), /more than one point at the origin/);
  assert.throws(compile(of()), /at least two directions/);
  assert.throws(compile(of([0, 0], [0, 1], [0, 2])), /at least two directions/);
  assert.throws(compile(of([-1, 0], [-2, -0])), /at least two directions/);
  assert.throws(compile(of([0, NaN], [1, 0])), /finite/);
  assert.throws(compile(of([Infinity, 0], [1, 0])), /finite/);
  assert.throws(compile(of([0, 1], [1, 0]), { x: 'float' }), /undeclared parameter 'y'/);
  assert.throws(compile(of([0, 1], [1, 0]), { x: 'float', y: 'bool' }), /'y' is not a float/);
  assert.throws(compile({ blend2d: ['x'], points: [] }), /two parameter names/);
});
