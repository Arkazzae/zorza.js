// World streaming's scheduler (src/scene/streaming.ts) against a source and a target the test settles by hand: the
// order loads start in and the budgets they keep to, a finer level delayed across frames while the coarser one keeps
// drawing, cancelling on reversal, a failed upload tried again, a teleport during a load and during a swap, and the
// distance policy's rings.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EngineError } from '../../src/core/assert.ts';
import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene/camera.ts';
import { createWorldStreamer, distancePolicy, heightPolicy, type StreamOptions, type StreamPolicy, type StreamRegionDesc, type WorldStreamer } from '../../src/scene/streaming.ts';

interface Deferred<T> { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void; settled: boolean }
function deferred<T>(): Deferred<T> {
  const d = { settled: false } as Deferred<T>;
  d.promise = new Promise<T>((res, rej) => {
    d.resolve = (v) => { d.settled = true; res(v); };
    d.reject = (e) => { d.settled = true; rej(e); };
  });
  return d;
}

/** Content is the tag of the load that made it. */
type Content = { region: number; level: number; bytes: number };

/** A source whose loads the test settles; a target whose steps publish when the test says. */
function world(regions: StreamRegionDesc[], policy: StreamPolicy, extra: Partial<StreamOptions<Content>> = {}) {
  const loads: { region: number; level: number; signal: AbortSignal; d: Deferred<Content> }[] = [];
  const steps: { kind: 'show' | 'hide'; region: number; level: number; previous: number; signal: AbortSignal; d: Deferred<void> }[] = [];
  const changes: [number, number, number][] = [], errors: [number, number, string][] = [];
  const streamer = createWorldStreamer<Content>({
    regions, policy,
    source: {
      load(region, level, signal) {
        const d = deferred<Content>();
        loads.push({ region, level, signal, d });
        return d.promise;
      },
      uploadBytes: (c) => c.bytes,
    },
    target: {
      show(region, level, content, previous, signal) {
        assert.deepEqual([content.region, content.level], [region, level], 'the content of the load for this region and level');
        const d = deferred<void>();
        steps.push({ kind: 'show', region, level, previous, signal, d });
        signal.addEventListener('abort', () => { if (!d.settled) d.reject(new Error('aborted')); });
        return d.promise;
      },
      hide(region, level, signal) {
        const d = deferred<void>();
        steps.push({ kind: 'hide', region, level, previous: level, signal, d });
        signal.addEventListener('abort', () => { if (!d.settled) d.reject(new Error('aborted')); });
        return d.promise;
      },
    },
    onChange: (r, l, p) => changes.push([r, l, p]),
    onError: (r, l, e) => errors.push([r, l, (e as Error).message]),
    ...extra,
  });
  // update() takes the step since the last update; the tests say when each update happens.
  let last: number | null = null;
  const tick = (camera: Camera, time: number): void => {
    streamer.update(camera, 1080, last === null ? 0 : time - last);
    last = time;
  };
  return { streamer, loads, steps, changes, errors, tick };
}

/** Lets every settled promise's handlers run. */
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Rooms 10 m long in a row down −Z, 4 m wide and tall: room k spans z from −10k to −10(k + 1). */
function rooms(count: number, levels = 2): StreamRegionDesc[] {
  return Array.from({ length: count }, (_, k) => ({ name: `room${k}`, min: [-2, 0, -10 * (k + 1)], max: [2, 4, -10 * k], levels }));
}

/** A camera at height 2 looking down −Z from z. */
function cameraAt(z: number, x = 0): Camera {
  const cam = createCamera({ fovY: 1.2, near: 0.1 });
  lookAt(cam, x, 2, z, x, 2, z - 1);
  updateCamera(cam, 16 / 9);
  return cam;
}

const loadOf = (w: ReturnType<typeof world>, region: number, level: number) => w.loads.findLast((l) => l.region === region && l.level === level)!;

test('loads start most urgent first, within the loads at once and the loads per update', async () => {
  // Level 0 within 12 m, level 1 within 30 m: from z = 1, rooms 0 and 1 get level 0, room 2 level 1.
  const w = world(rooms(5), distancePolicy([12, 30]), { maxLoads: 2, startsPerUpdate: 1 });
  const cam = cameraAt(1);
  w.tick(cam, 0);
  // Visible holes first, nearest first; one per update, two at once.
  assert.deepEqual(w.loads.map((l) => [l.region, l.level]), [[0, 0]]);
  w.tick(cam, 0.016);
  w.tick(cam, 0.033);
  w.tick(cam, 0.05);
  assert.deepEqual(w.loads.map((l) => [l.region, l.level]), [[0, 0], [1, 0]], 'two at once at most');
  assert.deepEqual([w.streamer.stats.loading, w.streamer.stats.drawn], [2, 0]);
  // One finishes: the third starts.
  w.loads[0].d.resolve({ region: 0, level: 0, bytes: 1 });
  await settle();
  w.tick(cam, 0.066);
  assert.deepEqual(w.loads.map((l) => [l.region, l.level]), [[0, 0], [1, 0], [2, 1]]);
  assert.deepEqual([w.streamer.pending(0), w.streamer.drawn(0)], [0, -1]);
  // Rooms 3 and 4 are beyond 30 m: nothing for them.
  assert.equal(w.streamer.region('room4'), 4);
  assert.throws(() => w.streamer.region('attic'), (e: Error) => e instanceof EngineError && /no region is named 'attic'/.test(e.message));
  // Destroying aborts the loads still running; the finished one has nothing left to abort.
  w.streamer.destroy();
  assert.deepEqual(w.loads.map((l) => l.signal.aborted), [false, true, true]);
});

test('visible regions with nothing drawn go before visible ones being refined, then approached ones, then the rest', async () => {
  // The camera looks down −Z from z ≈ 1 and walks toward +Z. 'here' is visible and draws level 1; 'ahead' is visible
  // with nothing drawn; 'behind' is out of view, 17 m off, and approached; 'side' is out of view, 12 m off, and not.
  const regions: StreamRegionDesc[] = [
    { name: 'here', min: [-2, 0, -10], max: [2, 4, 0], levels: 2 },
    { name: 'ahead', min: [-2, 0, -20], max: [2, 4, -10], levels: 2 },
    { name: 'side', min: [12, 0, 0], max: [16, 4, 10], levels: 2 },
    { name: 'behind', min: [-2, 0, 20], max: [2, 4, 30], levels: 2 },
  ];
  let ready = false;
  const policy: StreamPolicy = (v) => (!ready ? (v.region === 0 ? 1 : -1) : v.region === 0 ? 0 : 1);
  const w = world(regions, policy, { startsPerUpdate: 1, maxLoads: 8 });
  w.tick(cameraAt(1), 0);
  loadOf(w, 0, 1).d.resolve({ region: 0, level: 1, bytes: 10 });
  await settle();
  w.tick(cameraAt(1), 0.1);
  w.steps[0].d.resolve();
  await settle();
  assert.equal(w.streamer.drawn(0), 1);
  ready = true;
  for (let k = 1; k <= 4; k++) w.tick(cameraAt(1 + k * 0.1), 0.1 + k * 0.1);
  assert.deepEqual(w.loads.slice(1).map((l) => regions[l.region].name), ['ahead', 'here', 'behind', 'side']);
});

test('a finer level loads over several frames while the coarser one keeps drawing, then swaps in one step', async () => {
  const w = world(rooms(1), distancePolicy([5, 30]));
  // From 20 m away the room wants level 1.
  w.tick(cameraAt(20), 0);
  loadOf(w, 0, 1).d.resolve({ region: 0, level: 1, bytes: 100 });
  await settle();
  w.tick(cameraAt(20), 0.1);
  assert.deepEqual(w.steps.map((s) => [s.kind, s.level, s.previous]), [['show', 1, -1]]);
  w.steps[0].d.resolve();
  await settle();
  assert.deepEqual(w.changes, [[0, 1, -1]]);
  // Walk in: level 0 is wanted, and its load takes ten frames; level 1 draws on every one of them.
  let t = 0.1, z = 20;
  for (let f = 0; f < 10; f++) {
    w.tick(cameraAt((z -= 1.8)), (t += 1 / 60));
    await settle();
    assert.equal(w.streamer.drawn(0), 1, `frame ${f}: the coarser level draws`);
  }
  assert.equal(w.streamer.pending(0), 0);
  loadOf(w, 0, 0).d.resolve({ region: 0, level: 0, bytes: 100 });
  await settle();
  w.tick(cameraAt(z), (t += 1 / 60));
  // The swap replaces level 1 in its own step; until the target publishes it, level 1 still draws.
  assert.deepEqual(w.steps.map((s) => [s.kind, s.level, s.previous]), [['show', 1, -1], ['show', 0, 1]]);
  for (let f = 0; f < 3; f++) {
    w.tick(cameraAt(z), (t += 1 / 60));
    assert.equal(w.streamer.drawn(0), 1);
  }
  w.steps[1].d.resolve();
  await settle();
  assert.equal(w.streamer.drawn(0), 0);
  assert.deepEqual(w.changes, [[0, 1, -1], [0, 0, 1]]);
  assert.equal(w.steps.filter((s) => s.kind === 'hide').length, 0, 'nothing was hidden on the way');
});

test('turning back cancels the finer level: its load aborts, and a result that comes anyway is dropped', async () => {
  const w = world(rooms(1), distancePolicy([5, 30], 1.1));
  w.tick(cameraAt(20), 0);
  loadOf(w, 0, 1).d.resolve({ region: 0, level: 1, bytes: 1 });
  await settle();
  w.tick(cameraAt(20), 0.1);
  w.steps[0].d.resolve();
  await settle();
  w.tick(cameraAt(4), 0.2);
  const fine = loadOf(w, 0, 0);
  assert.equal(fine.signal.aborted, false);
  // Back out past 5.5 m (5 m × 1.1): level 1 is what is wanted again, and it draws already.
  w.tick(cameraAt(7), 0.3);
  assert.equal(fine.signal.aborted, true);
  assert.deepEqual([w.streamer.pending(0), w.streamer.stats.loadsCancelled], [-1, 1]);
  fine.d.resolve({ region: 0, level: 0, bytes: 1 });
  await settle();
  w.tick(cameraAt(7), 0.4);
  assert.equal(w.streamer.stats.lateResults, 1);
  assert.equal(w.steps.length, 1, 'the late level is never shown');
  assert.equal(w.streamer.drawn(0), 1);
  // A level loaded and waiting for the byte budget is dropped the same way.
  const w2 = world(rooms(2), () => 0, { uploadBytesPerUpdate: 10, startsPerUpdate: 2 });
  w2.tick(cameraAt(1), 0);
  loadOf(w2, 0, 0).d.resolve({ region: 0, level: 0, bytes: 10 });
  loadOf(w2, 1, 0).d.resolve({ region: 1, level: 0, bytes: 10 });
  await settle();
  w2.tick(cameraAt(1), 0.1);
  assert.deepEqual(w2.steps.map((s) => s.region), [0], 'one of the two within the budget');
  assert.equal(w2.streamer.stats.waiting, 1);
});

test('a failed upload leaves the drawn level, and is tried again after a delay that doubles', async () => {
  const w = world(rooms(1), () => 0, { retryDelay: 0.5, retryMax: 1.5 });
  let t = 0;
  w.tick(cameraAt(1), t);
  const tries = async (): Promise<number> => {
    let n = 0;
    for (const l of w.loads) if (!l.d.settled) { l.d.resolve({ region: 0, level: 0, bytes: 1 }); n++; }
    await settle();
    return n;
  };
  await tries();
  w.tick(cameraAt(1), (t += 0.01));
  // The upload fails: nothing is drawn, nothing is tried for 0.5 s.
  w.steps[0].d.reject(new Error('device lost the buffer'));
  await settle();
  assert.deepEqual(w.errors, [[0, 0, 'device lost the buffer']]);
  assert.equal(w.streamer.drawn(0), -1);
  for (const dt of [0.1, 0.2, 0.15]) {
    w.tick(cameraAt(1), (t += dt));
    assert.equal(w.loads.length, 1, `nothing new ${t.toFixed(2)} s in`);
  }
  w.tick(cameraAt(1), (t += 0.1));
  assert.equal(w.loads.length, 2, 'tried again after 0.5 s');
  // The load fails this time: the next wait is 1 s, then 1.5 s at most.
  w.loads[1].d.reject(new Error('404'));
  await settle();
  w.tick(cameraAt(1), (t += 0.9));
  assert.equal(w.loads.length, 2);
  w.tick(cameraAt(1), (t += 0.2));
  assert.equal(w.loads.length, 3);
  w.loads[2].d.reject(new Error('404'));
  await settle();
  w.tick(cameraAt(1), (t += 1.45));
  assert.equal(w.loads.length, 3);
  w.tick(cameraAt(1), (t += 0.1));
  assert.equal(w.loads.length, 4, 'after retryMax');
  await tries();
  w.tick(cameraAt(1), (t += 0.01));
  w.steps.at(-1)!.d.resolve();
  await settle();
  assert.equal(w.streamer.drawn(0), 0);
  assert.equal(w.streamer.stats.failures, 3);
});

test('a success starts the delay over, and a failed release is tried again after it too', async () => {
  let wanted = 0;
  const w = world(rooms(1), () => wanted, { retryDelay: 0.5, retryMax: 8 });
  let t = 0;
  w.tick(cameraAt(1), t);
  w.loads[0].d.reject(new Error('first'));
  await settle();
  w.tick(cameraAt(1), (t += 0.6));
  w.loads[1].d.reject(new Error('second'));
  await settle();
  w.tick(cameraAt(1), (t += 1.1));
  w.loads[2].d.resolve({ region: 0, level: 0, bytes: 1 });
  await settle();
  w.tick(cameraAt(1), (t += 0.01));
  w.steps[0].d.resolve();
  await settle();
  assert.equal(w.streamer.drawn(0), 0);
  // Two failures, then a success: the next failure waits 0.5 s, not 2.
  wanted = -1;
  w.tick(cameraAt(1), (t += 0.01));
  assert.deepEqual(w.steps.map((s) => s.kind), ['show', 'hide']);
  w.steps[1].d.reject(new Error('release failed'));
  await settle();
  w.tick(cameraAt(1), (t += 0.4));
  assert.equal(w.steps.length, 2, 'not before 0.5 s');
  w.tick(cameraAt(1), (t += 0.15));
  assert.deepEqual(w.steps.map((s) => s.kind), ['show', 'hide', 'hide']);
  w.steps[2].d.resolve();
  await settle();
  assert.equal(w.streamer.drawn(0), -1);
  assert.deepEqual(w.changes, [[0, 0, -1], [0, -1, 0]]);
});

test('a teleport aborts loads, gives up swaps not yet published, releases what was drawn, and late results never show', async () => {
  const w = world(rooms(3), distancePolicy([12, 30]), { startsPerUpdate: 4 });
  w.tick(cameraAt(1), 0);
  // Room 0 publishes level 0; room 1's level 0 is loaded and its swap started; room 2's load is still running.
  loadOf(w, 0, 0).d.resolve({ region: 0, level: 0, bytes: 1 });
  loadOf(w, 1, 0).d.resolve({ region: 1, level: 0, bytes: 1 });
  await settle();
  w.tick(cameraAt(1), 0.1);
  w.steps.find((s) => s.region === 0)!.d.resolve();
  await settle();
  const swap = w.steps.find((s) => s.region === 1)!, running = loadOf(w, 2, 1);
  assert.deepEqual([w.streamer.drawn(0), w.streamer.pending(1), w.streamer.pending(2)], [0, 0, 1]);
  // Teleport 1 km away.
  w.tick(cameraAt(1, 1000), 0.2);
  assert.ok(running.signal.aborted, 'the running load aborts');
  assert.ok(swap.signal.aborted, 'the swap not yet published is given up');
  assert.deepEqual(w.steps.filter((s) => s.kind === 'hide').map((s) => [s.region, s.level]), [[0, 0]]);
  w.steps.find((s) => s.kind === 'hide')!.d.resolve();
  running.d.resolve({ region: 2, level: 1, bytes: 1 });
  await settle();
  w.tick(cameraAt(1, 1000), 0.3);
  assert.deepEqual([0, 1, 2].map((r) => w.streamer.drawn(r)), [-1, -1, -1]);
  assert.equal(w.steps.filter((s) => s.kind === 'show').length, 2, 'the late load is never shown');
  assert.deepEqual([w.streamer.stats.publishesCancelled, w.streamer.stats.lateResults], [1, 1]);
  // A swap the target publishes although it was given up counts as published, and is then released.
  const w2 = world(rooms(1), distancePolicy([12, 30]));
  w2.tick(cameraAt(1), 0);
  loadOf(w2, 0, 0).d.resolve({ region: 0, level: 0, bytes: 1 });
  await settle();
  w2.tick(cameraAt(1), 0.1);
  const stubborn = w2.steps[0];
  stubborn.d.resolve();
  w2.tick(cameraAt(1, 1000), 0.2);
  await settle();
  assert.equal(w2.streamer.drawn(0), 0);
  w2.tick(cameraAt(1, 1000), 0.3);
  assert.deepEqual(w2.steps.map((s) => [s.kind, s.level]), [['show', 0], ['hide', 0]]);
  // Coming back before a release publishes gives the release up: the level keeps drawing.
  w2.tick(cameraAt(1), 0.4);
  assert.ok(w2.steps[1].signal.aborted);
  await settle();
  assert.equal(w2.streamer.drawn(0), 0);
});

test('the byte budget passes one region per update whatever its size, and records the largest handed over', async () => {
  const w = world(rooms(3), () => 0, { uploadBytesPerUpdate: 8, startsPerUpdate: 3 });
  w.tick(cameraAt(1), 0);
  const sizes = [5, 5, 20];
  w.loads.forEach((l, k) => l.d.resolve({ region: l.region, level: 0, bytes: sizes[k] }));
  await settle();
  const shown = (): number[] => w.steps.map((s) => s.region);
  w.tick(cameraAt(1), 0.1);
  assert.deepEqual(shown(), [0], '5 B, then 5 more would pass 8');
  w.tick(cameraAt(1), 0.2);
  assert.deepEqual(shown(), [0, 1]);
  w.tick(cameraAt(1), 0.3);
  assert.deepEqual(shown(), [0, 1, 2], '20 B alone');
  assert.deepEqual([w.streamer.stats.bytesHandedOver, w.streamer.stats.worstUpdateBytes], [30, 20]);
  // Drawn bytes count what is published: each swap replaces its region's bytes, a release takes them away.
  assert.equal(w.streamer.stats.drawnBytes, 0, 'nothing published yet');
  w.steps[0].d.resolve();
  w.steps[1].d.resolve();
  await settle();
  assert.equal(w.streamer.stats.drawnBytes, 10);
  w.steps[2].d.resolve();
  await settle();
  assert.deepEqual([w.streamer.stats.drawnBytes, w.streamer.stats.peakDrawnBytes], [30, 30]);
});

test('drawn bytes follow swaps and releases, and the peak stays', async () => {
  let wanted = 1;
  const w = world(rooms(1), () => wanted);
  const step = async (t: number, bytes: number): Promise<void> => {
    w.tick(cameraAt(1), t);
    for (const l of w.loads) if (!l.d.settled) l.d.resolve({ region: l.region, level: l.level, bytes });
    await settle();
    w.tick(cameraAt(1), t + 0.01);
    for (const s of w.steps) if (!s.d.settled) s.d.resolve();
    await settle();
  };
  await step(0, 100);
  assert.deepEqual([w.streamer.stats.drawnBytes, w.streamer.stats.peakDrawnBytes], [100, 100]);
  wanted = 0;
  await step(1, 400);
  assert.deepEqual([w.streamer.stats.drawnBytes, w.streamer.stats.peakDrawnBytes], [400, 400], 'the finer level replaces the coarser');
  wanted = -1;
  await step(2, 0);
  assert.deepEqual([w.streamer.stats.drawnBytes, w.streamer.stats.peakDrawnBytes], [0, 400]);
});

test('the distance policy: rings per level, hysteresis on the way out, nothing beyond the last ring', () => {
  const policy = distancePolicy([10, 40], 1.25);
  const v = (distance: number, drawn = -1, pending = -1, levels = 2) =>
    policy({ region: 0, levels, visible: true, distance, height: 100, approach: 0, drawn, pending });
  assert.deepEqual([v(0), v(10), v(10.1), v(40), v(40.1)], [0, 0, 1, 1, -1]);
  // Held at level 0 out to 12.5 m, at level 1 out to 50 m; a finer level is taken as soon as it is in range.
  assert.deepEqual([v(12, 0), v(13, 0), v(49, 1), v(51, 1), v(5, 1), v(45, -1, 1)], [0, 1, 1, -1, 0, 1]);
  // A region with one level keeps it within the first ring only.
  assert.deepEqual([v(9, -1, -1, 1), v(11, -1, -1, 1), v(12, 0, -1, 1)], [0, -1, 0]);
  assert.throws(() => distancePolicy([]), /one distance per level/);
  assert.throws(() => distancePolicy([10, 5]), /ascending/);
  assert.throws(() => distancePolicy([10], 0.5), /keep is 0\.5/);
});

test('bad regions, options, policy answers and update arguments are refused, naming what is wrong', () => {
  const ok = { source: { load: async () => 0, uploadBytes: () => 0 }, target: { show: async () => {}, hide: async () => {} }, policy: () => -1 };
  const refused = (o: Partial<StreamOptions<number>>, message: RegExp): void =>
    assert.throws(() => createWorldStreamer<number>({ regions: [], ...ok, ...o } as StreamOptions<number>), (e: Error) => e instanceof EngineError && message.test(e.message), message.source);
  refused({ regions: [{ name: 'a', min: [0, 0, 0], max: [1, 1, 1] }, { name: 'a', min: [0, 0, 0], max: [1, 1, 1] }] }, /regions\[1\]: the name 'a' is also regions\[0\]'s/);
  refused({ regions: [{ name: 'b', min: [0, 2, 0], max: [1, 1, 1] }] }, /regions\[0\] \('b'\): min and max must be finite corners with min ≤ max/);
  refused({ regions: [{ name: 'c', min: [0, 0, 0], max: [1, 1, 1], levels: 0 }] }, /regions\[0\]\.levels must be a whole number from 1 to 255, not 0/);
  refused({ maxLoads: 0 }, /maxLoads must be a whole number from 1/);
  refused({ uploadBytesPerUpdate: -1 }, /uploadBytesPerUpdate must be a positive number/);
  refused({ policy: 3 as never }, /policy must be a function/);
  const s = createWorldStreamer<number>({ regions: [{ name: 'd', min: [0, 0, 0], max: [1, 1, 1], levels: 2 }], ...ok, policy: () => 2 });
  const cam = cameraAt(0);
  assert.throws(() => s.update(cam, 1080, 1 / 60), /the policy gave 2 for region 0 \('d'\), which has levels 0 to 1 \(or −1 for none\)/);
  const t = createWorldStreamer<number>({ regions: [], ...ok });
  t.update(cam, 1080, 1 / 60);
  assert.throws(() => t.update(cam, 1080, -0.5), /dt -0\.5 is not a step of zero or more seconds/);
  assert.throws(() => t.update(cam, 1080, NaN), /dt NaN/);
  assert.throws(() => t.update(cam, 0, 1 / 60), /viewportHeight 0/);
  assert.throws(() => t.drawn(3), /no region 3 \(there are 0\)/);
  t.destroy();
  assert.throws(() => t.update(cam, 1080, 1 / 60), /destroyed/);
});

test('updates allocate nothing while the regions stay as they are', () => {
  const script = fileURLToPath(new URL('./streaming-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug', '--trace-turbo-inlining'];
  const run = spawnSync(process.execPath, [...flags, script], { encoding: 'utf8', timeout: 240_000, maxBuffer: 256 * 1024 * 1024 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.signal || 'streaming allocation probe failed');
  // What the actions make must stay out of update's optimised code (streaming.ts, act): the probe's measurement after a
  // collection depends on how soon V8 compiles update again; what V8 inlines does not.
  const inlined = run.stdout.split('\n').filter((l) => /^Inlining .* into .*<SharedFunctionInfo update>/.test(l));
  assert.ok(inlined.length > 0, 'V8 traced no inlining into update: has its trace format changed?');
  assert.deepEqual(inlined.filter((l) => /<SharedFunctionInfo (act|AbortController|Promise|resolve)>/.test(l)), []);
});

export type { WorldStreamer };

test('the height policy: levels by projected pixels, a hysteresis band per transition, released below a height', () => {
  const policy = heightPolicy({ switchDown: [200, 60], switchUp: [240, 72], releaseBelow: 10, loadAbove: 14 });
  const v = (height: number, drawn = -1, pending = -1, levels = 3) => policy({ region: 0, levels, visible: true, distance: 0, height, approach: 0, drawn, pending });
  // Nothing held: the level for the height, nothing at or below 14 px.
  assert.deepEqual([v(500), v(150), v(30), v(14), v(15)], [0, 1, 2, -1, 2]);
  // Held at 1: stays between 60 and 240 px; finer above 240, coarser below 60.
  assert.deepEqual([v(230, 1), v(241, 1), v(65, 1), v(59, 1)], [1, 0, 1, 2]);
  // Held at 0 down to 200 px; at 2 up to 72; released below 10 px, and kept between 10 and 14.
  assert.deepEqual([v(201, 0), v(199, 0), v(70, 2), v(73, 2), v(9, 2), v(12, 2)], [0, 1, 2, 1, -1, 2]);
  // A region with fewer levels stops at its coarsest; pending counts as held; Infinity (inside) is the finest.
  assert.deepEqual([v(30, -1, -1, 2), v(230, -1, 1), v(Infinity, 2)], [1, 1, 0]);
  assert.equal(heightPolicy({ switchDown: [100], switchUp: [120] })({ region: 0, levels: 2, visible: false, distance: 1e6, height: 0, approach: 0, drawn: 1, pending: -1 }), 1, 'never released by default');
  assert.throws(() => heightPolicy({ switchDown: [100], switchUp: [90] }), /switchUp\[0\] is 90, not above switchDown\[0\] \(100\)/);
  assert.throws(() => heightPolicy({ switchDown: [100, 120], switchUp: [130, 140] }), /switchDown\[1\] \(120\) is not below switchDown\[0\] \(100\)/);
  assert.throws(() => heightPolicy({ switchDown: [100], switchUp: [120], releaseBelow: 10, loadAbove: 5 }), /loadAbove \(5\) must be at or above releaseBelow \(10\)/);
});
