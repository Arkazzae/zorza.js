// The benchmark's interpenetration measure (bench/physics/overlap.ts) on
// hand-built overlaps of known depth, and its numerical path against the exact
// box result on random box pairs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureOverlaps, numericPenetration, penetration, solidOf, type Solid } from '../../bench/physics/overlap.ts';
import type { PShape } from '../../bench/physics/scenes.ts';

const BOX: PShape = { kind: 'box', hx: 0.25, hy: 0.25, hz: 0.25 };
const DISC: PShape = { kind: 'cylinder', r: 0.0195, hh: 0.00165 };
/** Required accuracy of the measure: well under the 0.05 mm the reports need. */
const TOL = 1e-6;

function axisAngle(x: number, y: number, z: number, a: number): [number, number, number, number] {
  const l = Math.hypot(x, y, z), s = Math.sin(a / 2) / l;
  return [x * s, y * s, z * s, Math.cos(a / 2)];
}
const at = (shape: PShape, p: number[], q: number[] = [0, 0, 0, 1]): Solid => solidOf(shape, [...p, ...q]);
/** Highest (sign 1) or lowest (sign −1) point of a cylinder. */
function extreme(s: Solid, sign: number): number[] {
  const a = [s.axes[3], s.axes[4], s.axes[5]], [r, hh] = [s.e[0], s.e[1]];
  const n = [0, sign, 0], d = a[1] * sign;
  const radial = [n[0] - d * a[0], n[1] - d * a[1], n[2] - d * a[2]], l = Math.hypot(...radial);
  return [0, 1, 2].map(k => s.c[k] + Math.sign(d) * hh * a[k] + (r * radial[k]) / l);
}
const close = (got: number, want: number, msg: string, tol = TOL): void => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${(got * 1000).toFixed(6)} mm, want ${(want * 1000).toFixed(6)} mm`);

test('box on box, face on face: depth is the overlap of the faces', () => {
  for (const d of [1e-5, 1e-4, 5e-4, 2e-3]) {
    const r = penetration(at(BOX, [0, 0, 0]), at(BOX, [0.1, 0.5 - d, -0.05], axisAngle(0, 1, 0, 0.3)));
    close(r.depth, d, `face ${d}`);
    assert.ok(r.flat);
    close(numericPenetration(at(BOX, [0, 0, 0]), at(BOX, [0.1, 0.5 - d, -0.05], axisAngle(0, 1, 0, 0.3))).depth, d, `face ${d} (numeric)`);
  }
});

test('box edges crossing at right angles: depth along their common normal', () => {
  // A: an edge on top along z at height e√2; B: an edge underneath along x.
  const e = 0.25, h = e * Math.SQRT2;
  for (const d of [1e-4, 1e-3]) {
    const a = at(BOX, [0, 0, 0], axisAngle(0, 0, 1, Math.PI / 4)), b = at(BOX, [0, 2 * h - d, 0], axisAngle(1, 0, 0, Math.PI / 4));
    const r = penetration(a, b);
    close(r.depth, d, `edge ${d}`);
    assert.ok(!r.flat);
    close(numericPenetration(a, b).depth, d, `edge ${d} (numeric)`);
  }
});

test('box corner into a face', () => {
  // B stands on a corner: its lowest vertex √3·e below its centre.
  const q = (() => {
    // Rotate (1,1,1)/√3 onto −y.
    const a = [1, 1, 1].map(v => v / Math.sqrt(3)), t = [0, -1, 0];
    const ax = [a[1] * t[2] - a[2] * t[1], a[2] * t[0] - a[0] * t[2], a[0] * t[1] - a[1] * t[0]];
    return axisAngle(ax[0], ax[1], ax[2], Math.acos(a[0] * t[0] + a[1] * t[1] + a[2] * t[2]));
  })();
  const d = 3e-4;
  const r = penetration(at(BOX, [0, 0, 0]), at(BOX, [0, 0.25 + 0.25 * Math.sqrt(3) - d, 0], q));
  close(r.depth, d, 'corner');
  assert.ok(!r.flat);
});

test('thin cylinders: cap on cap, cap on a box face, rim into a face, side against side', () => {
  const { r, hh } = { r: 0.0195, hh: 0.00165 };
  for (const d of [2e-5, 1e-4, 6e-4, 1.5e-3]) {
    close(penetration(at(DISC, [0, 0, 0]), at(DISC, [0.01, 2 * hh - d, 0.005])).depth, d, `cap on cap ${d}`);
    close(penetration(at(DISC, [0.2, 0.25 + hh - d, 0.1]), at(BOX, [0, 0, 0])).depth, d, `cap on face ${d}`);
    // Tilted 30°: the lowest rim point is r·sin30 + hh·cos30 below the centre.
    const tilt = Math.PI / 6, low = r * Math.sin(tilt) + hh * Math.cos(tilt);
    close(penetration(at(DISC, [0, 0.25 + low - d, 0], axisAngle(0, 0, 1, tilt)), at(BOX, [0, 0, 0])).depth, d, `rim into face ${d}`);
    // Two discs standing on edge with perpendicular axes, touching side to side at the top of one.
    const a = at(DISC, [0, 0, 0], axisAngle(1, 0, 0, Math.PI / 2)), b = at(DISC, [0, 2 * r - d, 0], axisAngle(0, 0, 1, Math.PI / 2));
    close(penetration(a, b).depth, d, `side against side ${d}`);
    // Rims crossing: A tilted 45° about z (its highest point lies on a rim running along z),
    // B tilted 45° about x (its lowest point lies on a rim running along x), B's lowest point
    // put d below A's highest point.
    const ra = at(DISC, [0, 0, 0], axisAngle(0, 0, 1, Math.PI / 4)), qb = axisAngle(1, 0, 0, Math.PI / 4);
    const pa = extreme(ra, 1), pb = extreme(at(DISC, [0, 0, 0], qb), -1);
    close(penetration(ra, at(DISC, [pa[0] - pb[0], pa[1] - pb[1] - d, pa[2] - pb[2]], qb)).depth, d, `rim against rim ${d}`);
  }
});

test('separated pairs report no overlap', () => {
  assert.ok(penetration(at(BOX, [0, 0, 0]), at(BOX, [0, 0.5001, 0])).depth <= 0);
  assert.ok(penetration(at(DISC, [0, 0, 0]), at(DISC, [0, 0.0034, 0])).depth <= 0);
  assert.ok(penetration(at(DISC, [0, 0, 0]), at(DISC, [0.05, 0, 0])).depth <= 0);
});

test('the numerical path agrees with the exact box result on random overlapping boxes', () => {
  let s = 12345;
  const rnd = (): number => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const rq = (): number[] => { const q = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5, rnd() - 0.5]; const l = Math.hypot(...q); return q.map(v => v / l); };
  let worst = 0, n = 0;
  for (let i = 0; i < 400; i++) {
    const a = at({ kind: 'box', hx: 0.1 + rnd() * 0.3, hy: 0.1 + rnd() * 0.3, hz: 0.1 + rnd() * 0.3 }, [0, 0, 0], rq());
    const dir = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5], l = Math.hypot(...dir);
    const b = at({ kind: 'box', hx: 0.1 + rnd() * 0.3, hy: 0.1 + rnd() * 0.3, hz: 0.1 + rnd() * 0.3 }, dir.map(v => (v / l) * (0.2 + rnd() * 0.6)), rq());
    const exact = penetration(a, b);
    if (exact.depth <= 0) continue;
    n++;
    worst = Math.max(worst, Math.abs(numericPenetration(a, b).depth - exact.depth));
  }
  assert.ok(n > 100, `only ${n} overlapping pairs`);
  assert.ok(worst <= TOL, `worst difference ${(worst * 1000).toFixed(6)} mm over ${n} pairs`);
});

test('measureOverlaps counts pairs above the thresholds and skips static pairs', () => {
  const solids = [at(BOX, [0, -0.25, 0]), at(BOX, [5, -0.25, 0]), at(DISC, [0, 0.00165 - 0.0006, 0]), at(DISC, [0, 3 * 0.00165 - 0.0008, 0])];
  const r = measureOverlaps(solids, [false, false, true, true]);
  // Disc 2 sinks 0.6 mm into the slab; disc 3 overlaps disc 2 by 0.2 mm.
  close(r.maxDepth, 0.0006, 'deepest');
  assert.deepEqual(r.over, { '0.1mm': 2, '0.5mm': 1, '1mm': 0 });
  assert.deepEqual(r.flatOver, { '0.1mm': 2, '0.5mm': 1, '1mm': 0 });
});
