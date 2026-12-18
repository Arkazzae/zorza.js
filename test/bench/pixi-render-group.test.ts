import { mismatchDetails, pixelCounts } from '../../bench/render2d/render-group/pixels.ts';
import { expectedCoverage, groupPose } from '../../tools/bench/group-poses.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlOrder } from '../../tools/bench/pixi-controls.ts';
import { readShot, checkImages, groupPlan, readGroupWindow, groupGpuPlan, summarizeGroups, summarizeGroupsGpu } from '../../tools/bench/pixi-render-group.ts';

test('render group reports reject stale frames and any second upload', () => {
  const keys = ['CPU 0','CPU 1','CPU 2','CPU 3','Pixi 0','Pixi 1','Pixi 2','Pixi 3','replay'];
  const scaled = [4,5,6,7,8,9,10,11,12].flatMap(i => ['CPU ', 'Pixi '].map(prefix => ({
    name: prefix + i, pass: true, measured: { pixels: 0, maxDiff: 0, alphaErrors: 0, other: i < 9 ? expectedCoverage(i, 'transform') : 169360, covered: i < 9 ? expectedCoverage(i, 'transform') : 169360 },
  })));
  const upload = { uploads: 560000, frames: 270 };
  const diff = { pixels: 0, maxDiff: 0, alphaErrors: 0, other: 160000, covered: 160000 };
  const stats = {
    surface: 'auto', presentation: { drawingBufferFormat: null, passCount: 1, targetBytes: 0 }, renderers: ['AMD', 'AMD'], errors: [], move: 'transform', count: 10000, backend: 'webgpu', pixi: '8.23.0',
    checksDone: true, passed: 29, failed: 0,
    api: { zorza: { draws: 1, bufferBytes: 32, textureBytes: 0 }, pixi: { draws: 1, bufferBytes: 384, textureBytes: 0 } },
    checks: [...scaled, ...keys.map(name => ({ name, pass: true, measured: diff })), { name: 'upload', pass: true, measured: upload },
      { name: 'validation', pass: true, measured: { gpuErrors: 0, lateCompiles: 0 } }],
  };
  const check = () => checkImages({ stats, ok: true, gpuErrors: { count: 0 }, exceptions: [], size: { width: 1024, height: 1024 },
    devicePixelRatio: 1, adapter: { vendor: 'amd', fallback: false } }, 'webgpu', 'transform', 270);
  check();
  upload.uploads += 56;
  assert.throws(check);
  upload.uploads -= 56;
  const saved = scaled[0].measured.covered;
  scaled[0].measured.covered = 160000;
  assert.throws(check);
  scaled[0].measured.covered = saved;
  scaled.at(-1)!.measured.pixels = 1;
  assert.throws(check);
  scaled.at(-1)!.measured.pixels = 0;
  diff.pixels++;
  assert.throws(check);
  assert.equal(groupPlan().length, 72);
});

function presentation(backend: string, direct: boolean) {
  const fallback = backend === 'webgl2' && !direct;
  return { drawingBufferFormat: backend === 'webgpu' ? null : direct ? 0x8c43 : 0x8058,
    passCount: fallback ? 2 : 1, targetBytes: fallback ? 1024 * 1024 * 4 : 0 };
}

function shots() {
  return groupPlan().map((entry, i) => ({
    ...entry, clock: { isolated: true, increments: 50, minimumStepMs: 0.005 }, move: 'transform', presentation: presentation(entry.backend, false), paints: 32, sha256: (i + 1).toString(16).padStart(64, '0'),
    chrome: { version: 'Chrome/158', flags: [] }, adapter: { vendor: 'amd', fallback: false }, renderer: 'AMD',
    api: {
      zorza: { draws: entry.backend === 'webgpu' ? 1 : 2, bufferBytes: entry.backend === 'webgpu' ? 32 : 0, textureBytes: 0 },
      pixi: { draws: 1, bufferBytes: entry.backend === 'webgpu' ? 384 : 0, textureBytes: 0 },
    },
    medianSubmissionUs: { zorza: 10, pixi: entry.role !== 'A' ? 100 : entry.backend === 'webgpu' ? 20 : 10 },
  }));
}

test('render group uses A for the comparison and validates independent controls for each backend', () => {
  const [gpu, gl] = summarizeGroups(shots());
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
  for (const result of summarizeGroups(rows)) assert.equal(result.use, 'sensitivity');
  for (const engine of ['zorza', 'pixi'] as const) {
    const missing = shots();
    for (const row of missing) row.api[engine].bufferBytes = 0;
    assert.throws(() => summarizeGroups(missing), /WebGPU buffer/);
  }
});

test('render group rejects mixed work, reused reports, wrong order and incomplete groups', () => {
  assert.throws(() => summarizeGroups(shots().slice(1)));
  const edits: ((rows: ReturnType<typeof shots>) => void)[] = [
    r => r[1].sha256 = r[0].sha256,
    r => r[0].sha256 = '',
    r => r[0].role = 'D',
    r => r[2].first = 'pixi',
    r => r[0].backend = 'webgl2',
    r => r[0].group++,
    r => r[1].paints = 8,
    r => r[2].move = 'translate',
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
    assert.throws(() => summarizeGroups(rows), String(edit));
  }
});

test('failed independent D/C replay leaves the affected CPU comparison incomplete', () => {
  const rows = shots();
  for (const row of rows) {
    if (row.backend === 'webgpu' && row.role === 'D') row.medianSubmissionUs.zorza *= 2;
  }
  const [gpu, gl] = summarizeGroups(rows);
  assert.equal(gpu.verdict.margin, null);
  assert.equal(gpu.verdict.decision.verdict, 'incomplete');
  assert.equal(gl.verdict.decision.verdict, 'tie');
});

test('render group GPU samples require the measured engine, verified phases and a complete timer window', () => {
  const ms: number[] = Array.from({ length: 48 }, (_, i) => i % 2 ? 0.125 : 0.25);
  const stats = { backend: 'webgpu', first: 'pixi', gpu: {
    name: 'pixi', metric: 'passBusyMs', warmup: 16, samples: 48, paints: 1, ms,
    stride: 4, counts: Array(48).fill(1),
    spans: ms.slice(), sums: ms.slice(), first: { frame: 0, passes: [{ kind: 'render' }] },
  } };
  const read = (s: typeof stats) => readGroupWindow(s, 'pixi', 'webgpu');
  assert.equal(read(stats).ms, 0.1875);
  const edits: ((s: typeof stats) => void)[] = [
    s => s.first = 'zorza',
    s => s.gpu.name = 'zorza',
    s => s.gpu.paints = 8,
    s => s.gpu.stride++,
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

test('render group GPU pairs stay diagnostic until independent controls validate each backend', () => {
  for (const backend of ['webgpu', 'webgl2']) {
    const fixture = shots().find(s => s.backend === backend)!;
    const series = (controls: boolean) => groupGpuPlan(backend, controls).map((entry, i) => ({
      ...entry, move: 'transform', presentation: { ...fixture.presentation }, chrome: fixture.chrome, adapter: fixture.adapter, renderer: fixture.renderer, api: structuredClone(fixture.api),
      sha256: (i + 1).toString(16).padStart(64, '0'), metric: backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs',
      ms: entry.engine === 'pixi' ? 0.25 : 0.125,
    }));
    const pair = series(false);
    assert.equal(pair.length, 2);
    assert(!('verdict' in summarizeGroupsGpu(pair, backend, false)));
    const full = series(true);
    assert.equal(full.length, 45);
    for (let n = 1; n <= 9; n++) {
      const group = full.filter(s => s.launch === n);
      const roles = group.map(s => s.role);
      assert.deepEqual(roles.filter(r => r !== 'P'), controlOrder(n));
      assert.equal(roles.indexOf('P') - roles.indexOf('A'), n % 2 ? 1 : -1);
      assert.equal(group.filter(s => s.engine === 'pixi').length, 1);
    }
    const judge = (rows: typeof full) => summarizeGroupsGpu(rows, backend, true);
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
      s => s[1].move = 'translate',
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

test('render group CPU controls require format, pass count, live target bytes and draw counts to agree', () => {
  const rows = shots();
  const gl = rows.filter(row => row.backend === 'webgl2');
  for (const row of gl) row.presentation.drawingBufferFormat = null;
  assert.equal(summarizeGroups(rows)[1].presentation.passCount, 2);
  gl[0].presentation.drawingBufferFormat = 0x8058;
  assert.throws(() => summarizeGroups(rows), /presentation changed/);
  for (const row of gl) {
    row.presentation = presentation('webgl2', true);
    row.api.zorza.draws = 1;
  }
  assert.equal(summarizeGroups(rows)[1].presentation.drawingBufferFormat, 0x8c43);
  const edits: ((row: typeof gl[number]) => void)[] = [
    row => row.presentation.drawingBufferFormat = null,
    row => row.presentation.drawingBufferFormat = 0x8058,
    row => row.presentation.passCount = 2,
    row => row.presentation.targetBytes = 1024 * 1024 * 4,
    row => row.api.zorza.draws = 2,
    row => row.api.pixi.draws = 2,
  ];
  for (const edit of edits) {
    const changed = structuredClone(rows);
    for (const row of changed) if (row.backend === 'webgl2') edit(row);
    assert.throws(() => summarizeGroups(changed), String(edit));
  }
  gl[0].presentation = presentation('webgl2', false);
  gl[0].api.zorza.draws = 2;
  assert.throws(() => summarizeGroups(rows), /presentation changed/);
});

test('CPU requires isolated clocks and resolvable batches for both libraries', () => {
  const raw = Array.from({ length: 48 }, () => ({ zorza: 0.005, pixi: 0.01 }));
  const clock = { isolated: true, increments: 50, minimumStepMs: 0.005 };
  const stats = { cpu: { raw, samples: 48, paints: 32, warmup: 16 }, renderers: ['AMD'] };
  const read = () => readShot({ stats, clock }, 'webgpu', 32);
  assert.equal(read().medianSubmissionUs.zorza, 5);
  clock.isolated = false;
  assert.throws(read);
  clock.isolated = true;
  clock.increments = 0;
  assert.throws(read);
  clock.increments = 50;
  raw[1].pixi = 0.005 / 32;
  assert.throws(read, /unresolved/);
  raw[1].pixi = 0.01;
  for (const pair of raw) pair.zorza = 0.002;
  assert.throws(read, /5%/);
});

test('group image differences separate coverage, nearest ties and other texel changes', () => {
  const a = new Uint8ClampedArray(1024 * 356 * 4);
  for (let i = 3; i < a.length; i += 4) a[i] = 255;
  const b = a.slice();
  const at = (x: number, y: number) => 4 * (1024 * y + x);
  a.set([255, 255, 0], at(255, 219));
  b.set([255, 0, 255], at(255, 219));
  assert.equal(pixelCounts(a, b, false, true).ties, 1);
  assert.equal(pixelCounts(a, b, false, false).ties, 0);
  const half = mismatchDetails(a, b, false, groupPose(128, 'transform'));
  assert.equal(half.color, '255,219:255,255,0,255/255,0,255,255 uv=2.0000000,3.3333333');
  assert(Number(half.colorMaxTexelDistance) < 1e-12);
  // A missed edge pixel at pose 160 plus an extra one elsewhere.
  a.set([0, 255, 255], at(399, 354));
  b.set([0, 255, 255], at(400, 354));
  assert.deepEqual(pixelCounts(a, b, false, false), {
    alphaErrors: 0, covered: 2, other: 2, coverageErrors: 2, texelChanges: 1, ties: 0,
  });
  const edges = mismatchDetails(a, b, false, groupPose(160, 'transform'));
  assert.match(String(edges.onlyA), /^399,354:0,255,255,255\/0,0,0,255 /);
  assert.match(String(edges.onlyB), /^400,354:0,0,0,255\/0,255,255,255 /);
});

test('45 degree group diagnostics distinguish a constructed tie from the motion scale', () => {
  const pose = groupPose(32, 'transform');
  const a = new Uint8ClampedArray(1024 * 533 * 4), b = a.slice();
  const i = 4 * (1024 * 532 + 529);
  a.set([255, 0, 255, 128], i);
  b.set([0, 255, 255, 128], i);
  // Offset (0.5, 3.5) maps to (4, 3) at scale 1/sqrt(2), local texels (3, 2).
  const tie = mismatchDetails(a, b, true, { ...pose, scale: Math.SQRT1_2 });
  assert(Number(tie.colorMaxTexelDistance) < 1e-12);
  const moving = mismatchDetails(a, b, true, pose);
  const expected = 3 * Math.SQRT1_2 / pose.scale - 2;
  assert(Math.abs(Number(moving.colorMaxTexelDistance) - expected) < 1e-12);
});
