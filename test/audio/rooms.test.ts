// A sound's own gain, low-pass, sends and distance curve, several reverbs and occlusion, against the mocked context.
// Expected values are worked out here from the definitions, not read back from the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudio, createRooms, type AudioOptions, type SoundOcclusionPoint, type PlayOptions, type Sound, type SoundDef } from '../../src/audio/index.ts';
import { MockBiquad, MockContext, MockConvolver, MockDocument, MockGain, MockNode, MockPanner, MockSource, pathTo } from './mock-context.ts';

const near = (a: number, b: number, eps = 1e-6, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);
const RATE = 48000, NYQUIST = 24000;

function rig(options: Partial<AudioOptions> = {}) {
  const ctx = new MockContext({ state: 'running', sampleRate: RATE });
  const audio = createAudio({
    context: ctx as unknown as BaseAudioContext, document: new MockDocument(), seed: 1, reverb: null, limiter: false,
    idleSuspend: 0, ...options,
  });
  const clip = (name: string, def: Omit<SoundDef, 'src'> = {}): void => {
    audio.registerBuffer(name, ctx.createBuffer(1, 4 * RATE, RATE) as unknown as AudioBuffer, { loop: true, ...def });
  };
  const step = (seconds = 0.1): void => { ctx.advance(seconds); audio.update(seconds); };
  /** The nodes of the newest source's chain: gate, amp, aux, then the low-pass when there is one. */
  const chain = (source: MockSource = ctx.sources[ctx.sources.length - 1]!) => {
    const next = (n: MockNode, pick: (o: MockNode) => boolean = () => true): MockNode => [...n.outputs].find(pick) as MockNode;
    const gate = next(source) as MockGain, amp = next(gate) as MockGain, aux = next(amp) as MockGain;
    const filter = [...aux.outputs].find(o => o instanceof MockBiquad) as MockBiquad | undefined;
    const tail: MockNode = filter ?? aux;
    const sends = [...tail.outputs].filter(o => o instanceof MockGain) as MockGain[];
    return { aux, filter, tail, sends };
  };
  /** A parameter's value once the ramps of the last writes are over. */
  const settled = (p: { at(t: number): number }): number => p.at(ctx.currentTime + 0.05);
  return { ctx, audio, clip, step, chain, settled };
}

test('sound.gain and sound.lowpass ramp the sound alone, and a play that sets none adds no filter', () => {
  const r = rig();
  r.clip('a');
  r.audio.play('a');
  assert.equal(r.chain().filter, undefined, 'a plain play has no low-pass');
  const s = r.audio.play('a', { gain: 0.5 });
  const c = () => r.chain(r.ctx.sources[1]!);
  near(r.settled(c().aux.gain), 0.5);
  s.volume = 0.8;
  near(r.settled(c().aux.gain), 0.5, 1e-6, 'volume is another node');
  const t = r.ctx.currentTime;
  s.gain = 0.25;
  near(c().aux.gain.at(t), 0.5, 1e-6, 'no jump');
  near(c().aux.gain.at(t + 0.01), 0.375, 1e-6, 'halfway through the 20 ms ramp');
  near(c().aux.gain.at(t + 0.02), 0.25);
  s.lowpass = 1000;
  near(r.settled(c().filter!.frequency), 1000, 1e-3);
  near(c().filter!.frequency.at(t + 0.01), (NYQUIST + 1000) / 2, 1e-3, 'halfway through the ramp');
  near(c().filter!.Q.at(0), 20 * Math.log10(Math.SQRT1_2));
  assert.ok(pathTo(c().filter, r.audio.mixer.require('effects').input), 'the low-pass feeds the bus');
  assert.deepEqual([s.gain, s.lowpass], [0.25, 1000]);
  s.lowpass = Infinity;
  near(r.settled(c().filter!.frequency), NYQUIST, 1e-3);
  s.gain = -1; s.lowpass = 0; s.gain = NaN;
  assert.deepEqual([s.gain, s.lowpass], [0.25, Infinity], 'bad writes are ignored');
  s.stop();
  r.step();
  assert.deepEqual([s.gain, s.lowpass], [0, Infinity], 'over');
});

test('a channel taken by the next play starts with a clean filter and send', () => {
  const r = rig({ reverb: 'small-room', maxVoices: 1 });
  r.clip('a', { loop: false });
  const s = r.audio.play('a', { gain: 0.5, lowpass: 500, reverbSend: 0.7 });
  near(r.settled(r.chain().filter!.frequency), 500, 1e-3);
  near(r.settled(r.chain().sends[0]!.gain), 0.7, 1e-6, 'the send is after the node that holds the gain');
  near(r.settled(r.chain().aux.gain), 0.5);
  s.stop();
  r.step();
  r.audio.play('a');
  r.step();
  near(r.settled(r.chain().filter!.frequency), NYQUIST, 1e-3);
  near(r.settled(r.chain().aux.gain), 1);
  near(r.settled(r.chain().sends[0]!.gain), 0);
});

test('distance.curve: straight lines between the points, in stereo and with a PannerNode', () => {
  const r = rig();
  const curve = [[1, 1], [5, 0.5], [9, 0]] as const;
  r.clip('s', { spatial: 'stereo', distance: { curve }, virtualize: false });
  r.clip('p', { spatial: 'equalpower', distance: { curve }, virtualize: false });
  r.audio.setListener(0, 0, 0, 0, 0, -1, 0, 1, 0);
  const s = r.audio.play('s', { z: -3 });
  const p = r.audio.play('p', { z: -7 });
  const sa = r.chain(r.ctx.sources[0]!), pa = r.chain(r.ctx.sources[1]!);
  near(r.settled(sa.aux.gain), 0.75);
  near(r.settled(pa.aux.gain), 0.25);
  const panner = [...pa.aux.outputs][0] as MockPanner;
  assert.equal(panner.rolloffFactor, 0, 'the panner leaves distance to the curve');
  assert.equal(p.setDistance(1, 10, 1), false, 'a curve has no ref or rolloff to override');
  for (const [d, g] of [[0.2, 1], [1, 1], [5, 0.5], [6, 0.375], [9, 0], [50, 0]]) {
    s.position.set(0, 0, -d!); p.position.set(0, 0, -d!);
    r.step();
    near(r.settled(sa.aux.gain), g!, 1e-6, `stereo at ${d} m`);
    near(r.settled(pa.aux.gain), g!, 1e-6, `panner at ${d} m`);
  }
});

test('bad curves and air are refused at define()', () => {
  const r = rig();
  let n = 0;
  const bad = (distance: object, what: RegExp): void => {
    assert.throws(() => r.clip(`x${n++}`, { distance } as never), what);
  };
  bad({ curve: [] }, /at least one/);
  bad({ curve: [[1, 1], [1, 0.5]] }, /point 1 is not farther/);
  bad({ curve: [[1, -1]] }, /point 0/);
  bad({ curve: [[1]] }, /point 0 is not/);
  bad({ curve: [[0, 1]], ref: 2 }, /stands alone/);
  bad({ air: -1 }, /distance\.air/);
});

test('air takes the high tones: cutoff 50 kHz over the square root of strength times metres', () => {
  const r = rig();
  r.clip('a', { spatial: 'stereo', distance: { air: 4, rolloff: 0 } });
  r.audio.setListener(0, 0, 0, 0, 0, -1, 0, 1, 0);
  const s = r.audio.play('a', { z: -100 });
  near(r.settled(r.chain().filter!.frequency), 2500, 1e-3, '50000 / sqrt(4 * 100)');
  s.position.set(0, 0, -25);
  r.step();
  near(r.settled(r.chain().filter!.frequency), 5000, 1e-3);
  s.position.set(0, 0, -0.5);
  r.step();
  near(r.settled(r.chain().filter!.frequency), NYQUIST, 1e-3, 'near: nothing to take');
  s.lowpass = 800;
  s.position.set(0, 0, -100);
  r.step();
  near(r.settled(r.chain().filter!.frequency), 800, 1e-3, 'the lower of the two');
});

test('sends: before the panner, with the distance gain and the gains of the bus, without master', () => {
  const r = rig({ reverb: 'small-room' });
  r.clip('a', { spatial: 'equalpower', distance: { model: 'inverse', ref: 1, rolloff: 1 }, virtualize: false });
  r.audio.setListener(0, 0, 0, 0, 0, -1, 0, 1, 0);
  r.audio.createBus('doors', { parent: 'effects', volume: 0.5 });
  r.audio.setBusVolume('effects', 0.8, 0);
  r.audio.setMasterVolume(0.1, 0);
  const s = r.audio.play('a', { z: -4, bus: 'doors', reverbSend: 0.6 });
  const send = () => r.chain(r.ctx.sources[0]!).sends[0]!;
  // inverse: 1 / (1 + 1 * (4 - 1)) = 0.25; buses 0.5 * 0.8; master is after the reverb.
  near(r.settled(send().gain), 0.6 * 0.25 * 0.4);
  assert.equal(s.reverbSend, 0.6);
  r.audio.setBusMuted('effects', true, 0);
  r.step();
  near(r.settled(send().gain), 0, 1e-9, 'a muted bus sends nothing');
  r.audio.setBusMuted('effects', false, 0);
  s.reverbSend = 0;
  r.step();
  near(r.settled(send().gain), 0);
  assert.throws(() => { rig().audio.play('missing'); rigSend(); }, /reverb disabled/);
  function rigSend(): void {
    const q = rig();
    q.clip('a');
    q.audio.play('a').reverbSend = 0.5;
  }
});

test('createRooms: a reverb is a bus under reverb, each sound sends to it on its own, and dispose() releases them', () => {
  const r = rig();
  r.clip('a');
  const rooms = createRooms(r.audio);
  assert.equal(createRooms(r.audio), rooms);
  rooms.add('cell', 'small-room');
  rooms.add('stairs', { decay: 3, preDelay: 0.03, damping: 0.3, size: 0.8 });
  const convolvers = r.ctx.nodes.filter(n => n instanceof MockConvolver) as MockConvolver[];
  assert.equal(convolvers.length, 2);
  assert.ok(pathTo(convolvers[1], r.audio.mixer.require('stairs').input));
  assert.equal(r.audio.mixer.require('stairs').parent!.name, 'reverb');
  const a = r.audio.play('a'), b = r.audio.play('a');
  assert.ok(rooms.send(a, 'cell', 0.9));
  assert.ok(rooms.send(a, 'stairs', 0.2));
  assert.ok(rooms.send(b, 'stairs', 0.4));
  r.step();
  const of = (i: number) => r.chain(r.ctx.sources[i]!).sends.map(n => r.settled(n.gain));
  assert.equal(of(0).length, 2);
  near(of(0)[0]!, 0.9); near(of(0)[1]!, 0.2);
  assert.equal(of(1).length, 1);
  near(of(1)[0]!, 0.4);
  assert.throws(() => rooms.send(a, 'hall', 1), /unknown reverb 'hall' \(known: cell, stairs\)/);
  assert.throws(() => rooms.add('cell', 'hall'), /bus 'cell' already exists/);
  assert.throws(() => rooms.add('x', 'cave'), /unknown preset/);
  assert.throws(() => rooms.add('x', { decay: NaN, preDelay: 0, damping: 0, size: 0 }), /decay/);
  for (let i = 0; i < 5; i++) rooms.add(`r${i}`, 'hall');
  assert.throws(() => rooms.add('eighth', 'hall'), /at most 7/);
  a.stop();
  r.step();
  assert.equal(rooms.send(a, 'cell', 1), false, 'the sound is over');
  r.audio.dispose();
  assert.ok(convolvers.every(c => c.outputs.size === 0), 'the convolvers are disconnected');
});

test('occlusion: a new sound is asked at once, the others in turn, and answers are smoothed', () => {
  const r = rig();
  r.clip('a', { spatial: 'stereo', distance: { rolloff: 0 } });
  r.clip('flat');
  r.audio.setListener(1, 2, 3, 0, 0, -1, 0, 1, 0);
  const asked: number[] = [];
  let wall = 0;
  const rooms = createRooms(r.audio);
  rooms.setOcclusion((from: SoundOcclusionPoint, to: SoundOcclusionPoint) => {
    assert.deepEqual([from.x, from.y, from.z], [1, 2, 3]);
    asked.push(to.x);
    return to.x === 10 ? 1 : wall;
  }, { perFrame: 2, gain: 0.25, lowpass: 750, time: 0.1 });
  const sounds: Sound[] = [];
  for (let i = 0; i < 5; i++) sounds.push(r.audio.play('a', { x: 10 + i, y: 2, z: 3 } as PlayOptions));
  r.audio.play('flat');
  assert.deepEqual(asked, [10, 11, 12, 13, 14], 'each at its start, none for a sound without a place');
  near(r.settled(r.chain(r.ctx.sources[0]!).aux.gain), 0.25, 1e-6, 'behind a wall from its first sample');
  near(r.settled(r.chain(r.ctx.sources[0]!).filter!.frequency), 750, 1e-3);
  asked.length = 0;
  for (let i = 0; i < 3; i++) r.step(0.1);
  assert.deepEqual(asked, [10, 11, 12, 13, 14, 10], 'two a frame, in turn');
  asked.length = 0;
  wall = 1;
  r.step(0.1);
  assert.equal(asked.length, 2);
  const changed = [...asked];
  // update() writes a change into the channel on the next one.
  r.audio.update(0);
  // Two were asked; one time constant later they are 1 - 1/e of the way.
  const heard = 1 - Math.exp(-1);
  const of = (x: number) => r.chain(r.ctx.sources[x - 10]!);
  for (const x of changed) {
    near(r.settled(of(x).aux.gain), 1 - 0.75 * heard, 1e-6, `gain of the sound at ${x}`);
    near(r.settled(of(x).filter!.frequency), 20000 * Math.pow(750 / 20000, heard), 1e-2);
  }
  for (let i = 0; i < 30; i++) r.step(0.1);
  near(r.settled(of(14).aux.gain), 0.25);
  rooms.setOcclusion(null);
  near(r.settled(of(14).aux.gain), 1);
  near(r.settled(of(14).filter!.frequency), NYQUIST, 1e-3);
  asked.length = 0;
  r.step();
  assert.equal(asked.length, 0);
});

test('occlusion: a loop made inaudible by a wall comes back when the wall is gone; bad options are refused', () => {
  const r = rig();
  r.clip('a', { spatial: 'stereo' });
  const rooms = createRooms(r.audio);
  let wall = 1;
  rooms.setOcclusion(() => wall, { gain: 0, time: 0 });
  const s = r.audio.play('a');
  r.step(); r.step();
  assert.equal(s.state, 'virtual');
  wall = 0;
  r.step(); r.step();
  assert.equal(s.state, 'playing');
  for (const o of [{ perFrame: 0 }, { gain: 2 }, { lowpass: 5 }, { time: -1 }]) {
    assert.throws(() => rooms.setOcclusion(() => 0, o), new RegExp(Object.keys(o)[0]!));
  }
});

test('a loop beyond a curve that ends at 0 gives its channel up and comes back', () => {
  const r = rig();
  r.clip('a', { spatial: 'stereo', distance: { curve: [[1, 1], [5, 0]] } });
  r.audio.setListener(0, 0, 0, 0, 0, -1, 0, 1, 0);
  const s = r.audio.play('a', { z: -8 });
  r.step(); r.step();
  assert.equal(s.state, 'virtual');
  s.position.set(0, 0, -2);
  r.step(); r.step();
  assert.equal(s.state, 'playing');
});

test('occlusion: a query that throws reaches play(), and the sound keeps no channel', () => {
  const r = rig({ maxVoices: 4 });
  r.clip('a', { spatial: 'stereo', loop: false, maxInstances: 2 });
  const rooms = createRooms(r.audio);
  let broken = true;
  rooms.setOcclusion(() => { if (broken) throw new Error('raycast on a removed world'); return 0; });
  for (let i = 0; i < 3; i++) assert.throws(() => r.audio.play('a', { x: 1 } as PlayOptions), /raycast on a removed world/);
  broken = false;
  const s = r.audio.play('a', { x: 1 } as PlayOptions);
  assert.equal(s.state, 'playing', 'the throws held no instance and no channel');
});
