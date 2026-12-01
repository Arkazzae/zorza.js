// The quality suite's per-axis scale cases (fit.ts CopiesSpec.scales and the
// 'across' layout, models.ts): copies side by side in the plane that faces the
// camera, each scaled per axis about the file's origin, mirrors included, and
// the cases in the model list. No model file is read: the declared bounds of
// the file the case draws, at the pinned commit, are written out below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TIME, FOV_Y, boundsOfCopies, copyOffsets, fitCamera, fitScene, readGlb, scaleBounds, viewDepth, type Bounds, type CameraSpec, type CopiesSpec,
} from '../../bench/quality/fit.ts';
import { MODELS, fileOf } from '../../bench/quality/models.ts';

/** A GLB holding one mesh whose POSITION accessor declares this box: all sceneBounds reads. */
function boxGlb(b: Bounds): Uint8Array {
  const text = JSON.stringify({ accessors: [{ componentType: 5126, type: 'VEC3', count: 8, min: b.min, max: b.max }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], nodes: [{ mesh: 0 }] });
  const json = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4, ' '));
  const out = new Uint8Array(20 + json.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, json.length, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  return out;
}

/** The declared POSITION bounds of the files the scale cases draw, at the pinned commit (fit.ts sceneBounds of each file). */
const BOUNDS: Record<string, Bounds> = {
  CompareNormal: { min: [-1.0500792264938354, -0.4901544968328353, -0.5000792359982391], max: [1.0500792264938354, 0.49015440742586813, 0.5000792359982351] },
};
/** The suite's default picture, 1280×960. */
const ASPECT = 4 / 3;

const centre = (b: Bounds): number[] => [0, 1, 2].map((k) => (b.min[k] + b.max[k]) / 2);
const corners = (b: Bounds): number[][] =>
  Array.from({ length: 8 }, (_, k) => [k & 1 ? b.max[0] : b.min[0], k & 2 ? b.max[1] : b.min[1], k & 4 ? b.max[2] : b.min[2]]);
/** Copy k's box in the world: the file's box scaled, then moved. */
const copyBox = (b: Bounds, offsets: readonly (readonly [number, number, number])[], scales: CopiesSpec['scales'], k: number): Bounds =>
  boundsOfCopies(b, [offsets[k]], scales ? [scales[k]] : undefined);

/** A point on the screen, as shares of the half-frame (−1 … 1 left to right and bottom to top), and its view depth. */
function project(c: CameraSpec, p: number[]): { x: number; y: number; z: number } {
  const f = [c.target[0] - c.eye[0], c.target[1] - c.eye[1], c.target[2] - c.eye[2]];
  const fl = Math.hypot(f[0], f[1], f[2]);
  const fw = f.map((v) => v / fl);
  const r = [-fw[2], 0, fw[0]], rl = Math.hypot(r[0], r[2]);
  const right = r.map((v) => v / rl);
  const up = [right[1] * fw[2] - right[2] * fw[1], right[2] * fw[0] - right[0] * fw[2], right[0] * fw[1] - right[1] * fw[0]];
  const d = [p[0] - c.eye[0], p[1] - c.eye[1], p[2] - c.eye[2]];
  const z = viewDepth(c, p), t = Math.tan(c.fovY / 2);
  return { x: (d[0] * right[0] + d[1] * right[1] + d[2] * right[2]) / (z * t * ASPECT), y: (d[0] * up[0] + d[1] * up[1] + d[2] * up[2]) / (z * t), z };
}
/** The screen rectangle of a box's eight corners. */
function screenRect(c: CameraSpec, b: Bounds): { x0: number; x1: number; y0: number; y1: number } {
  const ps = corners(b).map((p) => project(c, p));
  return { x0: Math.min(...ps.map((p) => p.x)), x1: Math.max(...ps.map((p) => p.x)), y0: Math.min(...ps.map((p) => p.y)), y1: Math.max(...ps.map((p) => p.y)) };
}

test('scaleBounds: each axis scaled about the origin; a negative one swaps the ends', () => {
  const b: Bounds = { min: [-1, 0, -3], max: [2, 4, 1] };
  assert.deepEqual(scaleBounds(b, [2, 0.5, 1]), { min: [-2, 0, -3], max: [4, 2, 1] });
  assert.deepEqual(scaleBounds(b, [-1, 1, -2]), { min: [-2, 0, -2], max: [1, 4, 6] });
  assert.deepEqual(scaleBounds(b, [1, 1, 1]), b);
  assert.deepEqual(boundsOfCopies(b, [[0, 0, 0], [10, 0, 0]], [[1, 1, 1], [-1, 1, 1]]), { min: [-1, 0, -3], max: [11, 4, 1] });
});

test('copyOffsets across: a grid in the plane facing the camera, each scaled copy centred on its cell, spacing diameters of the largest scaled box apart', () => {
  const b: Bounds = { min: [-1, -0.5, -0.5], max: [1, 1.5, 0.5] };
  const scales: [number, number, number][] = [[1, 1, 1], [2, 1, 1], [-1, 1, 1], [1, -1, -3], [0.5, 2, 1]];
  const copies: CopiesSpec = { count: 5, spacing: 1.2, layout: 'across', columns: 2, scales };
  for (const [yaw, pitch] of [[0, 0], [30, 20], [-75, 40]]) {
    const offsets = copyOffsets(b, copies, yaw, pitch);
    const boxes = offsets.map((_, k) => copyBox(b, offsets, scales, k));
    const step = 1.2 * Math.max(...scales.map((s) => {
      const sb = scaleBounds(b, s);
      return Math.hypot(sb.max[0] - sb.min[0], sb.max[1] - sb.min[1], sb.max[2] - sb.min[2]);
    }));
    const camera = fitCamera(boundsOfCopies(b, offsets, scales), ASPECT, yaw, pitch);
    const own = centre(b);
    const cells = boxes.map((box) => centre(box).map((v, i) => v - own[i]));
    // Every centre at the view depth of the file's own centre: the grid's plane faces the camera.
    for (const c of cells) assert.ok(Math.abs(viewDepth(camera, c.map((v, i) => v + own[i])) - viewDepth(camera, own)) < 1e-9, `${yaw}/${pitch}: ${c}`);
    // Two columns, three rows: neighbours one step apart, left to right, top to bottom, the grid centred on the file's centre.
    const dist = (a: number[], c: number[]): number => Math.hypot(a[0] - c[0], a[1] - c[1], a[2] - c[2]);
    assert.ok(Math.abs(dist(cells[0], cells[1]) - step) < 1e-9 && Math.abs(dist(cells[0], cells[2]) - step) < 1e-9 && Math.abs(dist(cells[0], cells[3]) - step * Math.SQRT2) < 1e-9);
    // The middle row of three is centred on the file's centre; the first and last copies of the first column are two rows apart.
    assert.ok(cells[2].every((v, i) => Math.abs(v + cells[3][i]) < 1e-9), `the middle row is centred: ${cells[2]} ${cells[3]}`);
    assert.ok(Math.abs(dist(cells[0], cells[4]) - 2 * step) < 1e-9);
    const p = cells.map((c) => project(camera, c.map((v, i) => v + own[i])));
    assert.ok(p[0].x < p[1].x && p[2].x < p[3].x && p[0].y > p[2].y && p[2].y > p[4].y && Math.abs(p[0].x - p[4].x) < 1e-9);
  }
  // Without scales and with one column: a vertical stack of the file's box.
  const stack = copyOffsets(b, { count: 3, spacing: 1, layout: 'across', columns: 1 }, 0, 0);
  assert.ok(stack.every((t) => Math.abs(t[0]) < 1e-12 && Math.abs(t[2]) < 1e-12) && Math.abs(stack[0][1] - stack[1][1] - Math.hypot(2, 2, 1)) < 1e-9);
  // The depth layout ignores the pitch and, without scales, is what it was.
  assert.deepEqual(copyOffsets(b, { count: 3, spacing: 1.5 }, 20, 40), copyOffsets(b, { count: 3, spacing: 1.5 }, 20));
  assert.throws(() => copyOffsets(b, { count: 2, spacing: 1, scales: [[1, 1, 1]] }), /1 scales for 2 copies/);
  assert.throws(() => copyOffsets(b, { count: 1, spacing: 1, scales: [[1, 0, 1]] }), /non-zero/);
  assert.throws(() => copyOffsets(b, { count: 1, spacing: 1, scales: [[1, Number.NaN, 1]] }), /finite/);
  assert.throws(() => copyOffsets(b, { count: 2, spacing: 1, layout: 'across', columns: 0 }), /columns/);
  assert.throws(() => copyOffsets(b, { count: 2, spacing: 1, layout: 'diagonal' as 'across' }), /layout/);
});

test('fitScene with scaled copies: the scene carries their scales, the frame holds every scaled copy, and copies side by side are framed by their own boxes', () => {
  const b: Bounds = { min: [-1, 0, -0.5], max: [1, 1, 0.5] };
  const copies: CopiesSpec = { count: 4, spacing: 1, layout: 'across', columns: 2, scales: [[1.5, 0.7, 1], [0.8, 1.3, 2.2], [-1, 1.4, 0.8], [-1.2, -0.8, -1.5]] };
  const s = fitScene(readGlb(boxGlb(b)), ASPECT, [30, 20], 0, DEFAULT_TIME, copies);
  assert.deepEqual(s.copyScales, copies.scales);
  assert.deepEqual(s.bounds, boundsOfCopies(b, s.copies!, copies.scales));
  const parts = s.copies!.map((_, k) => copyBox(b, s.copies!, copies.scales, k));
  assert.deepEqual(s.camera, fitCamera(s.bounds, ASPECT, 30, 20, FOV_Y, parts));
  for (const part of parts) {
    for (const p of corners(part).map((q) => project(s.camera, q))) {
      assert.ok(Math.abs(p.x) <= 1 + 1e-9 && Math.abs(p.y) <= 1 + 1e-9 && p.z > s.camera.near && p.z < s.camera.far, JSON.stringify(p));
    }
  }
  // Tighter than framing the union box, which a grid seen at 30° fills poorly.
  assert.ok(viewDepth(s.camera, centre(s.bounds)) < viewDepth(fitCamera(s.bounds, ASPECT, 30, 20), centre(s.bounds)) * 0.9);
  // Unscaled copies carry no scales.
  assert.equal('copyScales' in fitScene(readGlb(boxGlb(b)), ASPECT, [0, 15], 0, DEFAULT_TIME, { count: 2, spacing: 1 }), false);
});

test('the per-axis scale cases: a listed model side by side, every axis stretched, one copy mirrored on one axis and one on all three, unequally; copies apart on screen', () => {
  const cases = MODELS.filter((m) => m.copies?.scales);
  assert.ok(cases.length >= 1, 'a per-axis scale case');
  for (const m of cases) {
    const c = m.copies!, scales = c.scales!;
    assert.ok(!m.calibration && !m.fog, `${m.name}: not a calibration model, no fog`);
    const own = MODELS.find((x) => x.name === m.model);
    assert.ok(own && !own.model && !own.animation, `${m.name}: draws ${m.model}, a listed model of its own without animation`);
    assert.equal(c.layout, 'across', `${m.name}: side by side`);
    assert.equal(scales.length, c.count);
    // Each axis stretched against another in some copy, so a normal carried through the scale wrongly shows on it.
    for (let axis = 0; axis < 3; axis++) {
      assert.ok(scales.some((s) => s.some((v, j) => j !== axis && Math.abs(Math.abs(s[axis]) - Math.abs(v)) > 0.2)), `${m.name}: axis ${axis} stretched`);
    }
    const negatives = scales.map((s) => s.filter((v) => v < 0).length);
    assert.ok(negatives.includes(1), `${m.name}: a copy mirrored on one axis`);
    const three = scales.filter((s, k) => negatives[k] === 3);
    assert.ok(three.some((s) => new Set(s.map(Math.abs)).size === 3), `${m.name}: a copy mirrored on all three axes, by unequal amounts`);
    assert.ok(scales.some((s, k) => negatives[k] === 0), `${m.name}: a copy without a mirror`);
    // The copies do not overlap on screen, and each is large enough to judge.
    const b = BOUNDS[fileOf(m)];
    assert.ok(b, `${m.name}: bounds of ${fileOf(m)} written out in this test`);
    const s = fitScene(readGlb(boxGlb(b)), ASPECT, m.view, 0, DEFAULT_TIME, c);
    const rects = s.copies!.map((_, k) => screenRect(s.camera, copyBox(b, s.copies!, scales, k)));
    for (let i = 0; i < rects.length; i++) {
      assert.ok(rects[i].x1 - rects[i].x0 > 0.3 && rects[i].y1 - rects[i].y0 > 0.3, `${m.name}: copy ${i} is ${JSON.stringify(rects[i])}`);
      for (let j = i + 1; j < rects.length; j++) {
        const apart = rects[i].x1 < rects[j].x0 || rects[j].x1 < rects[i].x0 || rects[i].y1 < rects[j].y0 || rects[j].y1 < rects[i].y0;
        assert.ok(apart, `${m.name}: copies ${i} and ${j} overlap on screen`);
      }
    }
  }
});
