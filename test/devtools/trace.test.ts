import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CPU_PHASES, createTrace, exportTrace, GPU_PASSES, findSpike, nearbyOrdinary, readTrace, statistics, summarize, type Trace,
  analyzeScene,
} from '../../src/devtools/index.ts';
import { createStats } from '../../src/render/stats.ts';

const fixture = JSON.parse(readFileSync(new URL('../render/profiler-trace.json', import.meta.url), 'utf8')) as {
  frames: [number, number, number, number, number | null, number][];
  expected: Record<'intervalMs' | 'wallMs' | 'cpuMs' | 'gpuMs', { count: number; p50: number; p95: number; p99: number }>;
};

/** Feeds the saved trace as an engine would: one more readback for every row that carries a result. */
function replay(): Trace {
  const trace = createTrace(), s = createStats();
  s.timestampQuery = true;
  for (const [now, wall, cpu, frame, view, gpu] of fixture.frames) {
    s.frame++;
    s.cpuMs.total = cpu;
    if (frame > 0) s.gpuSamples++;
    s.gpuSampleFrame = frame;
    s.gpuSampleView = view;
    s.gpuMs.total = gpu;
    trace.record(now, s, 0, wall);
  }
  return trace;
}

const ranks = (s: { count: number; p50: number | null; p95: number | null; p99: number | null }) =>
  ({ count: s.count, p50: s.p50, p95: s.p95, p99: s.p99 });

test('the saved trace reproduces the interval, caller, CPU and GPU ranks, and its export does too', () => {
  const trace = replay();
  for (const rows of [trace.frames(), readTrace(exportTrace(trace)).frames]) {
    const s = statistics(rows);
    assert.deepEqual(ranks(s.interval), { count: 27, p50: 17, p95: 33, p99: 83 });
    assert.deepEqual(ranks(s.caller), fixture.expected.wallMs);
    // The fixture's expected values use the engine's rank floor(n × p). For the CPU median of 28 samples that takes the
    // 15th (3); the nearest rank is the 14th: seven 1s and seven 2s.
    assert.deepEqual(ranks(s.cpu.total), { ...fixture.expected.cpuMs, p50: 2 });
    assert.deepEqual(ranks(s.gpu), fixture.expected.gpuMs);
  }
  // Frame 4 arrives before frame 3; both reach their own rows.
  assert.deepEqual([trace.at(3).gpuMs, trace.at(3).arrivedOn, trace.at(2).gpuMs, trace.at(2).arrivedOn], [7, 5, 1, 6]);
  // Frames 2 and 4 come twice, one result is for view 1, which no row has, and the last draw is still in flight.
  assert.deepEqual(trace.counters, { expired: 0, duplicate: 2, dropped: 1 });
  assert.equal(trace.at(6).gpuMs, null);
  assert.equal(trace.at(27).gpuMs, null);
});

test('percentiles use the nearest rank, and missing values are not zeros', () => {
  const values = [null, 40, 10, 30, undefined, 20, NaN];
  // Ranks ceil(0.5 × 4) = 2, ceil(0.95 × 4) = 4: the 2nd and 4th of 10, 20, 30, 40.
  assert.deepEqual(summarize(values, 20), { count: 4, p50: 20, p95: 40, p99: 40, worst: 40, missed: 2 });
  assert.deepEqual(summarize([null, null], 20), { count: 0, p50: null, p95: null, p99: null, worst: null, missed: null });
  assert.equal(summarize([1]).missed, null);
  // 20 samples: rank 19, not 20, despite 0.95 × 20 rounding up in floating point.
  assert.equal(summarize(Array.from({ length: 20 }, (_, i) => i + 1)).p95, 19);
});

test('a full ring keeps the newest rows, and a result for an evicted row is counted as expired', () => {
  const trace = createTrace({ capacity: 4 }), s = createStats();
  for (let f = 1; f <= 6; f++) { s.frame = f; trace.record(f * 16, s); }
  assert.deepEqual(trace.frames().map(r => r.frame), [3, 4, 5, 6]);
  assert.equal(trace.length, 4);
  const sample = (frame: number, spanMs: number, view = 0, run = 1) => trace.sample({ run, frame, view, spanMs, arrivalFrame: 7 });
  assert.equal(sample(2, 5), 'expired');
  assert.equal(sample(3, 5), 'stored');
  assert.equal(sample(3, 6), 'duplicate');
  assert.equal(sample(4, 5, 1), 'dropped');
  assert.equal(sample(4, -1), 'dropped');
  assert.equal(sample(4, 5, 0, 2), 'dropped');
  assert.equal(trace.sample({ run: 1, frame: 4, view: 0, beginMs: 100, endMs: 108, spanMs: 8, arrivalFrame: 9 }), 'stored');
  assert.deepEqual(trace.counters, { expired: 1, duplicate: 1, dropped: 3 });
  const rows = trace.frames();
  assert.deepEqual(rows.map(r => r.gpuMs), [5, 8, null, null]);
  assert.deepEqual([rows[1].gpuBeginMs, rows[1].gpuEndMs, rows[1].arrivedOn], [100, 108, 9]);
  // A repeated row for one frame and view is refused.
  trace.record(200, s);
  assert.deepEqual([trace.length, trace.counters.duplicate], [4, 2]);
});

test('a new run drops late results of the old one, and clear empties everything', () => {
  const trace = createTrace(), s = createStats();
  s.timestampQuery = true;
  s.frame = 10;
  trace.record(160, s);
  trace.restart();
  s.frame = 11; s.gpuSamples = 1; s.gpuSampleFrame = 10; s.gpuSampleView = 0; s.gpuMs.total = 4;
  trace.record(900, s);
  assert.deepEqual([trace.run, trace.at(0).gpuMs, trace.at(1).gpuMs, trace.at(1).intervalMs, trace.counters.dropped], [2, null, null, null, 1]);
  trace.clear();
  assert.deepEqual([trace.length, trace.run, trace.counters.dropped, trace.skipped().length], [0, 3, 0, 0]);
});

test('GPU times stay missing without timers, a span of 0 is a time, and readbacks lost between records are counted', () => {
  const trace = createTrace(), s = createStats();
  s.gpuSampleFrame = 1; s.gpuSampleView = 0; s.gpuMs.total = 3;
  s.frame = 2;
  trace.record(16, s);
  assert.deepEqual([trace.at(0).gpuMs, statistics(trace.frames()).gpu.count, statistics(trace.frames()).gpu.p50], [null, 0, null]);
  trace.clear();
  s.timestampQuery = true; s.frame = 1; s.gpuSampleFrame = 0; s.gpuSampleView = null; s.gpuSamples = 0;
  trace.record(16, s);
  s.frame = 2; s.gpuSampleFrame = 1; s.gpuSampleView = 0; s.gpuMs.total = 0; s.gpuSamples = 1;
  trace.record(32, s);
  assert.deepEqual([trace.at(0).gpuMs, trace.counters.dropped], [0, 0]);
  s.frame = 3; trace.record(48, s);
  // Three more readbacks finished since, and stats hold only the last.
  s.frame = 4; s.gpuSampleFrame = 3; s.gpuMs.total = 6; s.gpuMs.main = 5; s.gpuSamples = 4;
  trace.record(64, s);
  assert.equal(trace.counters.dropped, 2);
  const row = trace.at(2);
  assert.deepEqual([row.gpuMs, row.gpuPassMs.main, row.gpuPassMs.bloom], [6, 5, null]);
  const file = readTrace(exportTrace(trace));
  assert.deepEqual(file.frames.map(f => f.gpuMs), [0, null, 6, null]);
  assert.equal(file.samples.gpu, 2);
  assert.deepEqual(file.frames.map(f => f.gpuPassMs.main), [null, null, 5, null]);
});

test('every CPU phase and GPU pass reaches its own field', () => {
  const trace = createTrace(), s = createStats();
  s.timestampQuery = true;
  CPU_PHASES.forEach((phase, i) => { s.cpuMs[phase] = i + 0.5; });
  s.frame = 1; trace.record(16, s);
  GPU_PASSES.forEach((pass, i) => { s.gpuMs[pass] = i + 1.5; });
  s.frame = 2; s.gpuSamples = 1; s.gpuSampleFrame = 1; s.gpuSampleView = 0; s.gpuMs.total = 9;
  trace.record(32, s);
  const row = trace.at(0);
  assert.deepEqual(row.cpuMs, Object.fromEntries(CPU_PHASES.map((p, i) => [p, i + 0.5])));
  assert.deepEqual(row.gpuPassMs, Object.fromEntries(GPU_PASSES.map((p, i) => [p, i + 1.5])));
});

test('marks, skipped callbacks, warm-up and a pause', () => {
  const trace = createTrace({ warmup: 1 }), s = createStats();
  const next = (now: number) => { s.frame++; trace.record(now, s); return trace.at(trace.length - 1); };
  s.renderScale = 1; s.width = 640; s.height = 360; s.pipelines = 10; s.textureBytes = 100; s.tier = 'medium';
  assert.deepEqual([next(0).marks, trace.at(0).warmup], [[], true]);
  trace.skip(16);
  trace.skip(24, 'app');
  trace.mark('cut');
  const second = next(33);
  assert.deepEqual([second.marks, second.skippedBefore, second.intervalMs, second.warmup], [['cut', 'queuePressure'], 2, 33, false]);
  assert.deepEqual(trace.skipped(), [{ run: 1, now: 16, reason: 'queue' }, { run: 1, now: 24, reason: 'app' }]);
  s.renderScale = 0.75;
  assert.deepEqual(next(50).marks, ['resolution']);
  s.pipelines = 11;
  assert.deepEqual(next(66).marks, ['compilation']);
  s.textureBytes = 400;
  assert.deepEqual(next(83).marks, ['upload']);
  s.textureBytes = 50;
  assert.deepEqual(next(99).marks, []);
  s.taa.historyFrames = 5;
  next(116);
  s.taa.historyFrames = 0;
  assert.deepEqual(next(133).marks, ['historyReset']);
  assert.equal(statistics(trace.frames()).frames, trace.length - 1);
  const length = trace.length, held = s.frame;
  s.timestampQuery = true;
  trace.paused = true;
  trace.skip(140);
  s.gpuSamples = 1; s.gpuSampleFrame = held; s.gpuSampleView = 0; s.gpuMs.total = 9;
  next(150);
  assert.deepEqual([trace.length, trace.at(length - 1).gpuMs, trace.skipped().length], [length, 9, 2]);
  trace.paused = false;
  assert.equal(next(400).intervalMs, null);
  assert.throws(() => trace.mark('nope' as 'cut'), /unknown mark/);
});

test('application spans add up per name and frame, count a nested start once, and are never summed together', () => {
  let time = 0;
  const trace = createTrace({ clock: () => time, maxSpans: 2 }), s = createStats();
  const next = () => { s.frame++; trace.record(s.frame * 16, s); return trace.at(trace.length - 1).spans; };
  next();
  const physics = trace.span('physics');
  time += 2;
  trace.span('physics');
  time += 3;
  physics.end();
  time += 1;
  physics.end();
  physics.end();
  const again = trace.span('physics');
  time += 4;
  again.end();
  assert.equal(again, physics);
  const anim = trace.span('animation');
  time += 5;
  anim.end();
  assert.deepEqual(next(), { physics: 10, animation: 5 });
  assert.deepEqual(next(), {});
  assert.deepEqual(trace.at(0).spans, {});
  assert.equal(statistics(trace.frames()).spans.physics.count, 1);
  assert.throws(() => trace.span('third'), /maxSpans/);
  assert.throws(() => trace.span(''), /needs a name/);
});

test('the views of one frame share its callback and CPU time, and each takes its own GPU result', () => {
  const trace = createTrace(), s = createStats();
  for (let f = 1; f <= 2; f++) {
    s.frame = f; s.cpuMs.total = 3;
    trace.record(f * 16, s, 0, 4);
    trace.record(f * 16, s, 1, 4);
  }
  assert.equal(trace.sample({ run: 1, frame: 1, view: 1, spanMs: 2, arrivalFrame: 2 }), 'stored');
  const rows = trace.frames();
  assert.deepEqual(rows.map(r => [r.view, r.intervalMs, r.callerMs, r.gpuMs]), [[0, null, 4, null], [1, null, null, 2], [0, 16, 4, null], [1, null, null, null]]);
  const stats = statistics(rows);
  assert.deepEqual([stats.frames, stats.cpu.total.count, stats.caller.count, stats.gpu.count], [2, 2, 2, 1]);
});

test('a spike is compared with the nearest ordinary row of its view', () => {
  const trace = createTrace(), s = createStats();
  const costs = [10, 10, 10, 50, 10];
  let now = 0;
  costs.forEach((cost, i) => {
    s.frame = i + 1;
    now += cost;
    if (i === 2) trace.mark('cut');
    trace.record(now, s);
  });
  const rows = trace.frames();
  assert.equal(findSpike(rows, 25), 3);
  // Row 2 carries a mark, so the next nearest is row 4.
  assert.equal(nearbyOrdinary(rows, 3, 25), 4);
  assert.equal(findSpike(rows, 60), -1);
  assert.equal(nearbyOrdinary(rows, 9, 25), -1);
});

test('readTrace refuses bad input by field', () => {
  const trace = replay();
  trace.meta.sceneHash = 'abc';
  const text = exportTrace(trace, { build: '1234', cameraTrack: 'orbit' });
  const file = readTrace(text);
  assert.deepEqual([file.meta.sceneHash, file.meta.build, file.meta.cameraTrack, file.meta.adapter], ['abc', '1234', 'orbit', null]);
  assert.deepEqual(file.samples, { frames: 28, interval: 27, caller: 28, cpu: 28, gpu: 23, skipped: 0 });
  assert.ok(file.instrumentation.includes('gpu-timestamps'));
  const spoiled = (change: (f: Record<string, any>) => void, expected: RegExp) => {
    const copy = JSON.parse(text) as Record<string, any>;
    change(copy);
    assert.throws(() => readTrace(copy), expected);
  };
  assert.throws(() => readTrace('{'), /not JSON/);
  assert.throws(() => readTrace('[]'), /trace must be an object/);
  spoiled(f => { f.format = 'other'; }, /trace\.format/);
  spoiled(f => { f.version = 2; }, /version 2/);
  spoiled(f => { f.units.duration = 'us'; }, /trace\.units\.duration/);
  for (const bad of [-1, NaN, Infinity]) spoiled(f => { f.frames[3].gpuMs = bad; }, /frames\[3\]\.gpuMs/);
  spoiled(f => { f.frames[3].gpuPassMs.main = 0; }, /frames\[3\]\.gpuPassMs\.main/);
  spoiled(f => { f.frames[3].intervalMs = -1; }, /frames\[3\]\.intervalMs/);
  spoiled(f => { delete f.frames[0].cpuMs.cull; }, /cpuMs\.cull/);
  spoiled(f => { f.frames[0].marks = ['jump']; }, /marks\[0\]/);
  spoiled(f => { f.frames[1].frame = f.frames[0].frame; }, /repeats run, frame and view/);
  spoiled(f => { f.samples.gpu = 28; }, /trace\.samples\.gpu is 28, the rows have 23/);
  assert.throws(() => createTrace({ capacity: 0 }), /capacity/);
  assert.throws(() => createTrace({ warmup: 1.5 }), /warmup/);
  assert.throws(() => trace.at(28), /out of range/);
});

test('a view timed at 0 keeps its frame among those the percentiles are taken over', async () => {
  const trace = createTrace({ capacity: 400 }), s = createStats();
  let now = 0;
  for (let f = 1; f <= 90; f++) {
    s.frame = f;
    for (let view = 0; view < 3; view++) trace.record(now += view === 0 ? 16.7 : 0, s, view);
    [[0, 6], [3, 8], [8, 8]].forEach(([begin, end], view) => trace.sample({
      run: 1, frame: f, view, spanMs: end - begin, ...(end > begin ? { beginMs: f * 17 + begin, endMs: f * 17 + end } : {}), arrivalFrame: f,
    }));
  }
  const advice = await analyzeScene({ trace: { rows: trace.frames() } }, { budgetMs: 16 });
  // The first two overlap, and the third adds nothing: the frame is as long as their union.
  assert.deepEqual([advice.original.frames, advice.original.p95Ms], [90, 8]);
});
