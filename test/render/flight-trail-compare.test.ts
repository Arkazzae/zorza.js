import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { taaJitter } from '../../src/render/taa-math.ts';
import { compareFlightTrails } from './flight-trail-compare.ts';

const ids = [63, 71, 72, 73, 74, 75, 76, 77, 78, 79];
const trials = ['neutral', 'shutter', 'light', 'delayed', 'repeat'];
const page = 'examples/flight-trail-check/index.html';

/** An image black but for pixel (1, 1), the first inside the border. */
function encoded(value: number, alpha = 0): string {
  const pixels = Buffer.alloc(320 * 180 * 4), at = (320 + 1) * 4;
  pixels[at] = value;
  pixels[at + 3] = alpha;
  return gzipSync(pixels).toString('base64');
}

function capture(tail = 0) {
  function mode(dual: boolean) {
    const history = Array.from({ length: 80 }, (_, i) => {
      const jitter = new Float32Array(2);
      taaJitter(i, jitter);
      const source = [i, jitter[0], jitter[1], 320, 180];
      return [source, dual ? [...source] : null];
    });
    const stats = history.map(() => [0, 0]);
    const dark = encoded(0), lit = encoded(80);
    const neutral = { history, stats, frames: ids.map(() => dark) };
    const effect = (last: number, delayed = false) => ({
      history: structuredClone(history), stats, frames: [dark, lit, delayed ? lit : dark,
        ...ids.slice(3, -1).map(() => dark), encoded(last)],
    });
    return { neutral, repeat: { ...neutral, frames: [...neutral.frames] }, shutter: effect(0),
      light: effect(dual ? tail : 0), delayed: effect(0, true) };
  }
  const checks = ['source', 'dual'].flatMap(mode => [
    ...trials.map(trial => ({ name: `${mode} ${trial} error counters`, pass: true, measured: {} })),
    { name: `${mode} backend and late errors`, pass: true, measured: { backend: 'webgpu', errors: 0, late: 0 } },
  ]);
  return {
    ok: true, error: null as string | null, exceptions: [] as string[], console: { errors: [] }, page,
    mode: 'plain', frames: 3, url: `http://localhost/${page}?backend=webgpu`,
    chrome: { version: 'Chrome/100.0.0.0', flags: ['--headless=new'] },
    adapter: { vendor: 'example', architecture: 'test', description: '', fallback: false }, dpr: 1, devicePixelRatio: 1,
    size: { width: 1280, height: 720 }, gpuErrors: { count: 0, messages: [] as string[] },
    stats: { checks, passed: checks.length, checksDone: true, failed: 0, backend: 'webgpu', width: 320, height: 180,
      frameIds: ids, source: mode(false), dual: mode(true) },
  };
}

test('compare the light and occluder in both configurations against their own neutral images', () => {
  const compared = compareFlightTrails(capture(2), capture(1));
  assert.equal(compared.ok, true);
  assert.equal(compared.rows.length, 4);
  assert.deepEqual(compared.rows.map(row => [row.mode, row.stimulus, row.baseline.total, row.candidate.total]), [
    ['source', 'shutter', 0, 0], ['source', 'light', 0, 0], ['dual', 'shutter', 0, 0], ['dual', 'light', 2, 1],
  ]);
});

test('report each case over the inner pixels the stimulus reached, by band', () => {
  const compared = compareFlightTrails(capture(), capture(5));
  const light = compared.rows.find(row => row.mode === 'dual' && row.stimulus === 'light')!.candidate;
  assert.deepEqual([light.lastPeak, light.inner], [5, { bands: [5, 0, 0], total: 5 }]);
});

test('reject a persistent light after it is switched off', () => {
  const compared = compareFlightTrails(capture(), capture(3));
  assert.equal(compared.ok, false);
  assert.deepEqual(compared.rows.filter(row => !row.pass).map(row => [row.mode, row.stimulus, row.candidate.peak, row.candidate.last]),
    [['dual', 'light', 3, 3]]);
});

test('reject missing frames and stimuli visible only in alpha', () => {
  const missing = capture();
  missing.stats.dual.light.frames.pop();
  assert.throws(() => compareFlightTrails(capture(), missing), /missing pixels/);
  const inactive = capture();
  inactive.stats.dual.light.frames[1] = encoded(0, 255);
  assert.throws(() => compareFlightTrails(capture(), inactive), /stimulus did not reach RGB/);
});

test('delayed shutter must be present, agree before the change, and be stronger at that frame', () => {
  const missing = capture();
  Reflect.deleteProperty(missing.stats.dual, 'delayed');
  assert.throws(() => compareFlightTrails(capture(), missing), /delayed: expected 80 history samples/);
  const early = capture();
  early.stats.dual.delayed.frames[0] = encoded(2);
  assert.throws(() => compareFlightTrails(capture(), early), /differs before its extra active frame/);
  const ineffective = capture();
  ineffective.stats.dual.delayed = ineffective.stats.dual.shutter;
  assert.throws(() => compareFlightTrails(capture(), ineffective), /no stronger at frame 72/);
});

test('validate both native five-field phase vectors even when malformed evidence matches', () => {
  const reset = capture();
  reset.stats.dual.light.history[13] = [[0], [13]];
  assert.throws(() => compareFlightTrails(capture(), reset), /unexpected history reset/);
  const badJitter = capture();
  for (const trial of Object.values(badJitter.stats.dual)) trial.history[13][1]![1] = 0.7;
  assert.throws(() => compareFlightTrails(badJitter, badJitter), /jitter phase/);
  const wrongRaster = capture();
  for (const trial of Object.values(wrongRaster.stats.source)) trial.history[13][0]![3] = 319;
  assert.throws(() => compareFlightTrails(wrongRaster, wrongRaster), /raster/);
});

test('reject nonrepeatable neutral images and different backend requests', () => {
  const unstable = capture();
  unstable.stats.dual.repeat.frames[1] = encoded(1);
  assert.throws(() => compareFlightTrails(capture(), unstable), /repeated neutral capture differs/);
  const wrongBackend = capture();
  wrongBackend.stats.checks.filter(row => row.name.endsWith(' backend and late errors'))
    .forEach(row => Object.assign(row.measured, { backend: 'webgl2' }));
  wrongBackend.stats.backend = 'webgl2';
  assert.throws(() => compareFlightTrails(capture(), wrongBackend), /backend disagrees/);
});

test('require a complete clean report even if both captures have the same missing fields', () => {
  const missing = capture();
  Reflect.deleteProperty(missing.stats, 'checks');
  Reflect.deleteProperty(missing.stats, 'passed');
  assert.throws(() => compareFlightTrails(missing, missing), /incomplete probe checks/);
  const exception = capture();
  exception.exceptions.push('exception');
  assert.throws(() => compareFlightTrails(capture(), exception), /expected a clean shot report/);
  const error = capture();
  error.error = 'error';
  assert.throws(() => compareFlightTrails(capture(), error), /expected a clean shot report/);
  const late = capture();
  late.gpuErrors.messages.push('late validation');
  assert.throws(() => compareFlightTrails(capture(), late), /expected a clean shot report/);
  const counter = capture();
  Object.assign(counter.stats.checks.at(-1)!.measured, { errors: 1 });
  assert.throws(() => compareFlightTrails(capture(), counter), /nonzero errors/);
  const noDpr = capture();
  Reflect.deleteProperty(noDpr, 'devicePixelRatio');
  assert.throws(() => compareFlightTrails(noDpr, noDpr), /missing browser configuration or DPR/);
  const noAdapter = capture();
  Reflect.deleteProperty(noAdapter.adapter, 'architecture');
  assert.throws(() => compareFlightTrails(noAdapter, noAdapter), /missing hardware adapter/);
});

test('accept either historical or current page by itself, and require the same page in the comparison', () => {
  const legacy = capture();
  legacy.page = 'examples/trail-review/index.html';
  legacy.url = `http://localhost/${legacy.page}?backend=webgpu`;
  assert.equal(compareFlightTrails(legacy, legacy).ok, true);
  assert.throws(() => compareFlightTrails(legacy, capture()), /configurations differ/);
  const wrong = capture();
  wrong.url = 'http://localhost/wrong-page?backend=webgpu';
  assert.throws(() => compareFlightTrails(capture(), wrong), /URL disagrees/);
});
