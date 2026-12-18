import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readLaunch, summarize } from '../../tools/bench/pixi-blocks.ts';

const request = { backend: 'webgpu', angles: 'repeat', pixi: '8.22.0', order: 0 };
const names = ['addSprite', 'Sprite', 'addMany2D', 'ParticleContainer'];
const work = { draws: 2, bufferBytes: 560016, textureBytes: 0 };

function report(input = request, time = 1) {
  const checks: object[] = [];
  function check(name: string, measured: object) { checks.push({ name, pass: true, measured }); }
  for (const name of names) {
    for (const t of [30, 31, 0]) {
      check(name + ' CPU RGB ' + t, { pixels: 0, alphaDiff: 0 });
      if (name !== 'addSprite') check(name + ' vs addSprite RGB ' + t, { pixels: 0, alphaDiff: 0 });
    }
    check(name + ' draws', { ...work });
  }
  check('motion', { changed: 100 });
  check('no validation errors', {});
  const raw = Array.from({ length: 48 }, (_, i) => {
    const order = names.map((_, j) => names[(input.order + Math.floor(i / 2) + j) % 4]);
    return { order: i % 2 ? order.reverse() : order, ms: Object.fromEntries(names.map(name => [name, i < 24 ? time : time + 1])) };
  });
  return { ok: true, gpuErrors: { count: 0 }, exceptions: [], chrome: { version: 'Chrome/158', flags: [] },
    size: { width: 1000, height: 1000 }, devicePixelRatio: 1, adapter: { vendor: 'amd', fallback: false },
    stats: { ...input, N: 10000, W: 1000, H: 1000, warmup: 16, paints: 4, samples: 48,
      checksDone: true, passed: 27, failed: 0, checks, errors: [], raw, renderers: names.map(() => 'AMD'),
      api: Object.fromEntries(names.map(name => [name, { ...work }])), times: names.map(name => ({ name, medianMs: time + 0.5 })) } };
}

test('blocks reject incomplete, mislabelled or inconsistent shots', () => {
  const changes: ((r: ReturnType<typeof report>) => void)[] = [
    r => r.stats.raw.pop(),
    r => r.stats.raw[3].order.reverse(),
    r => r.stats.raw[4].ms.Sprite = 0,
    r => r.stats.times[0].medianMs++,
    r => r.stats.angles = 'unique',
    r => Reflect.deleteProperty(r.stats.api.Sprite, 'bufferBytes'),
    r => Reflect.deleteProperty(r.stats.api.addMany2D, 'textureBytes'),
    r => r.stats.api.ParticleContainer.bufferBytes++,
    r => r.stats.api.addSprite.textureBytes++,
    r => r.stats.checks[0] = { pass: true, name: 'addSprite CPU RGB 30', measured: { pixels: 1 } },
    r => r.stats.checks[0] = { pass: true, name: 'addSprite CPU RGB 30', measured: { pixels: 0, alphaDiff: 1 } },
    r => r.gpuErrors.count++,
    r => r.adapter.fallback = true,
    r => r.stats.renderers.fill('SwiftShader'),
    r => r.stats.renderers[1] = 'other',
  ];
  for (const change of changes) {
    const r = report();
    change(r);
    assert.throws(() => readLaunch(r, request));
  }
});

test('each launch contributes one CPU median and all inputs must agree', () => {
  const rows = [1, 100, 2].flatMap((time, order) => ['webgpu', 'webgl2'].flatMap(backend =>
    ['repeat', 'unique'].map(angles => {
      const input = { ...request, backend, angles, order };
      return readLaunch(report(input, time), input);
    })));
  const summary = summarize(rows, 3, request.pixi);
  assert.equal(summary.length, 4);
  for (const row of summary) assert.equal(row.medianMs.addSprite, 2.5);
  assert.throws(() => summarize(rows.slice(1), 3, request.pixi));
  assert.throws(() => summarize(rows, 3, '8.23.0'));
  rows[4].renderer = 'other';
  assert.throws(() => summarize(rows, 3, request.pixi));
});

test('mixed rotations require a separate series on both backends', () => {
  const rows = ['webgpu', 'webgl2'].map(backend => {
    const input = { ...request, backend, angles: 'mixed' };
    return readLaunch(report(input), input);
  });
  assert.equal(summarize(rows, 1, request.pixi, 'mixed').length, 2);
  assert.throws(() => summarize(rows, 1, request.pixi));
  assert.throws(() => summarize(rows, 1, request.pixi, 'unique'));
  assert.throws(() => summarize(rows, 1, request.pixi, 'other'));
});

function gpuReport(input = request) {
  const { stats, ...base } = report(input);
  const { raw, times, ...common } = stats;
  const metric = input.backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs';
  const ms: number[] = Array.from({ length: 48 }, (_, i) => i % 2 ? 0.1 : 0.2);
  return { ...base, stats: { ...common, paints: 1, gpu: {
    name: names[input.order], metric, ms, spans: ms.slice(), sums: ms.slice(),
    counts: Array(48).fill(1), first: { frame: 0, passes: [{ kind: 'render' }] },
  } } };
}

test('GPU timing needs a full window from the requested renderer with consistent passes', () => {
  const edits: ((r: ReturnType<typeof gpuReport>) => void)[] = [
    r => r.stats.gpu.ms.pop(),
    r => r.stats.gpu.ms.fill(0),
    r => r.stats.gpu.ms[1] = NaN,
    r => r.stats.gpu.counts[42] = 2,
    r => r.stats.gpu.first.frame = 1,
    r => r.stats.gpu.first.passes[0].kind = 'compute',
    r => r.stats.gpu.spans.pop(),
    r => r.stats.gpu.sums[0] = Infinity,
    r => r.stats.gpu.spans[0] += 0.01,
    r => r.stats.gpu.name = 'Sprite',
    r => r.stats.gpu.metric = 'elapsedMs',
  ];
  for (const edit of edits) {
    const r = gpuReport();
    edit(r);
    assert.throws(() => readLaunch(r, request, true));
  }
  assert.throws(() => readLaunch(gpuReport(), request));
  assert.throws(() => readLaunch(report(), request, true));
});

test('WebGPU accepts rounding and gaps or overlaps only within the pass timing bounds', () => {
  const r = gpuReport(), gpu = r.stats.gpu;
  gpu.spans[1] = 0.3 - 0.2;
  gpu.sums[2] = 0.1 + 0.1 + Number.EPSILON;
  readLaunch(r, request, true);
  gpu.first.passes.push({ kind: 'compute' });
  gpu.counts.fill(2);
  gpu.spans[0] += 0.1;
  gpu.sums[1] += 0.1;
  readLaunch(r, request, true);
  for (const values of [gpu.spans, gpu.sums]) {
    values[3] = 0.09;
    assert.throws(() => readLaunch(r, request, true));
    values[3] = gpu.ms[3];
  }
});

test('separate GPU windows run each implementation once per group in alternating order', () => {
  const rows = [0, 1, 2, 3, 3, 2, 1, 0].flatMap(order => ['webgpu', 'webgl2'].map(backend => {
    const input = { ...request, backend, order };
    return readLaunch(gpuReport(input), input, true);
  }));
  const summary = summarize(rows, 2, request.pixi, 'repeat', true);
  assert.deepEqual(summary.map(row => row.metric), ['passBusyMs', 'elapsedMs']);
  for (const row of summary) for (const n of names) assert.ok(Math.abs(row.medianMs[n] - 0.15) < 1e-12);
  assert.throws(() => summarize(rows, 8, request.pixi, 'repeat'));
  rows[1] = rows[3];
  assert.throws(() => summarize(rows, 2, request.pixi, 'repeat', true));
});
