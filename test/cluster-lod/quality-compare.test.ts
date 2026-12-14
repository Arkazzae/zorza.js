import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchCounts } from '../../bench/cluster-lod/quality/counts.ts';
import { qualityFixtures } from '../../bench/cluster-lod/quality/fixtures.ts';
import { surfaceDistance } from '../../bench/cluster-lod/quality/measure.ts';
import { oldSimplifier } from '../../bench/cluster-lod/quality/old.ts';

test('Simplifier quality: an entry that stops above the target sets the count every entry is compared at', () => {
  const asked: number[][] = [[], [], []];
  // Entry 0 cannot go below 700, entry 1 lands on the target, entry 2 one triangle under it.
  const reach = [(t: number) => Math.max(700, t), (t: number) => t, (t: number) => t - 1];
  const matched = matchCounts(3, 500, (e, target) => {
    asked[e].push(target);
    return { triangles: reach[e](target), result: e };
  });
  assert.equal(matched.target, 700);
  assert.deepEqual(asked, [[500], [500, 700], [500, 700]]);
  assert.deepEqual(matched.runs.map(r => [r.target, r.triangles]), [[500, 700], [700, 700], [700, 699]]);
  assert.equal(matched.spread, 1);

  // Nobody stops above the target: one call each, the spread is what the steps overshoot by.
  const plain = matchCounts(2, 500, (e, target) => ({ triangles: target - e, result: null }));
  assert.equal(plain.rounds, 0);
  assert.equal(plain.spread, 1);

  // An entry that stops higher again when asked for more is followed until the counts settle.
  // Entry 0 stops at 300; entry 1 reaches 100 but, asked for 300, stops at 400; entry 0 is then asked for 400.
  const stepped = matchCounts(2, 100, (e, target) => ({ triangles: e === 0 ? Math.max(target, 300) : target === 300 ? 400 : target, result: null }));
  assert.equal(stepped.target, 400);
  assert.equal(stepped.rounds, 2);
  assert.deepEqual(stepped.runs.map(r => [r.target, r.triangles]), [[400, 400], [300, 400]]);
});

test('Simplifier quality: the old simplifier through the adapter reaches the target on the closed sphere', () => {
  const { mesh } = qualityFixtures().find(f => f.name === 'sphere')!;
  const before = mesh.indices.slice();
  const out = oldSimplifier(mesh.positions, mesh.normals, mesh.uvs, mesh.indices, new Set(), 5120);
  assert.deepEqual(mesh.indices, before, 'the input is untouched');
  assert.equal(out.indices.length / 3, 5120);
  assert.equal(out.positions, undefined, 'source vertices are kept');
  const q = surfaceDistance(mesh, { ...mesh, indices: out.indices }, { uvs: false });
  assert.ok(q.max > 0 && q.max < 0.05 * q.radius, `max ${q.max}`);
  // A locked vertex keeps its triangles' corner: it is still referenced after simplification.
  const locked = new Set(Array.from(mesh.indices.subarray(0, 300)));
  const kept = new Set(oldSimplifier(mesh.positions, mesh.normals, mesh.uvs, mesh.indices, locked, 1024).indices);
  assert.ok([...locked].every(v => kept.has(v)), 'every locked vertex survives');
});
