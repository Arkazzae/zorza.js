import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlOrder } from '../../tools/bench/pixi-controls.ts';
import { readTilingWindow, summarizeTiling, summarizeTilingGpu, tilingGpuPlan, tilingPlan } from '../../tools/bench/pixi-tiling.ts';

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

function presentation(backend: string, direct: boolean) {
  const fallback = backend === 'webgl2' && !direct;
  return { drawingBufferFormat: backend === 'webgpu' ? null : direct ? 0x8c43 : 0x8058,
    passCount: fallback ? 2 : 1, targetBytes: fallback ? 1920 * 1080 * 4 : 0 };
}

function shots() {
  return tilingPlan().map((entry, i) => ({
    ...entry, presentation: presentation(entry.backend, false), paints: 32, sha256: (i + 1).toString(16).padStart(64, '0'),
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

test('tiling GPU samples require the measured engine, verified phases and a complete timer window', () => {
  const ms: number[] = Array.from({ length: 48 }, (_, i) => i % 2 ? 0.125 : 0.25);
  const stats = { backend: 'webgpu', first: 'pixi', gpu: {
    name: 'pixi', metric: 'passBusyMs', warmup: 16, samples: 48, paints: 1, ms,
    phases: [[0, 0], [1, -1], [-33, 65], [31, 31]], counts: Array(48).fill(1),
    spans: ms.slice(), sums: ms.slice(), first: { frame: 0, passes: [{ kind: 'render' }] },
  } };
  const read = (s: typeof stats) => readTilingWindow(s, 'pixi', 'webgpu');
  assert.equal(read(stats).ms, 0.1875);
  const edits: ((s: typeof stats) => void)[] = [
    s => s.first = 'zorza',
    s => s.gpu.name = 'zorza',
    s => s.gpu.paints = 8,
    s => s.gpu.phases.reverse(),
    s => s.gpu.ms.pop(),
    s => s.gpu.spans[0] = 0,
    s => s.gpu.counts[12]++,
    s => s.gpu.first.passes[0].kind = 'compute',
    s => Object.assign(s, { cpu: {} }),
  ];
  for (const edit of edits) {
    const changed = structuredClone(stats);
    edit(changed);
    assert.throws(() => read(changed), String(edit));
  }
});

test('tiling GPU pairs stay diagnostic until independent controls validate each backend', () => {
  for (const backend of ['webgpu', 'webgl2']) {
    const fixture = shots().find(s => s.backend === backend)!;
    const series = (controls: boolean) => tilingGpuPlan(backend, controls).map((entry, i) => ({
      ...entry, presentation: { ...fixture.presentation }, chrome: fixture.chrome, adapter: fixture.adapter, renderer: fixture.renderer, api: structuredClone(fixture.api),
      sha256: (i + 1).toString(16).padStart(64, '0'), metric: backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs',
      ms: entry.engine === 'pixi' ? 0.25 : 0.125,
    }));
    const pair = series(false);
    assert.equal(pair.length, 2);
    assert(!('verdict' in summarizeTilingGpu(pair, backend, false)));
    const full = series(true);
    assert.equal(full.length, 45);
    for (let n = 1; n <= 9; n++) {
      const group = full.filter(s => s.launch === n);
      const roles = group.map(s => s.role);
      assert.deepEqual(roles.filter(r => r !== 'P'), controlOrder(n));
      assert.equal(roles.indexOf('P') - roles.indexOf('A'), n % 2 ? 1 : -1);
      assert.equal(group.filter(s => s.engine === 'pixi').length, 1);
    }
    const judge = (rows: typeof full) => summarizeTilingGpu(rows, backend, true);
    if (backend === 'webgl2') {
      const direct = structuredClone(full);
      for (const row of direct) {
        row.presentation = presentation(backend, true);
        row.api.zorza.draws = 1;
      }
      assert.equal(judge(direct).presentation.drawingBufferFormat, 0x8c43);
      direct[1] = full[1]; // A valid fallback shot cannot be paired with the direct path.
      assert.throws(() => judge(direct), /presentation changed/);
    }
    const result = judge(full);
    assert('verdict' in result && result.verdict?.decision.verdict === 'win');
    assert.throws(() => judge(pair));
    const edits: ((s: typeof full) => void)[] = [
      s => s[1].sha256 = s[0].sha256,
      s => s[1].engine = 'zorza',
      s => s[1].metric = 'submissionMs',
      s => s[1].ms = NaN,
      s => s[1].api.zorza.bufferBytes++,
      s => s[1].presentation.passCount++,
      s => s[1].presentation.targetBytes++,
      s => s[1].presentation.drawingBufferFormat = 0x8c43,
      s => s.reverse(),
    ];
    for (const edit of edits) {
      const changed = structuredClone(full);
      edit(changed);
      assert.throws(() => judge(changed), String(edit));
    }
    for (const row of full) if (row.role === 'D') row.ms *= 2;
    const failed = judge(full);
    assert('verdict' in failed && failed.verdict?.decision.verdict === 'incomplete');
  }
});

test('tiling CPU controls require format, pass count, live target bytes and draw counts to agree', () => {
  const rows = shots();
  const gl = rows.filter(row => row.backend === 'webgl2');
  for (const row of gl) row.presentation.drawingBufferFormat = null;
  assert.equal(summarizeTiling(rows)[1].presentation.passCount, 2);
  gl[0].presentation.drawingBufferFormat = 0x8058;
  assert.throws(() => summarizeTiling(rows), /presentation changed/);
  for (const row of gl) {
    row.presentation = presentation('webgl2', true);
    row.api.zorza.draws = 1;
  }
  assert.equal(summarizeTiling(rows)[1].presentation.drawingBufferFormat, 0x8c43);
  const edits: ((row: typeof gl[number]) => void)[] = [
    row => row.presentation.drawingBufferFormat = null,
    row => row.presentation.drawingBufferFormat = 0x8058,
    row => row.presentation.passCount = 2,
    row => row.presentation.targetBytes = 1920 * 1080 * 4,
    row => row.api.zorza.draws = 2,
    row => row.api.pixi.draws = 2,
  ];
  for (const edit of edits) {
    const changed = structuredClone(rows);
    for (const row of changed) if (row.backend === 'webgl2') edit(row);
    assert.throws(() => summarizeTiling(changed), String(edit));
  }
  gl[0].presentation = presentation('webgl2', false);
  gl[0].api.zorza.draws = 2;
  assert.throws(() => summarizeTiling(rows), /presentation changed/);
});
