import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timedSettings } from '../../bench/tracks/settings.ts';

test('a run that asks for nothing keeps the control settings', () => {
  assert.deepEqual(timedSettings({}, 'check', 'webgpu'), { msaa: undefined, scale: 1, upscaler: false });
  assert.deepEqual(timedSettings({ msaa: null, scale: null, upscaler: null }, 'timed', 'webgl2'), { msaa: undefined, scale: 1, upscaler: false });
});

test('the sample count, the scale and the upscaler are read', () => {
  assert.deepEqual(timedSettings({ msaa: '1', scale: '2/3', upscaler: '1' }, 'timed', 'webgpu'), { msaa: 1, scale: 2 / 3, upscaler: true });
  assert.deepEqual(timedSettings({ msaa: '4', scale: '0.5' }, 'timed', 'webgl2'), { msaa: 4, scale: 0.5, upscaler: false });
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
  ];
  for (const [given, mode, backend, message] of refused) assert.throws(() => timedSettings(given, mode, backend), message);
});
