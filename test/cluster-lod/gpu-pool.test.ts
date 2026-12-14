import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClusterLodDag } from '../../bench/cluster-lod/dag/build.ts';
import type { ClusterLodDag } from '../../bench/cluster-lod/dag/types.ts';
import { fixtures } from '../../bench/cluster-lod/gpu/fixtures.ts';
import {
  CLUSTER_WORDS, decodeOctahedral, encodeOctahedral, GRID_STEPS, NONE, POOL_MAGIC, readClusterLodPool, sourceBytes, writeClusterLodPool,
  type PoolView, type WrittenPool,
} from '../../bench/cluster-lod/gpu/pool.ts';
import type { ClusterLodMesh } from '../../bench/cluster-lod/types.ts';

const names = ['ridge', 'sphere', 'torus'] as const;
const built = new Map<string, { mesh: ClusterLodMesh; dag: ClusterLodDag; written: WrittenPool; pool: PoolView }>();
function fixture(name: string) {
  let entry = built.get(name);
  if (!entry) {
    const mesh = fixtures[name](), dag = buildClusterLodDag(mesh), written = writeClusterLodPool(dag);
    built.set(name, entry = { mesh, dag, written, pool: readClusterLodPool(written.words) });
  }
  return entry;
}

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
const bitsOf = (x: number) => { f32[0] = x; return u32[0]; };

test('Cluster LOD pool: records round-trip through the writer and the reader', () => {
  for (const name of names) {
    const { dag, written, pool } = fixture(name);
    assert.equal(pool.groupCount, dag.groups.length, name);
    assert.equal(pool.clusterCount, dag.clusters.length, name);
    assert.equal(pool.material, dag.material, name);
    for (let i = 0; i < pool.groupCount; i++) {
      const g = pool.group(i), source = dag.groups[written.groupOrder[i]];
      // Errors round up and spheres grow by their rounding, so the stored sphere encloses the built one.
      assert.ok(g.error >= source.error && g.error <= source.error * (1 + 2 ** -22), `${name}: group ${i} error`);
      const gap = Math.hypot(g.center[0] - source.bounds.center[0], g.center[1] - source.bounds.center[1], g.center[2] - source.bounds.center[2]);
      assert.ok(gap + source.bounds.radius <= g.radius, `${name}: group ${i} sphere encloses the built one`);
      assert.equal(g.level, source.level);
      const outputs = Array.from(source.outputs, c => written.clusterIndex[c]).sort((a, b) => a - b);
      assert.deepEqual(Array.from({ length: g.clusterCount }, (_, k) => g.firstCluster + k), outputs, `${name}: group ${i} outputs`);
    }
    for (let i = 0; i < pool.clusterCount; i++) {
      const c = pool.cluster(i), source = dag.clusters[written.clusterOrder[i]];
      assert.equal(c.producedBy, source.producedBy < 0 ? NONE : written.groupIndex[source.producedBy], `${name}: cluster ${i} producedBy`);
      assert.equal(c.belongsTo, source.belongsTo < 0 ? NONE : written.groupIndex[source.belongsTo], `${name}: cluster ${i} belongsTo`);
      assert.equal(c.triangleCount, source.indexCount / 3);
      assert.equal(c.vertexCount, source.vertexCount);
      // Same triangles, same corner order, through the grid coordinate of each DAG vertex.
      for (let t = 0; t < c.triangleCount; t++) {
        for (let k = 0; k < 3; k++) {
          const v = dag.indices[source.indexOffset + 3 * t + k], g = pool.gridCoordinate(c, pool.corner(c, t, k));
          assert.deepEqual(g, Array.from(written.gridOf.subarray(3 * v, 3 * v + 3)), `${name}: cluster ${i} triangle ${t}`);
        }
      }
    }
    // Coarse to fine: group and cluster levels never rise along the pool.
    let previous = Infinity;
    for (let i = 0; i < pool.groupCount; i++) { assert.ok(pool.group(i).level <= previous); previous = pool.group(i).level; }
    const roots = dag.clusters.flatMap((c, id) => c.belongsTo < 0 ? [written.clusterIndex[id]] : []).sort((a, b) => a - b);
    assert.deepEqual(Array.from(pool.roots), roots, `${name}: root list`);
  }
});

test('Cluster LOD pool: every vertex shared by two clusters decodes to the same bits in both', () => {
  for (const name of names) {
    const { dag, written, pool } = fixture(name);
    const seen = new Map<number, string>();
    let shared = 0;
    for (let i = 0; i < pool.clusterCount; i++) {
      const c = pool.cluster(i), source = dag.clusters[written.clusterOrder[i]];
      const mine = new Set<number>();
      for (let t = 0; t < c.triangleCount; t++) {
        for (let k = 0; k < 3; k++) {
          const v = dag.indices[source.indexOffset + 3 * t + k], local = pool.corner(c, t, k);
          if (mine.has(v)) continue;
          mine.add(v);
          const p = pool.position(pool.gridCoordinate(c, local));
          const key = [...p.map(bitsOf), pool.normalWord(c, local), pool.uvWord(c, local)].join();
          const before = seen.get(v);
          if (before === undefined) seen.set(v, key);
          else { shared++; assert.equal(key, before, `${name}: vertex ${v} decodes differently in cluster ${i}`); }
        }
      }
    }
    console.log(`${name}: ${shared} decodings of shared vertices compared`);
    assert.ok(shared > pool.clusterCount, `${name}: clusters share vertices`);
  }
});

test('Cluster LOD pool: positions within half a grid step, UVs within half a UV step, normals within 0.01 degrees', () => {
  for (const name of names) {
    const { dag, written, pool } = fixture(name);
    const { origin, step, uvOrigin, uvStep } = pool.grid;
    // The decode origin + step · g rounds twice in float32: at most one unit in the last place of the grid's span.
    const rounding = [0, 1, 2].map(a => 2 ** -23 * (Math.abs(origin[a]) + 2 * step[a] * GRID_STEPS));
    const uvRounding = [0, 1].map(a => 2 ** -23 * (Math.abs(uvOrigin[a]) + 2 * uvStep[a] * GRID_STEPS));
    let worst = 0, worstUv = 0, worstAngle = 0;
    for (let i = 0; i < pool.clusterCount; i++) {
      const c = pool.cluster(i), source = dag.clusters[written.clusterOrder[i]];
      for (let t = 0; t < c.triangleCount; t++) {
        for (let k = 0; k < 3; k++) {
          const v = dag.indices[source.indexOffset + 3 * t + k], local = pool.corner(c, t, k);
          const p = pool.position(pool.gridCoordinate(c, local));
          for (let a = 0; a < 3; a++) {
            // Half a step, plus the float32 rounding of the decode.
            const error = Math.abs(p[a] - dag.positions[3 * v + a]), allowed = step[a] / 2 + rounding[a];
            assert.ok(error <= allowed, `${name}: vertex ${v} axis ${a} is ${error} off, more than ${allowed}`);
            worst = Math.max(worst, error / step[a]);
          }
          const uv = pool.uv(pool.uvWord(c, local));
          for (let a = 0; a < 2; a++) {
            const error = Math.abs(uv[a] - dag.uvs[2 * v + a]);
            assert.ok(error <= uvStep[a] / 2 + uvRounding[a], `${name}: vertex ${v} uv ${a} is ${error} off`);
            worstUv = Math.max(worstUv, error / uvStep[a]);
          }
          const n = decodeOctahedral(pool.normalWord(c, local)), m = dag.normals.subarray(3 * v, 3 * v + 3);
          const angle = Math.acos(Math.min(1, (n[0] * m[0] + n[1] * m[1] + n[2] * m[2]) / Math.hypot(m[0], m[1], m[2])));
          worstAngle = Math.max(worstAngle, angle);
        }
      }
    }
    const extent = [0, 1, 2].map(a => step[a] * GRID_STEPS);
    console.log(`${name}: grid step ${Array.from(step, s => s.toExponential(3)).join(' / ')} over ${extent.map(e => e.toFixed(3)).join(' / ')}, `
      + `worst ${worst.toFixed(4)} steps, UV ${worstUv.toFixed(4)} steps, normal ${(worstAngle * 180 / Math.PI).toFixed(5)} degrees`);
    assert.ok(worstAngle < 0.01 * Math.PI / 180, `${name}: normal off by ${worstAngle} rad`);
  }
  // The octahedral code keeps the axes and the lower hemisphere's fold exact.
  for (const [x, y, z] of [[0, 0, 1], [0, 0, -1], [1, 0, 0], [0, -1, 0]]) {
    assert.deepEqual(decodeOctahedral(encodeOctahedral(x, y, z)).map(v => Math.round(v * 1e6) / 1e6 + 0), [x, y, z]);
  }
});

test('Cluster LOD pool: sizes against the source mesh (printed)', () => {
  for (const name of names) {
    const { mesh, dag, pool } = fixture(name);
    const bytes = pool.words.byteLength, source = sourceBytes(mesh.positions.length / 3, mesh.indices.length / 3);
    const triangles = dag.clusters.reduce((n, c) => n + c.indexCount / 3, 0), vertices = dag.clusters.reduce((n, c) => n + c.vertexCount, 0);
    const records = 4 * (pool.dataWord), payload = bytes - records;
    console.log(`${name}: pool ${bytes} B (records ${records} B, payload ${payload} B: ${vertices} cluster vertices, ${triangles} triangles over all levels) `
      + `against ${source} B of source (${mesh.positions.length / 3} vertices, ${mesh.indices.length / 3} triangles): ${(bytes / source).toFixed(3)}x`);
    // Every level of the DAG together, with border vertices repeated per cluster, stays near the float source mesh.
    assert.ok(bytes < 1.1 * source, `${name}: pool ${bytes} B is not within 1.1 times the source's ${source} B`);
    // 16 B a cluster vertex, 3 B a triangle padded to a word per cluster, 32 B a group and 48 B a cluster.
    assert.equal(payload, 4 * dag.clusters.reduce((n, c) => n + 4 * c.vertexCount + Math.ceil(c.indexCount / 4), 0));
    assert.equal(records, 128 + 32 * pool.groupCount + 48 * pool.clusterCount + 4 * (pool.roots.length + pool.rootGroups.length));
  }
});

test('Cluster LOD pool: the reader refuses a wrong magic, version or size and out-of-range indices', () => {
  const { written, pool } = fixture('sphere');
  const copy = () => written.words.slice();
  const magic = copy(); magic[0] = 0x4d535250;
  assert.throws(() => readClusterLodPool(magic), /magic/);
  assert.equal(written.words[0], POOL_MAGIC);
  const version = copy(); version[1] = 2;
  assert.throws(() => readClusterLodPool(version), /version/);
  assert.throws(() => readClusterLodPool(written.words.subarray(0, written.words.length - 1)), /words/);
  const index = copy(), c = pool.cluster(3);
  new Uint8Array(index.buffer)[4 * c.indexWord] = c.vertexCount;
  assert.throws(() => readClusterLodPool(index), /indexes past/);
  const counts = copy();
  counts[pool.clusterWord + CLUSTER_WORDS * 5 + 4] = pool.groupCount;
  assert.throws(() => readClusterLodPool(counts), /out of range/);
});
