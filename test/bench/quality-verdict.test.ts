// The quality suite's tolerance and verdicts (bench/quality/verdict.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_SAMPLE, VERDICTS, deriveTolerance, distanceOf, judge, summarise, within, type Distance, type Tolerance } from '../../bench/quality/verdict.ts';
import { comparePictures } from '../../bench/quality/metrics.ts';

const SAMPLE = [
  { model: 'a', mean: 1.0, local: 12 },
  { model: 'b', mean: 6.2, local: 9 },
  { model: 'c', mean: 0.4, local: 18.5 },
  { model: 'd', mean: 2.0, local: 3 },
  { model: 'e', mean: 3.1, local: 7 },
];
const TOL = deriveTolerance(SAMPLE) as Tolerance;
const near: Distance = { mean: 2, local: 10 }, far: Distance = { mean: 2, local: 60 };
const REFS = ['three-webgpu', 'babylon-webgpu'];
const against = (three: Distance | null, babylon: Distance | null): Record<string, Distance | null> => ({ [REFS[0]]: three, [REFS[1]]: babylon });

test('the tolerance is the largest reference difference of the sample, measure by measure, with nothing added', () => {
  assert.equal(TOL.mean, 6.2);
  assert.equal(TOL.local, 18.5);
  assert.equal(TOL.source, 'this run');
  assert.deepEqual(TOL.sample, SAMPLE);
  // The two limits come from different models: neither model alone would pass under the other's values.
  assert.ok(within({ mean: 6.2, local: 18.5 }, TOL), 'a difference equal to both limits is within them');
  assert.ok(!within({ mean: 6.21, local: 1 }, TOL));
  assert.ok(!within({ mean: 0, local: 18.51 }, TOL));
  assert.equal(deriveTolerance(SAMPLE, 'earlier')?.source, 'earlier');
});

test('too few calibration models give no tolerance', () => {
  assert.equal(MIN_SAMPLE, 5);
  assert.equal(deriveTolerance(SAMPLE.slice(0, MIN_SAMPLE - 1)), null);
  assert.equal(deriveTolerance([]), null);
});

test('distanceOf reads the covered mean and the worst tile of a comparison', () => {
  const a = { width: 32, height: 32, rgb: new Uint8Array(32 * 32 * 3).fill(100) };
  const b = { width: 32, height: 32, rgb: new Uint8Array(32 * 32 * 3).fill(104) };
  assert.deepEqual(distanceOf(comparePictures(a, b)), { mean: 4, local: 4 });
});

test('agrees: the references agree with each other and Zorza is within the tolerance of both', () => {
  const j = judge({ packed: true, zorza: true, against: against(near, near), references: near }, TOL);
  assert.deepEqual(j, { overall: 'agrees', perReference: { 'three-webgpu': 'agrees', 'babylon-webgpu': 'agrees' }, note: '' });
});

test('differs: the references agree with each other and Zorza is outside the tolerance of at least one', () => {
  assert.deepEqual(judge({ packed: true, zorza: true, against: against(far, far), references: near }, TOL).overall, 'differs');
  const one = judge({ packed: true, zorza: true, against: against(near, far), references: near }, TOL);
  assert.equal(one.overall, 'differs');
  assert.deepEqual(one.perReference, { 'three-webgpu': 'agrees', 'babylon-webgpu': 'differs' });
});

test('reference disagreement: the model cannot judge, however near Zorza is to one of them', () => {
  const j = judge({ packed: true, zorza: true, against: against({ mean: 0, local: 0 }, far), references: far }, TOL);
  assert.equal(j.overall, 'reference disagreement');
  assert.deepEqual(j.perReference, { 'three-webgpu': 'reference disagreement', 'babylon-webgpu': 'reference disagreement' });
  // The note carries the numbers: how far apart the references are, and how far Zorza is from each.
  assert.equal(j.note, 'the references differ from each other by mean 2.00, local 60.00, more than the tolerance; Zorza differs from them by mean 0.00 and 2.00, local 0.00 and 60.00');
});

test('an agrees reached past warnings is marked: the picture not showing an omission is not the feature working', () => {
  const plain = judge({ packed: true, zorza: true, against: against(near, near), references: near, leftOut: 0 }, TOL);
  assert.equal(plain.qualified, undefined);
  const j = judge({ packed: true, zorza: true, against: against(near, near), references: near, leftOut: 3 }, TOL);
  assert.equal(j.overall, 'agrees');
  assert.equal(j.qualified, true);
  assert.match(j.note, /the packer or the reader gave 3 warning\(s\) about this file/);
  // Warnings change nothing about a model that differs: its verdict already says so.
  const differs = judge({ packed: true, zorza: true, against: against(far, near), references: near, leftOut: 3 }, TOL);
  assert.deepEqual([differs.overall, differs.qualified, differs.note], ['differs', undefined, '']);
});

test('not packed and no picture are never judged from numbers', () => {
  // Stale or impossible distances must not leak into the verdict.
  const rejected = judge({ packed: false, zorza: false, against: against(near, near), references: near }, TOL);
  assert.equal(rejected.overall, 'not packed');
  assert.deepEqual(Object.values(rejected.perReference), ['not packed', 'not packed']);
  const blank = judge({ packed: true, zorza: false, against: against(null, null), references: near }, TOL);
  assert.equal(blank.overall, 'no picture');
  assert.match(blank.note, /Zorza gave no picture/);
});

test('a reference without a picture leaves the model unjudged; the pair that exists is still reported', () => {
  const j = judge({ packed: true, zorza: true, against: against(near, null), references: null }, TOL);
  assert.equal(j.overall, 'no picture');
  assert.deepEqual(j.perReference, { 'three-webgpu': 'agrees', 'babylon-webgpu': 'no picture' });
  assert.match(j.note, /babylon-webgpu gave no picture/);
  const both = judge({ packed: true, zorza: true, against: against(null, null), references: null }, TOL);
  assert.match(both.note, /three-webgpu and babylon-webgpu gave no picture/);
});

test('without a tolerance nothing is judged', () => {
  const j = judge({ packed: true, zorza: true, against: against(near, near), references: near }, null);
  assert.equal(j.overall, 'not judged');
  // The packer's answer does not need a tolerance.
  assert.equal(judge({ packed: false, zorza: false, against: against(null, null), references: null }, null).overall, 'not packed');
});

test('summarise groups by feature in list order and counts every verdict', () => {
  const rows = summarise([
    { name: 'A', feature: 'skinning', overall: 'agrees' },
    { name: 'B', feature: 'unlit', overall: 'differs' },
    { name: 'C', feature: 'skinning', overall: 'differs' },
    { name: 'D', feature: 'skinning', overall: 'agrees', qualified: true },
    { name: 'E', feature: 'volume', overall: 'reference disagreement' },
  ]);
  assert.deepEqual(rows.map((r) => [r.feature, r.models]), [['skinning', 3], ['unlit', 1], ['volume', 1]]);
  assert.equal(rows[0].counts.agrees, 2);
  assert.equal(rows[0].counts.differs, 1);
  assert.deepEqual(rows[0].names.agrees, ['A', 'D*']);
  assert.deepEqual(rows[2].names['reference disagreement'], ['E']);
  for (const r of rows) assert.equal(VERDICTS.reduce((n, v) => n + r.counts[v], 0), r.models);
});
