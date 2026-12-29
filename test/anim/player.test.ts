// The clip player (src/anim/player.ts): play, stop, setGraph, params, trigger, events and 'end', against graphs
// written by hand on the same world, joint for joint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip } from '../../src/anim/clip.ts';
import { compileGraph, EASE_SMOOTH, crossfade, type GraphDesc } from '../../src/anim/graph.ts';
import { createAnimWorld } from '../../src/anim/world.ts';
import { createEventQueue, EVENT_CLIP } from '../../src/anim/events.ts';
import { advanceGraph, createGraphInstance } from '../../src/anim/graph.ts';
import { createPose } from '../../src/anim/pose.ts';
import { createAnimModel, createAnimPlayers, type AnimEvent, type AnimPlayer } from '../../src/anim/player.ts';
import { humanoid40, humanoidClip, skeletonData, testSink } from './fixtures.ts';

const spec = humanoid40();
const skel = createSkeleton(skeletonData(spec));
const n = skel.jointCount;
const A = createClip(skel, humanoidClip(spec, 'walk', 1, 30, 0));
const B = createClip(skel, humanoidClip(spec, 'run', 0.8, 30, 1.1));
const events = [{ clip: 'walk', time: 0.1, name: 'step' }, { clip: 'walk', time: 0.9, name: 'land' }];

function setup(count = 1) {
  const model = createAnimModel('hero', skel, [A, B], events);
  const players = createAnimPlayers({ timings: false });
  const sink = testSink(8 * n);
  const heroes: AnimPlayer[] = [];
  for (let i = 0; i < count; i++) heroes.push(players.add(model, sink));
  return { model, players, sink, heroes };
}

/** Joints of `a` and `b` (offsets in one sink) agree within eps. */
function sameJoints(joints: Float32Array, a: number, b: number, eps = 1e-5, what = ''): void {
  for (let k = 0; k < n * 12; k++) {
    const x = joints[a * 12 + k], y = joints[b * 12 + k];
    assert.ok(Math.abs(x - y) <= eps, `${what} joint value ${k}: ${x} against ${y}`);
  }
}

function isRest(joints: Float32Array, at: number): boolean {
  for (let j = 0; j < n; j++) for (let k = 0; k < 12; k++) {
    const want = k === 0 || k === 5 || k === 10 ? 1 : 0;
    if (Math.abs(joints[(at + j) * 12 + k] - want) > 1e-5) return false;
  }
  return true;
}

test('a clip called __proto__ can play both looped and once', () => {
  const model = createAnimModel('hero', skel, [{ ...A, name: '__proto__' }]);
  const players = createAnimPlayers({ timings: false });
  const hero = players.add(model, null);
  hero.play('__proto__');
  assert.equal(hero.playing, '__proto__');
  let ends = 0;
  hero.on('end', () => { ends++; });
  hero.play('__proto__', { loop: false });
  players.update(2);
  assert.equal(ends, 1);
});

test('a hero starts at rest, plays a clip as a graph of one state does, and fades between clips as a crossfade does', () => {
  const { players, sink, heroes: [hero] } = setup();
  players.update(1 / 60);
  assert.ok(isRest(sink.joints, hero.instance.jointOffset), 'rest before any play');
  assert.ok(hero.playing === null);
  // The same clips in a graph written by hand, on the same world and sink.
  const ref = players.world.add(skel, {
    graph: compileGraph({ layers: [{ states: { rest: 'walk', walk: 'walk', run: 'run' } }] }, skel, [A, B]), sink,
  });
  hero.play('walk', { fade: 0 });
  crossfade(ref.graph!, 0, 1, 0, EASE_SMOOTH, 0, true, null, ref.id);
  for (let i = 0; i < 7; i++) players.update(0.05);
  sameJoints(sink.joints, hero.instance.jointOffset, ref.jointOffset, 1e-5, 'walk');
  assert.equal(hero.playing, 'walk');
  hero.play('run', { fade: 0.3 });
  crossfade(ref.graph!, 0, 2, 0.3, EASE_SMOOTH, 0, true, null, ref.id);
  for (let i = 0; i < 3; i++) players.update(0.05);
  sameJoints(sink.joints, hero.instance.jointOffset, ref.jointOffset, 1e-5, 'mid-fade');
  assert.equal(hero.playing, 'run');
});

test('the clip that plays already is left alone, restart fades from where it was, as two states of one clip do', () => {
  const { players, sink, heroes: [hero] } = setup();
  const ref = players.world.add(skel, {
    graph: compileGraph({ layers: [{ states: { a: 'walk', b: 'walk' } }] }, skel, [A]), sink,
  });
  hero.play('walk', { fade: 0 });
  for (let i = 0; i < 9; i++) players.update(0.05);
  const phase = hero.instance.graph!.layers[0].phase;
  hero.play('walk', { fade: 0.4 });
  assert.equal(hero.instance.graph!.layers[0].phase, phase, 'left alone');
  // The hand-written pair: state a at the hero's phase, then a crossfade to b, its own leaf and cursors.
  ref.graph!.layers[0].phase = phase;
  hero.play('walk', { fade: 0.4, restart: true });
  crossfade(ref.graph!, 0, 1, 0.4, EASE_SMOOTH, 0, true, null, ref.id);
  for (let i = 0; i < 4; i++) players.update(0.05);
  sameJoints(sink.joints, hero.instance.jointOffset, ref.jointOffset, 1e-5, 'restart');
});

test('numeric clip names preserve the compiled state order and individual durations', () => {
  const model = createAnimModel('runner', skel, [A, { ...B, name: '7' }]);
  const players = createAnimPlayers({ timings: false });
  const actor = players.add(model, null);
  const ends: number[] = [];
  actor.on('end', e => ends.push(e.time));
  actor.play('7', { fade: 0, loop: false });
  players.update(0.9);
  assert.deepEqual(ends, [B.duration]);
  actor.play('walk', { fade: 0, loop: false });
  players.update(0.9);
  assert.deepEqual(ends, [B.duration]);
  players.update(0.2);
  assert.deepEqual(ends, [B.duration, A.duration]);
});

test('speed is per clip: walk fading out keeps its rate while run fades in at another', () => {
  const { players, sink, heroes: [hero] } = setup();
  const ref = players.world.add(skel, {
    graph: compileGraph({ layers: [{ states: { walk: { motion: 'walk', speed: 2 }, run: { motion: 'run', speed: 0.5 } } }] }, skel, [A, B]), sink,
  });
  hero.play('walk', { fade: 0, speed: 2 });
  for (let i = 0; i < 5; i++) players.update(0.05);
  hero.play('run', { fade: 0.5, speed: 0.5 });
  crossfade(ref.graph!, 0, 1, 0.5, EASE_SMOOTH, 0, true, null, ref.id);
  for (let i = 0; i < 4; i++) players.update(0.05);
  sameJoints(sink.joints, hero.instance.jointOffset, ref.jointOffset, 1e-5, 'speeds');
  // A new speed of the clip that plays applies without a restart.
  const phase = hero.instance.graph!.layers[0].phase;
  hero.play('run', { speed: 0 });
  players.update(0.5);
  assert.ok(Math.abs(hero.instance.graph!.layers[0].phase - phase) < 1e-6, 'speed 0 holds');
});

test('a clip played once holds its last frame and sends end once, also past its end in one step; a loop never does', () => {
  const { players, heroes: [hero] } = setup();
  const ends: number[] = [];
  hero.on('end', (e) => { ends.push(e.time); assert.ok(e.object === hero); assert.equal(e.type, 'end'); });
  hero.play('run', { fade: 0 });
  for (let i = 0; i < 40; i++) players.update(0.05);
  assert.equal(ends.length, 0, 'a loop sends no end');
  hero.play('walk', { fade: 0, loop: false });
  players.update(0.5);
  assert.equal(ends.length, 0);
  players.update(5);
  assert.deepEqual(ends, [1]);
  for (let i = 0; i < 10; i++) players.update(0.1);
  assert.deepEqual(ends, [1], 'once');
  assert.equal(hero.instance.graph!.layers[0].phase, 1, 'holds the last frame');
  assert.equal(hero.playing, 'walk');
  // Again from the start, and backwards from the last frame.
  hero.play('walk', { fade: 0, loop: false, restart: true });
  players.update(2);
  hero.play('walk', { fade: 0, loop: false, restart: true, speed: -1 });
  players.update(0.5);
  assert.deepEqual(ends, [1, 1]);
  players.update(0.6);
  assert.deepEqual(ends, [1, 1, 0]);
  // Switching the clip that plays to once keeps its phase.
  hero.play('run', { fade: 0 });
  players.update(0.3);
  const phase = hero.instance.graph!.layers[0].phase;
  hero.play('run', { loop: false });
  assert.equal(hero.instance.graph!.layers[0].phase, phase);
});

test('a clip of no length ends at the first update', () => {
  const still = createClip(skel, { ...humanoidClip(spec, 'pose', 0, 30, 0), duration: 0 });
  const model = createAnimModel('statue', skel, [still]);
  const players = createAnimPlayers({ timings: false });
  const hero = players.add(model, testSink(n));
  let ends = 0;
  hero.on('end', () => ends++);
  hero.play('pose', { loop: false });
  players.update(1 / 60);
  players.update(1 / 60);
  assert.equal(ends, 1);
});

test('restarting a zero-duration clip in end waits for the next update', () => {
  const still = createClip(skel, { ...humanoidClip(spec, 'pose', 0, 30, 0), duration: 0 });
  const players = createAnimPlayers({ timings: false });
  const hero = players.add(createAnimModel('statue', skel, [still]), testSink(n));
  let ends = 0;
  hero.on('end', () => {
    // Limit re-entry so a regression fails instead of hanging the test process.
    if (++ends === 1) hero.play('pose', { loop: false, restart: true });
  });
  hero.play('pose', { loop: false });
  players.update(1 / 60);
  assert.equal(ends, 1);
  players.update(1 / 60);
  assert.equal(ends, 2);
});

test('playing a held clip without restart sends no second end until it reaches the opposite end', () => {
  const { players, heroes: [hero] } = setup();
  const ends: number[] = [];
  hero.on('end', e => ends.push(e.time));
  hero.play('walk', { fade: 0, loop: false });
  players.update(2);
  assert.deepEqual(ends, [1]);
  hero.play('walk', { loop: false });
  players.update(0.1);
  assert.deepEqual(ends, [1]);
  // Cancelling a reversal before the next update never leaves the held endpoint.
  hero.play('walk', { loop: false, speed: -1 });
  hero.play('walk', { loop: false, speed: 1 });
  players.update(0.1);
  assert.deepEqual(ends, [1]);
  hero.play('walk', { loop: false, speed: -1 });
  players.update(2);
  assert.deepEqual(ends, [1, 0]);
});

test('a marker can replace an active end watch without dispatching the new end in the same frame', () => {
  const still = createClip(skel, { ...humanoidClip(spec, 'pose', 0, 30, 0), duration: 0 });
  const players = createAnimPlayers({ timings: false });
  const model = createAnimModel('hero', skel, [A, still], events);
  const sink = testSink(2 * n);
  const first = players.add(model, sink), second = players.add(model, sink);
  const ends: string[] = [];
  first.on('step', () => {
    first.stop({ fade: 0 });
    first.play('pose', { loop: false, fade: 0 });
  });
  first.on('end', () => ends.push('first'));
  second.on('end', () => ends.push('second'));
  first.play('walk', { loop: false, fade: 0 });
  second.play('pose', { loop: false, fade: 0 });
  players.update(0.2);
  assert.deepEqual(ends, ['second']);
  players.update(0.2);
  players.update(0.2);
  assert.deepEqual(ends, ['second', 'first']);
});

test('stop fades to the rest pose', () => {
  const { players, sink, heroes: [hero] } = setup();
  hero.play('walk', { fade: 0 });
  players.update(0.3);
  assert.ok(!isRest(sink.joints, hero.instance.jointOffset));
  hero.stop({ fade: 0.2 });
  assert.ok(hero.playing === null);
  players.update(0.1);
  assert.ok(!isRest(sink.joints, hero.instance.jointOffset), 'mid-fade');
  players.update(0.15);
  assert.ok(isRest(sink.joints, hero.instance.jointOffset));
});

test('clip events reach their listeners in the order they were reached, also across a wrap', () => {
  const { players, heroes: [hero] } = setup();
  const got: string[] = [];
  const fn = (e: AnimEvent) => { got.push(`${e.type}@${e.time.toFixed(2)}`); assert.ok(e.object === hero); };
  hero.on('step', fn).on('land', fn);
  hero.play('walk', { fade: 0 });
  players.update(0.85);
  assert.deepEqual(got, ['step@0.10']);
  got.length = 0;
  // 0.85 → 1.15: land at 0.9 comes before step at 0.1 of the next loop.
  players.update(0.3);
  assert.deepEqual(got, ['land@0.90', 'step@0.10']);
  got.length = 0;
  hero.off('land', fn);
  players.update(1);
  assert.deepEqual(got, ['step@0.10']);
  hero.off('step');
  players.update(1);
  assert.equal(got.length, 1);
});

test('the world queue sends a wrap frame\'s events in the order reached, forward and backward', () => {
  const g = compileGraph({ params: { r: { type: 'float', value: 1 } }, layers: [{ states: { a: { motion: 'walk', speed: 'r' } } }], events }, skel, [A]);
  const gi = createGraphInstance(g, createPose(n));
  const q = createEventQueue(16);
  const names = (): string[] => Array.from({ length: q.count }, (_, i) => (q.kind[i] === EVENT_CLIP ? g.eventNames[q.id[i]] : '')).filter((x) => x);
  gi.layers[0].phase = 0.85;
  advanceGraph(gi, 0.3, q, 1);
  assert.deepEqual(names(), ['land', 'step']);
  q.count = 0;
  gi.params[0] = -1;
  gi.layers[0].phase = 0.15;
  advanceGraph(gi, 0.3, q, 1);
  assert.deepEqual(names(), ['step', 'land']);
});

test('a listener may remove its hero or another; their later events and listeners are skipped', () => {
  const { players, heroes } = setup(3);
  const calls: number[] = [];
  heroes.forEach((h, i) => {
    h.play('walk', { fade: 0 });
    h.on('step', () => { calls.push(i); if (i === 0) { players.remove(heroes[0]); players.remove(heroes[1]); } });
    h.on('step', () => calls.push(10 + i));
  });
  players.update(0.2);
  assert.deepEqual(calls, [0, 2, 12]);
  assert.throws(() => heroes[0].play('walk'), /the model was removed/);
  assert.throws(() => heroes[1].playing, /the model was removed/);
  assert.equal(heroes[0].alive, false);
  players.update(1);
  assert.deepEqual(calls, [0, 2, 12, 2, 12]);
});

test('play inside a listener takes effect and sends nothing into the frame being dispatched', () => {
  const { players, heroes: [hero] } = setup();
  let steps = 0;
  hero.on('step', () => { steps++; hero.play('run', { fade: 0 }); });
  hero.play('walk', { fade: 0 });
  players.update(0.2);
  assert.equal(steps, 1);
  assert.equal(hero.playing, 'run');
});

test('later changes to the source markers leave the compiled model and its next graph consistent', () => {
  const markers = [{ clip: 'walk', time: 0.1, name: 'step' }];
  const model = createAnimModel('runner', skel, [A], markers);
  const players = createAnimPlayers({ timings: false });
  const actor = players.add(model, null);
  markers[0].name = 'renamed';
  markers.push({ clip: 'walk', time: 0.2, name: 'extra' });
  assert.throws(() => actor.on('extra', () => {}), /no event/);
  const calls: string[] = [];
  actor.on('step', e => calls.push(e.type));
  actor.setGraph({ layers: [{ states: { moving: 'walk' } }] });
  players.update(0.3);
  assert.deepEqual(calls, ['step']);
});

test('names that do not exist throw and list the ones that do', () => {
  const { heroes: [hero] } = setup();
  assert.throws(() => hero.play('wlak'), /no clip 'wlak'; its clips are 'walk', 'run'/);
  assert.throws(() => hero.on('stpe', () => {}), /no event 'stpe'; its events are 'step', 'land', 'end'/);
  assert.throws(() => hero.trigger('jump'), /no trigger 'jump'/);
  assert.throws(() => hero.play('walk', { fade: -1 }), /fade must be 0 or more/);
  assert.throws(() => hero.play('walk', { speed: Number.NaN }), /speed must be a finite number/);
  assert.throws(() => createAnimModel('x', skel, [A], [{ clip: 'walk', time: 0.2, name: 'end' }]), /may not be named 'end'/);
  assert.throws(() => createAnimModel('x', skel, [A, A]), /two clips named 'walk'/);
  assert.deepEqual(hero.clips, ['walk', 'run']);
});

const machine: GraphDesc = {
  params: { speed: 'float', wave: 'trigger', seated: 'bool' },
  layers: [{
    states: { idle: 'walk', move: { motion: 'run', speed: 'speed' }, greet: { motion: 'walk', loop: false } },
    transitions: [
      { from: 'idle', to: 'move', when: ['speed > 0.1'], duration: 0 },
      { from: '*', to: 'greet', trigger: 'wave', duration: 0 },
    ],
  }],
  events: [{ clip: 'run', time: 0.2, name: 'stride' }],
};

test('graph parameters cannot overwrite their storage, even with a parameter named _v', () => {
  const { heroes: [hero] } = setup();
  hero.setGraph(machine);
  assert.throws(() => { hero.params._v = 1; }, TypeError);
  hero.setGraph({ params: { _v: 'float' }, layers: [{ states: { idle: 'walk' } }] });
  hero.params._v = 0.5;
  assert.equal(hero.params._v, 0.5);
  assert.equal(hero.instance.graph!.params[0], 0.5);
});

test('setGraph runs a state machine with params, trigger, play by state and stop; one compile per description', () => {
  const { players, sink, heroes: [hero, other] } = setup(2);
  hero.setGraph(machine);
  other.setGraph(machine);
  assert.ok(hero.instance.graph!.graph === other.instance.graph!.graph, 'shared');
  const g = hero.instance.graph!.graph;
  assert.equal(g.layers[0].states[hero.instance.graph!.layers[0].state].name, 'idle');
  hero.params.speed = 1;
  assert.equal(hero.params.speed, 1);
  hero.params.seated = true;
  assert.equal(hero.params.seated, 1);
  players.update(0.05);
  assert.equal(g.layers[0].states[hero.instance.graph!.layers[0].state].name, 'move');
  let strides = 0;
  hero.on('stride', () => strides++);
  hero.on('step', () => {});
  players.update(0.3);
  assert.equal(strides, 1);
  hero.trigger('wave');
  players.update(0.05);
  assert.equal(g.layers[0].states[hero.instance.graph!.layers[0].state].name, 'greet');
  hero.play('move', { speed: 2 });
  assert.equal(hero.playing, 'move');
  assert.equal(hero.instance.graph!.timeScale, 2);
  assert.throws(() => hero.play('move', { loop: false }), /its state decides whether it loops/);
  assert.throws(() => hero.play('run'), /no state 'run'; its states are 'idle', 'move', 'greet'/);
  assert.throws(() => { (hero.params as Record<string, number>).sped = 1; }, TypeError);
  assert.throws(() => { hero.params.speed = 'fast' as unknown as number; }, /expected a number or a boolean/);
  hero.stop({ fade: 0 });
  players.update(0.05);
  assert.ok(isRest(sink.joints, hero.instance.jointOffset));
  hero.setGraph(null);
  hero.play('walk');
  assert.equal(hero.playing, 'walk');
});

test('a full event queue grows at the next update and warns with the number lost', () => {
  const model = createAnimModel('hero', skel, [A], [{ clip: 'walk', time: 0.5, name: 'mid' }]);
  const players = createAnimPlayers({ timings: false, eventCapacity: 2 });
  const sink = testSink(4 * n);
  const heroes = [0, 1, 2, 3].map(() => players.add(model, sink));
  let heard = 0;
  for (const h of heroes) { h.play('walk', { fade: 0 }); h.on('mid', () => heard++); }
  const warn = console.warn, said: string[] = [];
  console.warn = (m: string) => { said.push(m); };
  try {
    players.update(0.6);
    assert.equal(heard, 2);
    players.update(1);
    assert.equal(heard, 6);
  } finally { console.warn = warn; }
  assert.equal(said.length, 1);
  assert.match(said[0], /2 animation events were lost/);
  assert.equal(players.world.events.capacity, 4);
});

test('the world swaps a graph in place: id, joints and procedural layers stay', () => {
  const world = createAnimWorld({ timings: false });
  const sink = testSink(2 * n);
  const inst = world.add(skel, { graph: compileGraph({ layers: [{ states: { a: 'walk' } }] }, skel, [A]), sink });
  const id = inst.id, offset = inst.jointOffset;
  const ik = world.addTwoBoneIK(inst, { root: 'UpperArm.R', mid: 'Forearm.R', end: 'Hand.R' });
  world.setGraph(inst, compileGraph({ layers: [{ states: { b: 'run' } }] }, skel, [B]));
  assert.equal(inst.id, id);
  assert.equal(inst.jointOffset, offset);
  assert.ok(inst.ik[0] === ik);
  assert.equal(inst.graph!.graph.layers[0].states[0].name, 'b');
  const other = createSkeleton(skeletonData(humanoid40()));
  assert.throws(() => world.setGraph(inst, compileGraph({ layers: [{ states: { b: 'run' } }] }, other, [createClip(other, humanoidClip(spec, 'run', 1, 30, 0))])), /another skeleton/);
});

test("stop() holds under a graph whose '*' transitions would fire again, and a waiting trigger fires after play()", () => {
  const { players, heroes: [hero] } = setup();
  const state = (): string => hero.instance.graph!.graph.layers[0].states[hero.instance.graph!.layers[0].state].name;
  for (const from of ['*', ['*']]) {
    hero.setGraph({ params: { speed: 'float', go: 'trigger' }, layers: [{ states: { idle: 'walk', moving: 'run' },
      transitions: [{ from, to: 'moving', when: ['speed > 0'], duration: 0 }, { from, to: 'moving', trigger: 'go', duration: 0 }] }] });
    hero.params.speed = 1;
    players.update(0.1);
    assert.equal(state(), 'moving');
    hero.stop({ fade: 0 });
    hero.trigger('go');
    players.update(0.1);
    players.update(0.1);
    assert.equal(state(), '\0rest');
    assert.equal(hero.playing, null);
    hero.params.speed = 0;
    hero.play('idle', { fade: 0 });
    players.update(0.1);
    assert.equal(state(), 'moving', 'the trigger waited');
  }
});

test('a graph that is not whole is refused by name, not with a TypeError', () => {
  const { heroes: [hero] } = setup();
  const refused = (desc: unknown, message: RegExp): void => { assert.throws(() => hero.setGraph(desc as GraphDesc), (e: Error) => !(e instanceof TypeError) && message.test(e.message)); };
  refused({ layers: [{}] }, /setGraph: model 'hero': layer 0 needs \{ states/);
  refused({ layers: [null] }, /layer 0 needs \{ states/);
  refused({ layers: [{ states: { idle: 'walk' } }, {}] }, /layer 1 needs \{ states/);
  refused({ layers: [{ states: { idle: null } }] }, /layer 0 state 'idle' needs a clip name or a motion/);
  assert.throws(() => compileGraph({ layers: [{ states: { idle: null } }] } as unknown as GraphDesc, skel, [A]), /graph: layer 0 state 'idle'/);
});
