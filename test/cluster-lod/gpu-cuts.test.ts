import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClusterLodDag } from '../../bench/cluster-lod/dag/build.ts';
import type { ClusterLodDag } from '../../bench/cluster-lod/dag/types.ts';
import { fixedErrorCuts, type FixedErrorCut } from '../../bench/cluster-lod/gpu/cuts.ts';
import { fixtures } from '../../bench/cluster-lod/gpu/fixtures.ts';

const names = ['ridge', 'sphere', 'torus'] as const;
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

/** Positions on the open border of a triangle set: ends of edges used once. */
function borderPositions(dag: ClusterLodDag, indices: Uint32Array): Set<string> {
  const { id, uses } = edges(dag, indices), byId = [...id.keys()], out = new Set<string>();
  for (const [key, n] of uses) if (n === 1) for (const w of key.split(':')) out.add(byId[Number(w)]);
  return out;
}

test('Cluster LOD cuts: every cut is watertight where the source is, and keeps the source orientation', () => {
  for (const name of names) {
    const { dag, cuts } = fixture(name);
    const sourceBorder = borderPositions(dag, dag.originalIndices);
    for (const [k, cut] of cuts.entries()) {
      const { id, balance, uses } = edges(dag, cut.indices), byId = [...id.keys()];
      for (const [key, n] of uses) {
        if (n === 2) {
          assert.equal(balance.get(key), 0, `${name}: cut ${k} edge ${key} is used twice in one direction`);
          continue;
        }
        assert.equal(n, 1, `${name}: cut ${k} edge ${key} is used ${n} times`);
        for (const w of key.split(':')) assert.ok(sourceBorder.has(byId[Number(w)]), `${name}: cut ${k} opens a crack at ${byId[Number(w)]}`);
      }
    }
  }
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
