import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlOrder } from '../../tools/bench/pixi-controls.ts';
import { summarizeTiling, tilingPlan } from '../../tools/bench/pixi-tiling.ts';

test('tiling controls rotate roles and alternate backend and submission order across nine groups', () => {
  const plan = tilingPlan();
  assert.equal(plan.length, 72);
  for (let group = 1; group <= 9; group++) {
    const backends = group % 2 ? ['webgpu', 'webgl2'] : ['webgl2', 'webgpu'];
    const first = group % 2 ? 'zorza' : 'pixi';
    assert.deepEqual(plan.slice(8 * (group - 1), 8 * group), controlOrder(group).flatMap(role =>
      backends.map(backend => ({ group, role, backend, first }))));
  }
});

function shots() {
  return tilingPlan().map((entry, i) => ({
    ...entry, paints: 32, sha256: (i + 1).toString(16).padStart(64, '0'),
    chrome: { version: 'Chrome/158', flags: [] }, adapter: { vendor: 'amd', fallback: false }, renderer: 'AMD',
    api: {
      zorza: { draws: entry.backend === 'webgpu' ? 1 : 2, bufferBytes: entry.backend === 'webgpu' ? 32 : 0, textureBytes: 0 },
      pixi: { draws: 1, bufferBytes: entry.backend === 'webgpu' ? 352 : 0, textureBytes: 0 },
    },
    medianSubmissionUs: { zorza: 10, pixi: entry.role !== 'A' ? 100 : entry.backend === 'webgpu' ? 20 : 10 },
  }));
}

test('tiling uses A for the comparison and validates independent controls for each backend', () => {
  const [gpu, gl] = summarizeTiling(shots());
  assert.equal(gpu.backend, 'webgpu');
  assert.equal(gl.backend, 'webgl2');
  for (const row of [gpu, gl]) {
    assert.equal(row.use, 'decision');
    assert.deepEqual(row.verdict.calibration, Array(5).fill(1));
    assert.deepEqual(row.verdict.replay, Array(9).fill(1));
  }
  assert.deepEqual(gpu.verdict.comparison, Array(9).fill(2));
  assert.equal(gpu.verdict.decision.verdict, 'win');
  assert.equal(gl.verdict.decision.verdict, 'tie');
});

test('eight submissions only check sensitivity and missing WebGPU writes invalidate even consistent reports', () => {
  const rows = shots();
  for (const row of rows) row.paints = 8;
  for (const result of summarizeTiling(rows)) assert.equal(result.use, 'sensitivity');
  for (const engine of ['zorza', 'pixi'] as const) {
    const missing = shots();
    for (const row of missing) row.api[engine].bufferBytes = 0;
    assert.throws(() => summarizeTiling(missing), /WebGPU buffer/);
  }
});

test('tiling rejects mixed work, reused reports, wrong order and incomplete groups', () => {
  assert.throws(() => summarizeTiling(shots().slice(1)));
  const edits: ((rows: ReturnType<typeof shots>) => void)[] = [
    r => r[1].sha256 = r[0].sha256,
    r => r[0].sha256 = '',
    r => r[0].role = 'D',
    r => r[2].first = 'pixi',
    r => r[0].backend = 'webgl2',
    r => r[0].group++,
    r => r[1].paints = 8,
    r => r[4].chrome.version = 'other',
    r => r[8].adapter.fallback = true,
    r => r[7].renderer = 'other',
    r => r[3].api.zorza.draws++,
    r => r[5].api.pixi.bufferBytes++,
    r => r[1].medianSubmissionUs.zorza = NaN,
    r => r[4].medianSubmissionUs.pixi = 0,
  ];
  for (const edit of edits) {
    const rows = shots();
    edit(rows);
    assert.throws(() => summarizeTiling(rows), String(edit));
  }
});

test('failed independent D/C replay leaves the affected CPU comparison incomplete', () => {
  const rows = shots();
  for (const row of rows) {
    if (row.backend === 'webgpu' && row.role === 'D') row.medianSubmissionUs.zorza *= 2;
  }
  const [gpu, gl] = summarizeTiling(rows);
  assert.equal(gpu.verdict.margin, null);
  assert.equal(gpu.verdict.decision.verdict, 'incomplete');
  assert.equal(gl.verdict.decision.verdict, 'tie');
});
