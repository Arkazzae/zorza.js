import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AabbTree, PairTable } from '../../src/physics/broadphase.ts';
import { StateRegistry } from '../../src/physics/state.ts';
import { rng } from './helpers.ts';

function randomBox(r: () => number): number[] {
  const x = (r() - 0.5) * 20, y = (r() - 0.5) * 20, z = (r() - 0.5) * 20;
  const sx = 0.05 + r() * 1.5, sy = 0.05 + r() * 1.5, sz = 0.05 + r() * 1.5;
  return [x - sx, y - sy, z - sz, x + sx, y + sy, z + sz];
}

const overlaps = (a: number[], b: ArrayLike<number>, o: number): boolean =>
  a[0] <= b[o + 3] && a[3] >= b[o] && a[1] <= b[o + 4] && a[4] >= b[o + 1] && a[2] <= b[o + 5] && a[5] >= b[o + 2];

test('AABB tree keeps its invariants and answers queries exactly under random inserts, moves and removals', () => {
  const tree = new AabbTree(new StateRegistry(), 4096);
  const r = rng(42);
  const live = new Map<number, number[]>();
  const out = new Int32Array(4096);
  for (let op = 0; op < 6000; op++) {
    const kind = r();
    if (kind < 0.45 || live.size < 10) {
      const b = randomBox(r);
      const id = tree.createProxy(b[0], b[1], b[2], b[3], b[4], b[5], op);
      live.set(id, b);
    } else if (kind < 0.8) {
      const ids = [...live.keys()];
      const id = ids[Math.floor(r() * ids.length)];
      const b = randomBox(r);
      tree.moveProxy(id, b[0], b[1], b[2], b[3], b[4], b[5]);
      live.set(id, b);
    } else {
      const ids = [...live.keys()];
      const id = ids[Math.floor(r() * ids.length)];
      tree.destroyProxy(id);
      live.delete(id);
    }
    if (op % 250 === 0) {
      assert.equal(tree.validate(), null, `op ${op}`);
      assert.equal(tree.leafCount, live.size);
      // Height stays logarithmic.
      if (tree.root >= 0) assert.ok(tree.height[tree.root] <= 2 * Math.log2(live.size + 1) + 2, `height ${tree.height[tree.root]} for ${live.size} leaves`);
      for (let q = 0; q < 10; q++) {
        const box = randomBox(r);
        const n = tree.query(box[0], box[1], box[2], box[3], box[4], box[5], out, 0);
        const got = new Set(Array.from(out.subarray(0, n)));
        const want = new Set([...live.entries()].filter(([, b]) => overlaps(box, b, 0)).map(([id]) => id));
        assert.deepEqual([...got].sort((a, b) => a - b), [...want].sort((a, b) => a - b));
      }
    }
  }
  assert.equal(tree.validate(), null);
});

test('pair table matches a Map under random inserts and removals', () => {
  const table = new PairTable(new StateRegistry(), 2048);
  const ref = new Map<string, number>();
  const r = rng(9);
  for (let op = 0; op < 20000; op++) {
    const a = Math.floor(r() * 200), b = a + 1 + Math.floor(r() * 200);
    const key = `${a},${b}`;
    if (r() < 0.55 && ref.size < 1800) {
      if (!ref.has(key)) { table.insert(a, b, op); ref.set(key, op); }
    } else if (ref.has(key)) { table.remove(a, b); ref.delete(key); }
    if (op % 1000 === 0) for (const [k, v] of ref) { const [x, y] = k.split(',').map(Number); assert.equal(table.find(x, y), v); }
    assert.equal(table.find(a, b), ref.get(key) ?? -1);
  }
});
