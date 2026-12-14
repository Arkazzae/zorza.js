import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClusterLodDag } from '../../bench/cluster-lod/dag/build.ts';
import type { ClusterLodDag } from '../../bench/cluster-lod/dag/types.ts';
import { fixedErrorCuts, type FixedErrorCut } from '../../bench/cluster-lod/gpu/cuts.ts';
import { fixtures } from '../../bench/cluster-lod/gpu/fixtures.ts';

// The fixtures the WebGL 2 page draws; on screen it cannot test a cut whose error band covers the object, so this
// test is what shows those cuts watertight.
const names = ['ridge', 'sphere', 'torus', 'tube'] as const;
const built = new Map<string, { dag: ClusterLodDag; cuts: FixedErrorCut[] }>();
function fixture(name: string) {
  let entry = built.get(name);
  if (!entry) {
    const dag = buildClusterLodDag(fixtures[name]());
    built.set(name, entry = { dag, cuts: fixedErrorCuts(dag) });
  }
  return entry;
}

/** Directed edge uses over welded positions: the key of a→b counts +1, of b→a −1, and `uses` counts both. */
function edges(dag: ClusterLodDag, indices: Uint32Array) {
  const id = new Map<string, number>(), weld = (v: number) => {
    const key = `${dag.positions[3 * v]},${dag.positions[3 * v + 1]},${dag.positions[3 * v + 2]}`;
    let w = id.get(key);
    if (w === undefined) id.set(key, w = id.size);
    return w;
  };
  const balance = new Map<string, number>(), uses = new Map<string, number>();
  for (let t = 0; t < indices.length; t += 3) {
    const w = [weld(indices[t]), weld(indices[t + 1]), weld(indices[t + 2])];
    for (let k = 0; k < 3; k++) {
      const a = w[k], b = w[(k + 1) % 3], key = a < b ? `${a}:${b}` : `${b}:${a}`;
      balance.set(key, (balance.get(key) ?? 0) + (a < b ? 1 : -1));
      uses.set(key, (uses.get(key) ?? 0) + 1);
    }
  }
  return { id, balance, uses };
}

/**
 * Euler characteristic and number of border loops of a triangle set over welded positions. The border is the edges
 * used once; a vertex of it with other than two such edges is a pinch and throws.
 */
function topology(dag: ClusterLodDag, indices: Uint32Array, label: string): { euler: number; loops: number } {
  const { uses } = edges(dag, indices), vertices = new Set<number>(), next = new Map<number, number[]>();
  for (const [key, n] of uses) {
    const [a, b] = key.split(':').map(Number);
    vertices.add(a).add(b);
    if (n !== 1) continue;
    for (const [from, to] of [[a, b], [b, a]]) {
      let list = next.get(from);
      if (!list) next.set(from, list = []);
      list.push(to);
    }
  }
  for (const [v, list] of next) assert.equal(list.length, 2, `${label}: border vertex ${v} joins ${list.length} border edges`);
  let loops = 0;
  const seen = new Set<number>();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    loops++;
    for (let v = start, from = -1; !seen.has(v);) {
      seen.add(v);
      const [a, b] = next.get(v)!, to = a !== from && !seen.has(a) ? a : b;
      from = v;
      v = to;
    }
  }
  return { euler: vertices.size - uses.size + indices.length / 3, loops };
}

type Point = [number, number, number];

/** The border of a triangle set as segments between welded positions: its edges used once. */
function borderSegments(dag: ClusterLodDag, indices: Uint32Array): [Point, Point][] {
  const { id, uses } = edges(dag, indices), at = [...id.keys()].map(key => key.split(',').map(Number) as Point);
  const out: [Point, Point][] = [];
  for (const [key, n] of uses) {
    if (n !== 1) continue;
    const [a, b] = key.split(':').map(Number);
    out.push([at[a], at[b]]);
  }
  return out;
}

/** The largest distance from an end of a segment of `from` to the nearest point of the segments of `to`. */
function borderGap(from: [Point, Point][], to: [Point, Point][]): number {
  let worst = 0;
  for (const segment of from) for (const p of segment) {
    let best = Infinity;
    for (const [a, b] of to) {
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], qx = p[0] - a[0], qy = p[1] - a[1], qz = p[2] - a[2];
      const length = dx * dx + dy * dy + dz * dz, s = length > 0 ? Math.min(1, Math.max(0, (qx * dx + qy * dy + qz * dz) / length)) : 0;
      best = Math.min(best, Math.hypot(qx - s * dx, qy - s * dy, qz - s * dz));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}

test('Cluster LOD cuts: every cut is watertight where the source is, and keeps the source orientation', () => {
  for (const name of names) {
    const { dag, cuts } = fixture(name);
    // The simplifier slides border vertices along the border, so a cut's border need not pass through the source's
    // border positions. A crack between two clusters adds a border loop or lowers the Euler characteristic.
    const source = topology(dag, dag.originalIndices, `${name}: source`);
    for (const [k, cut] of cuts.entries()) {
      const { balance, uses } = edges(dag, cut.indices);
      for (const [key, n] of uses) {
        if (n === 2) assert.equal(balance.get(key), 0, `${name}: cut ${k} edge ${key} is used twice in one direction`);
        else assert.equal(n, 1, `${name}: cut ${k} edge ${key} is used ${n} times`);
      }
      assert.deepEqual(topology(dag, cut.indices, `${name}: cut ${k}`), source, `${name}: cut ${k} opens a crack or closes a border`);
    }
  }
});

test('Cluster LOD cuts: a cut\'s open border stays within its error of the source\'s, and a missing border cluster does not', () => {
  // Loops and Euler characteristic do not change when a cut loses a cluster at an open border, so the border itself is
  // compared: border vertices slide along the border, and both ways the two borders lie within the cut's error.
  let open = 0;
  for (const name of names) {
    const { dag, cuts } = fixture(name);
    const source = borderSegments(dag, dag.originalIndices);
    if (source.length === 0) continue;
    open++;
    const gap = (border: [Point, Point][]) => Math.max(borderGap(border, source), borderGap(source, border));
    const keyOf = ([a, b]: [Point, Point]) => { const x = a.join(','), y = b.join(','); return x < y ? `${x}|${y}` : `${y}|${x}`; };
    for (const [k, cut] of cuts.entries()) {
      const border = borderSegments(dag, cut.indices), onBorder = new Set(border.map(keyOf));
      assert.ok(gap(border) <= cut.error, `${name}: cut ${k} border is ${gap(border)} from the source's, error ${cut.error}`);
      // Every cluster that holds a border edge of the cut, removed alone, must move the border past the error. Without
      // it the cut's border loses that cluster's border edges and gains the edges it shared with other clusters.
      let removed = 0;
      for (const c of cut.clusters) {
        const { indexOffset, indexCount } = dag.clusters[c];
        const own = borderSegments(dag, dag.indices.subarray(indexOffset, indexOffset + indexCount));
        if (!own.some(segment => onBorder.has(keyOf(segment)))) continue;
        removed++;
        const ownKeys = new Set(own.map(keyOf));
        const without = gap([...border.filter(segment => !ownKeys.has(keyOf(segment))), ...own.filter(segment => !onBorder.has(keyOf(segment)))]);
        assert.ok(without > 2 * Math.max(cut.error, 1e-9), `${name}: cut ${k} without border cluster ${c} is ${without} from the source's border, error ${cut.error}`);
      }
      assert.ok(removed > 0, `${name}: cut ${k} has a border cluster`);
    }
  }
  assert.ok(open > 0, 'a fixture has an open border');
});

test('Cluster LOD cuts: triangle counts fall by at least half from cut to cut, until the root clusters', () => {
  for (const name of names) {
    const { dag, cuts } = fixture(name);
    assert.ok(cuts.length >= 2 && cuts.length <= 8, `${name}: ${cuts.length} cuts`);
    assert.ok(Array.from(cuts[0].clusters).every(c => dag.clusters[c].producedBy < 0), `${name}: cut 0 holds source clusters only`);
    assert.equal(cuts[0].indices.length, dag.originalIndices.length, `${name}: cut 0 has the source's triangles`);
    const roots = dag.clusters.filter(c => c.belongsTo < 0).reduce((n, c) => n + c.indexCount, 0);
    for (let k = 1; k < cuts.length; k++) {
      // Only a last cut of the root clusters alone may keep more than half.
      const bound = k === cuts.length - 1 && cuts[k].indices.length === roots ? cuts[k - 1].indices.length - 1 : cuts[k - 1].indices.length / 2;
      assert.ok(cuts[k].indices.length <= bound, `${name}: cut ${k} keeps ${cuts[k].indices.length / 3} of ${cuts[k - 1].indices.length / 3} triangles`);
      assert.ok(cuts[k].error > cuts[k - 1].error, `${name}: cut ${k} error rises`);
    }
    assert.ok(cuts.length === 8 || cuts[cuts.length - 1].indices.length === roots, `${name}: the list ends at the root clusters or at eight cuts`);
    console.log(`${name}: ${cuts.map(c => `${c.indices.length / 3}@${c.error.toPrecision(3)}`).join(' > ')}`);
  }
});

test('Cluster LOD cuts: cut k is the C4 cut at its group error, the largest error of any cluster it holds', () => {
  for (const name of names) {
    const { dag, cuts } = fixture(name);
    const groupErrors = new Set(dag.groups.map(g => g.error));
    for (const [k, cut] of cuts.entries()) {
      if (k === 0) assert.equal(cut.error, 0, `${name}: cut 0 is at error 0`);
      else assert.ok(groupErrors.has(cut.error), `${name}: cut ${k} error ${cut.error} is a group's error`);
      const inCut = new Uint8Array(dag.clusters.length);
      for (const c of cut.clusters) inCut[c] = 1;
      let largest = 0;
      dag.clusters.forEach((c, i) => {
        const produced = c.producedBy < 0 ? 0 : dag.groups[c.producedBy].error, belongs = c.belongsTo < 0 ? Infinity : dag.groups[c.belongsTo].error;
        // The C4 rule with every group's projected error proportional to its object error.
        assert.equal(inCut[i] === 1, produced <= cut.error && belongs > cut.error, `${name}: cut ${k} cluster ${i}`);
        if (inCut[i]) largest = Math.max(largest, produced);
      });
      assert.equal(largest, cut.error, `${name}: cut ${k} holds a cluster made at its error`);
    }
  }
});
