import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gpuControlOrder } from '../../tools/bench/pixi-controls.ts';
import { filterMachine, filterPlan, readFilterSeries, readFilterShot, summarizeFilters } from '../../bench/render2d/pixi-filters/controls.ts';

function fixture(backend: string, engine: string): Record<string, any> {
  const exact = { rgb: 0, alpha: 0, peak: 0, first: '' };
  const motion = { rgb: 10, alpha: 10, peak: 255, first: '1,1,1,255,0' };
  const cases: Record<string, unknown> = {};
  const checks: object[] = [];
  const ok = (name: string, measured: object) => checks.push({ name, pass: true, measured });
  for (const mode of ['blur', 'matrix', 'offset', 'sequence']) {
    const mapDiffs = [];
    if (mode === 'offset' || mode === 'sequence') {
      ok(mode + ' full map write', exact);
      ok(mode + ' region restore', exact);
      mapDiffs.push({ cpu: exact, pixi: exact, motion }, { cpu: exact, pixi: exact, motion: exact });
    }
    ok(mode + ' reference', exact);
    ok(mode + ' exact RGBA', exact);
    for (const i of [0, 1]) ok(mode + ' motion/replay ' + i, motion);
    const counts = [{ draws: 3, bufferBytes: 3392, textureBytes: 0 }, { draws: 2, bufferBytes: 6480, textureBytes: 0 }];
    cases[mode] = { bytes: [1048576, null], counts, diffs: [exact, exact, exact], oracle: [exact, exact, exact], mapDiffs };
  }
  ok('four distinct filtered images', { count: 4 });
  ok('same hardware', { renderer: 'AMD' });
  ok('GPU validation', { errors: '' });
  const texture = { width: 512, height: 256, sampleCount: 1, format: 'rgba8unorm' };
  const passes = [0, 1, 2].map(i => ({ kind: 'render', startMs: i, endMs: i + 1,
    colors: [{ view: { texture }, storeOp: 'store' }] }));
  const gpu = backend === 'webgpu' ? {
    metric: 'passBusyMs', ms: Array(48).fill(3), spans: Array(48).fill(3), sums: Array(48).fill(3),
    counts: Array(48).fill(3), first: { frame: 0, passes },
  } : { metric: 'elapsedMs', ms: Array(48).fill(3) };
  return {
    ok: true, mode: 'plain', frames: 2, size: { width: 1024, height: 1024 }, dpr: 1, devicePixelRatio: 1,
    gpuErrors: { count: 0, messages: [] }, exceptions: [], console: { errors: [] },
    url: 'http://localhost:9000/index.html?backend=' + backend + '&mode=offset&gpu=' + engine,
    chrome: { version: 'Chrome/159', flags: [] }, adapter: { vendor: 'amd', fallback: false },
    stats: { backend, pixi: '8.23.0', checksDone: true, passed: 23, failed: 0, errors: [],
      renderers: ['AMD', 'AMD'], cases, checks, gpu },
  };
}

test('one GPU series keeps Pixi next to A across nine complete groups', () => {
  for (const filter of ['blur', 'matrix', 'offset', 'sequence']) {
    const plan = filterPlan('webgpu', filter);
    assert.equal(plan.length, 45);
    for (let launch = 1; launch <= 9; launch++) {
      const expected = gpuControlOrder(launch).map(role => ({ backend: 'webgpu', filter, launch, role,
        engine: role === 'P' ? 'pixi' : 'zorza' }));
      assert.deepEqual(plan.slice(5 * (launch - 1), 5 * launch), expected);
    }
  }
  assert.throws(() => filterPlan('webgpu', 'all'));
  assert.throws(() => filterPlan('all', 'blur'));
});

test('accepts recorded diagnostic URLs separately from numbered control launches', () => {
  for (const backend of ['webgl2', 'webgpu']) for (const engine of ['zorza', 'pixi']) {
    const shot = fixture(backend, engine);
    const q = { backend, engine, filter: 'offset' };
    assert.equal(readFilterShot(shot, q).ms, 3);
    const launch = filterPlan(backend, q.filter).find(row => row.engine === engine)!;
    assert.throws(() => readFilterShot(shot, launch));
    shot.url += '&launch=1&role=' + launch.role;
    assert.equal(readFilterShot(shot, launch).ms, 3);
    assert.throws(() => readFilterShot(shot, { ...launch, launch: 2 }));
    assert.throws(() => readFilterShot(shot, { ...launch, filter: 'matrix' }));
  }
});

test('rejects broken RGBA, map changes, uploads, renderer or pass evidence despite a positive page verdict', () => {
  const q = { backend: 'webgpu', engine: 'zorza', filter: 'offset' };
  const corruptions: ((r: Record<string, any>) => void)[] = [
    r => r.stats.checks[1] = r.stats.checks[0],
    r => r.stats.cases.offset.oracle[1] = null,
    r => r.stats.cases.sequence.diffs[2].alpha++,
    r => r.stats.cases.offset.mapDiffs[0].motion.alpha = 0,
    r => r.stats.cases.sequence.mapDiffs.pop(),
    r => r.stats.cases.matrix.counts[0].textureBytes++,
    r => r.stats.renderers[1] = 'software',
    r => r.adapter.fallback = true,
    r => r.stats.gpu.ms.pop(),
    r => r.stats.gpu.counts[4]++,
    r => r.stats.gpu.first.passes[0].endMs = 0.5,
    r => r.stats.gpu.first.passes[1].colors[0].view.texture.width = 1,
    r => r.stats.cases.offset.counts[0].draws++,
  ];
  for (const corrupt of corruptions) {
    const shot = fixture(q.backend, q.engine);
    corrupt(shot);
    assert.throws(() => readFilterShot(shot, q), String(corrupt));
  }
});

test('the shared A/A verdict requires distinct ordered reports and identical work', () => {
  const q = { backend: 'webgl2', filter: 'offset' };
  const rows = filterPlan(q.backend, q.filter).map((entry, i) => {
    const shot = fixture(q.backend, entry.engine);
    shot.url += '&launch=' + entry.launch + '&role=' + entry.role;
    shot.stats.gpu.ms.fill(entry.role === 'P' ? 2 : 1);
    return { ...entry, ...readFilterShot(shot, entry), sha256: (i + 1).toString(16).padStart(64, '0') };
  });
  const summarize = (r: typeof rows) => summarizeFilters(r, q.backend, q.filter).verdict.decision.verdict;
  assert.equal(summarize(rows), 'win');
  assert.equal(summarize(rows.map(r => ({ ...r, ms: 1 }))), 'tie');
  assert.equal(summarize(rows.map(r => r.role === 'D' ? { ...r, ms: 2 } : r)), 'incomplete');
  assert.throws(() => summarize(rows.slice(1)));
  assert.throws(() => summarize([...rows].reverse()));
  assert.throws(() => summarize(rows.map(r => ({ ...r, sha256: rows[0].sha256 }))));
  rows[44].identity.work[0].counts[0].draws++;
  assert.throws(() => summarize(rows));
});

test('offline replay binds each raw report and the machine file to the saved verdict', t => {
  const dir = mkdtempSync(join(tmpdir(), 'filter-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (key: string, value: unknown) => writeFileSync(join(dir, key + '.json'), JSON.stringify(value));
  const series = () => readFilterSeries(dir, 'webgpu', 'offset');
  const replay = () => execFileSync(process.execPath, ['bench/render2d/pixi-filters/controls.ts',
    '--gpu', 'webgpu', '--filter', 'offset', '--replay', dir], { stdio: 'pipe' });
  const digest = 'a'.repeat(64);
  const machine = { ...filterMachine('webgpu', 'offset'), host: 'fixture', node: process.version,
    revision: '1'.repeat(40), siteSha256: { 'index.html': digest, 'page.js': digest, 'pixi.min.mjs': digest } };
  for (const q of filterPlan('webgpu', 'offset')) {
    const report = fixture(q.backend, q.engine);
    report.url += '&launch=' + q.launch + '&role=' + q.role;
    save(q.launch + '-' + q.role, report);
  }
  assert.throws(series, /machine.json/);
  for (const changed of [{ filter: 'blur' }, { controls: false }, { pixi: '8.22.0' },
    { gateSha256: digest }, { production: false }, { minified: false }]) {
    save('machine', { ...machine, ...changed });
    assert.throws(series, /machine field/);
  }
  save('machine', machine);
  save('summary', series());
  assert.doesNotThrow(replay);
  save('machine', { ...machine, host: 'another' });
  assert.throws(replay, /summary or reports changed/);
  save('machine', machine);
  const altered = fixture('webgpu', 'zorza');
  altered.url += '&launch=1&role=A';
  save('1-A', { ...altered, extra: true });
  assert.throws(replay, /summary or reports changed/);
});
