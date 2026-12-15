import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectMesh } from '../../bench/cluster-lod/geometry.ts';
import { qualityFixtures } from '../../bench/cluster-lod/quality/fixtures.ts';

test('Simplifier quality: fixtures are valid simplifier input with the stated borders and seams', () => {
  const fixtures = qualityFixtures();
  assert.deepEqual(fixtures.map(f => [f.name, f.mesh.indices.length / 3, f.hasUvs]),
    [['ridge', 18432, true], ['sphere', 20480, false], ['torus', 20000, false], ['tube', 18432, true]]);
  for (const { name, mesh } of fixtures) {
    const { triangles, seams, fallbackReason } = inspectMesh(mesh);
    assert.equal(fallbackReason, null, name);
    const edges = new Map<string, number>();
    for (const t of triangles) for (let k = 0; k < 3; k++) {
      const a = t[k], b = t[(k + 1) % 3], key = a < b ? `${a}:${b}` : `${b}:${a}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
    const open = [...edges.values()].filter(n => n === 1).length;
    const closed = name === 'sphere' || name === 'torus';
    // Seam edges count as open in index topology; the closed fixtures are welded and have neither.
    assert.equal(open === 0, closed, `${name}: ${open} open index edges`);
    assert.equal(seams.size === 0, closed, `${name}: ${seams.size} seam vertices`);
  }
});
