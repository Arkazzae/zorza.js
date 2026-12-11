// Holds the producer to the independent room reference in bench/gi/reference.ts, which integrates the two lit Lambert
// panels patch by patch without a probe grid, ray tracing or the engine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { reference } from '../../bench/gi/reference.ts';
import { boxesFor, maxRayDistance, probes, receiver, states } from '../../bench/gi/rig.ts';
import { box } from '../../src/asset/primitives.ts';
import { DIELECTRIC_F0 } from '../../src/core/shading-constants.ts';
import { createDiffuseGi } from '../../src/gi/index.ts';

// One ray pattern samples the small relays too coarsely to compare a single probe: at 1024 rays one probe misses the
// reference by up to 17%. Every probe turns the pattern by its own phase, so the test averages a tight cluster of 128
// probes around each reference point instead. The cluster spans 1 cm by 2 mm, over which the reference varies far
// less than the tolerance, and its back layer lies on the receiver's front face, like the reference points.
const RAYS = 512, ROWS = 16, LAYERS = 8, HALF_HEIGHT = 0.005, DEPTH = 0.002;
// Measured worst error at these settings: 1.3%.
const TOLERANCE = 0.03;

test('the producer matches the independent room reference within 3% and agrees on every blocked bounce', () => {
  const [left, right] = probes;
  assert.equal(left[1], right[1]);
  assert.equal(left[2], 0);
  const gi = createDiffuseGi({
    bounds: { min: [left[0], left[1] - HALF_HEIGHT, 0], max: [right[0], left[1] + HALF_HEIGHT, DEPTH] },
    size: [2, ROWS, LAYERS], raysPerProbe: RAYS, maxRayDistance,
    meshes: boxesFor(states[0]).map(item => ({ ...box(...item.size), albedo: item.albedo, position: item.position })),
    lights: [{ kind: 'point', ...states[0].light }],
  });
  for (const state of states) {
    gi.setLight(0, { kind: 'point', ...state.light });
    gi.setMeshTransform(5, state.partitionPosition);
    gi.setMeshTransform(6, state.shutterPosition);
    const { irradiance } = gi.bake();
    const expected = reference(state);
    for (let point = 0; point < 2; point++) {
      for (let channel = 0; channel < 3; channel++) {
        let sum = 0;
        // x varies fastest, so the probes at one reference point are every second probe. Lobe 4 faces +Z.
        for (let probe = point; probe < 2 * ROWS * LAYERS; probe += 2) sum += irradiance[probe * 18 + 12 + channel];
        // The lobe holds incident radiance averaged with cosine weights, E / pi; the reference holds the receiver's
        // outgoing radiance, albedo * E / pi. The producer weights bounce light by the engine's dielectric diffuse,
        // whose (1 - F0) the Lambert reference lacks; its angle-dependent term stays near one in this room.
        const value = sum / (ROWS * LAYERS) * receiver.albedo[channel] / (1 - DIELECTRIC_F0);
        const target = expected[point].bounce[channel], where = `${state.name}, point ${point}, channel ${channel}`;
        if (target === 0) assert.equal(value, 0, where);
        else assert.ok(Math.abs(value / target - 1) < TOLERANCE, `${where}: ${value} against ${target}`);
      }
    }
  }
});
