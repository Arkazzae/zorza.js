import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recording, timedSettings } from '../../bench/tracks/settings.ts';
import { measuredSamples, trackCase, trackSeries } from '../../bench/tracks/series.ts';

test('a run that asks for nothing keeps the control settings', () => {
  assert.deepEqual(timedSettings({}, 'check', 'webgpu'), { msaa: undefined, scale: 1, upscaler: false });
  assert.deepEqual(timedSettings({ msaa: null, scale: null, upscaler: null }, 'timed', 'webgl2'), { msaa: undefined, scale: 1, upscaler: false });
});

test('the short window requires paced WebGPU and three complete passes, without changing ordinary runs', () => {
  const short = { paced: '1', short: '1' };
  assert.deepEqual(recording({}, 'timed', 'webgpu'), { short: false, minimumMs: 3000, samples: 240 });
  assert.deepEqual(recording(short, 'timed', 'webgpu'), { short: true, minimumMs: 700, samples: 120 });
  for (const bad of [{ loops: '2' }, { loops: '3.5' }, { paced: '0' }, { short: '2' }]) {
    assert.throws(() => recording({ ...short, ...bad }, 'timed', 'webgpu'), /short/);
  }
  assert.throws(() => recording(short, 'timed', 'webgl2'), /short/);
  assert.throws(() => recording(short, 'replay', 'webgpu'), /short/);
});

test('the sample count, the scale and the upscaler are read', () => {
  assert.deepEqual(timedSettings({ msaa: '1', scale: '2/3', upscaler: '1' }, 'timed', 'webgpu'), { msaa: 1, scale: 2 / 3, upscaler: true });
  assert.deepEqual(timedSettings({ msaa: '4', scale: '0.5' }, 'timed', 'webgl2'), { msaa: 4, scale: 0.5, upscaler: false });
  for (const msaa of [1, 4]) assert.equal(timedSettings({ msaa: String(msaa) }, 'occlusion', 'webgpu').msaa, msaa);
});

test('the 1× series pairs both choices at the same input size and repeats the native control', () => {
  const all = trackSeries('all', 'webgpu');
  assert.deepEqual(trackCase('repeat'), trackCase('native'));
  assert.deepEqual(trackSeries('tree,flat', 'webgpu').map(k => trackCase(k).hierarchy), ['tree', 'flat']);
  const pairs: string[] = [];
  for (const name of all) {
    const config = trackCase(name);
    const settings = timedSettings(config, 'timed', 'webgpu');
    assert.deepEqual(settings, timedSettings(config, 'replay', 'webgpu'));
    assert.equal(settings.msaa, 1);
    if (settings.scale === 2 / 3) pairs.push(config.occlusion + config.upscaler);
  }
  assert.deepEqual(pairs.sort(), ['00', '01', '10', '11']);
  assert.deepEqual(trackSeries('native,repeat', 'webgl2'), ['native', 'repeat']);
  assert.throws(() => trackSeries('combined', 'webgl2'), /WebGPU/);
  assert.throws(() => trackSeries('combined,combined', 'webgpu'), /duplicate/);
  assert.throws(() => trackSeries('typo', 'webgpu'), /unknown/);
});

test('readbacks count only distinct positive timings from measured frames, both ends included', () => {
  const values = [10, 11, 12, 14, 11, 13, 15].map(frame => ({ frame, ms: frame / 10 }));
  values.push({ frame: 12, ms: Infinity }, { frame: 13, ms: 0 });
  assert.deepEqual(measuredSamples(values, 11, 14).map(s => s.frame), [11, 12, 14, 13]);
  assert.deepEqual(measuredSamples([{ frame: 11, ms: Infinity }, { frame: 12, ms: 0 }, { frame: 13, ms: NaN }], 11, 14), []);
  assert.deepEqual(measuredSamples(values, Infinity, -1), []);
});

test('what the engine does not draw is refused', () => {
  const refused: [Parameters<typeof timedSettings>[0], string, string, RegExp][] = [
    [{ upscaler: '1' }, 'timed', 'webgpu', /needs --msaa 1/],
    [{ upscaler: '1', msaa: '4' }, 'timed', 'webgpu', /needs --msaa 1/],
    [{ upscaler: '1', msaa: '1' }, 'timed', 'webgl2', /no upscaler on WebGL 2/],
    [{ msaa: '2' }, 'timed', 'webgpu', /1 or 4/],
    [{ scale: '0.1' }, 'timed', 'webgpu', /from 0.25 to 1/],
    [{ scale: '1.5' }, 'timed', 'webgpu', /from 0.25 to 1/],
    [{ scale: 'half' }, 'timed', 'webgpu', /from 0.25 to 1/],
    [{ upscaler: 'yes' }, 'timed', 'webgpu', /1 or 0/],
    [{ msaa: '1' }, 'capture', 'webgpu', /--mode timed/],
    [{ scale: '2/3' }, 'occlusion', 'webgpu', /--mode timed/],
    [{}, 'occlusion', 'webgl2', /depth readback/],
    [{}, 'timed', 'unknown', /--backend/],
  ];
  for (const [given, mode, backend, message] of refused) assert.throws(() => timedSettings(given, mode, backend), message);
});
