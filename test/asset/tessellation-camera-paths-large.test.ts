// The camera path over a plan of up to 140,000 triangles, in a file of its own so it runs beside the others.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathCases, recordedTraces, tracePath } from './tessellation-paths.ts';

test('large ground: the plans published along the camera path are the recorded ones', { timeout: 300_000 }, async () => {
  assert.deepEqual(await tracePath(pathCases['large ground']), recordedTraces['large ground']);
});
