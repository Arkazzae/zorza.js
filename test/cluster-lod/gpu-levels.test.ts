import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClusterLodDag } from '../../bench/cluster-lod/dag/build.ts';
import type { ClusterLodDag } from '../../bench/cluster-lod/dag/types.ts';
import { fixedErrorCuts } from '../../bench/cluster-lod/gpu/cuts.ts';
import { fixtures } from '../../bench/cluster-lod/gpu/fixtures.ts';
import { handLevels } from '../../bench/cluster-lod/gpu/hand.ts';
import { LEVELS_MAGIC, readLevels, writeLevels, type HandLevel } from '../../bench/cluster-lod/gpu/levels.ts';
import type { ClusterLodMesh } from '../../bench/cluster-lod/types.ts';

const names = ['ridge', 'sphere', 'torus', 'tube'] as const;
const built = new Map<string, { mesh: ClusterLodMesh; dag: ClusterLodDag; hand: HandLevel[]; bytes: Uint8Array }>();
function fixture(name: string) {
  let entry = built.get(name);
  if (!entry) {
    const mesh = fixtures[name](), dag = buildClusterLodDag(mesh);
    const hand = handLevels(mesh, fixedErrorCuts(dag).slice(1).map(c => c.indices.length / 3));
    built.set(name, entry = { mesh, dag, hand, bytes: writeLevels(name, mesh, dag, hand) });
  }
  return entry;
}
const copy = (bytes: Uint8Array) => bytes.slice().buffer;

test('the levels archive gives back the source, the DAG table, the hand-made levels and an enclosing sphere', () => {
  for (const name of names) {
    const { mesh, dag, hand, bytes } = fixture(name), back = readLevels(copy(bytes));
    for (const key of ['positions', 'normals', 'uvs', 'indices'] as const) assert.deepEqual(Array.from(back.source[key]), Array.from(mesh[key]), `${name} source ${key}`);
    for (const key of ['positions', 'normals', 'uvs', 'indices'] as const) assert.deepEqual(Array.from(back.dag[key]), Array.from(dag[key]), `${name} DAG ${key}`);
    assert.equal(back.dag.clusters.length, dag.clusters.length);
    dag.clusters.forEach((c, i) => {
      const b = back.dag.clusters[i];
      assert.deepEqual([b.indexOffset, b.indexCount, b.producedBy, b.belongsTo], [c.indexOffset, c.indexCount, c.producedBy, c.belongsTo], `${name} cluster ${i}`);
    });
    assert.deepEqual(back.dag.groups.map(g => g.error), dag.groups.map(g => g.error), `${name} group errors`);
    assert.deepEqual(back.hand.map(h => [h.target, Array.from(h.indices)]), hand.map(h => [h.target, Array.from(h.indices)]), `${name} hand-made levels`);
    const { center, radius } = back.header.sphere;
    for (const p of [mesh.positions, dag.positions]) for (let i = 0; i < p.length; i += 3) {
      assert.ok(Math.hypot(p[i] - center[0], p[i + 1] - center[1], p[i + 2] - center[2]) <= radius, `${name} vertex ${i / 3} outside the sphere`);
    }
  }
});

test("the page's cuts, taken from the archive, are the cuts of the DAG", () => {
  for (const name of names) {
    const { dag, bytes } = fixture(name), want = fixedErrorCuts(dag), got = fixedErrorCuts(readLevels(copy(bytes)).dag);
    assert.ok(want.length >= 2, `${name}: ${want.length} cuts`);
    assert.deepEqual(got.map(c => c.error), want.map(c => c.error), name);
    got.forEach((c, k) => assert.deepEqual(Array.from(c.indices), Array.from(want[k].indices), `${name} cut ${k}`));
  }
});

test("each hand-made level reaches its cut's triangle count to two triangles, or stops at the simplifier's floor", () => {
  // simplify() removes two triangles a collapse, so it can miss a count by one either way. It never moves an
  // open-border or seam vertex, so on the ridge and the tube it stops above the coarse cuts' counts, which the
  // quadric DAG reaches by sliding its borders; the page marks those levels as not at equal count. A level above
  // its count must be that floor: the count the same call reaches when asked for one triangle.
  for (const name of names) {
    const { mesh, hand } = fixture(name), vertices = mesh.positions.length / 3;
    const floor = handLevels(mesh, [1])[0].indices.length / 3;
    for (const [k, h] of hand.entries()) {
      const reached = h.indices.length / 3;
      const near = Math.abs(reached - h.target) <= 2, stopped = reached > h.target && reached === floor;
      assert.ok(near || stopped, `${name} level ${k + 1}: ${reached} for ${h.target}, floor ${floor}`);
      for (const v of h.indices) assert.ok(v < vertices);
    }
    if (name === 'sphere' || name === 'torus') assert.ok(floor < hand[hand.length - 1].target - 2, `${name}: closed, so no floor above its counts`);
    console.log(`${name}: ${hand.map(h => `${h.target}->${h.indices.length / 3}`).join(' ')}, floor ${floor}`);
  }
});

test('a damaged levels archive is refused', () => {
  const { bytes } = fixture('sphere');
  const wrong = bytes.slice();
  new Uint32Array(wrong.buffer, 0, 1)[0] = LEVELS_MAGIC + 1;
  assert.throws(() => readLevels(wrong.buffer), /wrong magic/);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + new Uint32Array(bytes.buffer, 0, 3)[2])));
  const start = 12 + new Uint32Array(bytes.buffer, 0, 3)[2];
  const cluster = bytes.slice(), table = new Int32Array(cluster.buffer, start + header.sections.clusters.offset, header.sections.clusters.length);
  table[1] = 1e9;
  assert.throws(() => readLevels(cluster.buffer), /cluster 0 is out of range/);
  const index = bytes.slice();
  new Uint32Array(index.buffer, start + header.sections.dagIndices.offset, 1)[0] = 1e9;
  assert.throws(() => readLevels(index.buffer), /past the vertices/);
  assert.throws(() => readLevels(bytes.slice(0, bytes.length - 8).buffer), /out of range/);
});
