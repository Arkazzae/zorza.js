// examples/rooms-experiment against hand-worked layouts and against a CPU rasteriser that knows nothing of the culling.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Horizon } from '../../examples/rooms-experiment/horizon.ts';
import { measure } from '../../bench/tracks/rooms-measure.ts';
import { CellGraph, type Portal } from '../../examples/rooms-experiment/portals.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

// Two rooms side by side along -Z, 10 m each, joined by a doorway 2 m wide and 3 m high in the middle of z = -10.
const cells = Float32Array.from([-5, 0, -10, 5, 4, 0, -5, 0, -20, 5, 4, -10]);
const doorway = (): Portal => ({ a: 0, b: 1, corners: [-1, 0, -10, 1, 0, -10, 1, 3, -10, -1, 3, -10], open: true });

/** A half-metre cube around (x, y, z). */
const cube = (x: number, y: number, z: number): number[] => [x - 0.25, y - 0.25, z - 0.25, x + 0.25, y + 0.25, z + 0.25];

function cameraAt(eye: number[], target: number[]) {
  const camera = createCamera(Math.PI / 2, 0.1);
  lookAt(camera, eye[0], eye[1], eye[2], target[0], target[1], target[2]);
  updateCamera(camera, 1);
  return camera;
}

test('a room is seen only through its open doorway', () => {
  // From (0, 1.5, -2) the doorway, 8 m away and ±1 m wide, shows |x| <= (-z - 2) / 8 of the far room.
  // Items: straight ahead; far to the side; in this room; outside the building.
  const boxes = Float32Array.from([...cube(0, 1.5, -15), ...cube(4, 1.5, -12), ...cube(2, 1.5, -5), ...cube(30, 1.5, -15)]);
  const door = doorway(), graph = new CellGraph(cells, [door]);
  graph.setItems(boxes, 4);
  const camera = cameraAt([0, 1.5, -2], [0, 1.5, -12]);
  const kept = (): boolean[] => [0, 1, 2, 3].map(i => graph.visible(boxes, i));
  assert.equal(graph.view(camera.viewProj, camera.position, 0), true);
  assert.deepEqual(kept(), [true, false, true, true]);
  door.open = false;
  graph.view(camera.viewProj, camera.position, 0);
  assert.equal(graph.seen(1), false);
  assert.deepEqual(kept(), [false, false, true, true]);
  // An eye in no room leaves every item to the frustum.
  const outside = cameraAt([20, 1.5, -2], [20, 1.5, -12]);
  assert.equal(graph.view(outside.viewProj, outside.position), false);
  assert.deepEqual(kept(), [true, true, true, true]);
});

test('an eye in the doorway looks through all of it, and a mirror view starts from its own room', () => {
  const boxes = Float32Array.from([...cube(1.5, 1.5, -12), ...cube(0, 1.5, -5)]);
  const graph = new CellGraph(cells, [doorway()]);
  graph.setItems(boxes, 2);
  // 2 m before the box and past the doorway's own edges (|x| <= 1): only the doorway underfoot lets it be seen.
  const inDoor = cameraAt([0, 1.5, -9.9], [0, 1.5, -20]);
  graph.view(inDoor.viewProj, inDoor.position);
  assert.equal(graph.visible(boxes, 0), true);
  // A reflected eye lies behind its wall, in no room: the walk starts in the mirror's room with the mirror's rectangle.
  const reflected = cameraAt([0, 1.5, 2], [0, 1.5, -10]);
  assert.equal(graph.view(reflected.viewProj, reflected.position, 0, 0, [-0.1, -0.1, 0.1, 0.1]), true);
  assert.equal(graph.visible(boxes, 1), true);
  assert.equal(graph.visible(boxes, 0), false);
});

test('a light reaches the rooms its open doorways lead to, within its range', () => {
  const door = doorway(), graph = new CellGraph(cells, [door]), out = new Uint8Array(2);
  assert.equal(graph.reachable([0, 2, -2], 9, out), 2);
  assert.equal(graph.reachable([0, 2, -2], 7, out), 1);
  door.open = false;
  assert.equal(graph.reachable([0, 2, -2], 9, out), 1);
  assert.deepEqual([...out], [1, 0]);
});

test('bad cells and portals are refused', () => {
  assert.throws(() => new CellGraph(new Float32Array(5), []), /six numbers/);
  assert.throws(() => new CellGraph(cells, [{ ...doorway(), b: 2 }]), /two different cells/);
});

test('the ground hides what stays under the slope it already passed', () => {
  // A ridge 5 m high from 10 m to 11 m ahead (+X) of an eye 2 m up, 8 m wide. Its top stands 3 m above the eye, and its
  // far corner is hypot(11, 4) m away, so it hides every slope up to 3 / hypot(11, 4) = 0.256.
  const ridge = Float32Array.from([10, -4, 11, 4, 5]);
  const horizon = new Horizon(ridge), far = Math.hypot(11, 4);
  const boxAt = (x: number, top: number, z = 0): number[] => [x, 0, z - 0.5, x + 1, top, z + 0.5];
  const boxes = Float32Array.from([
    ...boxAt(50, 2 + 50 * (3 / far) - 1), // under it
    ...boxAt(50, 2 + 50 * (3 / far) + 1), // over it
    ...boxAt(5, 1), // in front of the ridge
    ...boxAt(50, 1, 40), // beside it
  ]);
  const list = Int32Array.of(0, 1, 2, 3);
  const n = horizon.filter(boxes, list, 4, [0, 2, 0]);
  assert.deepEqual([...list.subarray(0, n)], [1, 2, 3]);
  // From above, a ray to ground behind the ridge passes over it only if it is flat enough to dip under its top.
  const high = Int32Array.of(0);
  assert.equal(horizon.filter(Float32Array.from(boxAt(50, 0)), high, 1, [0, 30, 0]), 1);
});

test('the interior track loses nothing that has a pixel, and most of the instances behind walls', () => {
  const row = measure('interior', 6, 12, 240);
  assert.equal(row.lost, 0);
  assert.ok(row.checked >= 10);
  assert.ok(row.keptInstances < row.frustumInstances * 0.15, `${row.keptInstances} of ${row.frustumInstances}`);
  assert.ok(row.kept < row.frustum * 0.6, `${row.kept} of ${row.frustum} chunks`);
});

test('the mountains track loses nothing that has a pixel, and most of the instances behind ridges', () => {
  const row = measure('mountains', 64, 60, 240, 0.25);
  assert.equal(row.lost, 0);
  assert.ok(row.keptInstances < row.frustumInstances * 0.5, `${row.keptInstances} of ${row.frustumInstances}`);
});
