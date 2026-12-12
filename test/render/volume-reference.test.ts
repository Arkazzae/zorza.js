import { test } from 'node:test';
import assert from 'node:assert/strict';
import { densityIntegral, toSrgbByte, transportChannel } from '../../examples/volume-check/reference.ts';

test('orthographic volume reference integrates R8 interpolation and clamps the ray to the volume', () => {
  const density = Uint8Array.of(255, 0);
  assert.equal(densityIntegral(density, 2, -3, 5), 1);
  assert.equal(densityIntegral(density, 2, 0, 1), 0.875);
  assert.equal(densityIntegral(density, 2, 1, 2), 0.125);
  assert.equal(densityIntegral(density, 2, 1.5, 2), 0);
  assert.equal(densityIntegral(density, 2, -3, -1), 0);
  assert.equal(densityIntegral(Uint8Array.of(128), 3, 0.25, 2.25), 256 / 255);
});

test('orthographic volume reference preserves identity, the transparent-emission limit and transport composition', () => {
  const emission = 0.2, extinction = 0.7, background = 0.3;
  assert.equal(transportChannel(0, extinction, emission, background), background);
  assert.equal(transportChannel(2, 0, emission, background), 0.7);
  const first = transportChannel(0.75, extinction, emission, background);
  assert.ok(Math.abs(transportChannel(1.25, extinction, emission, first) - transportChannel(2, extinction, emission, background)) < 1e-14);
  assert.equal(toSrgbByte(0), 0);
  assert.equal(toSrgbByte(1), 255);
});
