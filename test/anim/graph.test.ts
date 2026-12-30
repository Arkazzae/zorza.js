import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip, type AnimClip } from '../../src/anim/clip.ts';
import { createPose } from '../../src/anim/pose.ts';
import {
  advanceGraph, blendGraph, compileGraph, createGraphInstance, crossfade, sampleGraph, EASE_LINEAR, type GraphDesc, type GraphInstance,
} from '../../src/anim/graph.ts';
import { createEventQueue, clearEvents, EVENT_CLIP, EVENT_STATE_ENTER, EVENT_STATE_EXIT } from '../../src/anim/events.ts';
import { createAnimWorld } from '../../src/anim/world.ts';
import { aa, angle, close, sampledClip, testSink } from './fixtures.ts';

const skel = createSkeleton({
  names: ['root', 'mid', 'tip'], parents: [-1, 0, 1],
  restTranslation: [0, 0, 0, 0, 1, 0, 0, 1, 0], restRotation: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], restScale: [1, 1, 1, 1, 1, 1, 1, 1, 1],
});

const clips: AnimClip[] = [
  createClip(skel, sampledClip('A', 1, 30, [{ joint: 1, path: 1, value: (t) => aa(0, 0, 1, (t * Math.PI) / 2) }])),
  createClip(skel, sampledClip('B', 2, 30, [{ joint: 1, path: 0, value: (t) => [t, 1, 0] }])),
  createClip(skel, sampledClip('Walk', 1, 30, [{ joint: 0, path: 0, value: (t) => [0.2, 0.05 * Math.sin(2 * Math.PI * t), t] }])),
  createClip(skel, sampledClip('Tip', 1, 30, [{ joint: 2, path: 1, value: (t) => aa(1, 0, 0, t) }])),
];

function run(desc: GraphDesc): { gi: GraphInstance; step: (dt: number) => boolean; pose: ReturnType<typeof createPose>; q: ReturnType<typeof createEventQueue> } {
  const graph = compileGraph(desc, skel, clips);
  const pose = createPose(3);
  const gi = createGraphInstance(graph, pose);
  const q = createEventQueue(64);
  return {
    gi, pose, q,
    step(dt) {
      const changed = advanceGraph(gi, dt, q, 0);
      sampleGraph(gi);
      blendGraph(gi);
      return changed;
    },
  };
}

test('a trigger starts an eased crossfade, is consumed, and emits exit/enter events', () => {
  const { gi, step, q } = run({
    params: { go: 'trigger' },
    layers: [{ states: { a: 'A', b: 'B' }, transitions: [{ from: 'a', to: 'b', trigger: 'go', duration: 0.5, easing: 'smooth' }] }],
  });
  step(0.25);
  assert.equal(gi.layers[0].count, 1);
  gi.params[gi.graph.param('go')] = 1;
  clearEvents(q);
  step(0.125); // fires at the end of this update
  assert.equal(gi.params[gi.graph.param('go')], 0, 'trigger consumed');
  assert.deepEqual([q.kind[0], q.id[0], q.kind[1], q.id[1]], [EVENT_STATE_EXIT, 0, EVENT_STATE_ENTER, 1]);
  const L = gi.layers[0];
  assert.equal(L.state, 1);
  step(0.125);
  // elapsed 0.125 of 0.5 → u = 0.25 → smoothstep 0.15625
  assert.equal(L.count, 2);
  close(L.w[1], 0.15625, 1e-6, 'target weight');
  close(L.w[0], 1 - 0.15625, 1e-6, 'source weight');
  step(0.125); // u = 0.5
  close(L.w[1], 0.5, 1e-6);
  step(0.25); // done
  assert.equal(L.count, 1);
  assert.equal(L.state, 1);
});

test('exit time fires automatically; conditions and any-state transitions are honoured in order', () => {
  const { gi, step } = run({
    params: { speed: 'float', crouch: 'bool' },
    layers: [{
      states: { once: { motion: 'A', loop: false }, idle: 'B', fast: 'Walk', low: 'Tip' },
      transitions: [
        { from: 'once', to: 'idle', exitTime: 0.75, duration: 0 },
        { from: 'idle', to: 'fast', when: ['speed > 0.5'], duration: 0 },
        { from: '*', to: 'low', when: ['crouch'], duration: 0 },
        { from: 'low', to: 'idle', when: ['!crouch', { param: 'speed', op: '<=', value: 0.5 }], duration: 0 },
      ],
    }],
  });
  const L = gi.layers[0];
  step(0.5); step(0.2);
  assert.equal(L.state, 0, 'not before the exit time');
  step(0.1);
  assert.equal(L.state, 1, 'exit time reached');
  gi.params[0] = 0.4; step(0.1);
  assert.equal(L.state, 1);
  gi.params[0] = 0.9; step(0.1);
  assert.equal(L.state, 2, 'condition');
  gi.params[1] = 1; step(0.1);
  assert.equal(L.state, 3, 'any state');
  gi.params[1] = 0; step(0.1);
  assert.equal(L.state, 3, 'speed still > 0.5');
  gi.params[0] = 0.2; step(0.1);
  assert.equal(L.state, 1);
});

test('transition conditions accept padded flags, decimals and signed exponents', () => {
  const { gi, step } = run({
    params: { 'move.x-1': 'float', paused: 'bool' },
    layers: [{
      states: { a: 'A', b: 'B' },
      transitions: [{
        from: 'a', to: 'b', duration: 0,
        when: ['\t!paused\n', ' move.x-1 >= -.5e+2 ', 'move.x-1<+1.', 'move.x-1 == 25E-2'],
      }],
    }],
  });
  gi.params[0] = 0.25;
  step(0.1);
  assert.equal(gi.layers[0].state, 1);
});

test('transition conditions reject malformed comparisons and long invalid suffixes', () => {
  const compile = (condition: string) => compileGraph({
    params: { x: 'float' },
    layers: [{ states: { a: 'A', b: 'B' }, transitions: [{ from: 'a', to: 'b', when: [condition] }] }],
  }, skel, clips);
  for (const condition of ['x > .', 'x == 1e+', 'x' + ' '.repeat(16384) + '?', 'x < ' + '1'.repeat(16384) + 'x']) {
    assert.throws(() => compile(condition), /cannot parse condition/);
  }
  assert.throws(() => compile('!x >= 1'), /cannot combine with a comparison/);
});

test('exit times on looping states fire even when a frame steps over them, including exitTime 1', () => {
  for (const [exitTime, dt] of [[1, 1 / 60], [0.99, 0.015], [0.5, 1 / 60]] as const) {
    const { gi, step } = run({
      layers: [{ states: { loop: 'A', next: 'B' }, transitions: [{ from: 'loop', to: 'next', exitTime, duration: 0 }] }],
    });
    let frames = 0;
    while (gi.layers[0].state === 0 && frames < 500) { step(dt); frames++; }
    assert.equal(gi.layers[0].state, 1, `exitTime ${exitTime} at dt ${dt} never fired`);
    // Fires on the update that reaches the exit time (A lasts 1 s), or the next when the
    // accumulated phase lands a rounding error short of it.
    const expected = Math.ceil(exitTime / dt - 1e-9);
    assert.ok(frames >= expected && frames <= expected + 1, `exitTime ${exitTime}: fired after ${frames} updates, expected ${expected}`);
  }
});

test('interrupting a crossfade continues smoothly from a snapshot of the blended pose', () => {
  const { gi, step, pose } = run({
    params: { go: 'trigger', back: 'trigger' },
    layers: [{
      states: { a: 'A', b: 'B' },
      transitions: [{ from: 'a', to: 'b', trigger: 'go', duration: 1, easing: 'linear' }, { from: 'b', to: 'a', trigger: 'back', duration: 1, easing: 'linear' }],
    }],
  });
  step(0.5);
  gi.params[0] = 1; step(0.1);
  step(0.2);
  const before = createPose(3);
  before.t.set(pose.t); before.r.set(pose.r);
  gi.params[1] = 1;
  step(1e-6);
  const L = gi.layers[0];
  assert.equal(L.leaf[0], -1, 'snapshot contributes');
  close(L.w[0], 1, 1e-5);
  for (let i = 0; i < 9; i++) close(pose.t[i], before.t[i], 1e-4, `t[${i}] continuous`);
  for (let j = 0; j < 3; j++) assert.ok(angle(pose.r, j * 4, before.r, j * 4) < 1e-4, `r${j} continuous`);
  step(0.5);
  close(L.w[0], 0.5, 1e-4, 'snapshot fades linearly');
});

test('clip events fire once per crossing: forward with loops, never at the start, and backwards with negative speed', () => {
  const fwd = run({ layers: [{ states: { a: 'A' } }], events: [{ clip: 'A', time: 0.5, name: 'mid' }] });
  const fired: number[] = [];
  for (let i = 1; i <= 24; i++) {
    clearEvents(fwd.q);
    fwd.step(0.125);
    for (let k = 0; k < fwd.q.count; k++) if (fwd.q.kind[k] === EVENT_CLIP) { fired.push(i); close(fwd.q.time[k], 0.5, 1e-6); }
  }
  assert.deepEqual(fired, [4, 12, 20]);
  const rev = run({ params: { rate: { type: 'float', value: -1 } }, layers: [{ states: { a: { motion: 'A', speed: 'rate' } } }], events: [{ clip: 'A', time: 0.5, name: 'mid' }] });
  const back: number[] = [];
  for (let i = 1; i <= 16; i++) {
    clearEvents(rev.q);
    rev.step(0.125);
    for (let k = 0; k < rev.q.count; k++) if (rev.q.kind[k] === EVENT_CLIP) back.push(i);
  }
  // Phase 0 → 0.875 → … → 0.5 crosses 0.5 going down on update 4, then every 8.
  assert.deepEqual(back, [4, 12]);
  assert.equal(fwd.gi.graph.eventNames[0], 'mid');
});

test('1D blend spaces weight the two nearest points and keep their phases in sync', () => {
  const { gi, step } = run({
    params: { x: 'float' },
    layers: [{ states: { s: { motion: { blend1d: 'x', points: [{ at: 0, motion: 'A' }, { at: 1, motion: 'B' }, { at: 3, motion: 'Walk' }] } } } }],
  });
  const L = gi.layers[0];
  gi.params[0] = 0.25; step(0.1);
  assert.equal(L.count, 2);
  close(L.w[0], 0.75, 1e-6); close(L.w[1], 0.25, 1e-6);
  // Normalised phase advanced by dt / (0.75·1 + 0.25·2): both leaves at the same phase.
  close(L.time[0] / 1, L.time[1] / 2, 1e-6, 'sync');
  close(L.time[0], 0.1 / 1.25, 1e-6, 'phase rate');
  gi.params[0] = 2; step(0.1);
  close(L.w[0], 0.5, 1e-6); close(L.w[1], 0.5, 1e-6);
  gi.params[0] = 9; step(0.1);
  assert.equal(L.count, 1);
});

test('a blend1d parameter that is NaN reads as 0', () => {
  const { gi, step } = run({
    params: { x: 'float' },
    layers: [{ states: { s: { motion: { blend1d: 'x', points: [{ at: -1, motion: 'A' }, { at: 1, motion: 'B' }] } } } }],
  });
  gi.params[0] = NaN; step(0.1);
  const L = gi.layers[0];
  assert.equal(L.count, 2);
  close(L.w[0], 0.5, 1e-6); close(L.w[1], 0.5, 1e-6);
});

test('root motion: per-update displacement including loop wraps, root pinned to the clip start', () => {
  const { gi, step, pose } = run({ layers: [{ states: { w: 'Walk' } }], rootMotion: { joint: 'root', axes: 'xz' } });
  let total = 0;
  for (let i = 0; i < 9; i++) {
    step(0.25);
    close(gi.rootDelta[2], 0.25, 1e-5, `update ${i} z`);
    close(gi.rootDelta[0], 0, 1e-6, 'x has no motion');
    assert.equal(gi.rootDelta[1], 0, 'y not extracted');
    total += gi.rootDelta[2];
    close(pose.t[2], 0, 1e-6, 'pinned z');
    close(pose.t[0], 0.2, 1e-6, 'pinned at the start value');
  }
  close(total, 2.25, 1e-4);
  assert.notEqual(pose.t[1], 0, 'y keeps its animation');
});

test('game-driven crossfade without a transition in the graph', () => {
  const { gi, step } = run({ layers: [{ states: { a: 'A', b: 'B' } }] });
  step(0.1);
  crossfade(gi, 0, 1, 0.4, EASE_LINEAR, 0, true, null, 0);
  step(0.1);
  close(gi.layers[0].w[1], 0.25, 1e-6);
});

test('layers through the world: override with a mask, additive relative to the first frame', () => {
  const world = createAnimWorld();
  const sink = testSink(16);
  const graph = compileGraph({
    params: { add: { type: 'float', value: 1 } },
    layers: [
      { states: { base: 'B' } },
      { name: 'tip', blend: 'override', mask: [{ joint: 'tip', subtree: false }], states: { t: 'A' } },
      { name: 'add', blend: 'additive', weight: 'add', states: { t: { motion: { clip: 'Tip', reference: 'first' } } } },
    ],
  }, skel, clips);
  const inst = world.add(skel, { graph, sink });
  for (let i = 0; i < 5; i++) world.update(0.1);
  // mid joint from B (translation x = t), tip rotation = A's tip (rest) · Tip's delta (about X by t).
  close(inst.pose.t[3], 0.5, 1e-5, 'base layer on mid');
  assert.ok(angle(inst.pose.r, 8, aa(1, 0, 0, 0.5), 0) < 1e-5, 'additive on tip');
  assert.ok(angle(inst.pose.r, 4, [0, 0, 0, 1], 0) < 1e-6, 'override masked to tip leaves mid alone');
  world.setParam(inst, graph.param('add'), 0);
  world.update(0.1);
  assert.ok(angle(inst.pose.r, 8, [0, 0, 0, 1], 0) < 1e-6, 'additive weight 0');
});

test('graph descriptions fail at load with a clear message', () => {
  assert.throws(() => compileGraph({ layers: [{ states: { a: 'Nope' } }] }, skel, clips), /no clip named 'Nope'/);
  assert.throws(() => compileGraph({ layers: [{ states: { a: 'A' }, transitions: [{ from: 'a', to: 'x', exitTime: 1 }] }] }, skel, clips), /no state 'x'/);
  assert.throws(() => compileGraph({ layers: [{ states: { a: 'A', b: 'B' }, transitions: [{ from: 'a', to: 'b' }] }] }, skel, clips), /needs a condition/);
  assert.throws(() => compileGraph({ layers: [{ states: { a: 'A', b: 'B' }, transitions: [{ from: 'a', to: 'b', when: ['speed > 1'] }] }] }, skel, clips), /undeclared parameter 'speed'/);
  assert.throws(() => compileGraph({ params: { f: 'float' }, layers: [{ states: { a: 'A', b: 'B' }, transitions: [{ from: 'a', to: 'b', trigger: 'f' }] }] }, skel, clips), /not a trigger/);
  assert.throws(() => compileGraph({ layers: [{ states: { a: 'A' } }], events: [{ clip: 'A', time: 5, name: 'late' }] }, skel, clips), /outside clip/);
});

test('a speed parameter that is no number for one update leaves the state where it was', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const { gi, step, pose } = run({ params: { pace: 'float' }, layers: [{ states: { walk: { motion: 'A', speed: 'pace' } } }] });
    const pace = gi.graph.param('pace');
    gi.params[pace] = 1;
    step(0.25);
    const phase = gi.layers[0].phase;
    gi.params[pace] = bad;
    step(0);
    step(0.25);
    assert.equal(gi.layers[0].phase, phase, `${bad}: held while the value is wrong`);
    gi.params[pace] = 1;
    step(0.25);
    assert.equal(gi.layers[0].phase, 0.5, `${bad}: runs on`);
    assert.ok(Array.from(pose.r).every(Number.isFinite), `${bad}`);
  }
});

test('one long step crosses the same clip markers in order as many short steps, both ways', () => {
  const events = [0, 0.25, 0.75, 1].map(time => ({ clip: 'A', time, name: String(time) }));
  for (const speed of [1, -1]) {
    const graph = compileGraph({ layers: [{ states: { a: { motion: 'A', speed } } }], events }, skel, clips);
    const simulate = (steps: number[], capacity = 64) => {
      const gi = createGraphInstance(graph, createPose(3)), q = createEventQueue(capacity);
      for (const dt of steps) advanceGraph(gi, dt, q, 7);
      return { names: Array.from(q.id.subarray(0, q.count), id => graph.eventNames[id]), dropped: q.dropped };
    };
    const short = simulate(new Array(19).fill(0.125));
    assert.deepEqual(simulate([2.375]), short);
    assert.deepEqual(simulate([0.25, 2.125]), short);
    assert.deepEqual(simulate([2.375], 6), { names: short.names.slice(0, 6), dropped: short.names.length - 6 });
    assert.deepEqual(simulate([1e9], 3), { names: short.names.slice(0, 3), dropped: 4e9 + 1 - 3 });
  }
});
