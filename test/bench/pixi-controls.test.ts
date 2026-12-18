import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlOrder, controlVerdict } from '../../tools/bench/pixi-controls.ts';

function samples() {
  return Array.from({ length: 9 }, (_, i) => controlOrder(i + 1).map((role, j) => ({
    group: i + 1, role, receipt: (4 * i + j).toString(16).padStart(64, '0'), zorza: 100, pixi: role === 'A' ? 105 : 1,
  }))).flat();
}

test('rotated controls have separate receipts and one fixed deciding browser', () => {
  const rows = samples();
  for (const role of 'ABCD') {
    const counts = [0, 0, 0, 0];
    for (let i = 1; i <= 8; i++) counts[controlOrder(i).indexOf(role)]++;
    assert.deepEqual(counts, [2, 2, 2, 2]);
  }
  const main = rows.filter(r => r.role === 'A');
  main[0].pixi = 90;
  const result = controlVerdict(rows);
  assert.equal(result.margin, 0.05);
  assert.equal(result.decision.verdict, 'win');
  assert.equal(result.decision.higher, 8);
  main[1].pixi = 90;
  assert.equal(controlVerdict(rows).decision.verdict, 'tie');
  rows.filter(r => r.role === 'B')[3].zorza = 125;
  assert.equal(controlVerdict(rows).margin, 0.25);
});

test('both the initial five and the full nine replay ratios must validate', () => {
  for (const indices of [[0, 1, 2], [0, 1, 5, 6, 7]]) {
    const rows = samples(), replay = rows.filter(r => r.role === 'D');
    for (const i of indices) replay[i].zorza = 110;
    const result = controlVerdict(rows);
    assert.equal(result.calibrated, 0.05);
    assert.equal(result.margin, null);
    assert.equal(result.decision.verdict, 'incomplete');
  }
});

test('a control cannot reuse a shot, drop or reorder a role or accept a missing time', () => {
  const edits: ((rows: ReturnType<typeof samples>) => void)[] = [
    s => s.pop(), s => s[0].role = s[1].role, s => s[2].group++, s => s[3].receipt = s[0].receipt,
    s => s[5].pixi = NaN, s => s[6].zorza = 0, s => s[7].zorza = Infinity, s => s.reverse(),
  ];
  for (const edit of edits) {
    const rows = samples();
    edit(rows);
    assert.throws(() => controlVerdict(rows));
  }
});
