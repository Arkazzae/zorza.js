// What a game can do with the object play() returns after its voice is gone, and with the music player and dialogue
// system that createMusic() and createDialogue() hand out. Each case has a mutation in mutations.sh that takes its
// check out and must make it fail.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createAudio, createDialogue, createMusic, type AudioOptions, type Sound } from '../../src/audio/index.ts';
import { MockContext, MockDocument, flush, type MockParam } from './mock-context.ts';

interface Rig { ctx: MockContext; doc: MockDocument; audio: ReturnType<typeof createAudio> }

function rig(state: 'running' | 'suspended' = 'running', extra: Partial<AudioOptions> = {}): Rig {
  const ctx = new MockContext({ state, autoResume: state === 'running' });
  const doc = new MockDocument();
  const audio = createAudio({
    context: ctx as unknown as BaseAudioContext, document: doc,
    fetch: async () => { throw new Error('no fetch here'); }, seed: 1, reverb: null, limiter: false, idleSuspend: 0, ...extra,
  });
  return { ctx, doc, audio };
}
function clip(r: Rig, name: string, seconds: number, def: Record<string, unknown> = {}): void {
  const b = r.ctx.createBuffer(1, Math.round(seconds * r.ctx.sampleRate), r.ctx.sampleRate);
  r.audio.registerBuffer(name, b as unknown as AudioBuffer, def);
}
function step(r: Rig, dt: number): void { r.ctx.advance(dt); r.audio.update(dt); }
const voices = (r: Rig): { slot: number; gen: number; handle: number; state: number }[] => (r.audio as unknown as { voices: never[] }).voices;

test('stolen: the old object does not reach the play that took its voice', () => {
  const r = rig();
  clip(r, 'shot', 5, { maxInstances: 1, steal: 'oldest' });
  const a = r.audio.play('shot', { volume: 0.5 });
  step(r, 0.1);
  const b = r.audio.play('shot', { volume: 0.9 });
  assert.equal(a.id & 1023, b.id & 1023, 'the same voice slot');
  assert.equal(a.playing, false);
  assert.equal(a.state, 'ended');
  a.volume = 0.1;
  a.pitch = 2;
  a.position.set(1, 2, 3);
  assert.equal(a.stop(), false);
  assert.equal(b.playing, true);
  assert.equal(b.pitch, 1);
  assert.equal(b.position.x, 0);
  assert.ok(Math.abs(b.volume - 0.9) < 1e-9, `b volume ${b.volume}`);
});

test('ended and reused: the old object stays over after the slot plays again', () => {
  const r = rig();
  clip(r, 'shot', 0.2);
  const a = r.audio.play('shot');
  step(r, 0.5);
  assert.equal(a.state, 'ended');
  const b = r.audio.play('shot');
  assert.equal(a.id & 1023, b.id & 1023, 'the same voice slot');
  assert.equal(a.playing, false);
  a.stop();
  assert.equal(b.playing, true);
});

test('wrapped generation: a new play with the very same handle number is not the old object', () => {
  const r = rig();
  clip(r, 'shot', 0.2);
  const a = r.audio.play('shot');
  step(r, 0.5);
  const v = voices(r)[a.id & 1023]!;
  v.gen = a.id >>> 10; // as after 2^21 plays of this slot
  const b = r.audio.play('shot');
  assert.equal(b.id, a.id, 'the handle number came round');
  assert.equal(a.playing, false);
  assert.equal(a.stop(), false);
  assert.equal(b.playing, true);
});

test('another writer: stopSound and stopAll end the object the game holds', () => {
  const r = rig();
  clip(r, 'hum', 1, { loop: true });
  const a = r.audio.play('hum');
  r.audio.stopSound('hum', 0);
  step(r, 0.05);
  assert.equal(a.playing, false);
  assert.equal(a.duration, 0, 'reads of a stopped sound are neutral');
  assert.equal(a.stop(), false);
  const b = r.audio.play('hum');
  r.audio.stopAll(undefined, 0);
  step(r, 0.05);
  assert.equal(b.playing, false);
});

test('listener after reuse: onEnd gets the object of the play that ended, with its reason', () => {
  const r = rig();
  clip(r, 'shot', 5, { maxInstances: 1, steal: 'oldest' });
  const got: [Sound, string][] = [];
  const a = r.audio.play('shot', { onEnd: (s, why) => got.push([s, why]) });
  const b = r.audio.play('shot', { onEnd: (s, why) => got.push([s, why]) });
  step(r, 0.01);
  assert.equal(got.length, 1);
  assert.ok(got[0]![0] === a, 'onEnd gets the stolen sound');
  assert.equal(got[0]![1], 'stolen');
  b.stop({ fade: 0 });
  step(r, 0.01);
  assert.equal(got.length, 2);
  assert.ok(got[1]![0] === b, 'onEnd gets the stopped sound');
  assert.equal(got[1]![1], 'stopped');
});

test('disposed engine: held objects are over, new plays are refused, nothing throws', () => {
  const r = rig();
  clip(r, 'hum', 1, { loop: true });
  const a = r.audio.play('hum');
  r.audio.dispose();
  assert.equal(a.playing, false);
  a.volume = 0.2; a.position.set(1, 1, 1); a.time = 0.5;
  assert.equal(a.stop(), false);
  const b = r.audio.play('hum');
  assert.equal(b.playing, false);
  assert.equal(b.id, 0);
});

test('refused play: a shared dead object, writes do nothing', () => {
  const r = rig();
  clip(r, 'one', 1, { maxInstances: 1, steal: 'refuse' });
  const a = r.audio.play('one');
  const x = r.audio.play('one');
  const y = r.audio.play('nothing-by-this-name');
  assert.equal(x.playing, false);
  assert.equal(y.playing, false);
  x.volume = 0; x.stop();
  assert.equal(a.playing, true);
});

test('update watch: warns once when update() never runs, stays quiet when it does', () => {
  const warn = mock.method(console, 'warn', () => {});
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const r = rig();
    clip(r, 'shot', 1);
    r.audio.play('shot');
    r.audio.play('shot');
    mock.timers.tick(2100);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0]!.arguments[0]), /no audio\.update\(dt\) 2 s after/);
    const q = rig();
    clip(q, 'shot', 1);
    q.audio.play('shot');
    step(q, 0.016);
    mock.timers.tick(2100);
    assert.equal(warn.mock.callCount(), 1, 'no second warning');
  } finally {
    mock.timers.reset();
    warn.mock.restore();
  }
});

test('createMusic after dispose: a player that plays nothing; nothing throws', () => {
  const r = rig('suspended'); // never unlocked: a play or a line would wait for the gesture
  clip(r, 'A', 2, { bus: 'music' });
  clip(r, 'line', 1, { bus: 'voice' });
  r.audio.dispose();
  const music = createMusic(r.audio);
  music.define('a', { sound: 'A' });
  assert.equal(music.play('a'), false);
  assert.equal(music.playing, '');
  assert.equal(music.sounds.length, 0);
  const dialogue = createDialogue(r.audio);
  dialogue.define('hi', { speaker: 'guide', sound: 'line' });
  assert.equal(dialogue.say('hi'), 0);
  assert.equal(dialogue.isSpeaking(), false);
  assert.equal(dialogue.queued, 0);
  step(r, 0.1);
});

test('dispose ends music and dialogue made before it', () => {
  const r = rig('running');
  clip(r, 'A', 2, { bus: 'music' });
  clip(r, 'one', 1, { bus: 'voice' });
  clip(r, 'two', 1, { bus: 'voice' });
  const music = createMusic(r.audio), dialogue = createDialogue(r.audio, { gap: 0 });
  music.define('a', { sound: 'A' });
  dialogue.define('one', { speaker: 'guide', sound: 'one' });
  dialogue.define('two', { speaker: 'mira', sound: 'two' });
  music.play('a');
  dialogue.say('one');
  dialogue.say('two');
  step(r, 0.1);
  assert.equal(music.playing, 'a');
  assert.equal(dialogue.queued, 1);
  r.audio.dispose();
  assert.equal(music.playing, '');
  assert.equal(music.sounds.length, 0);
  assert.equal(dialogue.isSpeaking(), false);
  assert.ok(dialogue.sound === null, 'no line sound after dispose');
  assert.equal(dialogue.queued, 0);
  assert.equal(music.play('a'), false);
  assert.equal(dialogue.say('one'), 0);
});

test('createMusic twice: both callers get the one player, and update() runs it once', () => {
  const r = rig();
  clip(r, 'A', 2, { bus: 'music' });
  const first = createMusic(r.audio), second = createMusic(r.audio);
  assert.ok(second === first, 'both callers get the one player');
  assert.ok(createDialogue(r.audio) === createDialogue(r.audio), 'both callers get the one dialogue system');
  // A later call's options do not count; in development it says so once a call.
  const warn = console.warn, warned: string[] = [];
  console.warn = (m: string) => { warned.push(m); };
  try {
    assert.ok(createMusic(r.audio, { lead: 1 }) === first);
    assert.ok(createDialogue(r.audio, { gap: 5 }) === createDialogue(r.audio));
  } finally { console.warn = warn; }
  assert.equal(warned.length, 2);
  assert.match(warned[0]!, /createMusic\(audio, options\) again/);
  first.define('a', { sound: 'A' });
  second.play('a');
  assert.equal(first.playing, 'a');
  step(r, 0.1);
  assert.equal(r.audio.stats.activeVoices, 1);
});

test('update() runs music and dialogue: a track and a line asked for before unlock start in the first update after it', async () => {
  const r = rig('suspended');
  clip(r, 'A', 2, { bus: 'music' });
  clip(r, 'line', 1, { bus: 'voice' });
  const music = createMusic(r.audio), dialogue = createDialogue(r.audio, { gap: 0 });
  const said: string[] = [];
  dialogue.onSubtitle = e => said.push(`${e.phase} ${e.line}`);
  music.define('a', { sound: 'A' });
  dialogue.define('hi', { speaker: 'guide', sound: 'line' });
  music.play('a');
  dialogue.say('hi');
  r.doc.gesture();
  r.ctx.grantGesture();
  await flush();
  assert.equal(music.sounds.length, 0, 'nothing starts outside update()');
  step(r, 0.02);
  assert.equal(music.sounds.length, 1);
  assert.equal(music.sounds[0]!.playing, true);
  assert.equal(dialogue.isSpeaking('guide'), true);
  step(r, 0.1);
  assert.deepEqual(said, ['start hi']);
});

test('ducking: music goes down under a line once createDialogue made the dialogue', () => {
  const r = rig('running');
  clip(r, 'A', 4, { bus: 'music' });
  clip(r, 'line', 1, { bus: 'voice' });
  const music = createMusic(r.audio), dialogue = createDialogue(r.audio, { duckMusicDb: -9, duckAmbienceDb: 0 });
  music.define('a', { sound: 'A' });
  dialogue.define('hi', { speaker: 'guide', sound: 'line' });
  music.play('a');
  step(r, 0.1);
  dialogue.say('hi');
  step(r, 0.02);
  const duck = r.audio.mixer.ducks.find(x => x.target.name === 'music')!.node.gain as unknown as MockParam;
  assert.ok(Math.abs(duck.at(r.ctx.currentTime + 0.5) - 10 ** (-9 / 20)) < 1e-9, `music gain under the line ${duck.at(r.ctx.currentTime + 0.5)}`);
});

test('envelope of a sound registered before createDialogue: the mouth still moves', () => {
  const r = rig('running');
  const b = r.ctx.createBuffer(1, 48000, 48000);
  const d = b.getChannelData(0);
  for (let i = 0; i < 48000; i++) d[i] = 0.5 * Math.sin(i * 0.3);
  r.audio.registerBuffer('vo', b as unknown as AudioBuffer, { bus: 'voice', envelope: true });
  const dialogue = createDialogue(r.audio, { duckMusicDb: 0, duckAmbienceDb: 0 });
  dialogue.define('l', { speaker: 'vexira', sound: 'vo' });
  dialogue.say('l');
  step(r, 0.5);
  assert.ok(dialogue.mouth('vexira') > 0.9, `mouth ${dialogue.mouth('vexira')}`);
  assert.ok(dialogue.sound!.envelope > 0.3, `envelope ${dialogue.sound!.envelope}`);
});

test('the options of 0.7.2 throw in development and name the new form', () => {
  const r = rig();
  assert.throws(() => r.audio.play('x', { rate: 1.2 } as never), /'rate' is now 'pitch': audio\.play\(name, \{ pitch/);
  assert.throws(() => r.audio.registerBuffer('y', r.ctx.createBuffer(1, 480, 48000) as unknown as AudioBuffer, { rate: 0.9 } as never), /sound 'y' option 'rate' is now 'pitch'/);
  assert.throws(() => createAudio({ music: { decks: 2 } } as never), /'music' moved: createMusic\(audio/);
  assert.throws(() => createAudio({ dialogue: { gap: 0 } } as never), /'dialogue' moved: createDialogue\(audio/);
});
