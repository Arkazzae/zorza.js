// Picking against analytic references with the reverse-Z infinite camera.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import * as ray from '../../src/core/math/ray.ts';
import { createGestures, addBox, addObb, addPlane, addSphere, createDrag, createHit, createHover, createPickList, pick, raycastBoxes, raycastObbs, raycastPlanes, raycastSpheres, rayFromCss, rayFromPointer, resetHit, screenToPlane } from '../../src/input/index.ts';
import { Key, PICK_SHAPE_BOX, PICK_SHAPE_OBB, PICK_SHAPE_PLANE, PICK_SHAPE_SPHERE } from '../../src/input/raw.ts';
import { rig } from './fake-dom.ts';

const F32 = 2e-5;
const near = (a: number, b: number, eps = F32, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

/** Camera at (0, 0, 5) looking down −Z with a 90° vertical field of view, square aspect, near 0.1. */
function camera() {
  const cam = createCamera(Math.PI / 2, 0.1);
  lookAt(cam, 0, 0, 5, 0, 0, 0);
  updateCamera(cam, 1);
  return cam;
}

test('screenToPlane projects a click and reuses an optional result only on a hit', () => {
  const cam = camera(), canvas = { clientWidth: 200, clientHeight: 200 };
  const wall = [0, 0, 1, 0];
  const point = screenToPlane(cam, canvas, 150, 50, wall)!;
  near(point[0], 2.5); near(point[1], 2.5); near(point[2], 0);
  const out = new Float32Array([1, 2, 3]);
  for (const plane of [[0, 1, 0, 0], [0, 0, 1, -5], [0, 0, 0, 1], [], [0, 0, 1, Infinity]]) {
    assert.equal(screenToPlane(cam, canvas, 100, 100, plane, out), null);
  }
  assert.equal(screenToPlane(cam, { ...canvas, clientHeight: 0 }, 100, 50, wall, out), null);
  assert.equal(screenToPlane(cam, canvas, NaN, 50, wall, out), null);
  assert.deepEqual([...out], [1, 2, 3]);
  assert.equal(screenToPlane(cam, canvas, 100, 150, [0, 1, 0, 1], out), out);
  near(out[0], 0); near(out[1], -1); near(out[2], 3);
  near(point[0], 2.5);
});

test('ray through NDC: origin on the near plane, direction matches the projection', () => {
  const cam = camera();
  const r = ray.create();
  ray.fromNdc(r, cam.invViewProj, 0, 0);
  near(r[0], 0); near(r[1], 0); near(r[2], 4.9, 1e-4);
  near(r[3], 0); near(r[4], 0); near(r[5], -1);
  // tan(45°) = 1: NDC x 0.5 is half way to the frustum edge, direction (0.5, 0, −1) normalised.
  ray.fromNdc(r, cam.invViewProj, 0.5, -0.25);
  const l = Math.hypot(0.5, 0.25, 1);
  near(r[3], 0.5 / l); near(r[4], -0.25 / l); near(r[5], -1 / l);
  near(r[0], 0.05, 1e-4, 'near-plane point x = 0.5 × near');
  // CSS pixel (600, 300) of an 800 × 600 element is NDC (0.5, 0).
  const c = ray.create();
  rayFromCss(c, 600, 300, 800, 600, cam.invViewProj);
  near(c[3], 0.5 / Math.hypot(0.5, 1)); near(c[4], 0);
});

test('spheres, boxes, oriented boxes and planes against analytic hits', () => {
  const cam = camera();
  const r = ray.create();
  ray.fromNdc(r, cam.invViewProj, 0, 0);
  const hit = createHit();
  // Unit sphere at the origin: hit at z = 1, t = 4.9 − 1.
  assert.equal(raycastSpheres(r, [3, 0, 0, 1, 0, 0, 0, 1], 2, hit), 1);
  near(hit.t, 3.9, 1e-4); near(hit.point[2], 1, 1e-4); near(hit.normal[2], 1);
  assert.equal(hit.kind, 'sphere');
  // A nearer box replaces it only when nearer.
  assert.equal(raycastBoxes(r, [-1, -1, 1.5, 1, 1, 2], 1, hit), 0);
  near(hit.point[2], 2, 1e-4); near(hit.normal[2], 1); assert.equal(hit.kind, 'box');
  assert.equal(raycastSpheres(r, [0, 0, 0, 1], 1, hit), -1, 'farther sphere does not replace the box');
  // Oriented box rotated 45° about Y, half extents 1: the ray meets its vertical edge at z = √2.
  resetHit(hit);
  const s = Math.sin(Math.PI / 8), c = Math.cos(Math.PI / 8);
  assert.equal(raycastObbs(r, [0, 0, 0, 1, 1, 1, 0, s, 0, c], 1, hit), 0);
  near(hit.point[2], Math.SQRT2, 1e-4);
  assert.equal(hit.kind, 'obb');
  near(Math.hypot(hit.normal[0], hit.normal[1], hit.normal[2]), 1, 1e-5);
  // Plane z = −2 (n = +z, d = 2), hit from the front; the same plane with a flipped normal also hits and faces the ray.
  resetHit(hit);
  assert.equal(raycastPlanes(r, [0, 0, 1, 2, 0, 0, -1, -2], 2, hit), 0);
  near(hit.point[2], -2, 1e-4); near(hit.normal[2], 1); assert.equal(hit.kind, 'plane');
  resetHit(hit);
  raycastPlanes(r, [0, 0, -1, -2], 1, hit);
  near(hit.normal[2], 1, F32, 'normal flipped toward the ray');
  // An off-axis ray against a sphere: distance from the analytic quadratic.
  ray.fromNdc(r, cam.invViewProj, 0.1, 0.05);
  resetHit(hit);
  raycastSpheres(r, [0, 0, 0, 1], 1, hit);
  const ox = r[0], oy = r[1], oz = r[2], dx = r[3], dy = r[4], dz = r[5];
  const b = ox * dx + oy * dy + oz * dz, cc = ox * ox + oy * oy + oz * oz - 1;
  near(hit.t, -b - Math.sqrt(b * b - cc), 1e-4);
  // Ray starting inside a box: t = 0, normal faces back along the ray.
  const inside = ray.set(ray.create(), 0, 0, 0, 0, 0, -1);
  resetHit(hit);
  raycastBoxes(inside, [-1, -1, -1, 1, 1, 1], 1, hit);
  near(hit.t, 0); near(hit.normal[2], 1);
});

test('pick lists: nearest wins, masks and disabled shapes are skipped, ids reported', () => {
  const cam = camera();
  const r = ray.create();
  ray.fromNdc(r, cam.invViewProj, 0, 0);
  const list = createPickList(8);
  addPlane(list, 100, 0, 1, 0, 1);            // floor y = −1, not on this ray (parallel)
  const floor = addBox(list, 200, -2, -1, -2, 2, -0.9, 2);
  const plate = addObb(list, 300, 0, 0, 0.5, 0.3, 0.45, 0.01, 0, 0, 0, 1, 2);
  const ball = addSphere(list, 400, 0, 0, 2, 0.2, 4);
  const hit = createHit();
  assert.equal(pick(list, r, hit), ball);
  assert.equal(hit.id, 400);
  assert.equal(pick(list, r, hit, 1 | 2), plate, 'mask skips the ball');
  near(hit.point[2], 0.51, 1e-4);
  list.enabled[plate] = 0;
  assert.equal(pick(list, r, hit, 1 | 2), -1);
  // Looking down at the floor from above.
  ray.set(r, 0, 5, 0, 0, -1, 0);
  assert.equal(pick(list, r, hit, 1), floor);
  near(hit.point[1], -0.9, 1e-5); near(hit.normal[1], 1);
});

test('ray from a pointer equals the ray from its CSS position', () => {
  const r = rig();
  r.el.rect = { left: 50, top: 20, width: 800, height: 600 };
  r.input.refreshRect();
  r.frame();
  const cam = camera();
  updateCamera(cam, 800 / 600);
  r.ptr('pointermove', 1, 200, 450);
  r.frame();
  const a = ray.create(), b = ray.create();
  assert.equal(rayFromPointer(a, r.input, r.input.pointers.mouse, cam.invViewProj), true);
  rayFromCss(b, 200, 450, 800, 600, cam.invViewProj);
  for (let i = 0; i < 6; i++) near(a[i], b[i], 1e-6);
  assert.equal(rayFromPointer(a, r.input, 15, cam.invViewProj), false);
});

test('hover enter / leave and drag: threshold, horizontal drag plane, drop, cancel, click', () => {
  const r = rig();
  const cam = createCamera(Math.PI / 3, 0.1);
  lookAt(cam, 0, 4, 4, 0, 0, 0);
  updateCamera(cam, 800 / 600);
  const list = createPickList(4);
  const box = addBox(list, 7, -0.5, 0, -0.5, 0.5, 0.2, 0.5);
  const hover = createHover(r.input, list);
  const drag = createDrag(r.input, list);
  // Project the box top centre (0, 0.2, 0) to CSS px.
  const vp = cam.viewProj;
  const project = (x: number, y: number, z: number): [number, number] => {
    const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12], cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13], cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
    return [(cx / cw * 0.5 + 0.5) * 800, (0.5 - cy / cw * 0.5) * 600];
  };
  const [bx, by] = project(0, 0.2, 0);
  r.frame();
  r.ptr('pointermove', 1, 5, 5); r.frame(); hover.update(cam.invViewProj);
  assert.equal(hover.id, -1);
  r.ptr('pointermove', 1, bx, by); r.frame(); hover.update(cam.invViewProj);
  assert.equal(hover.changed, true); assert.equal(hover.entered, 7);
  r.frame(); hover.update(cam.invViewProj);
  assert.equal(hover.changed, false);
  // Press on the box.
  r.ptr('pointerdown', 1, bx, by); r.frame(); drag.update(cam.invViewProj);
  assert.equal(drag.state, 'pressed'); assert.equal(drag.id, 7);
  near(drag.grab[1], 0.2, 1e-4);
  assert.equal(r.input.pointers.owner[r.input.pointers.mouse], 4, 'drag owns the pointer');
  r.ptr('pointermove', 1, bx + 2, by, { buttons: 1 }); r.frame(); drag.update(cam.invViewProj);
  assert.equal(drag.started, false, 'below the 4 px threshold');
  const [tx, ty] = project(1, 0.2, 0.5);
  r.ptr('pointermove', 1, tx, ty, { buttons: 1 }); r.frame(); drag.update(cam.invViewProj);
  assert.equal(drag.started, true);
  near(drag.position[0], 1, 1e-3); near(drag.position[1], 0.2, 1e-4); near(drag.position[2], 0.5, 1e-3);
  near(drag.offset[0], 1 - drag.grab[0], 1e-6);
  r.ptr('pointerup', 1, tx, ty); r.frame(); drag.update(cam.invViewProj);
  assert.equal(drag.dropped, true); assert.equal(drag.state, 'idle');
  assert.equal(r.input.pointers.owner[r.input.pointers.mouse], 0);
  // Escape cancels and puts the position back.
  r.ptr('pointerdown', 1, bx, by); r.frame(); drag.update(cam.invViewProj);
  r.ptr('pointermove', 1, tx, ty, { buttons: 1 }); r.frame(); drag.update(cam.invViewProj);
  r.key('keydown', 'Escape'); r.frame(); drag.update(cam.invViewProj);
  assert.equal(drag.cancelled, true);
  for (let i = 0; i < 3; i++) near(drag.position[i], drag.grab[i], 1e-6);
  assert.equal(r.input.keyboard.pressed('Escape'), true);
  r.key('keyup', 'Escape');
  r.ptr('pointerup', 1, tx, ty); r.frame(); drag.update(cam.invViewProj);
  // Press and a fast move inside one frame: the pick uses the press position.
  r.ptr('pointerdown', 1, bx, by); r.ptr('pointermove', 1, tx, ty, { buttons: 1 }); r.frame(); drag.update(cam.invViewProj);
  assert.equal(drag.state, 'pressed', 'picked at the press position');
  assert.equal(drag.id, 7);
  r.frame(); drag.update(cam.invViewProj);
  assert.equal(drag.started, true);
  r.ptr('pointerup', 1, tx, ty); r.frame(); drag.update(cam.invViewProj);
  assert.equal(drag.dropped, true);
  // Click: press and release on the box without moving.
  r.ptr('pointerdown', 1, bx, by); r.ptr('pointerup', 1, bx, by); r.frame(); drag.update(cam.invViewProj);
  assert.equal(drag.clicked, true);
  void box;
});

test('a press and a fast move inside one frame: the picking drag gets the pointer, not gestures or drag-look', () => {
  const r = rig();
  const g = createGestures(r.input);
  const cam = createCamera(Math.PI / 3, 0.1);
  lookAt(cam, 0, 4, 4, 0, 0, 0);
  updateCamera(cam, 800 / 600);
  const list = createPickList(2);
  addBox(list, 1, -0.5, 0, -0.5, 0.5, 0.2, 0.5);
  const drag = createDrag(r.input, list);
  r.frame();
  r.ptr('pointerdown', 1, 400, 330); // the box is near the screen centre
  r.ptr('pointermove', 1, 460, 330, { buttons: 1 });
  r.frame();
  drag.update(cam.invViewProj);
  assert.equal(g.dragging, false, 'no gesture drag in the press frame');
  assert.equal(drag.state, 'pressed');
  r.ptr('pointermove', 1, 480, 330, { buttons: 1 });
  r.frame();
  drag.update(cam.invViewProj);
  assert.equal(drag.state, 'dragging');
  assert.equal(g.dragging, false, 'the gesture recogniser leaves owned pointers alone');
});
