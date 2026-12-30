import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fabrics } from '../../src/cloth/fabric.ts';
import { Grid, Pairs } from '../../src/cloth/layers.ts';
import type { Numbers } from '../../src/cloth/numbers.ts';
import { Net } from '../../src/cloth/solve.ts';

/** Nets of 4 cm threads whose points lie anywhere in a box, far from where they were made. */
function heaps(sizes: readonly (readonly [number, number])[], box: readonly number[]): Net[] {
  let seed = 7;
  const random = (): number => { seed = Math.imul(seed, 48271) % 2147483647; return Math.abs(seed) / 2147483647; };
  return sizes.map(([columns, rows], n) => {
    const net = new Net({ columns, rows, width: (columns - 1) * 0.04, height: (rows - 1) * 0.04 }, fabrics.cotton, n);
    net.keepOff(0.04);
    for (let o = 0; o < net.count * 3; o++) { net.home[o] *= 50; net.positions[o] = (random() - 0.5) * box[o % 3]; }
    return net;
  });
}
/** Lower and upper corner of the points of a net. */
const boxOf = ({ positions: p }: Net): Float64Array => Float64Array.from({ length: 6 }, (_, k) => p.reduce((far, x, o) => (o % 3 !== k % 3 ? far : k < 3 ? Math.min(far, x) : Math.max(far, x)), k < 3 ? Infinity : -Infinity));
const listOf = (pairs: Pairs): Numbers => (pairs as unknown as { list: Numbers }).list;

test('a search between nets invalidates the cached pairs of one net', () => {
  const sheets = heaps([[8, 8], [8, 8]], [0.1, 0.1, 0.1]), first = [sheets[0]], pairs = new Pairs(), grid = new Grid();
  for (let o = 0; o < sheets[1].positions.length; o += 3) sheets[1].positions[o] += 1;
  pairs.within(grid, first, 1 / 60);
  const own = pairs.length;
  assert.ok(own > 0);
  pairs.between(grid, sheets, sheets.map(boxOf));
  assert.equal(pairs.length, 0);
  pairs.within(grid, first, 1 / 60);
  assert.equal(pairs.length, own);
});

for (const [name, between, nets] of [
  ['one net', false, heaps([[24, 30]], [0.7, 2.4, 0.3])],
  ['three nets', true, heaps([[12, 20], [20, 12], [9, 9]], [0.4, 1.7, 0.5])],
] as const) test(`every two points of ${name} that are close are found, and once`, () => {
  const pairs = new Pairs(), found = new Set<string>(), wanted = new Set<string>(), reach = 0.04 + 0.025;
  if (between) pairs.between(new Grid(), nets, nets.map(boxOf)); else pairs.within(new Grid(), nets, 1 / 60);
  const { data, length } = listOf(pairs), key = (a: number, i: number, b: number, j: number): string => (a < b || (a === b && i < j) ? `${a}:${i} ${b}:${j}` : `${b}:${j} ${a}:${i}`);
  for (let k = 0; k < length; k += 5) found.add(key(data[k], data[k + 1] / 3, data[k + 2], data[k + 3] / 3));
  nets.forEach((a, n) => nets.forEach((b, m) => {
    if (between ? m <= n : m !== n) return;
    for (let i = 0; i < a.count; i++) for (let j = between ? 0 : i + 1; j < b.count; j++) {
      const p = a.positions, q = b.positions, beside = !between && Math.abs(i % a.columns - j % a.columns) <= 1 && Math.abs(Math.floor(i / a.columns) - Math.floor(j / a.columns)) <= 1;
      // The two top rows are held, and what is held cannot give way.
      if (!beside && (a.weight[i] > 0 || b.weight[j] > 0) && Math.hypot(p[i * 3] - q[j * 3], p[i * 3 + 1] - q[j * 3 + 1], p[i * 3 + 2] - q[j * 3 + 2]) <= reach) wanted.add(key(n, i, m, j));
    }
  }));
  assert.ok(wanted.size > 200, `${wanted.size} pairs to find`);
  assert.equal(length / 5, found.size, 'no pair twice');
  assert.deepEqual([...found].sort(), [...wanted].sort());
});

test('the sides of a fold push apart before the gap narrows to a thread length', () => {
  // Fold two 4 cm squares about their shared edge. The outer edges are 4.2 cm apart.
  const gap = (clearance?: number): number => {
    const net = new Net({ columns: 3, rows: 2, width: 0.08, height: 0.04 }, fabrics.voile, 0);
    net.keepOff(clearance);
    const p = net.positions, pairs = new Pairs();
    for (const o of [0, 9]) {
      p[o] = -0.021; p[o + 6] = 0.021;
      p[o + 5] = Math.sqrt(0.04 ** 2 - 0.021 ** 2);
    }
    net.previous.set(p);
    pairs.within(new Grid(), [net], 1 / 60);
    pairs.push([net], 0, 1 / 720);
    assert.deepEqual(p, net.previous, 'opening a fold adds no speed');
    return p[6] - p[0];
  };
  assert.ok(gap() > 0.042);
  assert.equal(gap(0.04), 0.042, 'an explicit distance is kept as given');
});

test('the default gap leaves flat squares and sheets made close together at rest', () => {
  const sheets = [0, 1].map(id => {
    const net = new Net({ columns: 3, rows: 3, width: 0.08, height: 0.08 }, fabrics.cotton, id);
    net.keepOff();
    for (let o = 2; o < net.home.length; o += 3) net.home[o] = id * 0.042;
    net.reset();
    return net;
  });
  const pairs = new Pairs(), grid = new Grid();
  for (const net of sheets) {
    assert.ok(net.clearance < Math.SQRT2 * 0.04);
    pairs.within(grid, [net], 1 / 60);
    pairs.push([net], 0, 1 / 720);
  }
  pairs.between(grid, sheets, sheets.map(boxOf));
  assert.ok(pairs.length > 0);
  pairs.push(sheets, 0, 1 / 720);
  for (const net of sheets) assert.deepEqual(net.positions, net.home);
});
