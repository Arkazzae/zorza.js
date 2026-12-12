// Point and line picking: tolerance from the drawn footprint in output pixels, just inside and just outside it; the
// nearest in view depth among overlapping primitives, then the lower handle and ordinal; segments clipped at the
// near plane and to the viewport; perspective-correct hit positions; the same pick at another zoom, device pixel
// ratio and internal render scale; and an indexed strip whose indices are edited.

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { createPrimitiveHit, pickPrimitives, pickSetOfLines, type PickPrimitiveSet, type PickViewport, type PrimitiveKind } from '../../src/scene/primitive-picking.ts';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const VIEW: PickViewport = { x: 0, y: 0, width: 800, height: 600 };

/** A camera at the origin looking down −Z, updated for `view`'s aspect. */
function camera(view = VIEW, projection: 'perspective' | 'orthographic' = 'perspective', height = 10): Camera {
  const cam = createCamera({ projection, height, near: 0.5, far: 100, fovY: Math.PI / 2 });
  lookAt(cam, 0, 0, 0, 0, 0, -1);
  updateCamera(cam, view.width / view.height);
  return cam;
}

function set(kind: PrimitiveKind, positions: number[], options: Partial<PickPrimitiveSet> = {}): PickPrimitiveSet {
  const n = kind === 'points' ? positions.length / 3 : options.indices ? options.indices.length : positions.length / 3;
  return { handle: 1, kind, positions, indices: null, first: 0, count: n, world: IDENTITY, size: 8, ...options };
}

/** Where a world point is drawn in `view`, output pixels. */
function project(cam: Camera, view: PickViewport, x: number, y: number, z: number): [number, number] {
  const m = cam.viewProj;
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13], cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [view.x + (cx / cw * 0.5 + 0.5) * view.width, view.y + (0.5 - cy / cw * 0.5) * view.height];
}

const near = (a: number, b: number, eps = 1e-6): boolean => Math.abs(a - b) <= eps;

test('a point is hit within half its size of its centre, plus the slop; just outside, not', () => {
  const cam = camera(), hit = createPrimitiveHit();
  const sets = [set('points', [0, 0, -10, 1, 0, -10])];
  const [x, y] = project(cam, VIEW, 0, 0, -10);
  assert.ok(near(x, 400) && near(y, 300));
  assert.ok(pickPrimitives(cam, VIEW, x + 3.999, y, sets, 1, hit));
  assert.deepEqual([hit.set, hit.handle, hit.kind, hit.ordinal], [0, 1, 'point', 0]);
  assert.ok(near(hit.depth, 10) && near(hit.distance, 3.999));
  assert.deepEqual([...hit.point], [0, 0, -10]);
  assert.equal(pickPrimitives(cam, VIEW, x + 4.001, y, sets, 1, hit), false);
  assert.equal(hit.set, -1, 'a miss resets the hit');
  assert.ok(pickPrimitives(cam, VIEW, x + 4.001, y, sets, 1, hit, 0.01), 'the slop widens it');
  // The second point, 1 m to the right at 10 m: 40 px away with a 90° field of view over 800 × 600.
  const [x1] = project(cam, VIEW, 1, 0, -10);
  assert.ok(pickPrimitives(cam, VIEW, x1 - 2, y, sets, 1, hit));
  assert.equal(hit.ordinal, 1);
});

test('a line is hit within half its width of its centre line; the hit is where it is drawn, perspective-correct', () => {
  const cam = camera(), hit = createPrimitiveHit();
  // Receding along x and z: equal steps on screen are not equal steps along the segment.
  const s = [set('segments', [-1, 0, -2, 3, 0, -20], { size: 6 })];
  const P = [1, 0, -11];
  const [px, py] = project(cam, VIEW, P[0], P[1], P[2]);
  assert.ok(pickPrimitives(cam, VIEW, px, py + 2.999, s, 1, hit));
  assert.deepEqual([hit.kind, hit.ordinal], ['segment', 0]);
  assert.ok(near(hit.point[0], 1, 1e-4) && near(hit.point[2], -11, 1e-4), `${[...hit.point]}`);
  assert.ok(near(hit.depth, 11, 1e-4));
  assert.ok(near(hit.distance, 2.999, 1e-6));
  assert.equal(pickPrimitives(cam, VIEW, px, py + 3.001, s, 1, hit), false);
});

test('overlapping primitives: the nearest in view depth wins, then the lower handle, then the lower ordinal, in any order', () => {
  const cam = camera(), hit = createPrimitiveHit();
  // Two segments crossing the view centre at 5 m and 10 m, and a point at 20 m, all under the same pixel.
  const far = set('segments', [-1, 0, -10, 1, 0, -10], { handle: 2 });
  const nearer = set('segments', [0, -1, -5, 0, 1, -5], { handle: 9 });
  const point = set('points', [0, 0, -20], { handle: 1 });
  for (const order of [[far, nearer, point], [point, nearer, far], [nearer, point, far]]) {
    assert.ok(pickPrimitives(cam, VIEW, 400, 300, order, 3, hit));
    assert.equal(hit.handle, 9);
    assert.ok(near(hit.depth, 5));
  }
  // At the same depth, the lower handle, then the lower ordinal.
  const a = set('segments', [-1, 0, -5, 1, 0, -5, -1, 0, -5, 1, 0, -5], { handle: 4 });
  const b = set('points', [0, 0, -5], { handle: 3 });
  assert.ok(pickPrimitives(cam, VIEW, 400, 300, [a, b], 2, hit));
  assert.deepEqual([hit.handle, hit.kind], [3, 'point']);
  assert.ok(pickPrimitives(cam, VIEW, 400, 300, [a], 1, hit));
  assert.deepEqual([hit.handle, hit.ordinal], [4, 0]);
});

test('a segment crossing the near plane is tested where it is drawn; one wholly behind the camera is not', () => {
  const cam = camera(), hit = createPrimitiveHit();
  // From behind the camera to 20 m ahead, 1 m below the view axis: its far part is drawn below the centre.
  const crossing = [set('segments', [0, -1, 5, 0, -1, -20])];
  const [x, y] = project(cam, VIEW, 0, -1, -8);
  assert.ok(pickPrimitives(cam, VIEW, x, y, crossing, 1, hit));
  assert.ok(near(hit.point[2], -8, 1e-3) && near(hit.depth, 8, 1e-3), `${[...hit.point]}`);
  assert.ok(Number.isFinite(hit.distance));
  // The near plane is at 0.5 m: its clipped end is at the bottom edge or beyond, never past the camera.
  const [xn, yn] = project(cam, VIEW, 0, -1, -0.5);
  assert.ok(yn >= 600, `${xn}, ${yn}`);
  const behind = [set('segments', [0, 0, 1, 0, 0, 5]), set('points', [0, 0, 0.25])];
  assert.equal(pickPrimitives(cam, VIEW, 400, 300, behind, 2, hit), false);
  // An orthographic camera clips at its far plane too.
  const ortho = camera(VIEW, 'orthographic');
  assert.equal(pickPrimitives(ortho, VIEW, 400, 300, [set('points', [0, 0, -150])], 1, hit), false);
  assert.ok(pickPrimitives(ortho, VIEW, 400, 300, [set('segments', [0, 0, -50, 0, 0, -150])], 1, hit));
  assert.ok(near(hit.depth, 50), 'the nearest drawn part of a segment seen end on');
});

test('only what the viewport shows is hit, and only by a cursor inside it', () => {
  const view: PickViewport = { x: 100, y: 50, width: 400, height: 300 };
  const cam = camera(view), hit = createPrimitiveHit();
  // A point just outside the rectangle's left edge, within tolerance of a cursor just inside: not drawn, not hit.
  const left = 100 - 2;
  const z = -10, xw = (left - 100 - 200) / 200 * (10 * (400 / 300));
  const outside = [set('points', [xw, 0, z])];
  const [px] = project(cam, view, xw, 0, z);
  assert.ok(near(px, left, 1e-3));
  assert.equal(pickPrimitives(cam, view, 101, 200, outside, 1, hit), false);
  // A segment running out of the rectangle is hit inside it, not beyond.
  const across = [set('segments', [-100, 0, -10, 0, 0, -10])];
  assert.ok(pickPrimitives(cam, view, 102, 200, across, 1, hit));
  assert.equal(pickPrimitives(cam, view, 99, 200, across, 1, hit), false, 'the cursor is outside the viewport');
  assert.throws(() => pickPrimitives(cam, { x: 0, y: 0, width: 0, height: 10 }, 0, 0, across, 1, hit), /viewport 0 × 10 has no area/);
});

test('zoom and the device pixel ratio change a pick as they change the drawing; the internal render scale does not enter', () => {
  const hit = createPrimitiveHit();
  const sets = [set('points', [0.2, 0, -10], { size: 8 })];
  const cam1 = camera();
  const [x1, y1] = project(cam1, VIEW, 0.2, 0, -10);
  assert.ok(pickPrimitives(cam1, VIEW, x1 + 3.5, y1, sets, 1, hit));
  // Twice the device pixel ratio: twice the output pixels, sizes given in them twice as large.
  const view2: PickViewport = { x: 0, y: 0, width: 1600, height: 1200 };
  const cam2 = camera(view2);
  const sets2 = [set('points', [0.2, 0, -10], { size: 16 })];
  const [x2, y2] = project(cam2, view2, 0.2, 0, -10);
  assert.ok(near(x2, x1 * 2) && near(y2, y1 * 2));
  assert.ok(pickPrimitives(cam2, view2, x2 + 7, y2, sets2, 1, hit));
  assert.ok(near(hit.distance, 7));
  assert.equal(pickPrimitives(cam2, view2, x2 + 8.1, y2, sets2, 1, hit), false);
  // Orthographic zoom: half the view height, the point twice as far from the centre on screen.
  const wide = camera(VIEW, 'orthographic', 10), close = camera(VIEW, 'orthographic', 5);
  const [xw] = project(wide, VIEW, 0.2, 0, -10), [xc] = project(close, VIEW, 0.2, 0, -10);
  assert.ok(near(xc - 400, 2 * (xw - 400)));
  assert.ok(pickPrimitives(close, VIEW, xc, 300, sets, 1, hit));
  assert.equal(pickPrimitives(close, VIEW, xw, 300, sets, 1, hit), false);
});

test('an indexed strip hits segment k between its range\'s vertices k and k + 1, and follows an edit of its indices', () => {
  const cam = camera(), hit = createPrimitiveHit();
  const positions = [-2, 0, -10, -1, 1, -10, 0, 0, -10, 1, 1, -10, 2, 0, -10];
  const indices = new Uint16Array([0, 1, 2, 3, 4]);
  const strip = set('strip', positions, { indices, first: 0, count: 5 });
  const [x, y] = project(cam, VIEW, 0.5, 0.5, -10);
  assert.ok(pickPrimitives(cam, VIEW, x, y, [strip], 1, hit));
  assert.deepEqual([hit.kind, hit.ordinal], ['segment', 2]);
  // A range from index 1: the same segment is ordinal 1 of the draw.
  assert.ok(pickPrimitives(cam, VIEW, x, y, [{ ...strip, first: 1, count: 4 }], 1, hit));
  assert.equal(hit.ordinal, 1);
  // Edit the strip: vertex 3 moves out of the way, so the cursor falls on nothing.
  indices[3] = 0;
  assert.equal(pickPrimitives(cam, VIEW, x, y, [strip], 1, hit), false);
  // Segments take pairs; an odd last index is left out.
  const pairs = set('segments', positions, { indices: new Uint16Array([0, 1, 2, 3, 4]), count: 5 });
  assert.ok(pickPrimitives(cam, VIEW, ...project(cam, VIEW, 0.5, 0.5, -10), [pairs], 1, hit));
  assert.equal(hit.ordinal, 1);
  assert.throws(() => pickPrimitives(cam, VIEW, x, y, [{ ...strip, count: 9 }], 1, hit), /set 0 draws 0 to 8, past its 5 indices/);
  assert.throws(() => pickPrimitives(cam, VIEW, x, y, [set('strip', positions, { indices: new Uint16Array([0, 7]), count: 2 })], 1, hit), /set 0 index 1 is 7, not one of its 5 vertices/);
});

test('a set\'s world transform places it', () => {
  const cam = camera(), hit = createPrimitiveHit();
  // Translated 2 m right and scaled ×2: the point (1, 0, −5) in the set's space is drawn at (4, 0, −10).
  const world = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 2, 0, 0, 1];
  const [x, y] = project(cam, VIEW, 4, 0, -10);
  assert.ok(pickPrimitives(cam, VIEW, x, y, [set('points', [1, 0, -5], { world })], 1, hit));
  assert.deepEqual([...hit.point], [4, 0, -10]);
  // The same matrix as the third of a table of transforms, read in place.
  const table = new Float32Array(48);
  table.set(world, 32);
  assert.ok(pickPrimitives(cam, VIEW, x, y, [set('points', [1, 0, -5], { world: table, worldOffset: 32 })], 1, hit));
  assert.deepEqual([...hit.point], [4, 0, -10]);
});

test('a drawn set (LinesDesc) picks with the drawing\'s defaults; square points are hit within their square', () => {
  const cam = camera(), hit = createPrimitiveHit();
  const desc = { kind: 'points' as const, positions: [0, 0, -10, 1, 0, -10, 2, 0, -10] };
  const set = pickSetOfLines(desc, 7, IDENTITY);
  assert.deepEqual([set.first, set.count, set.size, set.round, set.indices], [0, 3, 1, true, null]);
  assert.equal(pickSetOfLines({ ...desc, indices: [2, 1], first: 1 }, 7, IDENTITY).count, 1);
  // A square point of 8 px is hit at its corner (3.9, 3.9), which a round one of the same size is not.
  const [x, y] = project(cam, VIEW, 0, 0, -10);
  const square = pickSetOfLines({ ...desc, size: 8, round: false }, 7, IDENTITY), round = pickSetOfLines({ ...desc, size: 8 }, 7, IDENTITY);
  assert.ok(pickPrimitives(cam, VIEW, x + 3.9, y + 3.9, [square], 1, hit));
  assert.deepEqual([hit.handle, hit.ordinal], [7, 0]);
  assert.equal(pickPrimitives(cam, VIEW, x + 3.9, y + 3.9, [round], 1, hit), false);
  assert.equal(pickPrimitives(cam, VIEW, x + 4.1, y, [square], 1, hit), false);
});

test('picking allocates nothing', () => {
  const script = fileURLToPath(new URL('./primitive-picking-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = spawnSync(process.execPath, [...flags, script], { encoding: 'utf8', timeout: 120_000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.signal || 'primitive picking allocation probe failed');
});
