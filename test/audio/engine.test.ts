// Engine logic against the mocked AudioContext: lifecycle, loading, voices,
// stealing, virtualisation, fades, ducking, buses, spatial routing, streams.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudio, type AudioOptions, type Sound } from '../../src/audio/index.ts';
import { EV_ENDED, EV_EXPIRED, EV_REAL, EV_REFUSED, EV_STOLEN, EV_UNLOCKED, EV_VIRTUAL, EV_ERROR } from '../../src/audio/raw.ts';
import { dbToGain } from '../../src/audio/automation.ts';
import { MockContext, MockDocument, MockMediaElement, encodeTestBytes, flush, type MockContextOptions, type MockParam, type MockSource } from './mock-context.ts';

const near = (a: number, b: number, eps = 1e-9, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

interface Rig {
  ctx: MockContext; doc: MockDocument; audio: ReturnType<typeof createAudio>;
  files: Map<string, ArrayBuffer>; fetches: string[]; created: () => number; elements: MockMediaElement[];
}

function rig(o: { ctx?: MockContextOptions; audio?: Partial<AudioOptions>; eager?: boolean } = {}): Rig {
  const ctx = new MockContext({ state: 'running', ...o.ctx });
  const doc = new MockDocument();
  const files = new Map<string, ArrayBuffer>();
  const fetches: string[] = [];
  const elements: MockMediaElement[] = [];
  let created = 0;
  const fetch = async (url: string) => {
    fetches.push(url);
    const b = files.get(url);
    return {
      ok: !!b, status: b ? 200 : 404, body: null,
      headers: { get: (n: string) => (n === 'content-length' && b ? String(b.byteLength) : null) },
      arrayBuffer: async () => (b ? b.slice(0) : new ArrayBuffer(0)),
    };
  };
  const audio = createAudio({
    createContext: () => { created++; return ctx as unknown as BaseAudioContext; },
    ...(o.eager ? { context: ctx as unknown as BaseAudioContext } : {}),
    document: doc, fetch, seed: 1, reverb: null, limiter: false, idleSuspend: 0,
    createMediaElement: () => { const e = new MockMediaElement(); elements.push(e); return e as never; },
    ...o.audio,
  });
  return { ctx, doc, audio, files, fetches, created: () => created, elements };
}

/** Registers an in-memory clip of `seconds` (mono) as a sound. */
function clip(r: Rig, name: string, seconds: number, def: Record<string, unknown> = {}): number {
  const b = r.ctx.createBuffer(1, Math.round(seconds * r.ctx.sampleRate), r.ctx.sampleRate);
  return r.audio.registerBuffer(name, b as unknown as AudioBuffer, def);
}

const lastSource = (r: Rig): MockSource => r.ctx.sources[r.ctx.sources.length - 1];
function step(r: Rig, dt: number): void { r.ctx.advance(dt); r.audio.update(dt); }
function events(r: Rig): { kind: number; handle: number }[] {
  const e = r.audio.events, out = [];
  for (let i = 0; i < e.length; i++) out.push({ kind: e.kind[i], handle: e.handle[i] });
  return out;
}

// ---------------------------------------------------------------- lifecycle

test('lifecycle: context created lazily, unlock on gesture, queue/drop policy per sound', async () => {
  const r = rig({ ctx: { state: 'suspended', autoResume: false } });
  r.audio.define('loop', { src: 'a.mp3', loop: true });
  r.audio.define('shot', { src: 'b.mp3' });
  assert.equal(r.created(), 0, 'define does not create a context');
  r.files.set('a.mp3', encodeTestBytes('mp3', 2)); r.files.set('b.mp3', encodeTestBytes('mp3', 0.5));
  await r.audio.load(['loop', 'shot']);
  assert.equal(r.created(), 1);
  assert.equal(r.audio.unlocked, false);
  const shot = r.audio.play('shot');
  const loop = r.audio.play('loop');
  assert.equal(shot.playing, false, 'one-shots are dropped while locked');
  assert.ok(loop.playing);
  assert.equal(loop.state, 'pending');
  assert.equal(r.audio.stats.refusedPlays, 1);
  // Gesture: resume() is called inside the event, before it settles.
  r.doc.gesture('keydown');
  assert.equal(r.ctx.resumeCalls, 1);
  assert.equal(loop.state, 'pending', 'still waiting for the running state');
  r.ctx.grantGesture();
  await flush();
  assert.equal(r.audio.unlocked, true);
  assert.equal(loop.state, 'playing');
  assert.equal(lastSource(r).loop, true);
  assert.ok(events(r).some(e => e.kind === EV_UNLOCKED));
  r.doc.gesture('pointerdown');
  assert.equal(r.ctx.resumeCalls, 1, 'listeners removed after unlock');
});

test('lifecycle: a queued one-shot expires on the engine clock', async () => {
  const r = rig({ ctx: { state: 'suspended', autoResume: false } });
  clip(r, 'shot', 0.5, { whenLocked: 'queue', queueTimeout: 0.5 });
  const h = r.audio.play('shot');
  assert.equal(h.state, 'pending');
  r.audio.update(0.3);
  assert.equal(h.state, 'pending');
  r.audio.update(0.3); // context time is frozen; the engine clock is not
  assert.equal(h.state, 'ended');
  assert.ok(events(r).some(e => e.kind === EV_EXPIRED && e.handle === h.id));
  assert.equal(r.audio.stats.expiredPlays, 1);
});

test('lifecycle: hidden page suspends, gestures do not wake it, visible resumes', async () => {
  const r = rig();
  r.audio.context;
  r.doc.setHidden(true);
  assert.equal(r.ctx.suspendCalls, 1);
  await flush();
  assert.equal(r.ctx.state, 'suspended');
  r.doc.gesture();
  assert.equal(r.ctx.resumeCalls, 0);
  r.doc.setHidden(false);
  assert.equal(r.ctx.resumeCalls, 1);
  await flush();
  assert.equal(r.ctx.state, 'running');
});

test('lifecycle: an interruption the engine did not request re-arms the gesture listeners', async () => {
  const r = rig();
  r.audio.context;
  r.ctx.interrupt();
  r.doc.gesture('touchend');
  assert.equal(r.ctx.resumeCalls, 1);
  await flush();
  assert.equal(r.ctx.state, 'running');
});

test('lifecycle: idle auto-suspend after the configured silence; play resumes', async () => {
  const r = rig({ audio: { idleSuspend: 2 } });
  clip(r, 'shot', 0.2);
  r.audio.context; // no context, nothing to suspend: create it
  r.audio.update(1);
  assert.equal(r.ctx.suspendCalls, 0);
  r.audio.update(1.1);
  assert.equal(r.ctx.suspendCalls, 1);
  await flush();
  r.audio.update(0.016);
  assert.equal(r.audio.stats.suspendedBy, 'idle');
  const h = r.audio.play('shot');
  assert.ok(h.playing);
  assert.equal(r.ctx.resumeCalls, 1);
  await flush();
  assert.equal(r.ctx.state, 'running');
  // Sound keeps the timer at zero.
  r.audio.update(5);
  assert.equal(r.ctx.suspendCalls, 1);
});

test('lifecycle: resuming a paused loop wakes an idle context, including an in-flight suspend', async () => {
  for (const wait of [true, false]) {
    const r = rig({ audio: { idleSuspend: 1 } });
    clip(r, 'loop', 2, { loop: true });
    const sound = r.audio.play('loop');
    assert.ok(sound.pause());
    step(r, 1);
    if (wait) { await flush(); assert.equal(r.ctx.state, 'suspended'); }
    assert.ok(sound.resume());
    await flush();
    assert.equal(r.ctx.state, 'running');
    assert.equal(sound.state, 'playing');
    assert.ok(sound.pause());
    step(r, 0.1);
    assert.equal(r.ctx.suspendCalls, 1, 'resume resets the idle timer');
  }
});

test('lifecycle: rejected wake waits for a gesture and keeps the stream paused', async () => {
  const r = rig({ audio: { idleSuspend: 1 } });
  r.audio.define('theme', { src: 'theme.mp3', stream: true });
  const sound = r.audio.play('theme'), el = r.elements.at(-1)!;
  assert.ok(sound.pause());
  step(r, 1);
  await flush();
  const resume = r.ctx.resume.bind(r.ctx);
  r.ctx.resume = async () => { throw new Error('gesture required'); };
  assert.ok(sound.resume());
  await flush();
  assert.equal(r.ctx.state, 'suspended');
  assert.ok(el.paused);
  r.ctx.resume = resume;
  r.doc.gesture();
  await flush();
  assert.equal(r.ctx.state, 'running');
  assert.equal(el.paused, false);
  assert.equal(el.playCalls, 2);
});

test('lifecycle: the page and the game hold separate pauses on context and streams', async () => {
  for (const gameFirst of [true, false]) {
    const r = rig();
    r.audio.define('theme', { src: 'theme.mp3', stream: true });
    const first = r.audio.play('theme'), el = r.elements.at(-1)!;
    if (gameFirst) r.audio.suspendContext(); else r.doc.setHidden(true);
    await flush();
    if (gameFirst) r.doc.setHidden(true); else r.audio.suspendContext();
    const second = r.audio.play('theme'), other = r.elements.at(-1)!;
    assert.ok(first.pause());
    assert.ok(second.pause());
    assert.ok(second.resume());
    if (gameFirst) r.doc.setHidden(false); else r.audio.resumeContext();
    r.audio.unlock();
    await flush();
    r.audio.update(0);
    assert.equal(r.audio.stats.suspendedBy, gameFirst ? 'user' : 'hidden');
    assert.equal(r.ctx.state, 'suspended');
    assert.ok(el.paused && other.paused);
    assert.equal(r.ctx.resumeCalls, 0);
    if (gameFirst) r.audio.resumeContext(); else r.doc.setHidden(false);
    await flush();
    assert.equal(r.ctx.state, 'running');
    assert.equal(el.paused, true, 'the first stream has its own pause');
    assert.equal(other.paused, false);
    assert.equal(other.playCalls, 1);
  }
});

test('lifecycle: a lazy context honours pre-existing pauses and a new pause during resume', async () => {
  const r = rig();
  r.audio.suspendContext();
  r.doc.setHidden(true);
  assert.equal(r.created(), 0);
  r.audio.context;
  r.audio.resumeContext();
  await flush();
  assert.equal(r.ctx.state, 'suspended');
  r.doc.setHidden(false);
  r.audio.suspendContext();
  await flush();
  assert.equal(r.ctx.state, 'suspended');
  r.audio.resumeContext();
  await flush();
  assert.equal(r.ctx.state, 'running');
});

test('lifecycle: master, mute and the host multiplier are separate gains', () => {
  const r = rig({ eager: true });
  r.audio.setHostVolume(0.5, 0);
  r.audio.setMasterVolume(0.8, 0);
  const m = r.audio.mixer;
  near((m.host.gain as unknown as MockParam).at(0), 0.5);
  near((m.master.fader.gain as unknown as MockParam).at(0), 0.8);
  r.audio.setMuted(true, 0);
  near((m.master.fader.gain as unknown as MockParam).at(0), 0);
  near((m.host.gain as unknown as MockParam).at(0), 0.5, 1e-12, 'host untouched by mute');
  r.audio.setHostVolume(3);
  near((m.host.gain as unknown as MockParam).at(1), 1, 1e-12, 'clamped to 1');
});

// ---------------------------------------------------------------- loading

test('loading: one fetch per URL across sounds, progress, unload by reference count', async () => {
  const r = rig();
  r.files.set('open_01.mp3', encodeTestBytes('mp3', 0.4));
  r.audio.define('open', { variants: ['open_01.mp3'] });
  r.audio.define('open-alias', { src: 'open_01.mp3' });
  const seen: number[] = [];
  const p = await r.audio.load(['open', 'open-alias'], q => seen.push(q.done));
  assert.equal(r.fetches.filter(u => u === 'open_01.mp3').length, 1);
  assert.equal(p.total, 1); assert.equal(p.done, 1); assert.equal(p.failed, 0);
  assert.ok(p.bytesLoaded > 0 && p.bytesTotal === p.bytesLoaded);
  assert.equal(seen[seen.length - 1], 1);
  await r.audio.load('open'); // already loaded: no fetch
  assert.equal(r.fetches.length, 1);
  assert.equal(r.audio.isLoaded('open'), true);
  r.audio.unload('open'); r.audio.unload('open');
  assert.equal(r.audio.cache.entries.size, 1, 'alias still holds it');
  r.audio.unload('open-alias');
  assert.equal(r.audio.cache.entries.size, 0);
});

test('loading: an unknown sound anywhere in the list leaves all load references unchanged', async () => {
  const r = rig();
  for (const name of ['a', 'b']) {
    r.files.set(name, encodeTestBytes('mp3', 1));
    r.audio.define(name, { src: name });
  }
  for (const names of [['?', 'a', 'b'], ['a', '?', 'b'], ['a', 'b', '?']]) {
    assert.throws(() => r.audio.load(names), /unknown sound/);
  }
  assert.equal(r.created(), 0);
  await r.audio.load(['a', 'b']);
  r.audio.unload(['a', 'b']);
  assert.equal(r.audio.isLoaded('a'), false);
  assert.equal(r.audio.isLoaded('b'), false);
  assert.equal(r.audio.cache.entries.size, 0);
});

test('loading: different fallback lists can share one failed download without sharing the wrong clip', async () => {
  const r = rig();
  r.files.set('a.mp3', encodeTestBytes('mp3', 1));
  r.files.set('b.mp3', encodeTestBytes('mp3', 2));
  r.audio.define('a', { src: ['missing.mp3', 'a.mp3', 'b.mp3'] });
  r.audio.define('alias', { src: ['missing.mp3', 'a.mp3', 'b.mp3'] });
  r.audio.define('b', { src: ['missing.mp3', 'b.mp3', 'a.mp3'] });
  r.audio.define('direct', { src: 'b.mp3' });
  const p = await r.audio.loadAll();
  assert.deepEqual([p.total, p.done, p.failed], [3, 3, 0]);
  assert.deepEqual(r.fetches.sort(), ['a.mp3', 'b.mp3', 'missing.mp3']);
  assert.deepEqual(['a', 'alias', 'b', 'direct'].map(name => r.audio.play(name).duration), [1, 1, 2, 2]);
  assert.equal(r.audio.cache.readyCount(), 2);
  r.audio.unload(['a', 'direct']);
  assert.equal(r.audio.cache.readyCount(), 2);
  r.audio.unload(['alias', 'b']);
  assert.equal(r.audio.cache.entries.size, 0);
});

test('loading: dispose during probes cancels loads and language changes even if the decoder never replies', async () => {
  const r = rig();
  r.ctx.decodeAudioData = () => new Promise(() => {});
  r.audio.define('line', { languages: { en: 'line.mp3', pl: 'pl.mp3' } });
  const pending = [r.audio.load('line'), r.audio.setLanguage('pl')];
  r.audio.dispose();
  for (const p of await Promise.all(pending)) assert.equal(p.total, 0);
  assert.deepEqual(r.fetches, []);
  assert.equal(r.audio.record('line')!.loadRefs, 0);
  assert.deepEqual(r.audio.record('line')!.held, [false, false]);
  assert.equal(r.audio.isLoaded('line'), false);
});

test('loading: dispose cancels a download and the queue, without waiting for a fetch that ignores its signal', async () => {
  const started: string[] = [], signals: AbortSignal[] = [];
  let reports = 0;
  const r = rig({ eager: true, audio: {
    loadConcurrency: 1,
    fetch: (url, { signal }) => {
      started.push(url);
      signals.push(signal);
      return new Promise(() => {});
    },
  } });
  r.audio.define('a', { src: ['a.mp3', 'fallback.mp3'] });
  r.audio.define('b', { src: 'b.mp3' });
  const loading = r.audio.loadAll(() => { reports++; });
  await flush();
  assert.deepEqual(started, ['a.mp3']);
  r.audio.dispose();
  const p = await loading;
  assert.deepEqual([p.done, p.failed, p.total], [2, 2, 2]);
  assert.equal(signals[0].aborted, true);
  assert.equal(reports, 0);
  assert.equal(r.ctx.state, 'running', 'the application owns this context');
  assert.equal(r.audio.cache.entries.size, 0);
  assert.equal(r.audio.isLoaded('a'), false);
  assert.deepEqual(started, ['a.mp3']);
});

test('loading: a decode that completes after disposal cannot restore the buffer or issue progress', async () => {
  const r = rig({ eager: true });
  await r.audio.support.probeDecoding(r.audio.context);
  let decode!: (b: AudioBuffer) => void, reports = 0;
  r.ctx.decodeAudioData = () => new Promise(resolve => { decode = resolve; });
  r.audio.define('a', { src: { bytes: encodeTestBytes('mp3', 1), key: 'clip' } });
  const loading = r.audio.load('a', () => { reports++; });
  await flush();
  const entry = r.audio.record('a')!.entries[0][0]!;
  r.audio.dispose();
  assert.equal((await loading).failed, 1);
  decode(r.ctx.createBuffer(1, 10, r.ctx.sampleRate));
  await flush();
  assert.equal(reports, 0);
  assert.equal(entry.buffer, null);
  assert.equal(entry.refs, 0);
  assert.equal(r.audio.record('a')!.entries[0][0], null);
  assert.equal(r.audio.cache.readyCount(), 0);
});

test('loading: only the last release aborts a shared file and frees its slot for queued work', async () => {
  const signals: AbortSignal[] = [];
  const r = rig({ audio: {
    loadConcurrency: 1,
    fetch: (_url, { signal }) => { signals.push(signal); return new Promise(() => {}); },
  } });
  r.audio.define('a', { src: ['same.mp3', 'fallback.mp3'] });
  r.audio.define('b', { src: 'same.mp3' });
  r.audio.define('c', { src: { bytes: encodeTestBytes('mp3', 1) } });
  const loading = r.audio.loadAll();
  await flush();
  r.audio.unload('a');
  assert.equal(signals[0].aborted, false);
  r.audio.unload('b');
  assert.equal(signals[0].aborted, true);
  assert.equal((await loading).failed, 2);
  assert.equal(signals.length, 1);
  assert.ok(r.audio.isLoaded('c'));
  r.audio.dispose();
});

test('loading: format choice by decode probes, fallback on fetch and decode failure, bytes', async () => {
  const r = rig({ ctx: { realFormats: ['mp3', 'wav', 'opus', 'webm'], undecodable: ['webm'] } });
  await r.audio.support.probeDecoding(r.audio.context);
  r.files.set('m.mp3', encodeTestBytes('mp3', 1)); r.files.set('m.ogg', encodeTestBytes('ogg', 1));
  r.audio.define('m', { src: ['m.ogg', 'm.mp3'] });
  await r.audio.load('m');
  assert.deepEqual(r.fetches, ['m.mp3'], 'Vorbis is not decodable here: never fetched');
  r.audio.define('n', { src: ['n.opus', 'n.mp3'] });
  r.files.set('n.mp3', encodeTestBytes('mp3', 1));
  await r.audio.load('n');
  assert.deepEqual(r.fetches.slice(1), ['n.opus', 'n.mp3'], '404 on the first alternative falls through');
  assert.equal(r.audio.stats.loadErrors, 1);
  r.audio.define('w', { src: [{ bytes: encodeTestBytes('webm', 1), key: 'pack:w', format: 'webm' }, { bytes: encodeTestBytes('mp3', 1), key: 'pack:w2' }] });
  await r.audio.load('w');
  assert.equal(r.audio.isLoaded('w'), true);
  assert.equal(r.audio.stats.decodeErrors, 1, 'webm bytes failed to decode, mp3 bytes worked');
  r.audio.define('bad', { src: 'missing.mp3' });
  const p = await r.audio.load('bad');
  assert.equal(p.failed, 1);
  assert.equal(r.audio.play('bad').playing, false);
});

test('loading: the first load waits for the decode probes (no canPlayType guess)', async () => {
  const r = rig({ ctx: { realFormats: ['mp3', 'wav', 'ogg'] } });
  r.files.set('m.ogg', encodeTestBytes('ogg', 1)); r.files.set('m.mp3', encodeTestBytes('mp3', 1));
  r.audio.define('m', { src: ['m.ogg', 'm.mp3'], loop: true }); // loops default to the 'queue' policy
  const h0 = r.audio.play('m');                 // before load(): nothing requested yet
  assert.equal(h0.playing, false);
  const p = r.audio.load('m');                  // not pre-awaiting the probes
  const h = r.audio.play('m');                  // queued while the load is in flight
  assert.equal(h.state, 'pending');
  h.time = 0.25;
  near(h.time, 0.25);
  await p;
  assert.deepEqual(r.fetches, ['m.ogg'], 'Vorbis decodes here, so the first alternative is used');
  r.audio.update(0.016);
  assert.equal(h.state, 'playing');
  near(lastSource(r).started!.offset, 0.25);
  near(h.time, 0.25);
});

test('loading: defineLibrary takes the language of unsuffixed files explicitly', () => {
  const r = rig();
  const ids = r.audio.defineLibrary([{ id: 'vo/guide/talk_r1a', languages: { '': [['talk_r1a.mp3']], pl: [['talk_r1a-pl.mp3']] } }], [{ match: 'vo/', def: { bus: 'voice' } }], { defaultLanguage: 'en', prefix: 'lib:' });
  assert.deepEqual(ids, ['lib:vo/guide/talk_r1a']);
  assert.deepEqual(r.audio.record('lib:vo/guide/talk_r1a')!.langs, ['en', 'pl']);
  assert.equal(r.audio.record('lib:vo/guide/talk_r1a')!.busName, 'voice');
});

test('loading: language selection with fallback, and switching language', async () => {
  const r = rig({ audio: { language: 'de', fallbackLanguages: ['pl', 'en'] } });
  r.files.set('l.mp3', encodeTestBytes('mp3', 1)); r.files.set('l-pl.mp3', encodeTestBytes('mp3', 1.2));
  r.audio.define('line', { languages: { en: 'l.mp3', pl: 'l-pl.mp3' } });
  await r.audio.load('line');
  assert.deepEqual(r.fetches, ['l-pl.mp3']);
  const h = r.audio.play('line');
  assert.equal(h.voice!.language, 'pl');
  await r.audio.setLanguage('en');
  assert.deepEqual(r.fetches, ['l-pl.mp3', 'l.mp3']);
  assert.equal(r.audio.cache.entries.has('l-pl.mp3'), false, 'old language released');
  const h2 = r.audio.play('line');
  assert.equal(h2.voice!.language, 'en');
  near(h2.duration, 1);
});

// ---------------------------------------------------------------- voices

test('voices: raw event overflow drops no onEnd and a refused play still has none', () => {
  const r = rig({ eager: true });
  clip(r, 'shot', 1, { maxInstances: 1, steal: 'refuse' });
  const ended: [Sound, string][] = [];
  const onEnd = (sound: Sound, reason: string): void => { ended.push([sound, reason]); };
  const first = r.audio.play('shot', { onEnd });
  for (let i = 0; i < r.audio.events.capacity; i++) assert.equal(r.audio.play('shot', { onEnd }).playing, false);
  step(r, 1.1);
  assert.equal(first.state, 'ended');
  assert.equal(r.audio.events.dropped, 1);
  assert.equal(r.audio.play('missing', { onEnd }).playing, false);
  step(r, 0.1);
  assert.equal(r.audio.events.length, 0);
  assert.equal(r.audio.events.dropped, 1, 'refusal between updates');
  step(r, 0.1);
  assert.equal(r.audio.events.dropped, 0);
  assert.equal(r.audio.stats.eventsDropped, 2);
  assert.equal(ended.length, 1);
  assert.ok(ended[0][0] === first);
  assert.equal(ended[0][1], 'ended');
});

test('voices: onEnd survives more steals than event slots and can play again during delivery', () => {
  const r = rig({ eager: true, audio: { maxVirtualVoices: 1 } });
  clip(r, 'shot', 1, { maxInstances: 1 });
  const played: Sound[] = [], got: number[] = [];
  const onEnd = (sound: Sound, reason: string): void => {
    assert.equal(reason, 'stolen');
    assert.ok(sound === played[got.length]);
    got.push(sound.id);
    if (got.length === 1) r.audio.play('shot');
  };
  const count = r.audio.events.capacity + 3;
  for (let i = 0; i < count; i++) played.push(r.audio.play('shot', { onEnd }));
  assert.equal(got.length, 0);
  step(r, 0.01);
  assert.equal(got.length, count - 1);
  assert.equal(r.audio.events.dropped, count - r.audio.events.capacity);
  step(r, 0.01);
  assert.deepEqual(got, played.map(s => s.id));
});

test('voices: start, position, end event, onEnd callback, ended sounds are no-ops', () => {
  const r = rig({ eager: true });
  clip(r, 'shot', 1);
  const ended: [Sound, string][] = [];
  const h = r.audio.play('shot', { onEnd: (hh, why) => ended.push([hh, why]) });
  const s = lastSource(r);
  assert.deepEqual(s.started, { when: 0, offset: 0 });
  step(r, 0.4);
  near(h.time, 0.4, 1e-9);
  step(r, 0.7);
  assert.equal(h.state, 'ended');
  assert.equal(s.stopped, null, 'a natural end does not stop() the source (it may still sound on a live context)');
  assert.deepEqual(events(r).filter(e => e.kind === EV_ENDED), [{ kind: EV_ENDED, handle: h.id }]);
  assert.equal(ended.length, 1);
  assert.ok(ended[0]![0] === h, 'onEnd gets the sound');
  assert.equal(ended[0]![1], 'ended');
  // Ended sound: reads are neutral, writes are ignored.
  h.stop();
  h.volume = 0.5;
  assert.equal(h.time, 0);
  assert.equal(h.playing, false);
  const h2 = r.audio.play('shot');
  assert.ok(h2 !== h, 'a new object for the new play');
  assert.equal(h2.id & 1023, h.id & 1023, 'same slot');
  assert.equal(h.state, 'ended', 'the old object does not see the new play');
  assert.equal(h2.playing, true);
  // Events are kept until the next update.
  r.audio.update(0.016);
  assert.equal(events(r).filter(e => e.kind === EV_ENDED).length, 0);
  assert.equal(ended.length, 1, 'callback ran once');
});

test('voices: scheduled start, rate change keeps position continuous, loop points', () => {
  const r = rig({ eager: true });
  clip(r, 'ten', 10);
  const h = r.audio.play('ten', { when: 0.5 });
  assert.equal(lastSource(r).started!.when, 0.5);
  near(h.endTime, 10.5);
  step(r, 1.0);
  near(h.time, 0.5);
  (h.pitch = 2);
  step(r, 0.25);
  near(h.time, 1.0);
  near(h.endTime, 1.25 + 9 / 2);
  (h.detune = 1200); // one octave up on top of rate 2
  step(r, 0.25);
  near(h.time, 2.0);
  clip(r, 'hum', 1, { loop: true, loopStart: 0.25, loopEnd: 0.75 });
  const l = r.audio.play('hum');
  const s = lastSource(r);
  assert.equal(s.loop, true); near(s.loopStart, 0.25); near(s.loopEnd, 0.75);
  assert.equal(s.started!.duration, undefined);
  step(r, 1.0);
  near(l.time, 0.5); // 0.25 + (1.0 − 0.25) mod 0.5
  const k = r.audio.play('hum', { offset: 0.1 });
  step(r, 0.1);
  near(k.time, 0.2); // the intro before loopStart plays once, untouched
  step(r, 2.1);
  near(k.time, 0.3, 1e-6); // 2.3 wraps to 0.25 + 2.05 mod 0.5
});

test('voices: pause, resume and seek restart the source at the modelled position', () => {
  const r = rig({ eager: true });
  clip(r, 'hum', 1, { loop: true });
  const h = r.audio.play('hum');
  step(r, 0.3);
  assert.ok(h.pause());
  assert.equal(h.state, 'paused');
  near(h.time, 0.3);
  step(r, 5);
  near(h.time, 0.3, 1e-9, 'frozen while paused');
  assert.ok(h.resume());
  const s = lastSource(r);
  near(s.started!.offset, 0.3);
  near(s.started!.when, 5.3);
  step(r, 0.2);
  assert.ok((h.time = 0.9));
  const s2 = lastSource(r);
  near(s2.started!.offset, 0.9 + 0.005 + 1 / 48000, 1e-9, 'declicked switch: the new source starts at the position it will have');
  assert.ok(s2 !== s, 'a new object for the new play');
  assert.ok(s.stopped !== null);
});

test('voices: fades are scheduled on the channel gain (linear, from the current value)', () => {
  const r = rig({ eager: true });
  clip(r, 'bed', 5, { loop: true });
  const h = r.audio.play('bed', { volume: 1 });
  step(r, 1);
  h.fade(0.2, 0.5, 'linear');
  const amp = h.voice!.channel!.amp.gain as unknown as MockParam;
  near(amp.at(1), 1); near(amp.at(1.25), 0.6); near(amp.at(1.5), 0.2); near(amp.at(3), 0.2);
  near(h.volume, 1);
  step(r, 0.1);
  h.fade(1, 1, 'exponential'); // interrupts mid-fade
  near(amp.at(1.1), 0.84, 1e-9);
  near(amp.at(1.6), Math.sqrt(0.84), 1e-9);
  // Stop with a fade: stays 'stopping' until the fade ends, then frees.
  h.stop({ fade: 0.3 });
  assert.equal(h.state, 'stopping');
  step(r, 0.31);
  assert.equal(h.state, 'ended');
});

test('limits: per-sound max instances with oldest, quietest and refuse', () => {
  const r = rig({ eager: true });
  clip(r, 'old', 5, { maxInstances: 2, steal: 'oldest' });
  clip(r, 'quiet', 5, { maxInstances: 2, steal: 'quietest' });
  clip(r, 'ref', 5, { maxInstances: 2, steal: 'refuse' });
  const a = r.audio.play('old'), b = r.audio.play('old');
  const c = r.audio.play('old');
  assert.equal(a.state, 'ended'); assert.equal(b.state, 'playing'); assert.equal(c.state, 'playing');
  assert.ok(events(r).some(e => e.kind === EV_STOLEN && e.handle === a.id));
  const q1 = r.audio.play('quiet', { volume: 0.9 }), q2 = r.audio.play('quiet', { volume: 0.1 });
  step(r, 0.05); // audibility estimates refresh in update()
  r.audio.play('quiet');
  assert.equal(q2.state, 'ended'); assert.equal(q1.state, 'playing');
  r.audio.play('ref'); r.audio.play('ref');
  assert.equal(r.audio.play('ref').playing, false);
  assert.ok(events(r).some(e => e.kind === EV_REFUSED));
  assert.equal(r.audio.stats.stolenVoices, 2);
});

test('variation: pitch and volume jitter stay inside the configured bounds and vary', () => {
  const r = rig({ eager: true, audio: { maxVirtualVoices: 600, maxVoices: 600 } });
  clip(r, 'click', 5, { pitchJitter: 100, volumeJitter: 3, volume: 0.5, maxInstances: 600 });
  const rates = new Set<number>(), gains = new Set<number>();
  for (let i = 0; i < 500; i++) {
    const h = r.audio.play('click');
    const rate = (lastSource(r).playbackRate as unknown as MockParam).value;
    const gain = h.volume;
    assert.ok(rate >= Math.pow(2, -100 / 1200) - 1e-12 && rate <= Math.pow(2, 100 / 1200) + 1e-12, `rate ${rate}`);
    assert.ok(gain >= 0.5 * dbToGain(-3) - 1e-12 && gain <= 0.5 * dbToGain(3) + 1e-12, `gain ${gain}`);
    rates.add(rate); gains.add(gain);
  }
  assert.ok(rates.size > 400 && gains.size > 400, 'jitter varies per play');
});

test('limits: retrigger cooldown on the engine clock', () => {
  const r = rig({ eager: true });
  clip(r, 'click', 0.2, { cooldown: 0.1 });
  assert.ok(r.audio.play('click').playing);
  assert.equal(r.audio.play('click').playing, false);
  r.audio.update(0.05);
  assert.equal(r.audio.play('click').playing, false);
  r.audio.update(0.06);
  assert.ok(r.audio.play('click').playing);
});

test('limits: global voice cap with priorities; outranked loops go virtual and come back in place', () => {
  const r = rig({ eager: true, audio: { maxVoices: 2 } });
  clip(r, 'bed', 1, { loop: true, priority: 10, bus: 'ambience' });
  clip(r, 'b', 0.5, { priority: 100 });
  clip(r, 'c', 2, { priority: 200 });
  clip(r, 'd', 1, { priority: 50 });
  const bed = r.audio.play('bed');
  step(r, 0.1);
  const b = r.audio.play('b');
  const c = r.audio.play('c');
  assert.equal(bed.state, 'virtual');
  assert.ok(events(r).some(e => e.kind === EV_VIRTUAL && e.handle === bed.id));
  assert.equal(r.audio.play('d').playing, false, 'nothing of lower priority to take');
  assert.equal(b.state, 'playing'); assert.equal(c.state, 'playing');
  // b ends at 0.6 (+ declick of the virtualised bed's channel); the bed takes its channel back.
  step(r, 0.6);
  step(r, 0.016);
  assert.equal(bed.state, 'playing');
  assert.ok(events(r).some(e => e.kind === EV_REAL && e.handle === bed.id));
  const s = lastSource(r);
  const now = r.ctx.currentTime;
  near(s.started!.offset, (s.started!.when - 0) % 1, 1e-9, 'resumed where it would have been');
  assert.ok(s.started!.when >= now - 1e-9);
});

test('virtualisation: an inaudible loop gives up its channel and resumes at the right position', () => {
  const r = rig({ eager: true });
  clip(r, 'hum', 1, { loop: true, bus: 'ambience', pitch: 1.5 });
  const h = r.audio.play('hum');
  step(r, 0.3);
  r.audio.setBusVolume('ambience', 0, 0);
  step(r, 0.016);
  assert.equal(h.state, 'virtual');
  assert.equal(h.voice!.channel, null);
  assert.equal(r.audio.stats.virtualVoices, 1);
  step(r, 2.134);
  r.audio.setBusVolume('ambience', 1, 0);
  r.audio.update(0);
  assert.equal(h.state, 'playing');
  const s = lastSource(r);
  near(s.started!.offset, (s.started!.when * 1.5) % 1, 1e-9);
  near(h.time, (r.ctx.currentTime * 1.5) % 1, 1e-9);
});

// ---------------------------------------------------------------- buses, ducking, snapshots

test('ducking: exponential attack at the voice start, hold after its end, release; re-trigger cancels the release', () => {
  const r = rig({ eager: true });
  clip(r, 'music', 10, { loop: true, bus: 'music' });
  clip(r, 'line', 1, { bus: 'voice' });
  r.audio.addDucking({ source: 'voice', target: 'music', amountDb: -12, attack: 0.1, hold: 0.2, release: 0.3 });
  r.audio.play('music');
  r.audio.play('line', { when: 1 });
  const duck = r.audio.mixer.ducks[0].node.gain as unknown as MockParam;
  const g = dbToGain(-12);
  near(duck.at(0.5), 1);
  near(duck.at(1.05), Math.sqrt(g), 1e-9, 'halfway in dB');
  near(duck.at(1.1), g); near(duck.at(2.15), g, 1e-9, 'hold after the line ends at 2.0');
  near(duck.at(2.35), Math.sqrt(g), 1e-9);
  near(duck.at(2.6), 1);
  // A second line inside the hold keeps the music down.
  step(r, 2.1);
  r.audio.play('line');
  near(duck.at(2.4), g, 1e-9);
  near(duck.at(3.1 + 0.2 + 0.3), 1);
});

test('buses: solo silences other paths but keeps ancestors and children open; mute', () => {
  const r = rig({ eager: true });
  r.audio.createBus('impacts', { parent: 'effects' });
  const m = r.audio.mixer;
  const fader = (n: string) => (m.require(n).fader.gain as unknown as MockParam).at(1);
  r.audio.setBusSolo('effects', true, 0);
  assert.equal(fader('music'), 0); assert.equal(fader('interface'), 0);
  assert.equal(fader('effects'), 1); assert.equal(fader('impacts'), 1); assert.equal(fader('master'), 1);
  r.audio.setBusSolo('effects', false, 0);
  assert.equal(fader('music'), 1);
  r.audio.setBusMuted('voice', true, 0);
  assert.equal(fader('voice'), 0);
  r.audio.setBusVolume('voice', 0.5, 0);
  assert.equal(fader('voice'), 0, 'mute wins over volume');
  r.audio.setBusMuted('voice', false, 0);
  assert.equal(fader('voice'), 0.5);
});

test('snapshots: timed transition of gain and low-pass, interface excluded, clear restores', () => {
  const r = rig({ eager: true });
  r.audio.defineSnapshot('paused', { '*': { volumeDb: -12, lowpass: 800 }, interface: {} });
  r.audio.applySnapshot('paused', 0.5);
  const m = r.audio.mixer;
  const snap = (n: string, t: number) => (m.require(n).snap.gain as unknown as MockParam).at(t);
  const lp = (n: string, t: number) => (m.require(n).lowpass.frequency as unknown as MockParam).at(t);
  near(snap('music', 0.25), dbToGain(-6), 1e-9);
  near(snap('music', 0.5), dbToGain(-12), 1e-9);
  near(lp('effects', 0.5), 800, 1e-6);
  near(snap('interface', 0.5), 1); near(lp('interface', 0.5), 24000);
  near(snap('master', 0.5), 1, 1e-12, "'*' is top-level buses only");
  r.ctx.advance(1);
  r.audio.clearSnapshot(0.2);
  near(snap('music', 1.2), 1); near(lp('music', 1.2), 24000, 1e-6);
  assert.throws(() => r.audio.defineSnapshot('x', { nope: {} }), /unknown bus/);
  assert.throws(() => r.audio.addDucking({ source: 'master', target: 'music', amountDb: -6 }), /duck the source itself/);
});

// ---------------------------------------------------------------- spatial

test('spatial: HRTF voices route through a PannerNode with the sound settings; stereo mode pans in JS', () => {
  const r = rig({ eager: true });
  clip(r, 'h', 2, { spatial: 'hrtf', distance: { model: 'linear', ref: 2, max: 20, rolloff: 0.5 }, cone: { inner: 60, outer: 180, outerGain: 0.2 } });
  clip(r, 's', 2, { spatial: 'stereo', distance: { model: 'inverse', ref: 1, rolloff: 1 } });
  const h = r.audio.play('h', { x: 3, y: 0, z: -4 });
  const ch = h.voice!.channel!;
  assert.equal(ch.route, 1);
  const p = ch.panner as unknown as { panningModel: string; distanceModel: string; refDistance: number; coneOuterGain: number; positionX: MockParam; positionZ: MockParam };
  assert.equal(p.panningModel, 'HRTF'); assert.equal(p.distanceModel, 'linear'); assert.equal(p.refDistance, 2); assert.equal(p.coneOuterGain, 0.2);
  near(p.positionX.at(0), 3); near(p.positionZ.at(0), -4);
  h.position.set(-1, 0, 0);
  near(p.positionX.at(0.001), -1);
  r.audio.setListener(0, 0, 0, 0, 0, -1, 0, 1, 0);
  const s = r.audio.play('s', { x: 3, y: 0, z: 0 });
  const cs = s.voice!.channel!;
  assert.equal(cs.route, 0);
  near((cs.stereo.pan as unknown as MockParam).at(0), 1);
  near((cs.aux.gain as unknown as MockParam).at(0), 1 / 3, 1e-9, 'inverse distance gain at 3 m');
  r.audio.setListener(0, 0, 0, 1, 0, 0, 0, 1, 0); // turn to face +X: the source is now ahead
  step(r, 0.016);
  near((cs.stereo.pan as unknown as MockParam).at(0.05), 0, 1e-9);
  near(r.ctx.listener.forwardX.at(0.02), 1);
});

test('spatial: per-frame listener and source moves keep AudioParam timelines bounded while time is frozen', () => {
  // A suspended (pre-unlock, hidden) context does not advance currentTime;
  // repeated sets at the same time must replace, not pile up.
  // The mock's clock only moves on advance(), so time is frozen here.
  const r = rig({ eager: true });
  clip(r, 'h', 2, { spatial: 'hrtf', loop: true });
  const h = r.audio.play('h');
  for (let f = 0; f < 500; f++) {
    r.audio.setListener(0, 1, 0, Math.sin(f), 0, -Math.cos(f), 0, 1, 0);
    h.position.set(Math.cos(f), 0, Math.sin(f));
    r.audio.update(1 / 60); // context time stays 0
  }
  assert.ok(r.ctx.listener.forwardX.events.length <= 2, `listener events ${r.ctx.listener.forwardX.events.length}`);
  const ch = h.voice!.channel!;
  assert.ok((ch.panner!.positionX as unknown as MockParam).events.length <= 2, 'panner position events');
});

// ---------------------------------------------------------------- streams

test('streams: pooled CORS media element, started inside the unlock gesture, ended and error events', async () => {
  const r = rig({ ctx: { state: 'suspended', autoResume: false } });
  r.audio.define('theme', { src: ['theme.webm', 'theme.mp3'], stream: true, bus: 'music' });
  r.audio.define('jingle', { src: 'jingle.mp3', stream: true });
  const h = r.audio.play('theme');
  assert.equal(h.state, 'pending');
  r.doc.gesture('pointerup');
  const el = r.elements[r.elements.length - 1];
  assert.equal(el.crossOrigin, 'anonymous');
  assert.equal(el.src, 'theme.mp3', 'webm unplayable on this element');
  assert.equal(el.playCalls, 1, 'play() inside the gesture');
  assert.equal(el.preservesPitch, false);
  r.ctx.grantGesture();
  await flush();
  assert.equal(h.state, 'playing');
  assert.equal(r.audio.stats.streams, 1);
  el.fire('ended');
  r.audio.update(0.016);
  assert.equal(h.state, 'ended');
  assert.ok(events(r).some(e => e.kind === EV_ENDED && e.handle === h.id));
  const j = r.audio.play('jingle');
  const el2 = r.elements[r.elements.length - 1];
  assert.ok(el2 === el, 'element reused from the pool');
  el2.fire('error');
  assert.equal(j.state, 'ended');
  assert.ok(events(r).some(e => e.kind === EV_ERROR));
  assert.equal(r.audio.stats.streams, 0);
});

test('streams: an element error falls through to the next playable alternative', async () => {
  const r = rig();
  r.audio.define('theme', { src: ['theme.ogg', 'theme.wav', 'theme.mp3'], stream: true, bus: 'music' });
  const h = r.audio.play('theme');
  const el = r.elements[r.elements.length - 1];
  assert.equal(el.src, 'theme.ogg');
  el.fire('error');
  assert.equal(el.src, 'theme.wav');
  assert.equal(h.state, 'playing');
  el.fire('error');
  el.fire('error');
  assert.equal(h.state, 'ended');
  assert.equal(events(r).filter(e => e.kind === EV_ERROR).length, 1, 'one error event');
});

test('dispose: stops voices and closes a context it created', async () => {
  const r = rig();
  clip(r, 'bed', 1, { loop: true });
  const h = r.audio.play('bed');
  r.audio.dispose();
  assert.equal((h.state !== 'ended'), false);
  assert.equal(r.ctx.state, 'closed');
  assert.equal(r.audio.play('bed').playing, false);
});

test('stream seek while paused survives resume and clamps negative positions', () => {
  const r = rig();
  r.audio.define('voice', { src: 'voice.ogg', stream: true });
  const sound = r.audio.play('voice');
  const media = r.elements[r.elements.length - 1];
  media.currentTime = 3;
  assert.ok(sound.pause());
  sound.time = 30;
  assert.equal(sound.time, 30);
  for (const invalid of [NaN, Infinity, -Infinity]) {
    sound.time = invalid;
    assert.equal(sound.time, 30);
    assert.equal(media.currentTime, 30);
  }
  assert.equal(sound.state, 'paused');
  assert.ok(sound.resume());
  assert.equal(media.currentTime, 30);
  assert.ok(sound.pause());
  sound.time = -3;
  assert.equal(sound.time, 0);
  assert.ok(sound.resume());
  assert.equal(media.currentTime, 0);
});

// ---------------------------------------------------------------- a scheduled start without a channel yet

/** The gate and fade gains behind a source, as its channel wired them. */
function gains(s: MockSource): { gate: MockParam; amp: MockParam } {
  const gate = [...s.outputs][0] as unknown as { gain: MockParam; outputs: Set<{ gain: MockParam }> };
  return { gate: gate.gain, amp: [...gate.outputs][0]!.gain };
}

test('voices: a scheduled loop that waits for a channel still starts at its time, fade-in included', () => {
  const r = rig({ audio: { maxVoices: 1 } });
  clip(r, 'a', 4, { loop: true });
  clip(r, 'b', 4, { loop: true });
  const first = r.audio.play('a', { priority: 9 });
  const later = r.audio.play('b', { when: 2, priority: 0, fadeIn: 0.5 });
  assert.equal(later.state, 'virtual');
  step(r, 0.1);
  first.stop();
  step(r, 0.1); step(r, 0.1);
  assert.equal(later.state, 'playing', 'the free channel is taken ahead of the time');
  assert.deepEqual(lastSource(r).started, { when: 2, offset: 0 });
  const g = gains(lastSource(r));
  near(g.gate.at(2), 0); near(g.gate.at(2.01), 1);
  near(g.amp.at(2), 0); near(g.amp.at(2.25), 0.5, 1e-6); near(g.amp.at(2.5), 1);
});

test('voices: a scheduled loop whose channel is taken before its time starts at its time all the same', () => {
  const r = rig({ audio: { maxVoices: 1 } });
  clip(r, 'a', 4, { loop: true });
  clip(r, 'b', 4, { loop: true });
  const later = r.audio.play('b', { when: 2, priority: 0 });
  const first = r.audio.play('a', { priority: 9 });
  assert.equal(later.state, 'virtual');
  step(r, 0.1);
  first.stop();
  step(r, 0.1); step(r, 0.1);
  assert.deepEqual(lastSource(r).started, { when: 2, offset: 0 });
});

test('voices: resume() before the scheduled time keeps that time, after it starts at once', () => {
  const r = rig();
  clip(r, 'a', 4, { loop: true });
  const early = r.audio.play('a', { when: 2 });
  early.pause();
  step(r, 0.5);
  assert.equal(early.resume(), true);
  assert.deepEqual(lastSource(r).started, { when: 2, offset: 0 });
  early.pause();
  step(r, 3);
  early.resume();
  assert.deepEqual(lastSource(r).started, { when: 3.5, offset: 0 });
});
