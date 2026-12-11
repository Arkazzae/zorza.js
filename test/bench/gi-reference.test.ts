import assert from 'node:assert/strict';
import test from 'node:test';
import { reference } from '../../bench/gi/reference.ts';
import { states } from '../../bench/gi/rig.ts';

test('independent diffuse GI reference isolates direct light, chroma and thin-wall visibility', () => {
  const values = states.map(state => reference(state));
  for (const pair of values) assert.ok(pair.every(probe => probe.direct === 0));
  const [redOpen, redClosed, shutter, blueClosed, blueOpen, restored] = values;
  assert.ok(redOpen[0].bounce[0] > 0.05 && redOpen[1].bounce[0] > 0.01);
  assert.ok(redOpen[0].bounce[0] > 10 * redOpen[0].bounce[2]);
  assert.ok(blueOpen[1].bounce[2] > 10 * blueOpen[1].bounce[0]);
  assert.deepEqual(redClosed[0], redOpen[0]);
  assert.deepEqual(redClosed[1].bounce, [0, 0, 0]);
  assert.deepEqual(blueClosed[0].bounce, [0, 0, 0]);
  assert.deepEqual(shutter[0].bounce, [0, 0, 0]);
  assert.deepEqual(restored, redOpen);
});

test('doubling the independent room quadrature remains within 0.0002 linear RGB', () => {
  for (const state of states) {
    const a = reference(state, 160), b = reference(state, 320);
    for (let i = 0; i < a.length; i++) {
      for (let channel = 0; channel < 3; channel++) {
        assert.ok(Math.abs(a[i].bounce[channel] - b[i].bounce[channel]) < 0.0002, state.name);
      }
    }
  }
});
