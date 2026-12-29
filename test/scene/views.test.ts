// Ordered camera views on the CPU (src/scene-contract/views.ts), on the plan's fixtures: two players side by side with an
// orthographic tactical map drawn into a texture they see on a screen, route markers only the map camera admits, and
// a monitor camera that leaves its own screen out; and a pick in an offset viewport across a DPR change.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { createHit, raycastSpheres, rayFromCss } from '../../src/input/picking.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { planViews } from '../../src/render/view-plan.ts';
import { admits, ALL_VISIBILITY, CANVAS, DEFAULT_VISIBILITY, toOutputPixels, viewAt, type ViewDesc } from '../../src/scene-contract/views.ts';

const CANVAS_SIZE = { width: 1280, height: 720 };
const MAP = { width: 512, height: 512 };
// Visibility bits: 1 the world (the default), 2 the route markers, 4 the screen showing the map.
const WORLD = DEFAULT_VISIBILITY, MARKERS = 2, SCREEN = 4;

test('a placement is drawn and picked through a camera when its bits overlap the mask', () => {
  assert.ok(admits(ALL_VISIBILITY, DEFAULT_VISIBILITY), 'existing content and a camera with every bit');
  assert.ok(!admits(0, ALL_VISIBILITY), 'a zero mask selects nothing');
  assert.ok(admits(0x80000000, 0x80000000), 'the top bit counts');
  assert.ok(!admits(WORLD | SCREEN, MARKERS), 'the players do not see the markers');
});

test('split screen over a tactical map: the map draws first, is resolved once, and both players sample it', () => {
  const views: ViewDesc[] = [
    { destination: 0, mask: WORLD | MARKERS },
    { destination: CANVAS, rect: { x: 0, y: 0, width: 640, height: 720 }, mask: WORLD | SCREEN },
    { destination: CANVAS, rect: { x: 640, y: 0, width: 640, height: 720 }, mask: WORLD | SCREEN },
  ];
  // Target 0 is sampled by the screen's material only.
  const plan = planViews(views, CANVAS_SIZE, [MAP], [SCREEN]);
  assert.deepEqual(plan.rects[0], { x: 0, y: 0, width: 512, height: 512 }, 'no rectangle: the whole target');
  assert.deepEqual(plan.samples, [[], [0], [0]]);
  assert.deepEqual(plan.resolves, [[], [0], []], 'resolved before the first view that samples it, once');
  assert.equal(plan.rects[2].width / plan.rects[2].height, 640 / 720, 'each camera takes its rectangle\'s aspect');
});

test('a view that samples a target drawn later is the wrong order; one drawn by no view keeps its contents', () => {
  const late: ViewDesc[] = [{ destination: CANVAS, mask: WORLD | SCREEN }, { destination: 0, mask: WORLD | MARKERS }];
  assert.throws(() => planViews(late, CANVAS_SIZE, [MAP], [SCREEN]), /view 0 samples target 0, which view 1 draws later in the frame; put view 1 before view 0/);
  const stale = planViews([{ destination: CANVAS }], CANVAS_SIZE, [MAP], [SCREEN]);
  assert.deepEqual([stale.samples, stale.resolves], [[[0]], [[]]], 'nothing drew it this frame: nothing to resolve');
});

test('a monitor camera may not see its own screen; leaving it out of the mask lets the player see the live feed', () => {
  const monitor = (mask: number): ViewDesc[] => [{ destination: 0, mask }, { destination: CANVAS }];
  assert.throws(() => planViews(monitor(ALL_VISIBILITY), CANVAS_SIZE, [MAP], [SCREEN]),
    /view 0 samples target 0, which it draws into: leave the placements showing target 0 out of its camera's mask/);
  const plan = planViews(monitor(ALL_VISIBILITY & ~SCREEN), CANVAS_SIZE, [MAP], [SCREEN]);
  assert.deepEqual(plan.samples, [[], [0]]);
  assert.equal(ALL_VISIBILITY & ~SCREEN, -5, 'JavaScript gives the mask signed; it is taken as the same 32 bits');
});

test('views sampling each other\'s targets are reported as a cycle, and a mask edit that makes one is refused', () => {
  // Two security monitors, each camera seeing the other's screen (bits 8 and 16).
  const views = (maskA: number): ViewDesc[] => [{ destination: 0, mask: maskA }, { destination: 1, mask: WORLD | 8 }, { destination: CANVAS }];
  const ok = planViews(views(WORLD), CANVAS_SIZE, [MAP, MAP], [8, 16]);
  assert.deepEqual(ok.samples, [[], [0], [0, 1]]);
  assert.deepEqual(ok.resolves, [[], [0], [1]]);
  // Camera A now sees screen B: the configuration that publishes is planned first and refused.
  assert.throws(() => planViews(views(WORLD | 16), CANVAS_SIZE, [MAP, MAP], [8, 16]),
    /views 0 → 1 → 0 sample each other's targets in the same frame \(a cycle\)/);
});

test('rectangles lie inside their destination in whole output pixels', () => {
  const one = (rect: ViewDesc['rect'], destination = CANVAS): (() => void) => () => planViews([{ destination, rect }], CANVAS_SIZE, [MAP], []);
  assert.throws(one({ x: 640, y: 0, width: 641, height: 720 }), /view 0: rectangle 641 × 720 at \(640, 0\) does not lie inside the canvas, 1280 × 720/);
  assert.throws(one({ x: 0, y: 0, width: 600, height: 10 }, 0), /does not lie inside target 0, 512 × 512/);
  assert.throws(one({ x: 0, y: 0, width: 0, height: 10 }), /rectangle 0 × 10 has no area/);
  assert.throws(one({ x: 0.5, y: 0, width: 10, height: 10 }), /x 0.5 is not a whole number of pixels/);
  assert.throws(() => planViews([{ destination: 1 }], CANVAS_SIZE, [MAP], []), /destination 1 is neither CANVAS \(−1\) nor one of the 1 targets/);
  assert.throws(() => planViews([{ destination: CANVAS, mask: 2 ** 32 }], CANVAS_SIZE, [], []), /mask 4294967296 is not a 32-bit integer/);
  assert.throws(() => planViews([{ destination: CANVAS, mask: 1.5 }], CANVAS_SIZE, [], []), /mask 1.5 is not a 32-bit integer/);
  assert.throws(() => planViews([], CANVAS_SIZE, [], []), /at least one view/);
});

test('a pick in an offset viewport finds its view and the object under the pointer, before and after a DPR change', () => {
  // Picture in picture: a full-canvas player view and an inset map view drawn over its top right corner.
  const views: ViewDesc[] = [{ destination: CANVAS }, { destination: CANVAS, rect: { x: 880, y: 40, width: 360, height: 270 }, mask: WORLD | MARKERS }];
  const plan = planViews(views, CANVAS_SIZE, [], []);
  const inset = plan.rects[1];
  const map = createCamera({ projection: 'orthographic', height: 20, near: 0.1, far: 100 });
  lookAt(map, 0, 50, 0.001, 0, 0, 0);
  updateCamera(map, inset.width / inset.height);
  // A marker sphere at (3, 0, 2): where it is drawn in the inset.
  const marker = [3, 0, 2, 0.5];
  const c = map.viewProj, w = c[3] * 3 + c[7] * 0 + c[11] * 2 + c[15];
  const nx = (c[0] * 3 + c[4] * 0 + c[8] * 2 + c[12]) / w, ny = (c[1] * 3 + c[5] * 0 + c[9] * 2 + c[13]) / w;
  const px = inset.x + ((nx + 1) / 2) * inset.width, py = inset.y + ((1 - ny) / 2) * inset.height;
  const out = new Float64Array(2), ray = new Float32Array(6);
  for (const dpr of [1, 2, 1.5]) {
    // The element keeps its CSS size; the drawing buffer is the canvas size here, the CSS size 1280 / dpr.
    const cssW = CANVAS_SIZE.width / dpr, cssH = CANVAS_SIZE.height / dpr;
    toOutputPixels(out, px / dpr, py / dpr, cssW, cssH, CANVAS_SIZE.width, CANVAS_SIZE.height);
    assert.ok(Math.abs(out[0] - px) < 1e-9 && Math.abs(out[1] - py) < 1e-9, `dpr ${dpr}: output pixel`);
    const v = viewAt(views, plan, out[0], out[1]);
    assert.equal(v, 1, `dpr ${dpr}: the inset is over the player view there`);
    const r = plan.rects[v];
    rayFromCss(ray, out[0] - r.x, out[1] - r.y, r.width, r.height, map.invViewProj);
    const hit = createHit();
    assert.equal(raycastSpheres(ray, marker, 1, hit), 0, `dpr ${dpr}: the marker is hit`);
  }
  assert.equal(viewAt(views, plan, 100, 600), 0, 'outside the inset: the player view');
  assert.equal(viewAt(views, plan, 1280, 10), -1, 'past the canvas: no view');
  assert.equal(viewAt([{ destination: 0 }], planViews([{ destination: 0 }], CANVAS_SIZE, [MAP], []), 10, 10), -1, 'a texture view is not under the pointer');
});

test('a view list as the game writes it: a view without a destination draws into the canvas', () => {
  const rects = [{ x: 0, y: 0, width: 400, height: 600 }, { x: 400, y: 0, width: 400, height: 600 }, { x: 0, y: 0, width: 64, height: 64 }];
  const views = [{}, {}, { destination: 0 }];
  assert.equal(viewAt(views, { rects }, 10, 10), 0, 'the texture target over it is not on the canvas');
  assert.equal(viewAt(views, { rects }, 500, 10), 1);
});
