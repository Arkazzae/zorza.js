import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClusterLodDag } from '../../bench/cluster-lod/dag/build.ts';
import { fixedErrorCuts } from '../../bench/cluster-lod/gpu/cuts.ts';
import { fixtures } from '../../bench/cluster-lod/gpu/fixtures.ts';
import { enclosingSphere } from '../../bench/cluster-lod/gpu/levels.ts';
import { projectsWithin, type Camera } from '../../bench/cluster-lod/gpu/scene.ts';
import {
  acceptsLevel, cutSwitches, errorBlindSwitches, HYSTERESIS, levelWithinSwitch, onAxisError, onAxisLevel, pixelsAtDepthOne,
  sphereHeight, switchDistance,
} from '../../bench/cluster-lod/gpu/switch.ts';
import { createLodPolicy, createLodState, projectedHeight, selectLevels } from '../../src/scene/lod.ts';
import { createCamera, lookAt } from '../../src/scene-contract/camera.ts';

const H = 1080, W = 1920, FOV = 1;
const sphere = (() => {
  const mesh = fixtures.sphere(), dag = buildClusterLodDag(mesh);
  return { errors: fixedErrorCuts(dag).map(c => c.error), r: enclosingSphere(mesh.positions, dag.positions).radius };
})();
const axis = (near: number): Camera => ({ eye: [0, 0, 0], target: [0, 0, 1], fovY: FOV, near, width: W, height: H });

test('a switch distance is where accepts() on the view axis starts to accept the cut', () => {
  for (const tau of [0.25, 1, 8, 200]) {
    const near = 0.02 * sphere.r, sw = cutSwitches(sphere.errors, sphere.r, H, FOV, near, tau);
    for (let k = 1; k < sphere.errors.length; k++) {
      const d = sw.distances[k], e = sphere.errors[k];
      assert.ok(Math.abs(onAxisError(e, sphere.r, d, pixelsAtDepthOne(H, FOV), near) / tau - 1) < 1e-9, `τ ${tau} cut ${k}: ${onAxisError(e, sphere.r, d, pixelsAtDepthOne(H, FOV), near)}`);
      assert.equal(projectsWithin(axis(near), [0, 0, d * (1 + 1e-7)], sphere.r, e, tau), true, `τ ${tau} cut ${k} just beyond D`);
      assert.equal(projectsWithin(axis(near), [0, 0, d * (1 - 1e-7)], sphere.r, e, tau), false, `τ ${tau} cut ${k} just inside D`);
    }
  }
  // Closer than the near plane allows, accepts() never accepts: the switch moves out to where it can.
  assert.equal(switchDistance(1e-9, 1, 1000, 0.5, 1), 1.5);
});

test("the thresholds are lod.ts's own heights at the next cut's switch distance, with the hysteresis below them", () => {
  const near = 0.02 * sphere.r, sw = cutSwitches(sphere.errors, sphere.r, H, FOV, near, 1);
  const camera = createCamera({ fovY: FOV, near });
  lookAt(camera, 0, 0, 0, 0, 0, 1);
  for (let k = 0; k < sw.switchUp.length; k++) {
    const lod = projectedHeight(camera, H, 0, 0, sw.distances[k + 1], sphere.r);
    assert.ok(Math.abs(sw.switchUp[k] / lod - 1) < 1e-6, `transition ${k}: ${sw.switchUp[k]} against lod.ts ${lod}`);
    assert.equal(sw.switchUp[k], sphereHeight(sw.distances[k + 1], sphere.r, H, FOV));
    assert.equal(sw.switchDown[k], sw.switchUp[k] / HYSTERESIS);
  }
  createLodPolicy({ switchDown: sw.switchDown, switchUp: sw.switchUp });
});

/**
 * lod.ts along the view axis, out from inside the finest band (halfway from the surface to the nearer of 1.5 r and
 * D_1) to `far` and back; the levels it drew.
 */
function sweep(switchDown: Float64Array, switchUp: Float64Array, first: number, far: number, tau: number): { outside: number; levels: Set<number> } {
  const near = 0.02 * sphere.r, policy = createLodPolicy({ switchDown, switchUp });
  const camera = createCamera({ fovY: FOV, near }), state = createLodState(1), changed = new Int32Array(1);
  lookAt(camera, 0, 0, 0, 0, 0, 1);
  const centre = new Float32Array(3), radius = new Float32Array([sphere.r]), levels = new Set<number>();
  const close = sphere.r + 0.5 * (Math.min(1.5 * sphere.r, first) - sphere.r);
  let outside = 0;
  for (let s = 0; s <= 1000; s++) {
    const u = s <= 500 ? s / 500 : 2 - s / 500;
    centre[2] = close * (far / close) ** u;
    selectLevels(policy, camera, H, centre, radius, 1, state, changed);
    const h = projectedHeight(camera, H, 0, 0, centre[2], sphere.r), level = state.level[0];
    levels.add(level);
    if (!levelWithinSwitch(level, h, sphere.errors, sphere.r, H, FOV, near, tau).ok) outside++;
    // On the axis lod.ts is never coarser than accepts() and only the hysteresis band finer.
    if (level > acceptsLevel(sphere.errors, axis(near), [0, 0, centre[2]], sphere.r, tau)) outside++;
  }
  return { outside, levels };
}

test('lod.ts with these thresholds keeps every level between the on-axis accepts() levels at h and at 1.1 h', () => {
  for (const tau of [0.25, 1, 8, 200]) {
    const near = 0.02 * sphere.r, sw = cutSwitches(sphere.errors, sphere.r, H, FOV, near, tau);
    const run = sweep(sw.switchDown, sw.switchUp, sw.distances[1], 2 * sw.distances[sphere.errors.length - 1], tau);
    assert.equal(run.outside, 0, `τ ${tau}`);
    assert.equal(run.levels.size, sphere.errors.length, `τ ${tau}: levels ${[...run.levels]}`);
  }
});

test('thresholds that ignore the errors fail that test', () => {
  const near = 0.02 * sphere.r, sw = cutSwitches(sphere.errors, sphere.r, H, FOV, near, 1);
  const blind = errorBlindSwitches(sphere.errors.length, H);
  assert.ok(sweep(blind.switchDown, blind.switchUp, sw.distances[1], 2 * sw.distances[sphere.errors.length - 1], 1).outside > 0);
});

test('the on-axis level is accepts() for a sphere on the axis, and the conversion refuses bad error lists', () => {
  const near = 0.02 * sphere.r, pixels = pixelsAtDepthOne(H, FOV);
  for (let s = 0; s <= 200; s++) {
    const d = 1.2 * sphere.r * 1.05 ** s;
    assert.equal(onAxisLevel(sphere.errors, sphere.r, d, pixels, near, 1), acceptsLevel(sphere.errors, axis(near), [0, 0, d], sphere.r, 1), `distance ${d}`);
  }
  assert.throws(() => cutSwitches([0], 1, H, FOV, 0.01, 1), /at least two cuts/);
  assert.throws(() => cutSwitches([0.1, 0.2], 1, H, FOV, 0.01, 1), /error 0/);
  assert.throws(() => cutSwitches([0, 0.2, 0.2], 1, H, FOV, 0.01, 1), /does not increase/);
  assert.throws(() => cutSwitches([0, 0.2], 1, H, FOV, 0.01, 0), /positive/);
});
