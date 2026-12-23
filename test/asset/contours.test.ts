// Nesting of many contours: the same shapes as the plain quadratic definition, in time that grows about linearly.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nestContours, type FillRule, type Point } from '../../src/asset/contours.ts';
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
  const rings = contours.map(points => {
    let area = 0;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) area += points[j][0] * points[i][1] - points[i][0] * points[j][1];
    return { points, area: area / 2, inside: [] as number[] };
  }).filter(r => r.area !== 0);
  rings.forEach(ring => {
    rings.forEach((other, j) => {
      if (other !== ring && Math.abs(other.area) > Math.abs(ring.area) && ring.points.every(p => holds(other.points, p))) ring.inside.push(j);
    });
  });
  const filled = (w: number): boolean => (rule === 'nonzero' ? w !== 0 : (w & 1) !== 0);
  const outers = new Map<number, OutlineShape>(), holes: number[] = [];
  rings.forEach((ring, i) => {
    const outside = ring.inside.reduce((sum, r) => sum + Math.sign(rings[r].area), 0);
    const before = filled(outside), after = filled(outside + Math.sign(ring.area));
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
  const time = (n: number): number => {
    const input = squares(n);
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      assert.equal(nestContours(input, 'nonzero').length, n);
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };
  // Four times the rings: about 4.5 times the work with an index, 16 times with every ring against every other.
  const small = time(5000), large = time(20000);
  assert.ok(large < 10 * small, `${small.toFixed(0)} ms for 5000 rings, ${large.toFixed(0)} ms for 20000`);
});
