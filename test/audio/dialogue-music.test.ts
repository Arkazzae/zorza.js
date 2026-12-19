// Dialogue queue and interruption rules, subtitles, language fallback, mouth
// envelope; music crossfades, intro-then-loop scheduling, stems.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudio, createDialogue, createMusic, type DialogueOptions, type SubtitleEvent } from '../../src/audio/index.ts';
import { MockContext, MockDocument, encodeTestBytes, flush, type MockParam, type MockSource } from './mock-context.ts';

const near = (a: number, b: number, eps = 1e-9, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

function rig(state: 'running' | 'suspended' = 'running', extra: Record<string, unknown> = {}, lines: DialogueOptions = { gap: 0.1, duckMusicDb: -9, duckAmbienceDb: -6 }) {
  const ctx = new MockContext({ state, autoResume: state === 'running' });
  const doc = new MockDocument();
  const files = new Map<string, ArrayBuffer>();
  const audio = createAudio({
    context: ctx as unknown as BaseAudioContext, document: doc, seed: 2, reverb: null, limiter: false, idleSuspend: 0,
    fetch: async (url: string) => ({ ok: files.has(url), status: files.has(url) ? 200 : 404, body: null, headers: { get: () => null }, arrayBuffer: async () => files.get(url)!.slice(0) }),
    ...extra,
  });
  const dialogue = createDialogue(audio, lines), music = createMusic(audio);
  const log: string[] = [];
  dialogue.onSubtitle = (e: SubtitleEvent) => log.push(`${e.phase} ${e.line} ${e.reason || '-'} ${e.language} "${e.text}"`);
  const step = (dt: number): void => { ctx.advance(dt); audio.update(dt); };
  const buf = (name: string, seconds: number, def: Record<string, unknown> = {}): void => {
    const b = ctx.createBuffer(1, Math.round(seconds * 48000), 48000);
    const d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = 0.5 * Math.sin(i * 0.1) * (i / d.length);
    audio.registerBuffer(name, b as unknown as AudioBuffer, def);
  };
  return { ctx, doc, files, audio, dialogue, music, log, step, buf };
}

test('dialogue: one line at a time; same speaker cuts; higher priority pre-empts; lower waits', () => {
  const r = rig();
  for (const n of ['b1', 'b2', 'g1', 'm1', 'n1']) r.buf(n, 1, { bus: 'voice', envelope: true });
  const d = r.dialogue;
  d.define('guide.1', { speaker: 'guide', sound: 'b1', text: { en: 'Ready!' } });
  d.define('guide.2', { speaker: 'guide', sound: 'b2', text: { en: 'Again!' } });
  d.define('grom.1', { speaker: 'grommash', sound: 'g1', text: { en: 'Hrm.' } });
  d.define('mira.1', { speaker: 'mira', sound: 'm1', text: { en: 'Fold.' }, priority: 20 });
  d.define('narr.1', { speaker: 'barnaby', sound: 'n1', text: { en: 'Time is up!' }, priority: 90 });
  assert.ok(d.say('guide.1'));
  r.step(0.02);
  assert.ok(d.isSpeaking('guide'));
  d.say('guide.2');                  // same speaker: cuts
  r.step(0.02);
  assert.equal(r.log[0], 'start guide.1 - en "Ready!"');
  assert.equal(r.log[1], 'end guide.1 interrupted en "Ready!"');
  assert.equal(r.log[2], 'start guide.2 - en "Again!"');
  d.say('mira.1');                    // lower priority: waits
  d.say('grom.1');                    // equal priority, other speaker: waits
  assert.equal(d.queued, 2);
  d.say('narr.1');                    // higher: pre-empts
  r.step(0.02);
  assert.deepEqual(r.log.slice(3), ['end guide.2 preempted en "Again!"', 'start narr.1 - en "Time is up!"']);
  // When the narrator ends: gap, then the higher-priority queued line (grommash 50 before mira 20).
  r.step(1.0);
  assert.ok(r.log.includes('end narr.1 ended en "Time is up!"'));
  r.step(0.05);
  assert.ok(!d.isSpeaking('grommash'), 'inside the gap');
  r.step(0.1);
  assert.ok(d.isSpeaking('grommash'));
  for (let i = 0; i < 80; i++) r.step(0.02);
  assert.ok(r.log.includes('start mira.1 - en "Fold."'));
});

test('dialogue: queued lines expire, the same speaker replaces its own queued line, a full queue drops the lowest', () => {
  const r = rig('running', {}, { gap: 0, maxQueue: 2, duckMusicDb: 0, duckAmbienceDb: 0 });
  for (const n of ['long', 'x', 'y', 'z']) r.buf(n, n === 'long' ? 5 : 0.5, { bus: 'voice' });
  const d = r.dialogue;
  d.define('long', { speaker: 'barnaby', sound: 'long' });
  d.define('x', { speaker: 'mira', sound: 'x', priority: 30 });
  d.define('y', { speaker: 'mira', sound: 'y', priority: 30 });
  d.define('z', { speaker: 'vexira', sound: 'z', priority: 10 });
  d.say('long');
  d.say('x', { maxWait: 1 });
  d.say('y', { maxWait: 1 });         // replaces x (same speaker, not outranked)
  r.step(0.01);                       // subtitle events are delivered from update()
  assert.ok(r.log.includes('drop x interrupted en ""'), r.log.join('\n'));
  assert.equal(d.queued, 1);
  d.say('z');
  assert.equal(d.queued, 2);
  assert.equal(d.say('z', { priority: 5 }), 0, 'queue full and not better than anything queued');
  for (let i = 0; i < 60; i++) r.step(0.1);  // 'long' ends at 5 s; y waited > 1 s
  assert.ok(r.log.some(l => l.startsWith('drop y expired')));
  assert.ok(r.log.includes('start z - en ""'));
});

test('dialogue: language per line with fallback, subtitle text language, ducking of music and ambience', async () => {
  const r = rig('running', { language: 'de', fallbackLanguages: ['pl', 'en'] });
  r.files.set('t.mp3', encodeTestBytes('mp3', 1)); r.files.set('t-pl.mp3', encodeTestBytes('mp3', 1.1));
  const d = r.dialogue;
  d.define('r1a', { speaker: 'guide', src: { en: 't.mp3', pl: 't-pl.mp3' }, text: { en: 'Your move.', pl: 'Twój ruch.' } });
  await r.audio.load(d.soundsOf(['r1a']), undefined, ['en']); // both languages: a per-line override is possible
  d.say('r1a');
  r.step(0.02);
  assert.equal(r.log[0], 'start r1a - pl "Twój ruch."');
  const m = r.audio.mixer;
  const duckMusic = m.ducks.find(x => x.target.name === 'music')!.node.gain as unknown as MockParam;
  const duckAmb = m.ducks.find(x => x.target.name === 'ambience')!.node.gain as unknown as MockParam;
  near(duckMusic.at(0.5), Math.pow(10, -9 / 20), 1e-9);
  near(duckAmb.at(0.5), Math.pow(10, -6 / 20), 1e-9);
  d.say('r1a', { language: 'en' });   // same speaker: cut and replay in English
  r.step(0.02);
  assert.ok(r.log.includes('start r1a - en "Your move."'));
});

test('dialogue: mouth() samples the line envelope at the heard time and is 0 for others', () => {
  const r = rig();
  // 1 s line, loud second half.
  const ctx = r.ctx;
  const b = ctx.createBuffer(1, 48000, 48000);
  const data = b.getChannelData(0);
  for (let i = 0; i < 48000; i++) data[i] = (i < 24000 ? 0.05 : 0.5) * Math.sin(i * 0.3);
  r.audio.registerBuffer('vo', b as unknown as AudioBuffer, { bus: 'voice', envelope: true });
  r.dialogue.define('l', { speaker: 'vexira', sound: 'vo' });
  r.dialogue.say('l');
  r.step(0.25 + ctx.baseLatency);
  const quiet = r.dialogue.mouth('vexira');
  r.step(0.5);
  const loud = r.dialogue.mouth('vexira');
  assert.ok(loud > 0.95, `loud ${loud}`);
  assert.ok(quiet > 0 && quiet < 0.12, `quiet ${quiet}`);
  assert.equal(r.dialogue.mouth('guide'), 0);
  const h = r.dialogue.sound!;
  near(h.envelope / 0.5, Math.SQRT1_2, 0.02);
});

test('dialogue: a refused line never keeps the floor', () => {
  const r = rig('running', { maxVoices: 1 }, { gap: 0, duckMusicDb: 0, duckAmbienceDb: 0 });
  r.buf('big', 5, { priority: 255 });
  r.buf('v', 0.5, { bus: 'voice', priority: 10 });
  r.buf('w', 0.5, { bus: 'voice', priority: 10 });
  r.audio.play('big');                                    // holds the only channel at top priority
  r.dialogue.define('a', { speaker: 'guide', sound: 'v' });
  r.dialogue.define('b', { speaker: 'mira', sound: 'w' });
  assert.equal(r.dialogue.say('a'), 0, 'no channel: refused');
  r.step(0.02);
  assert.equal(r.dialogue.isSpeaking(), false);
  r.audio.stopAll();
  r.step(0.02);
  assert.ok(r.dialogue.say('b') > 0);
  r.step(0.02);
  assert.ok(r.dialogue.isSpeaking('mira'));
});

test('dialogue: a shipped envelope (from tools/audio/envelope.ts) drives mouth() per language', async () => {
  const r = rig();
  r.files.set('a.mp3', encodeTestBytes('mp3', 1)); r.files.set('a-pl.mp3', encodeTestBytes('mp3', 1));
  // 10 values per second: closed, open, closed… (u8 relative to the peak).
  r.dialogue.define('line', { speaker: 'guide', src: { en: 'a.mp3', pl: 'a-pl.mp3' }, envelope: { en: { rate: 10, values: 'u8:00ff00ff00ff00ff00ff' }, pl: { rate: 10, values: 'u8:ffffffffffffffffffff' } } });
  await r.audio.load(r.dialogue.soundsOf(['line']));
  r.dialogue.say('line');
  const lat = r.ctx.baseLatency;
  r.step(0.15 + lat);   // heard time 0.15 s: centre of window 1 (open)
  const open = r.dialogue.mouth('guide');
  r.step(0.1);          // 0.25 s: centre of window 2 (closed)
  const closed = r.dialogue.mouth('guide');
  assert.ok(open > 0.95, `open ${open}`);
  assert.ok(closed < 0.05, `closed ${closed}`);
});

test('dialogue: lines queue until unlock, then play', async () => {
  const r = rig('suspended');
  r.buf('v', 0.5, { bus: 'voice' });
  r.dialogue.define('hi', { speaker: 'guide', sound: 'v', text: { en: 'Hi' } });
  r.dialogue.say('hi');
  r.step(0.02);
  assert.equal(r.log.length, 0, 'no subtitle before the voice can be heard');
  r.doc.gesture();
  r.ctx.grantGesture();
  await flush();
  r.step(0.02);
  assert.equal(r.log[0], 'start hi - en "Hi"');
});

test('music: crossfade between decks from a shared start time, old deck stops when silent', () => {
  const r = rig();
  r.buf('A', 2, { bus: 'music' }); r.buf('B', 2, { bus: 'music' });
  const mu = r.music;
  mu.define('a', { sound: 'A' });
  mu.define('b', { sound: 'B', volume: 0.8 });
  mu.play('a', { fadeIn: 0.5 });
  assert.equal(mu.playing, 'a');
  r.step(1);
  mu.play('b', { crossfade: 2 });
  assert.equal(mu.sounds.length, 1);
  const hb = mu.sounds[0]!;
  const decks = (mu as unknown as { decks: { gain: { gain: MockParam } }[] }).decks;
  const ga = decks[0].gain.gain, gb = decks[1].gain.gain;
  const when = 1.05;
  near(ga.at(when), 1); near(gb.at(when), 0);
  near(ga.at(when + 1), Math.SQRT1_2, 0.005); near(gb.at(when + 1), 0.8 * Math.SQRT1_2, 0.005);
  near(ga.at(when + 2), 0); near(gb.at(when + 2), 0.8);
  const src = r.ctx.sources[r.ctx.sources.length - 1];
  near(src.started!.when, when);
  assert.equal(src.loop, true);
  r.step(2.2); r.step(0.02); r.step(0.02);
  assert.equal(r.audio.stats.activeVoices, 1, 'track a stopped after its fade');
  assert.equal(hb.state, 'playing');
  mu.stop(1);
  r.step(1.1); r.step(0.02); r.step(0.02);
  assert.equal(r.audio.stats.activeVoices, 0);
  assert.equal(mu.playing, '');
});

test('music: intro then loop is scheduled on the intro\'s last sample; stems share one start', () => {
  const r = rig();
  r.buf('intro', 1.5, { bus: 'music' }); r.buf('loop', 4, { bus: 'music' });
  r.buf('s1', 4, { bus: 'music' }); r.buf('s2', 4, { bus: 'music' }); r.buf('s3', 4, { bus: 'music' });
  const mu = r.music;
  mu.define('song', { intro: 'intro', loop: 'loop' });
  mu.define('layers', { stems: ['s1', 's2', 's3'], stemVolumes: [1, 0, 0.5] });
  r.step(0.3);
  mu.play('song', { fadeIn: 0 });
  const [intro, loop] = r.ctx.sources.slice(-2) as MockSource[];
  near(intro.started!.when, 0.35);
  assert.equal(intro.loop, false);
  near(loop.started!.when, 0.35 + 1.5, 1e-12);
  assert.equal(loop.loop, true);
  mu.play('layers', { crossfade: 0.5 });
  const stems = r.ctx.sources.slice(-3) as MockSource[];
  for (const s of stems) near(s.started!.when, stems[0].started!.when, 0);
  const out = mu.sounds;
  near(out[1].volume, 0);
  assert.ok(mu.setStemVolume(1, 0.7, 2));
  const amp = out[1].voice!.channel!.amp.gain as unknown as MockParam;
  // The stem has not started yet (music lead): its fade starts with it.
  near(amp.at(r.ctx.currentTime + 0.05 + 2), 0.7, 1e-9);
  assert.throws(() => mu.define('bad', { intro: 'intro' }), /no loop/);
});

test('music: play before unlock waits for the gesture', async () => {
  const r = rig('suspended');
  r.buf('A', 2, { bus: 'music' });
  r.music.define('a', { sound: 'A' });
  r.music.play('a');
  assert.equal(r.music.playing, 'a');
  const music = () => r.ctx.sources.filter(s => s.buffer && s.buffer.length > 1); // not the 1-frame unlock kick
  assert.equal(music().length, 0);
  r.doc.gesture();
  r.step(0.02);
  assert.equal(music().length, 0, 'gesture seen, context not running yet');
  r.ctx.grantGesture();
  await flush();
  r.step(0.02);
  assert.equal(music().length, 1);
});

test('music rejects ambiguous sound and intro parts, or a loop without an intro', () => {
  const r = rig();
  for (const id of ['a', 'b', 'c']) r.buf(id, 3, { bus: 'music' });
  assert.throws(() => r.music.define('ambiguous', { sound: 'a', intro: 'a', loop: 'b', stems: ['c'] }), /sound.*intro/);
  assert.throws(() => r.music.define('orphan', { loop: 'b' }), /intro/);
  assert.throws(() => r.music.define('mixed', { sound: 'a', loop: 'b' }), /intro/);
  r.music.define('one', { sound: 'a', stems: ['c'] });
  r.music.define('two', { intro: 'a', loop: 'b', stems: ['c'] });
  for (const name of ['one', 'two']) {
    assert.ok(r.music.play(name));
    assert.ok(r.music.setStemVolume(0, 0.5));
    assert.equal(r.music.setStemVolume(1, 0.5), false);
  }
});

test('the active deck keeps its actual stem layout when the track is redefined', () => {
  const r = rig();
  r.buf('a', 2); r.buf('b', 3);
  const mu = r.music;
  mu.define('a', { stems: ['a'] });
  assert.ok(mu.play('a'));
  mu.define('a', { intro: 'a', loop: 'b', stems: ['a', 'b'] });
  assert.equal(mu.setStemVolume(0, 0.5), true);
  assert.equal(mu.setStemVolume(1, 0.5), false);
  assert.equal(mu.setStemVolume(0.5, 0.5), false);
});
