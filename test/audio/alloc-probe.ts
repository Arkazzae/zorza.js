// Run by alloc.test.ts in processes of its own, under each inlining flag set (test/allocations/flag-sets.ts): what a
// game does every frame allocates nothing, counted by allocation site (checkExactHeap). Measured after sounds of other
// shapes (2D and 3D, sprites, loops, fades, streams) went through the same code, so the call sites have seen them all:
// - frames of 8: update() alone, with loops held, music playing and a line speaking; then a volume write, a pitch
//   write, and the listener and sound positions moving, each in a frame of its own;
// - reads of a playing sound, the mouth and the track (default inlining only: a getter that returns a fraction boxes
//   it when V8 does not inline the call);
// - play() makes its `Sound`, so it is not a 0 B case: its bytes a call are printed by site and held under a bound.
//
// What is the engine and what is the mock: the suite's mock records every AudioParam call and keeps every node it made.
// Here the mock does what a browser does on these paths and nothing more: AudioParam calls do nothing (in a browser
// they cross into the binding, the platform's cost), and the context keeps no lists of its nodes. The clock is a
// tagged number taken from a list made before the loops, as a browser's `currentTime` getter hands the engine a number
// it made; the engine reads it once an update().
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { createAudio, createDialogue, createMusic, type Sound } from '../../src/audio/index.ts';
import { MockContext, MockDocument, MockMediaElement, MockParam, encodeTestBytes } from './mock-context.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { sampledSites } from '../support/sampled-sites.ts';

// Node's performance.now allocates a call (a browser's returns a number it made too): the engine times update() with it
// for stats.updateMs, so it is replaced by a function that does not, as in test/fx/alloc-probe.ts.
performance.now = () => 0;

const defaultInlining = !process.execArgv.some(a => a.startsWith('--max-inlined-bytecode-size'));

const P = MockParam.prototype as unknown as Record<string, (this: MockParam) => MockParam>;
for (const k of ['setValueAtTime', 'linearRampToValueAtTime', 'exponentialRampToValueAtTime', 'setTargetAtTime', 'cancelScheduledValues']) {
  P[k] = function () { return this; };
}

/** Numbers as tagged (boxed) values, made before the loops, as a game's own values arrive: reading one makes nothing. */
function boxed(values: readonly number[]): number[] {
  const a: number[] = [{} as unknown as number];
  a.length = 0;
  for (const v of values) a.push(v);
  return a;
}
// The clock's times, 1/60 s apart, each held for 4 frames, as a context's clock moves in steps of its own: 4 M tagged
// numbers (84 MB) cover 16 M frames, every case's warm-up, windows and samples. The probe fails if they run out.
const CLOCK_TIMES = 1 << 22;
const FRAMES_A_TIME = 4;
const TIMES: number[] = [{} as unknown as number];
TIMES.length = 0;
for (let i = 0; i < CLOCK_TIMES; i++) TIMES.push(i / 60);
const DT = boxed([1 / 60]);
const X = boxed([0.5, 1.25, -2.75, 3.5, -0.25, 2.125, -1.5, 0.75]);
const Z = boxed([-2.5, -3.25, -1.75, -4.5, -2.125, -3.875, -1.25, -2.75]);
const VOLUMES = boxed([0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6]);
const RATES = boxed([0.8, 0.85, 0.9, 0.95, 1.05, 1.1, 1.15, 1.2]);
const SINK = new Float64Array(7);

const ctx = new MockContext({ state: 'running' });
const none = { push: (): number => 0, length: 0 };
(ctx as unknown as { nodes: unknown; sources: unknown }).nodes = none;
(ctx as unknown as { nodes: unknown; sources: unknown }).sources = none;
(ctx as unknown as { currentTime: unknown }).currentTime = {}; // the clock holds a tagged number from here on
ctx.currentTime = 0;
let frame = 0;
/** One frame of the clock; it stops at its last time rather than go back, and the probe then fails at its end. */
function tick(): void {
  if (frame < CLOCK_TIMES * FRAMES_A_TIME - 1) frame++;
  ctx.currentTime = TIMES[frame >> 2]!;
}

const files = new Map<string, ArrayBuffer>([['ui.mp3', encodeTestBytes('mp3', 3)], ['theme.mp3', encodeTestBytes('mp3', 60)]]);
const fetch = async (url: string) => {
  const b = files.get(url);
  return {
    ok: !!b, status: b ? 200 : 404, body: null,
    headers: { get: (n: string) => (n === 'content-length' && b ? String(b.byteLength) : null) },
    arrayBuffer: async () => (b ? b.slice(0) : new ArrayBuffer(0)),
  };
};
const audio = createAudio({
  context: ctx as unknown as BaseAudioContext, document: new MockDocument(), fetch: fetch as never, seed: 3, idleSuspend: 0,
  createMediaElement: () => new MockMediaElement() as never,
});
const music = createMusic(audio);
const dialogue = createDialogue(audio);
const buffer = (seconds: number): AudioBuffer => ctx.createBuffer(1, Math.round(seconds * ctx.sampleRate), ctx.sampleRate) as unknown as AudioBuffer;
audio.registerBuffer('engine', buffer(2), { loop: true, spatial: 'equalpower' });
audio.registerBuffer('room', buffer(2), { loop: true, bus: 'ambience' });
audio.registerBuffer('theme', buffer(4), { bus: 'music' });
audio.registerBuffer('talk', buffer(2), { loop: true, envelope: true });
audio.registerBuffer('click', buffer(0.1));
audio.registerBuffer('step', buffer(0.3), { spatial: 'hrtf' });
audio.defineSprite('ui', { src: 'ui.mp3', sprite: { tick: [0, 120], swell: [500, 400], hum: [1000, 2000, true] } });
audio.define('radio', { src: 'theme.mp3', stream: true });
await audio.load(['ui/tick', 'ui/swell', 'ui/hum']);
music.define('theme', { sound: 'theme' });
dialogue.define('hello', { speaker: 'guide', sound: 'talk' });

const held: Sound[] = [];
for (let i = 0; i < 2; i++) held.push(audio.play('engine', { volume: 0.5, x: i, y: 0, z: -2 }));
const room = audio.play('room', { volume: 0.4 });
music.play('theme', { crossfade: 0 });
dialogue.say('hello');
for (let i = 0; i < 120; i++) { tick(); audio.update(DT[0]!); }
assert.equal(music.playing, 'theme');
assert.ok(dialogue.isSpeaking('guide'), 'the line speaks');
assert.ok(held[0]!.playing && room.playing, 'the loops play');

/**
 * Engine bytes a play() may allocate, held without inlining only: where V8 inlines the mock's createBufferSource into
 * the engine, the profiler charges the mock's node to the engine's frame. See the end of the file.
 */
const noInlining = process.execArgv.includes('--max-inlined-bytecode-size-cumulative=0');
const PLAY_BOUND = 80;

// Sounds of other shapes through the same code: 2D and 3D one-shots, sprite regions, loops, fades and a stream, with
// writes on each, so that the frame's call sites have seen them all.
const other: Sound[] = [];
for (let round = 0; round < 600; round++) {
  const k = round & 7;
  other.push(audio.play('click', { pan: X[k]! / 4, volume: VOLUMES[k]! }));
  other.push(audio.play('step', { x: X[k]!, y: 0.5, z: Z[k]!, pitch: RATES[k]! }));
  other.push(audio.play(round & 1 ? 'ui/tick' : 'ui/swell'));
  if ((round & 31) === 0) other.push(audio.play('ui/hum', { fadeIn: 0.25 }));
  if ((round & 63) === 0) other.push(audio.play('radio', { volume: 0.5 }));
  for (const s of other) {
    s.volume = VOLUMES[(k + 1) & 7]!;
    s.pitch = RATES[(k + 2) & 7]!;
    s.position.set(X[(k + 3) & 7]!, 1, Z[k]!);
    if (round % 3 === 0) s.fade(VOLUMES[k]!, 0.2, 'equal-power');
    SINK[0] = s.volume + s.time + s.pitch;
  }
  audio.setListenerLookAt([X[k]!, 1.7, Z[k]!], [0, 0, 0], [0, 1, 0]);
  for (let f = 0; f < 4; f++) { tick(); audio.update(DT[0]!); }
  if (other.length > 24) for (const s of other.splice(0, 12)) s.stop({ fade: round & 1 ? 0 : 0.1 });
}
for (const s of other) s.stop({ fade: 0 });
for (let f = 0; f < 60; f++) { tick(); audio.update(DT[0]!); }
assert.ok(held[0]!.playing && room.playing && dialogue.isSpeaking('guide') && music.playing === 'theme', 'the measured sounds still play');

// One period of 8 frames reaches every branch: the clock moves every 4 frames, a write comes in frames 1, 3 and 5.
await checkExactHeap('frames', n => {
  const s = held[1]!;
  for (let i = 0; i < n; i++) {
    tick();
    const k = i & 7;
    if (k === 1) s.volume = VOLUMES[(i >> 3) & 7]!;
    else if (k === 3) s.pitch = RATES[(i >> 3) & 7]!;
    else if (k === 5) {
      const j = (i >> 3) & 7;
      audio.setListener(X[j]!, 1.7, Z[j]!, 0, 0, -1, 0, 1, 0);
      for (let h = 0; h < held.length; h++) held[h]!.position.set(X[(j + h) & 7]!, 0, Z[(j + h) & 7]!);
    }
    audio.update(DT[0]!);
  }
});
if (defaultInlining) {
  // In three loops: one loop with every read in it runs out of V8's inlining budget, and the getters it does not
  // inline box what they return.
  const s = held[1]!;
  await checkExactHeap('reads: volume', n => { for (let i = 0; i < n; i++) { tick(); audio.update(DT[0]!); SINK[0] = s.volume; } });
  await checkExactHeap('reads: time', n => { for (let i = 0; i < n; i++) { tick(); audio.update(DT[0]!); SINK[0] = s.time; } });
  await checkExactHeap('reads: pitch, position, playing, mouth, track', n => {
    for (let i = 0; i < n; i++) {
      tick();
      audio.update(DT[0]!);
      SINK[0] = s.pitch; SINK[1] = s.position.x; SINK[2] = s.playing ? 1 : 0; SINK[3] = dialogue.mouth('guide'); SINK[4] = music.playing.length;
    }
  });
}
console.log(JSON.stringify({ name: 'clock', frames: frame, of: CLOCK_TIMES * FRAMES_A_TIME }));
assert.ok(frame < CLOCK_TIMES * FRAMES_A_TIME - 1, `the clock ran out of times after ${frame} frames: the later cases measured a clock that stood still`);

// play(): its engine bytes a call by site, a one-shot started and stopped again with the frame's update in between.
// Counted under playInto only, and not below a mock frame: the mock's source node and params are the platform's.
const session = new Session();
session.connect();
const PLAY = { volume: 0.5 };
const STOP = { fade: 0 };
function playLoop(n: number): void {
  for (let i = 0; i < n; i++) {
    const s = audio.play('click', PLAY);
    s.stop(STOP);
    tick();
    audio.update(DT[0]!);
  }
}
// Long enough that V8 has compiled what playInto() calls before sampling starts: a compile in the sampled plays is
// charged to it, and read as a fraction of a byte a play.
playLoop(40_000);
const PLAYS = 2_000;
await session.post('HeapProfiler.startSampling', { samplingInterval: 1, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
playLoop(PLAYS);
const { profile } = await session.post('HeapProfiler.stopSampling');
session.disconnect();
type Node = { callFrame: { functionName: string; url: string }; selfSize: number; children: Node[] };
const isMock = (f: Node['callFrame']): boolean => f.url.endsWith('/test/audio/mock-context.ts');
const isPlay = (f: Node['callFrame']): boolean => f.functionName === 'playInto' && f.url.includes('/src/audio/');
function engineBytes(node: Node, active: boolean): number {
  if (active && isMock(node.callFrame)) return 0;
  const here = active || isPlay(node.callFrame);
  return (here ? node.selfSize : 0) + node.children.reduce((sum, c) => sum + engineBytes(c, here), 0);
}
const perPlay = engineBytes(profile.head as unknown as Node, false) / PLAYS;
console.log(JSON.stringify({ name: 'play', engineBytesPerCall: perPlay }));
if (process.env.PLAY_SITES) console.log(sampledSites(profile, isPlay as never, 12));
// The `Sound` (its fields and private slots) and one number a play boxes: 80 B a call on Node 26 (64 B and 16 B). A bound,
// not an exact figure, for another V8 may lay them out otherwise.
if (noInlining) assert.ok(perPlay <= PLAY_BOUND, `play() allocated ${perPlay.toFixed(1)} B a call in the engine${sampledSites(profile, isPlay as never, 10)}`);
