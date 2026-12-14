// The controller's published plans along recorded camera paths: what a change to the band check must not alter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathCases, recordedTraces, tracePath } from './tessellation-paths.ts';

for (const name of ['ground', 'capped sphere']) {
  test(`${name}: the plans published along the camera path are the recorded ones`, { timeout: 120_000 }, async () => {
    assert.deepEqual(await tracePath(pathCases[name]), recordedTraces[name]);
  });
}
