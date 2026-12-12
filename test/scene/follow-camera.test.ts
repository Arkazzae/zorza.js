// The follow camera (src/scene/follow-camera.ts) and the physics obstruction query (src/physics/camera-obstruction.ts):
// placement and heading, the arm closing in at once and growing back on the same curve at 30, 60 and 120 frames per
// second, a straight-down arm, obstructions by boxes, triangle meshes and heightfields, a post that only the probe's
// radius meets, the followed body left out by the filter, validation, and no allocation per frame on any hit path (follow-camera-alloc-probe.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCamera, updateCamera } from '../../src/scene-contract/camera.ts';
import { createFollowCamera, resetFollowCamera, updateFollowCamera, type ObstructionQuery } from '../../src/scene/follow-camera.ts';
import { World, boxShape, cameraObstruction, heightfield, triangleMesh } from '../../src/physics/index.ts';

const yaw = (radians: number): number[] => [0, 0, 0, 0, Math.sin(radians / 2), 0, Math.cos(radians / 2)];
const at = (x: number, y: number, z: number, q = yaw(0)): number[] => [x, y, z, q[3], q[4], q[5], q[6]];
const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-5): boolean => Array.from(b).every((v, i) => Math.abs(a[i] - v) <= eps);
/** The distance a query leaves for the arm from (ox, oy, oz) along the unit (dx, dy, dz), searching up to max. */
const free = (query: ObstructionQuery, ...arm: [number, number, number, number, number, number, number]): number => {
  const buffer = new Float64Array(arm);
  query(buffer);
  return buffer[6];
};

test('the camera sits at the anchor plus the offset and looks at the anchor; turnWithTarget keeps it behind', () => {
  const camera = createCamera();
  const rig = createFollowCamera({ anchor: [0, 1.5, 0], offset: [1, 2, 6] });
  updateFollowCamera(rig, camera, at(10, 0, -4), 1 / 60);
  assert.ok(close(camera.target, [10, 1.5, -4]), `target ${camera.target}`);
  assert.ok(close(camera.position, [11, 3.5, 2]), `position ${camera.position}`);
  assert.ok(Math.abs(rig.distance - Math.hypot(1, 2, 6)) < 1e-12);
  // A target turned a quarter left (+90° about y) faces −x: behind it is +x.
  const behind = createFollowCamera({ anchor: [0, 1, 0], offset: [0, 2, 6], turnWithTarget: true });
  updateFollowCamera(behind, camera, at(0, 0, 0, yaw(Math.PI / 2)), 1 / 60);
  assert.ok(close(camera.position, [6, 3, 0]), `turned position ${camera.position}`);
  assert.ok(Math.abs(behind.heading - Math.PI / 2) < 1e-9);
  // Across ±π the arm swings the short way: from 170° towards −170° the heading rises.
  const swing = createFollowCamera({ turnWithTarget: true, turnTime: 0.2 });
  updateFollowCamera(swing, camera, at(0, 0, 0, yaw((170 * Math.PI) / 180)), 1 / 60);
  updateFollowCamera(swing, camera, at(0, 0, 0, yaw((-170 * Math.PI) / 180)), 1 / 60);
  assert.ok(swing.heading > (170 * Math.PI) / 180 && swing.heading < (190 * Math.PI) / 180, `heading ${swing.heading}`);
});

test('the arm closes in at once and grows back on the same curve at 30, 60 and 120 frames per second', () => {
  const offset: [number, number, number] = [0, 2, 6], length = Math.hypot(...offset);
  const blockedUntil = 1, recoverTime = 0.3, margin = 0.2;
  const curves = [30, 60, 120].map(fps => {
    const camera = createCamera();
    const rig = createFollowCamera({ offset, recoverTime, margin });
    let time = 0;
    // Blocked up to and including t = 1 s, a frame time at every rate, so the last blocked frame is the same.
    const obstruction: ObstructionQuery = arm => { if (time <= blockedUntil) arm[6] = 2; };
    const samples = new Map<number, number>();
    const distances: number[] = [];
    for (let frame = 0; frame <= 3 * fps; frame++) {
      time = frame / fps;
      updateFollowCamera(rig, camera, at(0, 0, 0), 1 / fps, obstruction);
      distances.push(rig.distance);
      if (frame % (fps / 30) === 0) samples.set(Math.round(time * 30), rig.distance);
      // The camera stays on the line from the anchor, at the distance reported.
      const d = Math.hypot(camera.position[0] - camera.target[0], camera.position[1] - camera.target[1], camera.position[2] - camera.target[2]);
      assert.ok(Math.abs(d - rig.distance) < 1e-5);
    }
    // Blocked from the first frame: 2 − margin straight away, never longer while blocked.
    for (let frame = 0; frame <= blockedUntil * fps; frame++) assert.ok(Math.abs(distances[frame] - (2 - margin)) < 1e-12, `${fps}: frame ${frame}`);
    // Then it grows back: never shrinking, each step a share of the remaining gap, on the curve
    // L − (L − 1.8)·e^(−(t − 1) / τ), reaching the full arm.
    for (let frame = blockedUntil * fps + 1; frame < distances.length; frame++) {
      const step = distances[frame] - distances[frame - 1];
      assert.ok(step >= 0, `${fps}: frame ${frame} shrank`);
      assert.ok(step <= (length - distances[frame - 1]) * (1 / fps / recoverTime) + 1e-12, `${fps}: frame ${frame} jumped by ${step}`);
      const curve = length - (length - (2 - margin)) * Math.exp(-(frame / fps - blockedUntil) / recoverTime);
      assert.ok(Math.abs(distances[frame] - curve) < 1e-9, `${fps}: frame ${frame} at ${distances[frame]}, curve ${curve}`);
    }
    assert.ok(length - distances.at(-1)! < 0.01, `${fps}: ends at ${distances.at(-1)}`);
    return samples;
  });
  // The same distance at the same time, whatever the frame rate.
  for (const [tick, d] of curves[0]) {
    assert.ok(Math.abs(curves[1].get(tick)! - d) < 1e-9 && Math.abs(curves[2].get(tick)! - d) < 1e-9, `t = ${tick / 30}: ${d}, ${curves[1].get(tick)}, ${curves[2].get(tick)}`);
  }
  // resetFollowCamera places the next frame without smoothing.
  const camera = createCamera(), rig = createFollowCamera({ offset });
  updateFollowCamera(rig, camera, at(0, 0, 0), 1 / 60, arm => { arm[6] = 1; });
  resetFollowCamera(rig);
  updateFollowCamera(rig, camera, at(0, 0, 0), 1 / 60);
  assert.equal(rig.distance, length);
  // A query that reports nothing nearer, or nonsense, leaves the arm alone.
  updateFollowCamera(rig, camera, at(0, 0, 0), 1 / 60, arm => { arm[6] = NaN; });
  assert.equal(rig.distance, length);
});

test('a straight-down arm gives finite camera matrices', () => {
  const camera = createCamera();
  updateFollowCamera(createFollowCamera({ anchor: [0, 0, 0], offset: [0, 12, 0] }), camera, at(3, 0, 4), 1 / 60);
  updateCamera(camera, 16 / 9);
  for (const m of [camera.view, camera.proj, camera.viewProj, camera.invViewProj]) assert.ok(m.every(Number.isFinite));
  assert.ok(close(camera.position, [3, 12, 4]));
});

test('cameraObstruction stops at boxes, triangle meshes and heightfields', () => {
  const box = new World({ gravity: [0, 0, 0] });
  box.createBody({ type: 'static', shape: boxShape(4, 4, 0.2), position: [0, 0, 3] });
  const mesh = new World({ gravity: [0, 0, 0] });
  mesh.createBody({ type: 'static', shape: triangleMesh([-2, -2, 3, 2, -2, 3, 2, 2, 3, -2, 2, 3], [0, 1, 2, 0, 2, 3]) });
  const ground = new World({ gravity: [0, 0, 0] });
  ground.createBody({ type: 'static', shape: heightfield(21, 21, new Float64Array(21 * 21), 1, 1), position: [-10, 0, -10] });
  const along: [number, number, number] = [0, 0, 1];
  assert.ok(Math.abs(free(cameraObstruction(box, { radius: 0 }), 0, 0, 0, ...along, 6) - 2.9) < 1e-9);
  assert.ok(Math.abs(free(cameraObstruction(mesh, { radius: 0 }), 0, 0, 0, ...along, 6) - 3) < 1e-9);
  // From 1 m up, down and forward at 1 in 2: the ground is √5 away.
  const down = Math.hypot(1, 2);
  assert.ok(Math.abs(free(cameraObstruction(ground, { radius: 0 }), 0, 1, 0, 0, -1 / down, 2 / down, 6) - Math.sqrt(5)) < 1e-9);
  // Clear: the full distance.
  assert.equal(free(cameraObstruction(box), 0, 0, 0, 0, 0, -1, 6), 6);
});

test('the probe radius meets a post beside the line of sight that the centre ray misses', () => {
  const world = new World({ gravity: [0, 0, 0] });
  world.createBody({ type: 'static', shape: boxShape(0.1, 4, 0.1), position: [0.15, 0, 5.5] });
  assert.equal(free(cameraObstruction(world, { radius: 0 }), 0, 0, 0, 0, 0, 1, 6.2), 6.2);
  const hit = free(cameraObstruction(world, { radius: 0.2 }), 0, 0, 0, 0, 0, 1, 6.2);
  assert.ok(hit > 5.3 && hit < 5.5, `hit at ${hit}`);
  // The fan starts at the anchor: a wall right beside the target does not stop the camera.
  const beside = new World({ gravity: [0, 0, 0] });
  beside.createBody({ type: 'static', shape: boxShape(0.2, 4, 3), position: [0.3, 0, 0] });
  assert.equal(free(cameraObstruction(beside, { radius: 0.2 }), 0, 0, 0, 0, 0, 1, 6), 6);
});

test('the followed body is left out through the filter', () => {
  const world = new World({ gravity: [0, 0, 0] });
  const player = world.createBody({ shape: boxShape(1, 2, 1), position: [0, 0, 0] });
  assert.equal(free(cameraObstruction(world), 0, 0.5, 0, 0, 0, 1, 6), 0, 'a ray from inside the player meets it at once');
  assert.equal(free(cameraObstruction(world, { filter: { excludeBody: player } }), 0, 0.5, 0, 0, 0, 1, 6), 6);
});

test('options are checked', () => {
  const fails = (f: () => unknown, re: RegExp): void => { assert.throws(f, (e: Error) => e.name === 'EngineError' && re.test(e.message), re.source); };
  fails(() => createFollowCamera({ offset: [0, 0, 0] }), /^createFollowCamera: offset is \[0, 0, 0\]/);
  fails(() => createFollowCamera({ anchor: [0, NaN, 0] }), /^createFollowCamera: anchor is not three finite numbers$/);
  fails(() => createFollowCamera({ recoverTime: -1 }), /^createFollowCamera: recoverTime is -1/);
  fails(() => cameraObstruction(new World(), { radius: -0.1 }), /^cameraObstruction: radius is -0.1/);
});

test('following and probing allocate nothing per frame, against boxes, triangle meshes and heightfields', () => {
  // In a process of its own with synchronous V8 tiering, so warmup does not race background compilation.
  const script = fileURLToPath(new URL('./follow-camera-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = spawnSync(process.execPath, [...flags, script], { encoding: 'utf8', timeout: 120_000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.signal || 'follow camera allocation probe failed');
});
