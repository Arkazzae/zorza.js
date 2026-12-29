// Several listeners in one engine, against the mocked context. Expected levels and places are worked out here from the
// distance formula of the specification and from where the listeners stand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudio, createDialogue, createListeners, createRooms, type AudioOptions, type SoundDef } from '../../src/audio/index.ts';
import { MockContext, MockDocument, MockGain, MockNode, MockPanner, MockSource, MockStereoPanner } from './mock-context.ts';

const RATE = 48000;
const near = (a: number, b: number, eps = 1e-6, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);
/** The inverse distance model with ref 1 and rolloff 1. */
const gainAt = (d: number): number => 1 / Math.max(1, d);

type V3 = readonly [number, number, number];

function rig(options: Partial<AudioOptions> = {}) {
  const ctx = new MockContext({ state: 'running', sampleRate: RATE });
  const audio = createAudio({
    context: ctx as unknown as BaseAudioContext, document: new MockDocument(), seed: 1, reverb: null, limiter: false,
    idleSuspend: 0, ...options,
  });
  const clip = (name: string, def: Omit<SoundDef, 'src'> = {}): void => {
    audio.registerBuffer(name, ctx.createBuffer(1, 4 * RATE, RATE) as unknown as AudioBuffer, { loop: true, spatial: 'stereo', ...def });
  };
  const listeners = createListeners(audio);
  /** A listener at `at` that looks along `facing`, level. */
  const stand = (index: number, at: V3, facing: V3 = [0, 0, -1]): void => listeners.set(index, ...at, ...facing, 0, 1, 0);
  const step = (seconds = 1 / 60): void => { ctx.advance(seconds); audio.update(seconds); };
  const settle = (): void => { for (let i = 0; i < 20; i++) step(); };
  const next = <T extends MockNode>(n: MockNode, kind: new (...a: never[]) => T): T => [...n.outputs].find(o => o instanceof kind) as T;
  /** The nodes of a source's chain. */
  const chain = (source: MockSource = ctx.sources[ctx.sources.length - 1]!) => {
    const gate = next(source, MockGain), amp = next(gate, MockGain), aux = next(amp, MockGain);
    return { aux, stereo: next(aux, MockStereoPanner), panner: next(aux, MockPanner) };
  };
  /** A parameter's value once the ramps of the last writes are over. */
  const settled = (p: { at(t: number): number }): number => p.at(ctx.currentTime + 0.05);
  return { ctx, audio, listeners, clip, stand, step, settle, chain, settled };
}
type Rig = ReturnType<typeof rig>;

/** What the context's listener hears of a PannerNode at time `t`: metres to the right, up and ahead. */
function heardAt(r: Rig, p: MockPanner, t: number): [number, number, number] {
  const l = r.ctx.listener;
  const f = [l.forwardX.at(t), l.forwardY.at(t), l.forwardZ.at(t)], u = [l.upX.at(t), l.upY.at(t), l.upZ.at(t)];
  const right = [f[1]! * u[2]! - f[2]! * u[1]!, f[2]! * u[0]! - f[0]! * u[2]!, f[0]! * u[1]! - f[1]! * u[0]!];
  const d = [p.positionX.at(t) - l.positionX.at(t), p.positionY.at(t) - l.positionY.at(t), p.positionZ.at(t) - l.positionZ.at(t)];
  const dot = (a: number[]): number => a[0]! * d[0]! + a[1]! * d[1]! + a[2]! * d[2]!;
  return [dot(right), dot(u), dot(f)];
}
const nearAll = (got: readonly number[], want: readonly number[], msg = ''): void => { want.forEach((w, i) => near(got[i]!, w, 1e-6, `${msg}[${i}]`)); };

test('four listeners around one source: it plays once, at the gain of the nearest, and stays so while one walks away', () => {
  const r = rig();
  r.clip('fire');
  r.stand(0, [0, 0, 4]); r.stand(1, [6, 0, 0]); r.stand(2, [-7, 0, 0]); r.stand(3, [0, 0, -8]);
  const s = r.audio.play('fire');
  r.settle();
  assert.equal(r.ctx.sources.length, 1);
  assert.equal(s.listener, 0);
  near(r.settled(r.chain().aux.gain), gainAt(4));
  for (let x = 6; x <= 30; x += 0.5) { r.stand(1, [x, 0, 0]); r.step(); }
  near(r.settled(r.chain().aux.gain), gainAt(4));
  assert.equal(s.listener, 0);
});

test('two listeners equally far do not pass a sound between them while they sway', () => {
  const r = rig();
  r.clip('fire');
  r.stand(0, [3, 0, 0]); r.stand(1, [-3, 0, 0]);
  const s = r.audio.play('fire');
  const first = s.listener;
  for (let i = 0; i < 200; i++) {
    const sway = 0.05 * Math.sin(i);
    r.stand(0, [3 + sway, 0, 0]); r.stand(1, [-3 + sway, 0, 0]);
    r.step();
    assert.equal(s.listener, first, `frame ${i}`);
  }
});

test('another listener takes a sound over only when it is louder by 1.5 dB', () => {
  const r = rig();
  r.clip('fire');
  r.stand(0, [0, 0, 4]); r.stand(1, [0, 0, 8]);
  const s = r.audio.play('fire');
  r.stand(1, [0, 0, 4 / 10 ** (1.4 / 20)]);
  r.settle();
  assert.equal(s.listener, 0, '1.4 dB louder');
  r.stand(1, [0, 0, 4 / 10 ** (1.6 / 20)]);
  r.settle();
  assert.equal(s.listener, 1, '1.6 dB louder');
});

test('the side is that of the listener who hears the sound, in stereo and with a PannerNode', () => {
  for (const spatial of ['stereo', 'equalpower', 'hrtf'] as const) {
    const r = rig();
    r.clip('a', { spatial });
    // The source is 2 m from listener 2, to its right and behind; listener 0 has it far ahead.
    r.stand(0, [0, 0, 20]);
    r.stand(2, [0, 0, -3], [0, 0, -1]);
    const s = r.audio.play('a', { x: 1.2, z: -1.4 });
    r.settle();
    assert.equal(s.listener, 2);
    if (spatial === 'stereo') {
      // Azimuth atan2(1.2, -1.6): behind, folded to the front.
      near(r.settled(r.chain().stereo.pan), Math.atan2(1.2, 1.6) / (Math.PI / 2));
      near(r.settled(r.chain().aux.gain), gainAt(2));
    } else {
      nearAll(heardAt(r, r.chain().panner, r.ctx.currentTime + 0.05), [1.2, 0, -1.6], spatial);
    }
  }
});

test('a turned listener sounds the same whether it is the first or the third', () => {
  const heard = (index: number): number[] => {
    const r = rig();
    r.clip('a', { spatial: 'hrtf' });
    if (index !== 0) r.stand(0, [0, 0, 100], [1, 0, 0]);
    r.stand(index, [2, 0, 1], [1, 0, 0]);
    r.audio.play('a', { x: 4, y: 1, z: -2 });
    r.settle();
    return heardAt(r, r.chain().panner, r.ctx.currentTime + 0.05);
  };
  // Facing +x, right is +z: 2 m ahead, 1 m up, 3 m to the left.
  nearAll(heard(0), [-3, 1, 2], 'first');
  nearAll(heard(2), [-3, 1, 2], 'third');
});

test('a takeover glides: gain and side change in small steps, and end at those of the new listener', () => {
  const r = rig();
  r.clip('a');
  r.stand(0, [-2, 0, 0]); r.stand(1, [20, 0, 0]);
  const s = r.audio.play('a');
  r.settle();
  assert.equal(s.listener, 0);
  near(r.settled(r.chain().stereo.pan), 1);
  // Listener 0 walks off and listener 1 comes near, each less than a jump a frame.
  const gains: number[] = [], pans: number[] = [];
  let x0 = -2, x1 = 20, took = -1;
  const sample = (from: number): void => {
    for (let t = from; t < r.ctx.currentTime; t += 0.001) { gains.push(r.chain().aux.gain.at(t)); pans.push(r.chain().stereo.pan.at(t)); }
  };
  for (let i = 0; i < 100; i++) {
    x0 = Math.max(-12, x0 - 0.1); x1 = Math.max(1, x1 - 0.2);
    r.stand(0, [x0, 0, 0]); r.stand(1, [x1, 0, 0]);
    const t = r.ctx.currentTime;
    r.step();
    sample(t);
    if (took < 0 && (s.listener as number) === 1) took = i;
  }
  assert.ok(took > 0);
  // The pan goes from +1 to -1 in 0.12 s or more: at most 2/0.12 a second.
  for (let i = 1; i < pans.length; i++) {
    assert.ok(Math.abs(pans[i]! - pans[i - 1]!) < 0.03, `pan step ${pans[i - 1]} to ${pans[i]}`);
    assert.ok(Math.abs(gains[i]! - gains[i - 1]!) < 0.01, `gain step ${gains[i - 1]} to ${gains[i]}`);
  }
  near(r.settled(r.chain().stereo.pan), -1);
  near(r.settled(r.chain().aux.gain), 1);
});

test('a PannerNode that changes listener goes round the head, not through it', () => {
  const r = rig();
  r.clip('a', { spatial: 'equalpower' });
  // Listener 0 has the source 6 m ahead, listener 1 then has it 4 m behind.
  r.stand(0, [0, 0, 6]); r.stand(1, [0, 0, -40]);
  const s = r.audio.play('a');
  r.settle();
  for (let z = -40; z <= -4; z += 2) { r.stand(1, [0, 0, z]); r.step(); }
  assert.equal(s.listener, 1);
  const t0 = r.ctx.currentTime - 1 / 60;
  r.settle();
  const p = r.chain().panner;
  for (let t = t0; t < r.ctx.currentTime; t += 0.001) {
    const d = Math.hypot(...heardAt(r, p, t));
    assert.ok(d > 3.9 && d < 6.1, `${d} m at ${t}`);
  }
  nearAll(heardAt(r, p, r.ctx.currentTime + 0.05), [0, 0, -4]);
});

test('a listener that jumps takes a sound over at once', () => {
  const r = rig();
  r.clip('a');
  r.stand(0, [-5, 0, 0]); r.stand(1, [40, 0, 0]);
  const s = r.audio.play('a');
  r.settle();
  r.stand(1, [1, 0, 0]);
  r.step();
  assert.equal(s.listener, 1);
  near(r.chain().aux.gain.at(r.ctx.currentTime + 0.0201), 1, 1e-6, 'after the 20 ms ramp of any change');
});

test('the lowest listener leaves: the context listener and every PannerNode change frame at one time', () => {
  const r = rig();
  r.clip('a', { spatial: 'hrtf' });
  r.stand(0, [30, 0, 0], [0, 0, 1]); r.stand(1, [0, 0, 0], [1, 0, 0]); r.stand(2, [0, 0, 50]);
  r.audio.play('a', { x: 3, z: 1 });
  r.audio.play('a', { x: -2, z: 49 });
  r.settle();
  const panners = [r.chain(r.ctx.sources[0]!).panner, r.chain(r.ctx.sources[1]!).panner];
  const before = panners.map(p => heardAt(r, p, r.ctx.currentTime + 0.05));
  nearAll(before[0]!, [1, 0, 3]);
  nearAll(before[1]!, [-2, 0, 1]);
  assert.equal(r.listeners.remove(0), true);
  // Nothing moves before the update that moves both.
  const t = r.ctx.currentTime + 1 / 60;
  r.step();
  panners.forEach((p, i) => {
    nearAll(heardAt(r, p, t - 1e-6), before[i]!, `just before, panner ${i}`);
    nearAll(heardAt(r, p, t), before[i]!, `at the change, panner ${i}`);
  });
  near(r.ctx.listener.positionX.at(t), 0);
});

test('a sound that names a listener: only that one hears it, and without it the sound gives its channel up', () => {
  const r = rig({ maxVoices: 2 });
  r.clip('breath');
  r.clip('shot', { loop: false });
  r.stand(0, [0, 0, 1]); r.stand(1, [0, 0, 8]);
  const s = r.audio.play('breath', { listener: 1 });
  r.settle();
  assert.equal(s.listener, 1);
  near(r.settled(r.chain().aux.gain), gainAt(8));
  r.listeners.remove(1);
  r.settle();
  assert.equal(s.listener, -1);
  assert.equal(s.state, 'virtual');
  assert.equal(r.audio.stats.channelsInUse, 0);
  const t = s.time;
  r.step(0.5);
  near(s.time, t + 0.5, 1e-6, 'keeps time');
  // A short sound of an absent listener takes no channel either, and ends on time.
  const lost = r.audio.play('shot', { listener: 3 });
  assert.equal(lost.state, 'virtual');
  r.step(4.1);
  assert.equal(lost.state, 'ended');
  r.stand(1, [0, 0, 2]);
  r.settle();
  assert.equal(s.state, 'playing');
  near(r.settled(r.chain().aux.gain), gainAt(2));
});

test('the listener that hears a sound leaves: another takes it over', () => {
  const r = rig();
  r.clip('a');
  r.stand(0, [0, 0, 10]); r.stand(1, [0, 0, 2]);
  const s = r.audio.play('a');
  r.settle();
  assert.equal(s.listener, 1);
  r.listeners.remove(1);
  r.step(); r.step();
  const mid = r.chain().aux.gain.at(r.ctx.currentTime + 0.02);
  assert.ok(mid < 0.5 && mid > 0.1, `on the way: ${mid}`);
  r.settle();
  assert.equal(s.listener, 0);
  near(r.settled(r.chain().aux.gain), 0.1);
});

test('occlusion: the hearing listener is asked and named, others only when they could win, perFrame counts questions', () => {
  const r = rig();
  r.clip('a');
  const rooms = createRooms(r.audio);
  r.stand(0, [0, 0, 2]); r.stand(1, [0, 0, 4]); r.stand(2, [0, 0, 100]);
  const walls = [0, 0, 0];
  let asked: number[] = [];
  rooms.setOcclusion((from, _to, listener) => {
    near(from.z, [2, 4, 100][listener]!);
    asked.push(listener);
    return walls[listener]!;
  }, { perFrame: 3, gain: 0.25, time: 0 });
  const s = r.audio.play('a');
  assert.deepEqual(asked, [0], 'nobody else could be louder');
  asked = [];
  for (let i = 0; i < 4; i++) r.step();
  assert.deepEqual(asked, [0, 0, 0, 0]);
  // A wall before listener 0: 0.5 x 0.25 is under the 0.25 of listener 1, who is asked before it takes over.
  walls[0] = 1;
  asked = [];
  r.settle();
  assert.equal(s.listener, 1);
  assert.ok(!asked.includes(2), 'listener 2 is quieter even without walls');
  near(r.settled(r.chain().aux.gain), 0.25);
  // The wall goes: listener 0 is asked again and takes the sound back.
  walls[0] = 0;
  asked = [];
  r.settle();
  assert.equal(s.listener, 0);
  near(r.settled(r.chain().aux.gain), 0.5);
  // Three sounds behind a wall have two questions each, three fit in an update.
  walls[0] = 1;
  r.audio.play('a'); r.audio.play('a');
  r.settle();
  for (let i = 0; i < 6; i++) {
    asked = [];
    r.step();
    assert.equal(asked.length, 3, `update ${i}`);
  }
});

test('reverbs: a sound sends at the level of the room of the listener who hears it', () => {
  const r = rig();
  r.clip('a', { distance: { rolloff: 0 } });
  r.clip('flat', { spatial: 'none' });
  const rooms = createRooms(r.audio);
  rooms.add('cell', 'small-room');
  rooms.add('hall', 'hall');
  r.stand(0, [-3, 0, 0]); r.stand(1, [3, 0, 0]);
  rooms.setListenerLevel(0, 'hall', 0);
  rooms.setListenerLevel(1, 'cell', 0.5);
  const s = r.audio.play('a', { x: -3 }), own = r.audio.play('flat', { listener: 1 });
  for (const sound of [s, own]) { rooms.send(sound, 'cell', 0.8); rooms.send(sound, 'hall', 0.6); }
  r.settle();
  const sends = (i: number) => [...r.chain(r.ctx.sources[i]!).aux.outputs].filter(o => o instanceof MockGain).map(o => r.settled((o as MockGain).gain));
  nearAll(sends(0), [0.8], 'heard by 0, which hears nothing of the hall');
  assert.equal(sends(0).length, 1);
  nearAll(sends(1), [0.4, 0.6], 'named 1, without a place');
  rooms.setListenerLevel(0, 'hall', 1, 1);
  r.step(0.25); r.step(0);
  near(sends(0)[1]!, 0.15, 1e-6, 'a quarter of the way in a quarter of the time');
  assert.throws(() => rooms.setListenerLevel(4, 'hall', 1), /listener is 0 to 3/);
  assert.throws(() => rooms.setListenerLevel(0, 'attic', 1), /unknown reverb/);
  assert.throws(() => rooms.setListenerLevel(0, 'hall', -1), /0 or more/);
});

test('a side moves what a listener hears, in stereo and behind a PannerNode', () => {
  const r = rig();
  r.clip('a');
  r.clip('p', { spatial: 'equalpower' });
  r.stand(0, [0, 0, 2]); r.stand(1, [50, 0, 2]);
  r.listeners.setSide(0, -0.5);
  r.listeners.setSide(1, 1);
  const ahead = r.audio.play('a'), far = r.audio.play('p', { x: 50 });
  r.settle();
  near(r.settled(r.chain(r.ctx.sources[0]!).stereo.pan), -0.5);
  const panner = r.chain(r.ctx.sources[1]!).panner;
  const shift = [...panner.outputs][0] as MockStereoPanner;
  assert.ok(shift instanceof MockStereoPanner);
  assert.ok(shift.outputs.has(r.audio.mixer.require('effects').input));
  near(r.settled(shift.pan), 1);
  assert.deepEqual([ahead.listener, far.listener], [0, 1]);
  r.listeners.setSide(1, 0);
  r.step();
  near(r.settled(shift.pan), 0);
  assert.throws(() => r.listeners.setSide(0, 2), /-1 to 1/);
});

test('stealing goes by the gain at the listener who hears each sound', () => {
  const r = rig({ maxVoices: 2 });
  r.clip('a');
  r.stand(0, [0, 0, 0]); r.stand(1, [100, 0, 0]);
  const nearFirst = r.audio.play('a', { z: -9 }), beside = r.audio.play('a', { x: 101 });
  r.settle();
  const third = r.audio.play('a', { x: 100, z: -2 });
  assert.equal(nearFirst.state, 'virtual', '9 m from listener 0 is the quietest; 101 m from it does not count');
  assert.equal(beside.state, 'playing');
  assert.equal(third.state, 'playing');
});

test('a dialogue line without a place is at the lowest listener, centred whatever its side', () => {
  const r = rig();
  r.clip('talk', { spatial: 'stereo', loop: false });
  const dialogue = createDialogue(r.audio);
  dialogue.define('hi', { speaker: 'narrator', sound: 'talk' });
  r.stand(0, [0, 0, 0]); r.stand(1, [20, 0, 0]);
  r.listeners.setSide(0, 1);
  dialogue.say('hi');
  r.settle();
  assert.equal(dialogue.sound!.listener, 0);
  near(r.settled(r.chain().stereo.pan), 0);
  r.listeners.remove(0);
  r.settle();
  assert.equal(dialogue.sound!.listener, 1);
  near(r.settled(r.chain().aux.gain), 1);
});

test('listeners come and go by index; bad input is refused', () => {
  const r = rig();
  assert.equal(r.listeners.remove(2), false);
  assert.throws(() => r.listeners.remove(0), /only one/);
  for (const bad of [-1, 4, 1.5, NaN]) {
    assert.throws(() => r.stand(bad, [0, 0, 0]), /listener is 0 to 3/, `${bad}`);
  }
  r.clip('a');
  assert.throws(() => r.audio.play('a', { listener: 7 }), /listener is 0 to 3/);
  r.stand(3, [0, 0, 0]);
  assert.equal(r.listeners.remove(0), true);
  assert.equal(r.listeners.remove(0), false);
  assert.throws(() => r.listeners.remove(3), /only one/);
});

test('a second listener that comes while a sound plays, and leaves again', () => {
  const r = rig();
  r.clip('a', { spatial: 'equalpower' });
  const s = r.audio.play('a', { z: -10 });
  r.settle();
  r.stand(1, [0, 0, -9]);
  r.settle();
  assert.equal(s.listener, 1);
  nearAll(heardAt(r, r.chain().panner, r.ctx.currentTime + 0.05), [0, 0, 1]);
  r.listeners.remove(1);
  r.settle();
  assert.equal(s.listener, 0);
  nearAll(heardAt(r, r.chain().panner, r.ctx.currentTime + 0.05), [0, 0, 10]);
});

test('a loop too far from every listener gives its channel up and comes back for the one who nears it', () => {
  const r = rig();
  r.clip('a', { distance: { curve: [[1, 1], [20, 0]] } });
  r.stand(0, [100, 0, 0]); r.stand(1, [-100, 0, 0]);
  const s = r.audio.play('a');
  r.settle();
  assert.equal(s.state, 'virtual');
  assert.equal(r.audio.stats.channelsInUse, 0);
  r.stand(1, [0, 0, 2]);
  r.settle();
  assert.deepEqual([s.state, s.listener], ['playing', 1]);
});

test('a scheduled sound that waits for a channel starts at its time with several listeners too, and never for one who is away', () => {
  const r = rig({ maxVoices: 1 });
  r.clip('a');
  r.clip('b');
  r.stand(0, [0, 0, 4]); r.stand(1, [6, 0, 0]);
  const first = r.audio.play('a', { priority: 9 });
  const later = r.audio.play('b', { when: 2, priority: 0 });
  const away = r.audio.play('b', { when: 2, priority: 1, listener: 3 });
  assert.equal(later.state, 'virtual');
  first.stop();
  r.settle();
  assert.equal(later.state, 'playing');
  assert.equal(away.state, 'virtual', 'a listener who is away takes no channel');
  assert.equal(r.ctx.sources.length, 2);
  assert.equal(r.ctx.sources[1]!.started!.when, 2);
});

test('createListeners() is what brings the listeners: without it a play or a level that names one says so', () => {
  const ctx = new MockContext({ state: 'running', sampleRate: RATE });
  const audio = createAudio({ context: ctx as unknown as BaseAudioContext, document: new MockDocument(), reverb: null, limiter: false, idleSuspend: 0 });
  audio.registerBuffer('a', ctx.createBuffer(1, RATE, RATE) as unknown as AudioBuffer, { loop: true, spatial: 'stereo' });
  const rooms = createRooms(audio);
  rooms.add('cell', 'small-room');
  assert.throws(() => audio.play('a', { listener: 0 }), /play\(\{ listener \}\) needs createListeners\(audio\)/);
  assert.throws(() => rooms.setListenerLevel(0, 'cell', 1), /setListenerLevel\(\) needs createListeners\(audio\)/);
  assert.throws(() => audio.play('a').listener, /sound\.listener needs createListeners\(audio\)/);
  assert.equal(audio.play('a').state, 'playing', 'the refused call left nothing behind');
  const listeners = createListeners(audio);
  assert.equal(createListeners(audio), listeners);
  assert.equal(audio.play('a', { listener: 0 }).listener, 0);
});

test('listener 0 is the one audio.setListener() moves; after dispose() the listeners do nothing', () => {
  const r = rig();
  r.clip('a');
  r.audio.setListener(0, 0, 5, 0, 0, -1, 0, 1, 0);
  assert.deepEqual([r.listeners.count, r.listeners.has(0), r.listeners.has(1)], [1, true, false]);
  r.stand(1, [0, 0, 50]);
  const s = r.audio.play('a');
  r.settle();
  near(r.settled(r.chain().aux.gain), gainAt(5));
  r.listeners.set(0, 0, 0, 2, 0, 0, -1, 0, 1, 0);
  r.settle();
  near(r.settled(r.chain().aux.gain), gainAt(2));
  r.audio.setListener(0, 0, 4, 0, 0, -1, 0, 1, 0);
  r.settle();
  near(r.settled(r.chain().aux.gain), gainAt(4));
  assert.deepEqual([s.listener, r.listeners.count, r.listeners.has(1)], [0, 2, true]);
  r.audio.dispose();
  r.stand(2, [0, 0, 0]);
  r.listeners.setSide(1, 1);
  assert.equal(r.listeners.remove(1), false);
  assert.equal(r.listeners.count, 2);
});

test('a sound that loses its channel in the frame it changes hands is not held at the level it left', () => {
  const r = rig({ maxVoices: 1 });
  r.clip('hum');
  r.clip('loud');
  r.stand(0, [0, 0, 0]);
  let d = 700;
  const walk = (): void => r.stand(1, [d, 0, -660]);
  walk();
  const s = r.audio.play('hum', { x: 0, z: -660, priority: 0 });
  r.settle();
  let taken = false;
  while (d > 1) {
    d = Math.max(1, d - 2);
    walk();
    const was = s.listener;
    r.step();
    if (!taken && was === 0 && s.listener === 1) {
      taken = true;
      const loud = r.audio.play('loud', { x: 0, z: 1, priority: 5, listener: 0 });
      r.step();
      assert.equal(s.state, 'virtual', 'its channel is taken');
      for (let i = 0; i < 4; i++) r.step();
      loud.stop();
    }
  }
  assert.ok(taken);
  for (let i = 0; i < 120; i++) r.step();
  assert.equal(s.state, 'playing');
  near(r.settled(r.chain().aux.gain), gainAt(1), 1e-3);
});
