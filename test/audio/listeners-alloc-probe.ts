// Run by listeners-alloc.test.ts in processes of its own, under each inlining flag set: four listeners that move and
// turn, 24 sounding voices with walls, curves, cones, sides and reverb levels that pass between them, allocate nothing a
// frame. The mock does what a browser does on these paths and nothing more (see alloc-probe.ts).
import assert from 'node:assert/strict';
import { createAudio, createListeners, createRooms, type Sound } from '../../src/audio/index.ts';
import { MockContext, MockDocument, MockParam } from './mock-context.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

performance.now = () => 0;

const P = MockParam.prototype as unknown as Record<string, (this: MockParam) => MockParam>;
for (const k of ['setValueAtTime', 'linearRampToValueAtTime', 'exponentialRampToValueAtTime', 'setTargetAtTime', 'cancelScheduledValues']) {
  P[k] = function () { return this; };
}

/** Numbers as tagged values made before the loops, so that reading one makes nothing. */
function boxed(values: readonly number[]): number[] {
  const a: number[] = [{} as unknown as number];
  a.length = 0;
  for (const v of values) a.push(v);
  return a;
}
const CLOCK_TIMES = 1 << 21;
const TIMES: number[] = [{} as unknown as number];
TIMES.length = 0;
for (let i = 0; i < CLOCK_TIMES; i++) TIMES.push(i / 60);
const DT = boxed([1 / 60]);
const X = boxed([0.5, 1.25, -2.75, 3.5, -0.25, 2.125, -1.5, 0.75]);
const Z = boxed([-2.5, -13.25, -1.75, -24.5, -2.125, -3.875, -41.25, -2.75]);
const LEVELS = boxed([0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6]);
const WALL = boxed([0, 1]);

const ctx = new MockContext({ state: 'running' });
const none = { push: (): number => 0, length: 0 };
(ctx as unknown as { nodes: unknown; sources: unknown }).nodes = none;
(ctx as unknown as { nodes: unknown; sources: unknown }).sources = none;
(ctx as unknown as { currentTime: unknown }).currentTime = {};
ctx.currentTime = 0;
let frame = 0;
function tick(): void {
  if (frame < CLOCK_TIMES * 4 - 1) frame++;
  ctx.currentTime = TIMES[frame >> 2]!;
}

const audio = createAudio({ context: ctx as unknown as BaseAudioContext, document: new MockDocument(), seed: 3, idleSuspend: 0, maxVoices: 24 });
const listeners = createListeners(audio);
const rooms = createRooms(audio);
rooms.add('cell', 'small-room');
const buffer = ctx.createBuffer(1, 2 * ctx.sampleRate, ctx.sampleRate) as unknown as AudioBuffer;
const distance = { curve: [[1, 1], [10, 0.6], [60, 0.2]] as [number, number][], air: 2 };
const cone = { inner: 60, outer: 200, outerGain: 0.3 };
audio.registerBuffer('stereo', buffer, { loop: true, spatial: 'stereo', distance, cone, maxInstances: 64 });
audio.registerBuffer('panner', buffer, { loop: true, spatial: 'equalpower', distance, maxInstances: 64 });
audio.registerBuffer('model', buffer, { loop: true, spatial: 'hrtf', cone, maxInstances: 64 });
for (let k = 0; k < 4; k++) listeners.set(k, X[k]!, 1.7, Z[k]!, 0, 0, -1, 0, 1, 0);
listeners.setSide(1, -0.5);
listeners.setSide(2, 0.5);
rooms.setListenerLevel(1, 'cell', 0.5);
let walls = 0;
rooms.setOcclusion((_from, _to, listener) => WALL[(walls + listener) & 1]!, { perFrame: 8 });

const held: Sound[] = [];
for (let i = 0; i < 24; i++) {
  const s = audio.play(i % 3 === 0 ? 'stereo' : i % 3 === 1 ? 'panner' : 'model', { x: X[i & 7]!, z: Z[(i >> 3) & 7]! });
  rooms.send(s, 'cell', LEVELS[(i + 1) & 7]!);
  s.setOrientation(1, 0, 0);
  held.push(s);
}

let changes = 0;
const last = new Int32Array(24);
function frames(n: number): void {
  for (let i = 0; i < n; i++) {
    tick();
    const j = i & 7, s = held[i % 24]!;
    if ((i & 63) === 0) walls ^= 1;
    // Each listener in turn goes to another place, and turns.
    const k = (i >> 4) & 3, at = (i >> 6) & 7;
    listeners.set(k, X[(at + k) & 7]!, 1.7, Z[(at + 2 * k) & 7]!, X[j]!, 0, -1, 0, 1, 0);
    s.position.set(X[(j + 3) & 7]!, 0, Z[(j + 5) & 7]!);
    audio.update(DT[0]!);
    const h = s.listener;
    if (h !== last[i % 24]) { last[i % 24] = h; changes++; }
  }
}
frames(3000);
assert.ok(held.every(s => s.playing), 'all 24 still play');
assert.ok(changes > 100, `sounds changed listeners: ${changes}`);
await checkExactHeap('frames', frames);
assert.ok(frame < CLOCK_TIMES * 4 - 1, 'the clock ran out of times');
console.log('done');
