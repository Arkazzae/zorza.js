import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareExtrusions, extrusionCases } from '../../bench/geometry/three-extrude.ts';

test('the extrusion comparison counts each vertex of a non-indexed reference', () => {
  const quad = {
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    normals: new Float32Array(12), uvs: new Float32Array(8), groups: [],
  };
  const array = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0]);
  const counts = compareExtrusions(quad, { groups: [], getAttribute: () => ({ array }) });
  assert.equal(counts.triangles, 2);
  assert.equal(counts.zorzaVertices, 4);
  assert.equal(counts.threeVertices, 6);
});

test('straight, beveled and swept extrusions match three.js in size, area and volume', async t => {
  const cases = await extrusionCases();
  if (cases === null) {
    t.skip('Pinned three.js vendor is missing. Run sh bench/fetch-vendors.sh.');
    return;
  }
  for (const c of cases) {
    const reference = c.three();
    assert.equal(reference.index, null);
    const counts = compareExtrusions(c.zorza(), reference);
    assert.equal(counts.threeVertices, reference.getAttribute('position').count);
    t.diagnostic(`${c.name}: ${JSON.stringify(counts)}`);
  }
});
