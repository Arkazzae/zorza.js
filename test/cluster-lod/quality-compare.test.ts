import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchCounts } from '../../bench/cluster-lod/quality/counts.ts';
import { qualityFixtures } from '../../bench/cluster-lod/quality/fixtures.ts';
import { gateFailures, judgeCell, type CellVerdict, type GateFigures } from '../../bench/cluster-lod/quality/gate.ts';
import { surfaceDistance, type SurfaceMesh } from '../../bench/cluster-lod/quality/measure.ts';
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

// ---------------------------------------------------------------------------------------------------------
// The gate: RMS at most 1.15 times the baseline's; mean normal deviation at most 1.15 times or within 0.05°;
// mean UV deviation at most 1.15 times or within 1e-5; maximum at most 1.5 times.

/**
 * The unit square as 16 × 16 quads at height `z`, its normals tilted by `tilt` degrees about x, its UVs
 * (x + shift, y). `spike` lifts the centre vertex to that height. At z = 0 and no tilt or shift it is the source.
 */
function plane({ z = 0, tilt = 0, shift = 0, spike }: { z?: number; tilt?: number; shift?: number; spike?: number } = {}): SurfaceMesh {
  const n = 16, positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  const t = tilt * Math.PI / 180;
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      positions.push(i / n, j / n, spike !== undefined && i === n / 2 && j === n / 2 ? spike : z);
      normals.push(0, Math.sin(t), Math.cos(t));
      uvs.push(i / n + shift, j / n);
    }
  }
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      indices.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1);
    }
  }
  return { positions, normals, uvs, indices };
}

const SOURCE = plane();
const measured = (mesh: SurfaceMesh) => surfaceDistance(SOURCE, mesh, { spacingFraction: 1 / 32 });
/** Judges a candidate mesh against a baseline mesh, each measured against the source plane. */
const pair = (candidate: SurfaceMesh, baseline: SurfaceMesh) => judgeCell(measured(candidate), measured(baseline));
const failed = (v: CellVerdict) => v.clauses.filter(c => c.result === 'fail').map(c => c.name);
const result = (v: CellVerdict, name: string) => v.clauses.find(c => c.name === name)?.result;

test('Simplifier quality gate: a pair worse only in RMS distance fails the RMS clause alone', () => {
  // Offset 1.25 times as far: RMS and maximum are both 1.25 times the baseline's, which the maximum's 1.5 allows.
  const v = pair(plane({ z: 0.0125 }), plane({ z: 0.01 }));
  assert.equal(v.pass, false, 'the cell fails');
  assert.deepEqual(failed(v), ['rms']);
  assert.equal(result(v, 'max'), 'pass');
  assert.equal(pair(plane({ z: 0.011 }), plane({ z: 0.01 })).pass, true, '1.1 times passes');
});

test('Simplifier quality gate: a pair worse only in normals fails the normal clause alone', () => {
  // Same positions and UVs; the normals turn 1.25° against the baseline's 1°.
  const v = pair(plane({ z: 0.01, tilt: 1.25 }), plane({ z: 0.01, tilt: 1 }));
  assert.equal(v.pass, false, 'the cell fails');
  assert.deepEqual(failed(v), ['normal']);
  const near = pair(plane({ z: 0.01, tilt: 1.1 }), plane({ z: 0.01, tilt: 1 }));
  assert.equal(near.pass, true, '1.1 times passes');
  assert.equal(result(near, 'normal'), 'pass', 'by the factor: 0.1° is more than the allowance');
});

test('Simplifier quality gate: a normal deviation within 0.05° of the baseline\'s passes at any ratio', () => {
  // 0.14° against 0.1° is 1.4 times but 0.04° more; 0.16° is 0.06° more.
  const within = pair(plane({ z: 0.01, tilt: 0.14 }), plane({ z: 0.01, tilt: 0.1 }));
  assert.equal(within.pass, true, 'within 0.05° passes');
  assert.equal(result(within, 'normal'), 'allowance');
  const beyond = pair(plane({ z: 0.01, tilt: 0.16 }), plane({ z: 0.01, tilt: 0.1 }));
  assert.equal(beyond.pass, false, '0.06° more fails');
  assert.deepEqual(failed(beyond), ['normal']);
});

test('Simplifier quality gate: a pair worse only in UVs fails the UV clause alone', () => {
  // Same positions and normals; the UVs shift by 0.0125 against the baseline's 0.01.
  const v = pair(plane({ z: 0.01, shift: 0.0125 }), plane({ z: 0.01, shift: 0.01 }));
  assert.equal(v.pass, false, 'the cell fails');
  assert.deepEqual(failed(v), ['uv']);
  const near = pair(plane({ z: 0.01, shift: 0.011 }), plane({ z: 0.01, shift: 0.01 }));
  assert.equal(near.pass, true, '1.1 times passes');
  assert.equal(result(near, 'uv'), 'pass', 'by the factor: 0.001 is more than the allowance');
});

test('Simplifier quality gate: a UV deviation within 1e-5 of the baseline\'s passes at any ratio', () => {
  // 2.8e-5 against 2e-5 is 1.4 times but 8e-6 more; 3.2e-5 is 1.2e-5 more.
  const within = pair(plane({ z: 0.01, shift: 2.8e-5 }), plane({ z: 0.01, shift: 2e-5 }));
  assert.equal(within.pass, true, 'within 1e-5 passes');
  assert.equal(result(within, 'uv'), 'allowance');
  const beyond = pair(plane({ z: 0.01, shift: 3.2e-5 }), plane({ z: 0.01, shift: 2e-5 }));
  assert.equal(beyond.pass, false, '1.2e-5 more fails');
  assert.deepEqual(failed(beyond), ['uv']);
});

test('Simplifier quality gate: the maximum may reach 1.5 times the baseline\'s and fails above it', () => {
  // Both lie 0.01 above the source; the candidate lifts its centre vertex to 0.013 or 0.016. Six of 512
  // triangles move, so the RMS stays within 1% of the baseline's while the maximum is 1.3 or 1.6 times.
  const baseline = plane({ z: 0.01 });
  const between = pair(plane({ z: 0.01, spike: 0.013 }), baseline);
  const max = between.clauses.find(c => c.name === 'max')!;
  assert.ok(Math.abs(max.value! / max.baseline! - 1.3) < 1e-9, `maximum ratio ${max.value! / max.baseline!}`);
  const rms = between.clauses.find(c => c.name === 'rms')!;
  assert.ok(rms.value! / rms.baseline! < 1.01, `RMS ratio ${rms.value! / rms.baseline!}`);
  assert.equal(between.pass, true, '1.3 times the maximum passes');
  const above = pair(plane({ z: 0.01, spike: 0.016 }), baseline);
  assert.equal(above.pass, false, '1.6 times the maximum fails');
  assert.deepEqual(failed(above), ['max']);
});

test('Simplifier quality gate: clause boundaries, a zero baseline, missing UVs and NaN', () => {
  const at = (rms: number, max: number, normal: number, uv: number | null): GateFigures => ({
    rms, max, normal: { mean: normal, max: normal }, uv: uv === null ? null : { mean: uv, max: uv },
  });
  const base = at(1, 2, 1, 1e-3);
  assert.equal(judgeCell(at(1.15, 3, 1.15, 1.15e-3), base).pass, true, 'every figure exactly at its factor passes');
  assert.deepEqual(failed(judgeCell(at(1.1500001, 2, 1, 1e-3), base)), ['rms']);
  assert.deepEqual(failed(judgeCell(at(1, 3.000001, 1, 1e-3), base)), ['max']);
  assert.deepEqual(failed(judgeCell(at(1, 2, 1.1500001, 1e-3), base)), ['normal']);
  assert.deepEqual(failed(judgeCell(at(1, 2, 1, 1.1500001e-3), base)), ['uv']);
  // The attribute clauses read the mean deviations: a worse maximum deviation alone fails nothing.
  assert.equal(judgeCell({ ...base, normal: { mean: 1, max: 90 }, uv: { mean: 1e-3, max: 0.5 } }, base).pass, true);
  // Against a zero baseline only the absolute allowances leave room.
  const zero = at(0, 0, 0, 0);
  assert.equal(judgeCell(zero, zero).pass, true);
  const results = (v: CellVerdict) => Object.fromEntries(v.clauses.map(c => [c.name, c.result]));
  assert.deepEqual(results(judgeCell(at(0, 0, 0.05, 1e-5), zero)), { rms: 'pass', normal: 'allowance', uv: 'allowance', max: 'pass' });
  assert.deepEqual(failed(judgeCell(at(0, 0, 0.0500001, 1.00001e-5), zero)), ['normal', 'uv']);
  assert.deepEqual(failed(judgeCell(at(1e-12, 1e-12, 0, 0), zero)), ['rms', 'max']);
  // Fixtures without UVs have no UV figure on either side.
  const plain = judgeCell(at(1, 2, 1, null), at(1, 2, 1, null));
  assert.equal(plain.pass, true);
  assert.equal(result(plain, 'uv'), 'n/a');
  assert.throws(() => judgeCell(at(1, 2, 1, null), base), /one side of the uv clause/);
  assert.deepEqual(failed(judgeCell(at(Number.NaN, 2, 1, 1e-3), base)), ['rms']);
});

test('Simplifier quality gate: only a failing cell of a tested entry fails the run', () => {
  const pass = judgeCell({ rms: 1, max: 1, normal: null, uv: null }, { rms: 1, max: 1, normal: null, uv: null });
  const fail = judgeCell({ rms: 2, max: 1, normal: null, uv: null }, { rms: 1, max: 1, normal: null, uv: null });
  const cells = [
    { name: 'quadric', role: 'tested' as const, verdict: fail },
    { name: 'quadric', role: 'tested' as const, verdict: pass },
    { name: 'old', verdict: fail },
    { name: 'meshopt-pos', role: 'reference' as const, verdict: fail },
  ];
  assert.deepEqual(gateFailures(cells).map(c => [c.name, c.verdict.pass]), [['quadric', false]]);
  assert.deepEqual(gateFailures(cells.slice(1)), []);
});
