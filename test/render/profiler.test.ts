import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createFrameQueue } from '../../src/engine-frame-queue.ts';
import { createStats } from '../../src/render/stats.ts';
import type { RenderBackend } from '../../src/render/backend.ts';
import { display, percentiles, playback, profiler } from '../../examples/profiler-check/profiler.ts';

test('saved diagnostic clock and GPU trace reproduces caller, engine, cadence and deduplicated GPU ranks', () => {
  const trace = JSON.parse(readFileSync(new URL('./profiler-trace.json', import.meta.url), 'utf8'));
  const p = profiler(), s = createStats();
  s.timestampQuery = true;
  for (const [now, wall, cpu, frame, view, gpu] of trace.frames) {
    s.frame++;
    s.cpuMs.total = cpu;
    s.gpuSampleFrame = frame;
    s.gpuSampleView = view;
    s.gpuMs.total = gpu;
    p.record(now, wall, s);
  }
  for (const key of ['intervalMs', 'wallMs', 'cpuMs', 'gpuMs'] as const) {
    assert.deepEqual(percentiles(p.rows, key), trace.expected[key]);
  }
  assert.equal(p.rows[2].arrivedOn, 6); // out of order after source frame 4
  assert.equal(p.rows[3].readback, 'stale');
  assert.equal(p.rows[6].gpuMs, null); // a readback for another view
  assert.equal(p.rows[8].readback, 'stale');
  assert.equal(p.rows[19].readback, 'missing');
  assert.equal(p.rows.at(-1)!.gpuMs, null); // latest draw is still in flight
});

test('a late readback cannot cross cuts or overwrite a view, zero and absent timestamps show a dash', () => {
  const p = profiler(), s = createStats();
  s.drawCalls = 3; s.triangles = 820; s.clusterEntries = 85;
  s.gpuSampleView = 0; s.gpuSampleFrame = 15; s.gpuMs.total = 4;
  s.frame = 15;
  const first = p.record(33, 1, s);
  assert.deepEqual([first.drawCalls, first.triangles, first.lightClusterEntries, first.geometryClusters], [3, 820, 85, null]);
  assert.equal(first.readback, 'missing');
  assert.equal(display(percentiles(p.rows, 'gpuMs').p50), '—');
  p.reset();
  s.timestampQuery = true; s.frame++;
  const current = p.record(900, 2, s, 1, 24);
  assert.deepEqual([current.intervalMs, current.readback, current.geometryClusters], [null, 'stale', 24]);
  s.gpuSampleFrame = 16; s.frame++;
  assert.equal(p.record(916, 1, s, 1).readback, 'stale');
  s.gpuSampleView = 1; s.gpuMs.total = 0; s.frame++;
  assert.equal(p.record(932, 1, s, 1).readback, 'missing');
  s.gpuMs.total = 0.375; s.frame++;
  assert.equal(p.record(948, 1, s, 1).readback, 'fresh');
  assert.equal(current.gpuMs, 0.375);
  for (let i = 0; i < 240; i++) { s.frame++; p.record(964 + 16 * i, 1, s); }
  assert.equal(p.rows.length, 240);
  assert.equal(percentiles(p.rows, 'gpuMs').count, 0);
});

test('ordinary animation timestamps survive hidden pauses, time jumps, backwards seeks and pacing changes', () => {
  const s = createStats(), times: number[][] = [];
  let wall = 0;
  const player = playback(undefined, (elapsed, t) => {
    times.push([elapsed, t]); s.frame++; wall += 3; s.cpuMs.total = 1;
    return s;
  }, () => wall);
  player.step(90); player.step(106);
  assert.equal(player.step(103), false);
  assert.equal(player.step(NaN), false);
  player.pause(true);
  assert.equal(player.step(1500), false);
  player.hide(true);
  player.pause(false);
  assert.equal(player.step(3000), false);
  player.hide(false);
  player.step(3250);
  player.seek(2);
  player.step(3267);
  player.pace(25);
  player.step(3390);
  assert.equal(player.step(3406), false);
  player.step(3424);
  assert.deepEqual(times, [[0, 0], [16, 16], [16, 16], [16, 2], [16, 2], [50, 36]]);
  assert.deepEqual(player.profile.rows.map(r => [r.intervalMs, r.wallMs, r.cpuMs]), [[null, 3, 1], [34, 3, 1]]);
  player.reset();
  assert.equal(player.profile.rows.length, 0);
});

test('back-pressure skips a submission without breaking the clock and teardown prevents resubmission', async () => {
  const done: Array<() => void> = [];
  const gpu = { lost: false, device: { lost: new Promise(() => {}), queue: {
    onSubmittedWorkDone: () => new Promise<void>(resolve => done.push(resolve)),
  } } };
  const q = createFrameQueue({ backend: 'webgpu', gpu } as unknown as RenderBackend), s = createStats();
  const player = playback(q, () => { s.frame++; return s; });
  assert.equal(player.step(120), true);
  assert.equal(player.step(136), true);
  assert.equal(player.step(152), false);
  assert.equal(q.pending, 2);
  assert.equal(player.time, 16);
  done[0]();
  await Promise.resolve();
  assert.equal(player.step(168), true);
  assert.equal(player.time, 48);
  assert.equal(player.profile.rows[2].intervalMs, 32);
  q.destroy();
  await Promise.resolve();
  assert.equal(player.stopped, true);
  assert.equal(player.step(184), false);
  assert.equal(q.pending, 0);
});

test('when fences fail after drawing, ordinary animation frames resume with a clean window', async () => {
  const s = createStats();
  const player = playback({
    available: true, pending: 0,
    trySubmit(draw) { draw(); return Promise.resolve('unavailable'); },
  }, () => { s.frame++; return s; });
  player.step(0);
  await Promise.resolve();
  assert.equal(player.profile.rows.length, 0);
  player.step(16);
  player.step(32);
  await Promise.resolve();
  assert.equal(s.frame, 3);
  assert.equal(player.profile.rows.length, 2);
  assert.equal(player.profile.rows[1].intervalMs, 16);
});
