// Nesting of many contours: the same shapes as the plain quadratic definition, in time that grows about linearly.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NEST_STEPS, nestContours, type FillRule, type Point } from '../../src/asset/contours.ts';
import { shape, type OutlineShape } from '../../src/asset/shape.ts';
import { mulberry32 } from '../pack/fixtures.ts';

/** The definition: every ring against every other, point by point. Rings come clean (no repeats or spikes). */
function plain(contours: readonly Point[][], rule: FillRule): OutlineShape[] {
  const holds = (p: Point[], [x, y]: Point): boolean => {
    let inside = false;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      const [ax, ay] = p[i], [bx, by] = p[j];
      if (ay > y !== by > y && x < ax + (y - ay) * (bx - ax) / (by - ay)) inside = !inside;
    }
    return inside;
  };
  const kept: { winding: number }[] = [];
  // Contours that lie on each other are one, with the sum of their windings.
  const twins = new Map<string, number>();
  const name = (p: Point[]): string => [p, p.toReversed()].flatMap(q => q.map((_, k) => String([...q.slice(k), ...q.slice(0, k)]))).sort()[0];
  const rings = contours.map(points => {
    let area = 0;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) area += points[j][0] * points[i][1] - points[i][0] * points[j][1];
    return { points, area: area / 2, winding: Math.sign(area), inside: [] as number[] };
  }).filter(ring => {
    if (ring.area === 0) return false;
    const key = name(ring.points), first = twins.get(key);
    if (first !== undefined) { kept[first].winding += ring.winding; return false; }
    twins.set(key, kept.push(ring) - 1);
    return true;
  }).filter(r => (rule === 'nonzero' ? r.winding !== 0 : (r.winding & 1) !== 0));
  rings.forEach(ring => {
    rings.forEach((other, j) => {
      if (other !== ring && Math.abs(other.area) > Math.abs(ring.area) && ring.points.every(p => holds(other.points, p))) ring.inside.push(j);
    });
  });
  const filled = (w: number): boolean => (rule === 'nonzero' ? w !== 0 : (w & 1) !== 0);
  const outers = new Map<number, OutlineShape>(), holes: number[] = [];
  rings.forEach((ring, i) => {
    const outside = ring.inside.reduce((sum, r) => sum + rings[r].winding, 0);
    const before = filled(outside), after = filled(outside + ring.winding);
    if (!before && after) outers.set(i, shape(ring.points));
    else if (before && !after) holes.push(i);
  });
  for (const hole of holes) {
    let owner = -1;
    for (const r of rings[hole].inside) if (outers.has(r) && (owner < 0 || Math.abs(rings[r].area) < Math.abs(rings[owner].area))) owner = r;
    if (owner >= 0) outers.get(owner)!.holes.push(rings[hole].points);
  }
  return [...outers.values()];
}

const points = (shapes: OutlineShape[]) => shapes.map(s => s.extractPoints());

/**
 * Random nesting: boxes and diamonds on a coarse grid, split again inside one another, with either winding, and now and
 * then a copy of an earlier one (equal areas) or one that shares an edge with its parent.
 */
function rings(seed: number): Point[][] {
  const random = mulberry32(seed), out: Point[][] = [];
  const fill = (x0: number, y0: number, x1: number, y1: number, depth: number): void => {
    const w = x1 - x0, h = y1 - y0;
    if (w < 4 || h < 4 || depth > 5) return;
    const diamond = random() < 0.2, mx = x0 + w / 2, my = y0 + h / 2;
    const ring: Point[] = diamond ? [[mx, y0], [x1, my], [mx, y1], [x0, my]] : [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    if (random() < 0.5) ring.reverse();
    out.push(ring);
    if (random() < 0.05) out.push(ring.slice());
    const inset = (): number => (random() < 0.15 ? 0 : 1 + Math.floor(random() * 2));
    const ax = x0 + inset(), ay = y0 + inset(), bx = x1 - inset(), by = y1 - inset();
    if (random() < 0.5) fill(ax, ay, bx, by, depth + 1);
    else {
      const split = ax + Math.floor((bx - ax) * (0.3 + random() * 0.4));
      fill(ax, ay, split, by, depth + 1);
      fill(split + (random() < 0.3 ? 0 : 1), ay, bx, by, depth + 1);
    }
  };
  const cells = 1 + Math.floor(random() * 12);
  for (let i = 0; i < cells; i++) fill((i % 4) * 40, Math.floor(i / 4) * 40, (i % 4) * 40 + 36, Math.floor(i / 4) * 40 + 36, 0);
  // Order must not decide anything but what the definition lets it decide.
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test('random nested rings give the shapes the plain definition gives', () => {
  let holes = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const input = rings(seed);
    for (const rule of ['nonzero', 'evenodd'] as const) {
      const got = points(nestContours(input, rule));
      assert.deepEqual(got, points(plain(input, rule)), `seed ${seed}, ${rule}`);
      for (const s of got) holes += s.holes.length;
    }
  }
  assert.ok(holes > 500, `the cases have holes (${holes})`);
});

test('many rings side by side nest in time that grows about linearly', () => {
  const squares = (n: number): Point[][] => Array.from({ length: n }, (_, i) => {
    const x = (i % 200) * 10, y = Math.floor(i / 200) * 10, r = 1 + (i % 97) / 50;
    return [[x, y], [x + r, y], [x + r, y + r], [x, y + r]];
  });
  const measure = (n: number) => {
    const input = squares(n);
    let best = Infinity, steps = 0;
    for (let i = 0; i < 3; i++) {
      const budget = { steps: NEST_STEPS };
      // Other test processes can deschedule this thread for longer than the entire smaller run.
      const start = process.threadCpuUsage();
      const shapes = nestContours(input, 'nonzero', budget);
      const elapsed = process.threadCpuUsage(start);
      assert.equal(shapes.length, n);
      best = Math.min(best, (elapsed.user + elapsed.system) / 1000);
      steps = NEST_STEPS - budget.steps;
    }
    return { ms: best, steps };
  };
  // Four times the rings: about 4.5 times the work with an index, 16 times with every ring against every other.
  const small = measure(5000), large = measure(20000);
  assert.ok(large.steps < 10 * small.steps, `${small.steps} steps for 5000 rings, ${large.steps} for 20000`);
  assert.ok(large.ms < 10 * small.ms, `${small.ms.toFixed(1)} ms for 5000 rings, ${large.ms.toFixed(1)} ms for 20000`);
});

test('the steps of nesting come from the budget, grow with the points and not with their square, and run out by name', () => {
  const ring = (n: number, r: number): Point[] => Array.from({ length: n }, (_, i) => [r * Math.cos(i * 2 * Math.PI / n), r * Math.sin(i * 2 * Math.PI / n)]);
  const budget = { steps: 1 << 28 };
  const [only] = nestContours([ring(20_000, 1000), ring(20_000, 900)], 'evenodd', budget);
  assert.equal(only.holes.length, 1);
  const used = (1 << 28) - budget.steps;
  // Every point against every edge of the ring round it would be 20,000 × 20,000.
  assert.ok(used > 20_000 && used < 5e6, `${used} steps`);
  assert.throws(() => nestContours([ring(100, 10), ring(100, 9)], 'evenodd', { steps: 50 }), /the contours nest too finely: more than \d+ steps; raise the tolerance for curves, or simplify or split the shapes/);
});

test('a ring whose edges span its whole height keeps a few list entries an edge', () => {
  // A comb of tall teeth round a small square: every long edge passes every band.
  const comb: Point[] = [];
  for (let i = 0; i < 20_000; i++) comb.push([i, 0], [i + 0.5, 1000]);
  comb.push([20_000, -10], [0, -10]);
  const budget = { steps: 1 << 28 };
  const shapes = nestContours([comb, [[100.4, -8], [100.6, -8], [100.6, -5], [100.4, -5]]], 'evenodd', budget);
  assert.equal(shapes.length, 1);
  assert.equal(shapes[0].holes.length, 1);
  assert.ok((1 << 28) - budget.steps < 2e6, `${(1 << 28) - budget.steps} steps`);
});

test('a spike of many points across the closing edge is cleaned in time that grows with them', () => {
  const out: Point[] = Array.from({ length: 200_000 }, (_, i) => [200_000 - i, 0]);
  const start = performance.now();
  const shapes = nestContours([[...out, [0, 0], [0, 9], [-9, 9], [-9, 0], ...out.toReversed()]], 'nonzero');
  assert.equal(shapes.length, 1);
  assert.equal(shapes[0].getPoints().length, 4);
  assert.ok(performance.now() - start < 3_000);
});

test('comparing contours that share a box takes its steps from the budget', () => {
  // Squares of one box and one area, each with its first point elsewhere on the lower edge: none holds or lies on another.
  const n = 200, rings: Point[][] = Array.from({ length: n }, (_, i) => [[(i + 1) / (n + 2), 0], [1, 0], [1, 1], [0, 1], [0, 0]]);
  const budget = { steps: 1 << 28 };
  nestContours(rings, 'nonzero', budget);
  // Each ring is compared with every one kept before it, five points each.
  assert.ok((1 << 28) - budget.steps >= 5 * n * (n - 1) / 2, `${(1 << 28) - budget.steps} steps`);
});

test('contours that lie on each other count as their windings add up', () => {
  const square: Point[] = [[0, 0], [4, 0], [4, 4], [0, 4]];
  const back = square.toReversed(), turned: Point[] = [...square.slice(2), ...square.slice(0, 2)];
  const count = (contours: Point[][], rule: FillRule): number => nestContours(contours, rule).length;
  // Once each way: the winding is 0 inside.
  assert.equal(count([square, back], 'nonzero'), 0);
  assert.equal(count([square, back], 'evenodd'), 0);
  // Twice the same way: still filled by nonzero, not by evenodd; three times filled by both.
  assert.equal(count([square, turned], 'nonzero'), 1);
  assert.equal(count([square, turned], 'evenodd'), 0);
  assert.equal(count([square, turned, square.slice()], 'evenodd'), 1);
  // A hole inside twins of one direction has winding 1 left under nonzero, so it is no hole.
  const small: Point[] = [[1, 1], [1, 3], [3, 3], [3, 1]];
  const [one] = nestContours([square, turned, small], 'nonzero');
  assert.equal(one.holes.length, 0);
  assert.equal(nestContours([square, small, small.toReversed()], 'evenodd')[0].holes.length, 0);
});
