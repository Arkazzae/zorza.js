// Run by streaming.test.ts in a process of its own: once a grid of regions draws the levels its policy wants, updates
// allocate nothing as the camera moves about within the rings' hysteresis; and after bursts of loads and swaps, a
// collection does not cost update its optimised code (which would leave it unoptimised, allocating, for a while).

import { createCamera, lookAt, updateCamera } from '../../src/scene/camera.ts';
import { createWorldStreamer, distancePolicy, type StreamRegionDesc } from '../../src/scene/streaming.ts';
import { getHeapStatistics } from 'node:v8';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

// 16 × 16 tiles of 20 m; level 0 within 30 m, level 1 within 80 m, 2 within 400 m (every tile).
const regions: StreamRegionDesc[] = [];
for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) regions.push({ name: `t${x},${z}`, min: [x * 20, 0, z * 20], max: [x * 20 + 20, 10, z * 20 + 20], levels: 3 });
const drawn = new Int8Array(regions.length).fill(-1);
const streamer = createWorldStreamer<number>({
  regions,
  policy: distancePolicy([30, 80, 400], 1.5),
  source: { load: (_region, level) => Promise.resolve(level), uploadBytes: () => 1 },
  // Published at once, as the scene would between frames.
  target: { show: (r, l) => { drawn[r] = l; return Promise.resolve(); }, hide: (r) => { drawn[r] = -1; return Promise.resolve(); } },
  maxLoads: 1024, startsPerUpdate: 1024, uploadBytesPerUpdate: 1e12,
});
const cam = createCamera();
const at = (k: number): void => {
  // A small circle about the grid's centre: within every held level's hysteresis.
  const a = (k % 360) * (Math.PI / 180);
  lookAt(cam, 160 + Math.cos(a) * 2, 5, 160 + Math.sin(a) * 2, 160, 5, 200);
  updateCamera(cam, 16 / 9);
};
// Settle: around the whole circle, every tile loads and publishes the finest level it wants anywhere on it (promise
// handlers run between these awaits); after that, the rings' hysteresis holds each one.
for (let round = 0; round < 2; round++) {
  for (let k = 0; k < 360; k += 5) {
    at(k);
    streamer.update(cam, 1080, 1 / 60);
    await new Promise((r) => setImmediate(r));
  }
}
if (streamer.stats.loading + streamer.stats.waiting + streamer.stats.publishing !== 0) throw new Error(`not settled: ${JSON.stringify(streamer.stats)}`);
const settled = { ...streamer.stats };
// The loads and swaps above leave update's optimised code pointing at objects they made, which the collection before
// the measurement frees, and that discards the code (V8: "embedded weak objects cleared"). Collect once and run on
// until update is optimised again without them, as a game's first frames after its loading screen would.
(globalThis as { gc?: () => void }).gc?.();
for (let k = 0; k < 400_000; k++) {
  at(k);
  streamer.update(cam, 1080, 1 / 60);
}
checkFrameAllocations('streamer.update, every region at its level', (frames) => {
  for (let k = 0; k < frames; k++) {
    at(k);
    streamer.update(cam, 1080, 1 / 60);
  }
}, 4);
if (streamer.stats.loadsStarted !== settled.loadsStarted || streamer.stats.published !== settled.published) throw new Error('a region changed level during the probe');

// Loads never stop in a streaming game. After each burst (the camera moves 60 m along x and back, levels change, loads
// and swaps run), a collection, then the first frames: they allocate what the same loop without update allocates.
const gc = (globalThis as { gc: () => void }).gc;
const bytes = (): number => getHeapStatistics().total_allocated_bytes;
const steps = (cx: number, frames: number, withUpdate: boolean): void => {
  for (let k = 0; k < frames; k++) {
    const a = (k % 360) * (Math.PI / 180);
    lookAt(cam, cx + Math.cos(a) * 2, 5, 160 + Math.sin(a) * 2, cx, 5, 200);
    updateCamera(cam, 16 / 9);
    if (withUpdate) streamer.update(cam, 1080, 1 / 60);
  }
};
const extra: number[] = [];
for (let cycle = 0; cycle < 5; cycle++) {
  const cx = cycle % 2 === 0 ? 100 : 220, before = streamer.stats.loadsStarted;
  for (let k = 0; k < 360; k += 5) {
    steps(cx, 1, true);
    await new Promise((r) => setImmediate(r));
  }
  if (streamer.stats.loadsStarted === before) throw new Error(`cycle ${cycle}: no loads`);
  steps(cx, 20_000, false);
  gc();
  let t = bytes();
  steps(cx, 2_000, true);
  const withUpdate = (bytes() - t) / 2_000;
  gc();
  t = bytes();
  steps(cx, 2_000, false);
  // The first cycle compiles update for the first time.
  if (cycle > 0) extra.push(withUpdate - (bytes() - t) / 2_000);
}
// With its optimised code thrown away at each collection, update allocated 140 to 250 B a frame more here (about 1 B a
// region); kept, a few B, with an occasional spike from a recompilation, hence the median of four cycles.
extra.sort((x, y) => x - y);
const median = (extra[1] + extra[2]) / 2;
if (median > 64) throw new Error(`after loads and a collection, update allocated ${median.toFixed(1)} B/frame more (median; ${extra.map((x) => x.toFixed(1)).join(', ')}): V8 discarded its optimised code?`);
