// Screen-space level of detail: projected heights in output pixels, thresholds with hysteresis, and the levels kept
// per object and view, under perspective and orthographic cameras with the same thresholds.

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createCamera, lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import { createLodPolicy, createLodState, LOD_UNSET, projectedHeight, selectLevel, selectLevels } from '../../src/scene/lod.ts';

/** Three levels: below 200 px level 0 gives way to 1 (back above 240), below 60 px level 1 to 2 (back above 72). */
const policy = createLodPolicy({ switchDown: [200, 60], switchUp: [240, 72] });

function perspective(distance: number, fovDeg = 50): Camera {
  const cam = createCamera({ fovY: fovDeg * Math.PI / 180 });
  lookAt(cam, 0, 1, distance, 0, 1, 0);
  return cam;
}

function orthographic(height: number, x: number, y: number, z: number): Camera {
  const cam = createCamera({ projection: 'orthographic', height });
  lookAt(cam, x, y, z, x - 10, y - 10, z - 10);
  return cam;
}

test('thresholds are checked: positive, descending, each up above its down', () => {
  assert.throws(() => createLodPolicy({ switchDown: [], switchUp: [] }), /one height per transition/);
  assert.throws(() => createLodPolicy({ switchDown: [100], switchUp: [100] }), /switchUp\[0\] is 100, not above switchDown\[0\] \(100\)/);
  assert.throws(() => createLodPolicy({ switchDown: [50, 100], switchUp: [60, 120] }), /switchDown\[1\] \(100\) is not below switchDown\[0\] \(50\)/);
  assert.throws(() => createLodPolicy({ switchDown: [100, 50], switchUp: [120, 130] }), /switchUp\[1\] \(130\) is not below switchUp\[0\] \(120\)/);
  assert.throws(() => createLodPolicy({ switchDown: [0], switchUp: [10] }), /switchDown\[0\] is 0, not a positive number of pixels/);
  assert.throws(() => createLodPolicy({ switchDown: [100, 50], switchUp: [120] }), /switchUp has 1 heights for 2 transitions/);
  assert.equal(policy.levels, 3);
});

test('perspective: the height falls with distance and rises with a narrower field of view; turning the camera changes nothing', () => {
  // A tree: a sphere of radius 2 at (0, 1, 0), seen from 1080 output pixels tall.
  const h = (cam: Camera): number => projectedHeight(cam, 1080, 0, 1, 0, 2);
  const at10 = h(perspective(10));
  assert.ok(Math.abs(at10 - 1080 * 2 / (Math.sqrt(96) * Math.tan(25 * Math.PI / 180))) < 1e-9);
  assert.ok(h(perspective(20)) < at10 && h(perspective(10, 30)) > at10);
  const turned = perspective(10);
  lookAt(turned, 0, 1, 10, 7, -3, 2);
  assert.equal(h(turned), at10, 'a view direction does not change the level');
  assert.equal(h(perspective(1.5)), Infinity, 'inside the sphere');
  // Walking away (heights about 1011, 233, 116, 77 and 29 px): level 0, then 1, then 2.
  const levels = [5, 20, 40, 60, 160].map(d => selectLevel(policy, LOD_UNSET, h(perspective(d))));
  assert.deepEqual(levels, [0, 0, 1, 1, 2]);
});

test('orthographic: moving along the view axis keeps the level; zooming crosses the thresholds', () => {
  // A building: radius 5 at the origin, the same thresholds as the tree.
  const h = (cam: Camera): number => projectedHeight(cam, 1080, 0, 0, 0, 5);
  const near = orthographic(60, 20, 20, 20), far = orthographic(60, 200, 200, 200);
  assert.equal(h(near), h(far));
  assert.equal(h(near), 180);
  let level = selectLevel(policy, LOD_UNSET, h(near));
  assert.equal(level, 1);
  for (const d of [30, 90, 400, 12]) assert.equal(selectLevel(policy, level, h(orthographic(60, d, d, d))), 1);
  level = selectLevel(policy, level, h(orthographic(40, 20, 20, 20)));
  assert.equal(level, 0, 'zoomed in to 270 px: above switchUp[0]');
  level = selectLevel(policy, level, h(orthographic(200, 20, 20, 20)));
  assert.equal(level, 2, 'zoomed out to 54 px: past both thresholds at once');
});

test('inside the hysteresis band the level stays where it was, in either direction', () => {
  let level = selectLevel(policy, LOD_UNSET, 300);
  const seen: number[] = [];
  for (const height of [220, 199, 220, 239, 199, 241, 201, 230, 61, 59, 70, 71, 73, 59, 250]) {
    level = selectLevel(policy, level, height);
    seen.push(level);
  }
  assert.deepEqual(seen, [0, 1, 1, 1, 1, 0, 0, 0, 1, 2, 2, 2, 1, 2, 0]);
  assert.equal(selectLevel(policy, 2, 70), 2, '70 px is inside the band of transition 1 (60 to 72)');
  assert.equal(selectLevel(policy, 2, 73), 1);
  assert.equal(selectLevel(policy, 1, 230), 1, '230 px is inside the band of transition 0 (200 to 240)');
  assert.equal(selectLevel(policy, 2, 250), 0, 'far above both: straight to the finest');
});

test('the output viewport decides, not the internal render size; each view keeps its own levels', () => {
  const cam = perspective(30);
  const centres = new Float32Array([0, 1, 0, 0, 1, -200]), radii = new Float32Array([2, 2]);
  const player = createLodState(2), map = createLodState(2), changed = new Int32Array(2);
  assert.equal(selectLevels(policy, cam, 1080, centres, radii, 2, player, changed), 2);
  assert.deepEqual([...player.level], [1, 2]);
  // The same output size at another internal render scale is the same call: the level is the same.
  assert.equal(selectLevels(policy, cam, 1080, centres, radii, 2, player, changed), 0);
  // Another view of the same objects, in a smaller viewport, keeps its own levels and hysteresis.
  assert.equal(selectLevels(policy, cam, 300, centres, radii, 2, map, changed), 2);
  assert.deepEqual([...map.level], [2, 2]);
  assert.deepEqual([...player.level], [1, 2]);
  lookAt(cam, 0, 1, 6, 0, 1, 0);
  assert.equal(selectLevels(policy, cam, 1080, centres, radii, 2, player, changed), 1);
  assert.deepEqual([changed[0], player.level[0]], [0, 0]);
});

test('selectLevels chooses as projectedHeight and selectLevel do', () => {
  const n = 500, centres = new Float32Array(n * 3), radii = new Float32Array(n), state = createLodState(n), changed = new Int32Array(n);
  let seed = 3;
  const rand = (): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) / 16777216; };
  for (let i = 0; i < n; i++) { centres.set([rand() * 200 - 100, rand() * 20, rand() * 200 - 100], i * 3); radii[i] = 0.5 + rand() * 4; }
  const expected = new Uint8Array(n).fill(LOD_UNSET);
  for (const cam of [perspective(10), perspective(80, 20), orthographic(40, 5, 5, 5), orthographic(300, 5, 5, 5), perspective(3)]) {
    selectLevels(policy, cam, 900, centres, radii, n, state, changed);
    for (let i = 0; i < n; i++) {
      expected[i] = selectLevel(policy, expected[i], projectedHeight(cam, 900, centres[i * 3], centres[i * 3 + 1], centres[i * 3 + 2], radii[i]));
    }
    assert.deepEqual(state.level, expected);
  }
});

test('choosing levels allocates nothing', () => {
  const script = fileURLToPath(new URL('./lod-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = spawnSync(process.execPath, [...flags, script], { encoding: 'utf8', timeout: 120_000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.signal || 'level of detail allocation probe failed');
});
