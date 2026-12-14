// Shapes and paths (src/asset/shape.ts) and what outline and extrude make of them (src/asset/outline.ts): each
// drawing method's points against the curve it draws, three.js's sample counts (a line its end, a Bézier curve
// curveSegments points, an arc twice as many), arcs in either direction and relative to the current point, a ring in
// either winding giving the same solid, holes as paths or rings, the area of a ring and of a rounded rectangle
// against closed forms, the closing point of a full arc dropped, and the errors.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extrude, outline } from '../../src/asset/outline.ts';
import { path, shape } from '../../src/asset/shape.ts';
import { area, normalProblems, openEdges, volume } from '../../bench/geometry/solid-checks.ts';

type P2 = [number, number];

const close = (a: readonly number[], b: readonly number[], what: string, tol = 1e-12): void =>
  assert.ok(a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tol), `${what}: ${a} against ${b}`);

test('lines: a moveTo then the end of every lineTo; three.js\'s Shape(points) form', () => {
  const s = shape().moveTo(0, 0).lineTo(2, 0).lineTo(2, 1).lineTo(0, 1);
  assert.deepEqual(s.getPoints(), [[0, 0], [2, 0], [2, 1], [0, 1]]);
  assert.deepEqual(shape([[0, 0], { x: 2, y: 0 }, [2, 1], [0, 1]]).getPoints(), [[0, 0], [2, 0], [2, 1], [0, 1]]);
  // Without a moveTo the path starts at (0, 0), as three.js's does.
  assert.deepEqual(path().lineTo(1, 0).lineTo(1, 1).getPoints(), [[0, 0], [1, 0], [1, 1]]);
  // closePath draws back to the start; a point equal to the one before is left out.
  assert.deepEqual(path().moveTo(1, 1).lineTo(1, 1).lineTo(2, 1).lineTo(2, 2).closePath().getPoints(), [[1, 1], [2, 1], [2, 2], [1, 1]]);
  assert.deepEqual(path().getPoints(), []);
});

test('Bézier curves: curveSegments points at equal steps of t, on the curve', () => {
  const q = path().moveTo(0, 0).quadraticCurveTo(1, 2, 2, 0).getPoints(4);
  assert.equal(q.length, 5);
  q.forEach(([x, y], i) => {
    const t = i / 4;
    close([x, y], [2 * (1 - t) * t * 1 + t * t * 2, 2 * (1 - t) * t * 2], `quadratic at t = ${t}`);
  });
  const c = path().moveTo(0, 0).bezierCurveTo(0, 1, 1, 1, 1, 0).getPoints(5);
  assert.equal(c.length, 6);
  c.forEach(([x, y], i) => {
    const t = i / 5, s = 1 - t;
    close([x, y], [3 * s * t * t + t * t * t, 3 * s * s * t + 3 * s * t * t], `cubic at t = ${t}`);
  });
  assert.equal(path().moveTo(0, 0).quadraticCurveTo(1, 1, 2, 0).getPoints().length, 13, 'curveSegments 12 by default');
});

test('arcs: 2 · curveSegments points, counter-clockwise by default, relative to the current point unless abs', () => {
  const full = shape().absarc(0, 0, 1, 0, 2 * Math.PI).getPoints(12);
  assert.equal(full.length, 25, 'the closing point is there, near the first, as three.js\'s');
  full.forEach(([x, y], i) => close([x, y], [Math.cos(i * Math.PI / 12), Math.sin(i * Math.PI / 12)], `full circle ${i}`, 1e-15));
  // From π to 0: counter-clockwise goes through −y, clockwise through +y.
  const ccw = path().absarc(0, 0, 1, Math.PI, 0).getPoints(1), cw = path().absarc(0, 0, 1, Math.PI, 0, true).getPoints(1);
  close(ccw[1], [0, -1], 'counter-clockwise half', 1e-15);
  close(cw[1], [0, 1], 'clockwise half', 1e-15);
  // arc is centred at the current point plus (x, y); a line joins the current point to its start.
  const rel = path().moveTo(1, 1).lineTo(2, 1).arc(0, 1, 1, -Math.PI / 2, 0).getPoints(1);
  close(rel.flat(), [1, 1, 2, 1, 2 + Math.SQRT1_2, 2 - Math.SQRT1_2, 3, 2], 'relative arc', 1e-15);
  const joined = path().moveTo(0, 0).lineTo(1, 0).absarc(3, 0, 1, Math.PI, 2 * Math.PI).getPoints(1);
  close(joined.flat(), [0, 0, 1, 0, 2, 0, 3, -1, 4, 0], 'a line to the arc\'s start', 1e-15);
  // Ellipses: radii per axis and a rotation of the axes.
  const e = path().absellipse(1, 1, 2, 1, 0, Math.PI / 2, false, Math.PI / 2).getPoints(1);
  close(e.flat(), [1, 3, 1 - Math.SQRT1_2, 1 + Math.SQRT2, 0, 1], 'rotated ellipse', 1e-15);
  const rel2 = path().moveTo(1, 0).lineTo(2, 0).ellipse(-1, 0, 1, 2, 0, Math.PI).getPoints(1);
  close(rel2.at(-1)!, [0, 0], 'relative ellipse ends', 1e-15);
  // Equal angles draw nothing; angles whole turns apart a full circle; sweeps reduce by whole turns.
  assert.equal(path().moveTo(1, 0).absarc(0, 0, 1, 0, 0).getPoints(4).length, 1);
  assert.equal(path().absarc(0, 0, 1, 1, 1 + 4 * Math.PI).getPoints(4).length, 9);
  close(path().absarc(0, 0, 1, 0, 3 * Math.PI).getPoints(1).at(-1)!, [-1, 0], 'three half turns are one', 1e-15);
});

test('arcs handle a nearly zero clockwise sweep and reject an unrepresentable angular span', () => {
  const start = 1e-20;
  const ring = path().absarc(0, 0, 1, start, 0, true);
  assert.deepEqual(ring.getPoints(8), [[1, start]]);
  assert.throws(() => path().absarc(0, 0, 1, -Number.MAX_VALUE, Number.MAX_VALUE), /sweep is Infinity/);
});

test('a shape feeds outline and extrude; its winding does not matter; the closing point of a full arc is dropped', () => {
  const disc = shape().absarc(0, 0, 1, 0, 2 * Math.PI);
  const flat = outline(disc);
  assert.equal(flat.positions.length / 3, 24, 'the 25th point, the first again up to rounding, is dropped');
  const m = 24;
  // Geometry stores positions as float32. Compare the sampled area and volume at that precision.
  const polygonArea = (r: number): number => (m / 2) * r * r * Math.sin(2 * Math.PI / m);
  assert.ok(Math.abs(area(flat) - polygonArea(1)) < 1e-6);
  const cw = outline(shape().absarc(0, 0, 1, 2 * Math.PI, 0, true));
  assert.ok(Math.abs(area(cw) - polygonArea(1)) < 1e-6, 'clockwise');
  // A ring: an arc with an arc for a hole, the hole as a path and as points.
  const ring = shape().absarc(0, 0, 2, 0, 2 * Math.PI);
  ring.holes.push(path().absarc(0, 0, 1, 0, 2 * Math.PI, true));
  const g = outline(ring, { curveSegments: 12 });
  assert.ok(Math.abs(area(g) - (polygonArea(2) - polygonArea(1))) < 1e-6, 'ring area');
  const solid = extrude(ring, { depth: 0.5 });
  assert.deepEqual(openEdges(solid), []);
  assert.deepEqual(normalProblems(solid), []);
  assert.ok(Math.abs(volume(solid) - 0.5 * (polygonArea(2) - polygonArea(1))) < 1e-6);
  const viaOptions = extrude(shape().absarc(0, 0, 2, 0, 2 * Math.PI), { depth: 0.5, holes: [path().absarc(0, 0, 1, 0, 2 * Math.PI)] });
  assert.deepEqual(viaOptions.indices.length, solid.indices.length);
  assert.ok(Math.abs(volume(viaOptions) - volume(solid)) < 1e-6, 'a hole in options.holes, as a path');
  // curveSegments sets the density.
  assert.equal(outline(disc, { curveSegments: 3 }).positions.length / 3, 6);
});

test('a rounded rectangle: lines and quarter arcs, area against the closed form of its polygon', () => {
  const w = 4, h = 2, r = 0.5, seg = 8;
  const s = shape()
    .moveTo(r, 0).lineTo(w - r, 0).absarc(w - r, r, r, -Math.PI / 2, 0)
    .lineTo(w, h - r).absarc(w - r, h - r, r, 0, Math.PI / 2)
    .lineTo(r, h).absarc(r, h - r, r, Math.PI / 2, Math.PI)
    .lineTo(0, r).absarc(r, r, r, Math.PI, 1.5 * Math.PI);
  const g = outline(s, { curveSegments: seg });
  // Four corners, each a fan of 2 · seg chords of a quarter circle.
  const k = 2 * seg, chord = (r * r / 2) * Math.sin(Math.PI / 2 / k) * k;
  const want = w * h - 4 * r * r + 4 * chord;
  assert.ok(Math.abs(area(g) - want) < 1e-6, `${area(g)} against ${want}`);
  assert.equal(g.positions.length / 3, 4 * (k + 1), 'every corner sampled, no point twice');
  const solid = extrude(s, { curveSegments: seg, bevelEnabled: true, bevelThickness: 0.1, bevelSize: 0.05, bevelSegments: 2, steps: 3 });
  assert.deepEqual(openEdges(solid), []);
});

test('the shape\'s holes come before options.holes, and messages name the sampled points', () => {
  const s = shape([[0, 0], [10, 0], [10, 10], [0, 10]]);
  s.holes.push([[1, 1], [2, 1], [2, 2]]);
  assert.throws(() => outline(s, { holes: [[[20, 20], [21, 20], [21, 21]]] }), /^EngineError: outline: holes\[1\] lies outside outer$/);
  assert.throws(() => outline(s, { holes: [[[1.5, 1.2], [1.8, 1.2], [1.8, 1.5]]] }), /^EngineError: outline: holes\[1\] lies inside holes\[0\]$/);
});

test('three.js-shaped objects work: anything with extractPoints, holes with getPoints', () => {
  const like = {
    extractPoints: (d: number) => ({ shape: [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 2 }, { x: 0, y: 2 }, { x: 0, y: 0 }], holes: d > 0 ? [[{ x: 0.5, y: 0.5 }, { x: 1, y: 0.5 }, { x: 1, y: 1 }]] : [] }),
  };
  const g = outline(like);
  assert.ok(Math.abs(area(g) - (4 - 0.125)) < 1e-6);
  const hole = { getPoints: (d: number) => [[1.5, 1.5], [1.5 + 0.1 * d / 12, 1.5], [1.5, 1.6]] as P2[] };
  assert.equal(outline([[0, 0], [2, 0], [2, 2], [0, 2]], { holes: [hole] }).positions.length / 3, 7);
});

test('paths and shapes that cannot be drawn or sampled fail with an EngineError', () => {
  const fails = (f: () => unknown, re: RegExp): void => { assert.throws(f, (e: Error) => e.name === 'EngineError' && re.test(e.message), re.source); };
  fails(() => path().lineTo(1, 0).moveTo(2, 2), /^path\.moveTo: the path has segments already/);
  fails(() => shape().lineTo(NaN, 0), /^shape\.lineTo: x is NaN, not a finite number$/);
  fails(() => shape().absarc(0, 0, Infinity, 0, 1), /^shape\.absarc: xRadius is Infinity, not a finite number$/);
  fails(() => path().arc(0, 0, 1, 0, 1, false).ellipse(0, 0, 1, 1, 0, NaN), /^path\.ellipse: endAngle is NaN, not a finite number$/);
  fails(() => path().getPoints(0), /^path\.getPoints: divisions is 0; it needs at least 1$/);
  fails(() => shape({} as never), /^shape: points is not an array of 2D points$/);
  fails(() => shape([[0, 0], [1]] as never), /^shape: points\[1\] is not a 2D point/);
  const s = shape([[0, 0], [1, 0], [1, 1]]);
  s.holes.push(7 as never);
  fails(() => s.extractPoints(), /^shape\.extractPoints: holes\[0\] is neither a path nor an array of 2D points$/);
  fails(() => outline(shape([[0, 0], [1, 0], [1, 1]]), { curveSegments: 0 }), /^outline: curveSegments is 0; it needs at least 1$/);
  fails(() => extrude(shape([[0, 0], [1, 0], [1, 1]]), { curveSegments: 0.5 }), /^extrude: curveSegments is 0\.5; it needs at least 1$/);
  // A drawing whose sampled ring is not an outline fails as a ring of points does, naming the sampled point.
  fails(() => outline(shape().moveTo(0, 0).lineTo(2, 2).lineTo(3, 0).lineTo(0, 3)), /^outline: the edge from outer\[\d\] to outer\[\d\] crosses/);
});
