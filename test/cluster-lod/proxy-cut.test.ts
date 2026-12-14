import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClusterLodDag } from '../../bench/cluster-lod/dag/build.ts';
import type { ClusterLodDag } from '../../bench/cluster-lod/dag/types.ts';
import { cutAt } from '../../bench/cluster-lod/gpu/cuts.ts';
import { fixtures, torusMesh } from '../../bench/cluster-lod/gpu/fixtures.ts';
import { distances, watertightProblems } from '../../bench/cluster-lod/proxy/checks.ts';
import { GI_MAX_TRIANGLES, proxyCut, type ProxyMesh } from '../../bench/cluster-lod/proxy/proxy.ts';
import type { ClusterLodMesh } from '../../bench/cluster-lod/types.ts';
import { createDiffuseGi } from '../../src/gi/index.ts';

// Closed (sphere, torus) and open (tube with a seam, ridge with two charts) meshes of about 20,000 triangles, and
// fractions from a cut near the source to one near the root.
const names = ['sphere', 'torus', 'tube', 'ridge'] as const;
const fractions = [1 / 1024, 1 / 128, 1 / 16] as const;
const built = new Map<string, ClusterLodDag>();
const dagOf = (name: string) => {
  let dag = built.get(name);
  if (!dag) built.set(name, dag = buildClusterLodDag(fixtures[name]()));
  return dag;
};
const source = (dag: ClusterLodDag) => ({ positions: dag.positions, indices: dag.originalIndices });

/** A proxy from the given clusters in their order, otherwise reporting what `proxy` reports. */
function fromClusters(dag: ClusterLodDag, clusters: readonly number[], proxy: ProxyMesh): ProxyMesh {
  const corners: number[] = [];
  for (const c of clusters) corners.push(...dag.indices.subarray(dag.clusters[c].indexOffset, dag.clusters[c].indexOffset + dag.clusters[c].indexCount));
  const order: number[] = [], renumber = new Map<number, number>();
  const indices = Uint32Array.from(corners, v => {
    let n = renumber.get(v);
    if (n === undefined) { renumber.set(v, n = order.length); order.push(v); }
    return n;
  });
  const positions = new Float32Array(3 * order.length);
  order.forEach((v, n) => positions.set(dag.positions.subarray(3 * v, 3 * v + 3), 3 * n));
  return { ...proxy, positions, indices, vertices: Uint32Array.from(order), triangles: indices.length / 3 };
}

// Deliberate faults, each a mesh a plausible bug would return. Every check below must fail on its fault.
const FAULTS = {
  /**
   * Decides per cluster, not per group: past a plane at the mean x of the cut's clusters, the proxy takes the clusters
   * of a finer cut, so a group across the plane keeps part of its inputs and part of its outputs.
   */
  crack(dag: ClusterLodDag, proxy: ProxyMesh): ProxyMesh {
    // A cut at a quarter of the error is about two levels finer; the cut at the next group error below differs from
    // this one by a single group, which may lie on one side of the plane.
    const coarse = Array.from(cutAt(dag, proxy.error).clusters), fine = Array.from(cutAt(dag, proxy.error / 4).clusters);
    const x = (c: number) => dag.clusters[c].bounds.center[0];
    const split = coarse.reduce((s, c) => s + x(c), 0) / coarse.length;
    return fromClusters(dag, [...fine.filter(c => x(c) > split), ...coarse.filter(c => x(c) <= split)], proxy);
  },
  /** Reports the error of the cut at an eighth of the request while returning the cut at the request. */
  finerClaim(dag: ClusterLodDag, proxy: ProxyMesh): ProxyMesh {
    return { ...proxy, error: proxyCut(dag, { fraction: proxy.fraction / 8 }).error };
  },
  /**
   * Numbers the vertices in an order that changes from run to run, as a vertex map keyed by a seeded hash would. A
   * cut of two root clusters has only two cluster orders, so the clusters keep theirs.
   */
  shuffle(_dag: ClusterLodDag, proxy: ProxyMesh): ProxyMesh {
    const count = proxy.vertices.length, order = Array.from({ length: count }, (_, i) => i);
    for (let i = count - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const positions = new Float32Array(3 * count), vertices = new Uint32Array(count), renumber = new Uint32Array(count);
    order.forEach((from, to) => {
      renumber[from] = to;
      vertices[to] = proxy.vertices[from];
      positions.set(proxy.positions.subarray(3 * from, 3 * from + 3), 3 * to);
    });
    return { ...proxy, positions, vertices, indices: proxy.indices.map(v => renumber[v]) };
  },
  /** proxyCut without its triangle limit: the cut at the request, whatever its size, or the source of a DAG without clusters. */
  nolimit(dag: ClusterLodDag, fraction: number): ProxyMesh {
    return proxyCut(dag, { fraction, maxTriangles: Number.MAX_SAFE_INTEGER });
  },
};

test('Cluster LOD proxy: the cut at the fraction of the radius, compacted, with the error it reached', () => {
  for (const name of names) {
    const dag = dagOf(name);
    const errors = [...new Set(dag.groups.map(g => g.error))].sort((a, b) => a - b);
    for (const fraction of fractions) {
      const proxy = proxyCut(dag, { fraction });
      const cut = cutAt(dag, proxy.requestedError);
      assert.equal(proxy.coarsened, false, `${name} 1/${1 / fraction}: under the limit`);
      assert.equal(proxy.triangles, cut.indices.length / 3, `${name} 1/${1 / fraction}: the cut's triangles`);
      // The reached error is the largest group error not above the request: no group error lies between them.
      assert.ok(proxy.error <= proxy.requestedError, `${name} 1/${1 / fraction}: error ${proxy.error} above the request ${proxy.requestedError}`);
      assert.ok(!errors.some(e => e > proxy.error && e <= proxy.requestedError), `${name} 1/${1 / fraction}: a group error lies between`);
      assert.equal(proxy.requestedError, fraction * proxy.radius);
      // Corner for corner the proxy is the cut, with the DAG's positions and the source's winding.
      for (let i = 0; i < cut.indices.length; i++) {
        assert.equal(proxy.vertices[proxy.indices[i]], cut.indices[i], `${name}: corner ${i}`);
        for (let k = 0; k < 3; k++) assert.equal(proxy.positions[3 * proxy.indices[i] + k], dag.positions[3 * cut.indices[i] + k]);
      }
      assert.equal(new Set(proxy.vertices).size, proxy.vertices.length, `${name}: each DAG vertex once`);
    }
  }
});

test('Cluster LOD proxy: watertight where the source is, and the crack fault is not', () => {
  for (const name of names) {
    const dag = dagOf(name);
    for (const fraction of fractions) {
      const proxy = proxyCut(dag, { fraction });
      assert.deepEqual(watertightProblems(source(dag), proxy, proxy.error), [], `${name} 1/${1 / fraction}`);
      // Below the first group error the proxy is the source, and there is no finer cut to break it with.
      if (proxy.error === 0) { assert.equal(proxy.triangles, dag.originalIndices.length / 3); continue; }
      const broken = FAULTS.crack(dag, proxy);
      assert.notDeepEqual(watertightProblems(source(dag), broken, proxy.error), [], `${name} 1/${1 / fraction}: crack fault passes`);
    }
  }
});

test('Cluster LOD proxy: every proxy point within its error of the source and every source point within it of the proxy', () => {
  for (const name of names) {
    const dag = dagOf(name);
    for (const fraction of fractions) {
      const proxy = proxyCut(dag, { fraction }), d = distances(source(dag), proxy, 1 / 64);
      // A group's error can be reached exactly at a vertex (the sphere's first cut is), and the two computations round
      // apart: closest points leave about 1e-15 of the radius between a surface and itself. The fault claims several
      // times too little.
      const within = (p: ProxyMesh, m: typeof d) => Math.max(m.proxyVertices, m.sourceVertices, m.proxyToSource, m.sourceToProxy) <= p.error + 1e-9 * p.radius;
      console.log(`${name} 1/${1 / fraction}: ${proxy.triangles} triangles, error ${proxy.error.toExponential(3)}, vertices ${d.proxyVertices.toExponential(3)} / ${d.sourceVertices.toExponential(3)}, sampled ${d.proxyToSource.toExponential(3)} / ${d.sourceToProxy.toExponential(3)}`);
      assert.ok(within(proxy, d), `${name} 1/${1 / fraction}: ${JSON.stringify(d)} against error ${proxy.error}`);
      if (proxy.error === 0) continue;
      const claimed = FAULTS.finerClaim(dag, proxy);
      assert.ok(!within(claimed, d), `${name} 1/${1 / fraction}: the finer-claim fault (error ${claimed.error}) passes`);
    }
  }
});

test('Cluster LOD proxy: a cut above the limit gives the finest that fits, and when none fits it refuses', () => {
  const dag = dagOf('sphere');
  const fine = proxyCut(dag, { fraction: 1 / 1024 }), roots = proxyCut(dag, { fraction: 1 });
  // A limit between the root cut and the requested cut coarsens; the result fits and the next finer cut does not.
  const limit = Math.floor((fine.triangles + roots.triangles) / 2);
  const coarse = proxyCut(dag, { fraction: 1 / 1024, maxTriangles: limit });
  assert.ok(coarse.coarsened && coarse.triangles <= limit && coarse.error > coarse.requestedError, JSON.stringify({ ...coarse, positions: 0, indices: 0, vertices: 0 }));
  const finer = Math.max(...dag.groups.map(g => g.error).filter(e => e < coarse.error));
  assert.ok(cutAt(dag, finer).indices.length / 3 > limit, 'the next finer cut does not fit');
  // The check: either a refusal that names the limit, or a mesh within it.
  const respects = (make: () => ProxyMesh, max: number) => {
    try {
      return make().triangles <= max;
    } catch (error) {
      return error instanceof RangeError && error.message.endsWith(`above the limit of ${max}`);
    }
  };
  const below = roots.triangles - 1;
  assert.ok(respects(() => proxyCut(dag, { fraction: 1 / 1024, maxTriangles: below }), below));
  assert.throws(() => proxyCut(dag, { fraction: 1 / 1024, maxTriangles: below }),
    new RangeError(`Cluster LOD proxy: the coarsest cut has ${roots.triangles} triangles, above the limit of ${below}`));
  assert.ok(!respects(() => FAULTS.nolimit(dag, 1 / 1024), below), 'the nolimit fault passes');

  // A mesh the DAG cannot take falls back to its source; above the solver's own limit it refuses, and the fault's
  // mesh is the one the solver itself rejects.
  const big = withDuplicate(torusMesh(200, 100, 0x7041));
  const fallback = buildClusterLodDag(big);
  assert.equal(fallback.fallbackReason, 'duplicate source triangle');
  assert.throws(() => proxyCut(fallback, { fraction: 1 / 256 }),
    new RangeError(`Cluster LOD proxy: the mesh has no cluster DAG (duplicate source triangle) and its ${big.indices.length / 3} triangles are above the limit of ${GI_MAX_TRIANGLES}`));
  const unlimited = FAULTS.nolimit(fallback, 1 / 256);
  assert.throws(() => createDiffuseGi({
    bounds: { min: [-2, -2, -2], max: [2, 2, 2] }, size: [2, 2, 2], maxRayDistance: 8, lights: [],
    meshes: [{ positions: unlimited.positions, indices: unlimited.indices, albedo: [0.5, 0.5, 0.5] }],
  }), /GI scene exceeds the bounded triangle or vertex count/);
  // Under the limit a fallback DAG gives the source as it is.
  const small = buildClusterLodDag(withDuplicate(fixtures.sphere()));
  const plain = proxyCut(small, { fraction: 1 / 256 });
  assert.deepEqual([plain.triangles, plain.error, plain.coarsened], [small.originalIndices.length / 3, 0, false]);
});

/** The mesh with its first triangle repeated at the end: a duplicate the DAG builder refuses. */
function withDuplicate(mesh: ClusterLodMesh): ClusterLodMesh {
  const indices = new Uint32Array(mesh.indices.length + 3);
  indices.set(mesh.indices);
  indices.set(mesh.indices.subarray(0, 3), mesh.indices.length);
  return { ...mesh, indices };
}

test('Cluster LOD proxy: the same mesh gives the same bytes, and the shuffle fault does not', () => {
  for (const name of ['sphere', 'tube'] as const) {
    const again = buildClusterLodDag(fixtures[name]());
    for (const fraction of fractions) {
      const a = proxyCut(dagOf(name), { fraction }), b = proxyCut(again, { fraction });
      const bytes = (p: ProxyMesh) => Buffer.concat([p.positions, p.indices, p.vertices].map(v => Buffer.from(v.buffer, v.byteOffset, v.byteLength)));
      assert.ok(bytes(a).equals(bytes(b)), `${name} 1/${1 / fraction}`);
      assert.deepEqual([a.error, a.radius, a.triangles], [b.error, b.radius, b.triangles]);
      const c = FAULTS.shuffle(dagOf(name), a), d = FAULTS.shuffle(again, b);
      assert.ok(!bytes(c).equals(bytes(d)), `${name} 1/${1 / fraction}: the shuffle fault gives the same bytes`);
    }
  }
});
