import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { encodePng } from '../../tools/bench/png.ts';
import { planGpuPass } from '../../tools/gpu-pass-cases.ts';
import { completeGpuGroup, completeTap, finished, resumeState, findNonZero, gpuGroups, HeavyLock, pictureDigest, tapTotals, writeSummary } from '../../tools/qualify-072.ts';

test('the GPU groups select every manifest run once, WebGPU before WebGL 2, and keep pages and GI together', () => {
  const groups = gpuGroups();
  const keys = groups.flatMap(g => g.runs.map(r => `${r.id} ${r.backend} ${r.params}`));
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys.length, planGpuPass().length);
  // Each group's own selection, as gpu-pass makes it, is exactly its runs.
  for (const g of groups) assert.deepEqual(planGpuPass(g.ids).filter(r => r.backend === g.backend), g.runs, g.name);
  const firstGl = groups.findIndex(g => g.backend === 'webgl2');
  assert.ok(groups.slice(firstGl).every(g => g.backend === 'webgl2'));
  assert.deepEqual(groups.filter(g => g.runs.some(run => run.gi)).map(g => g.name), ['gi-webgpu', 'gi-webgl2']);
  const workerGroups = groups.filter(g => g.ids.includes('gi-worker-check'));
  assert.deepEqual(workerGroups.map(g => [g.name, g.runs.map(run => run.mode)]), [
    ['gi-worker-check-webgpu', ['origin']],
    ['gi-worker-check-webgl2', ['origin']],
  ]);
  const volume = groups.find(g => g.name === 'volume-check-webgpu')!;
  assert.ok(volume.ids.includes('volume-shadow') && volume.ids.includes('volume-check'));
});

test('the picture digest concatenates in code point order of the relative path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qualify-072-'));
  try {
    const files = new Map<string, string>();
    // Lower case sorts after upper case by code point, unlike a locale order.
    for (const [rel, body] of [['b/zorza.png', 'B'], ['Z/zorza.png', 'Z'], ['a/zorza.png', 'A']]) {
      const file = join(dir, rel.replace('/', '-'));
      writeFileSync(file, body);
      files.set(rel, file);
    }
    assert.equal(pictureDigest(files), createHash('sha256').update('ZAB').digest('hex'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TAP totals, failures and skips are read from the reporter output', () => {
  const tap = ['TAP version 13', '# Subtest: a', 'ok 1 - a', 'not ok 2 - b', '  ---', 'ok 3 - c # SKIP no vendor',
    '# tests 3', '# suites 0', '# pass 1', '# fail 1', '# cancelled 0', '# skipped 1', '# todo 0', '# duration_ms 12.5'].join('\n');
  const t = tapTotals(tap);
  assert.deepEqual([t.tests, t.pass, t.fail, t.skipped], [3, 1, 1, 1]);
  assert.deepEqual(t.failures, ['b']);
  assert.deepEqual(t.skips, ['c: no vendor']);
});

test('late compiles and pending checks are found anywhere in a page report', () => {
  const stats = { lateCompiles: 0, cases: [{ stats: { lateCompiles: 2 } }], pending: ['view'], skipped: [] };
  assert.deepEqual(findNonZero(stats, 'lateCompiles'), [{ path: 'cases.0.stats.lateCompiles', value: 2 }]);
  assert.deepEqual(findNonZero(stats, 'pending'), [{ path: 'pending', value: ['view'] }]);
  assert.deepEqual(findNonZero(stats, 'skipped'), []);
});

test('the heavy lock is removed only while it still names its holder', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'qualify-072-lock-')), 'lock.d');
  try {
    const lock = new HeavyLock(dir, 'test', 5);
    await lock.acquire('one');
    assert.ok(existsSync(dir));
    assert.equal(lock.release(), true);
    assert.ok(!existsSync(dir));
    await lock.acquire('two');
    writeFileSync(join(dir, 'who'), 'someone else\n');
    assert.equal(lock.release(), false);
    assert.ok(existsSync(dir));
    assert.equal(lock.holds, 2);
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

function dirname(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}

test('resuming a qualification requires complete metadata from the same commit, browser and plan', () => {
  const inputs = { commit: 'new', frames: '300', chrome: 'same browser', gpu: ['example'], models: [['Fox']], tests: [['test.ts']] };
  const checkpoint = { version: 1, id: '8577316ad891', inputs, steps: [], lock: { heldMs: 0, waitedMs: 0, holds: 0 } };
  assert.equal(resumeState(checkpoint, inputs), checkpoint);
  assert.throws(() => resumeState(null, inputs), /no compatible checkpoint/);
  assert.throws(() => resumeState({ ...checkpoint, inputs: { ...inputs, commit: 'old' } }, inputs), /measured at old/);
  for (const changed of [{ ...inputs, frames: '30' }, { ...inputs, chrome: 'new browser' }, { ...inputs, tests: [] }]) {
    assert.throws(() => resumeState(checkpoint, changed), /different browser or group plan/);
  }
});

test('partial, missing and duplicate records do not complete a qualification group', () => {
  const full = '# tests 2\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(completeTap(full), true);
  assert.equal(completeTap(full.replace('# fail 1', '# fail 0')), false);
  assert.equal(completeTap(full.replace('# todo 0\n', '')), false);
  assert.equal(completeTap(full + full), false);
  const group = gpuGroups().find(g => g.runs.length > 1)!;
  const [first, ...rest] = group.runs;
  assert.equal(completeGpuGroup({ outcomes: rest, skipped: [first] }, group), true);
  assert.equal(completeGpuGroup({ outcomes: rest, skipped: [] }, group), false);
  assert.equal(completeGpuGroup({ outcomes: [first, ...rest], skipped: [first] }, group), false);
  assert.equal(completeGpuGroup({ outcomes: [null, ...rest], skipped: [] }, group), false);
});

function step(name: string, code: number | null = 0) {
  return { name, code, started: '2026-01-01', ms: 1, load: [0, 0, 0] };
}

function fixture(t: TestContext, ...selected: string[]) {
  const out = mkdtempSync(join(tmpdir(), 'qualify-072-result-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const group = gpuGroups().find(g => g.runs.length === 1)!;
  const input = {
    id: '8577316ad891', out, commit: 'abc', dirty: '', chromeVersion: 'Chrome', frames: '300',
    groups: [group], qualityChunks: [['Fox']], nodeChunks: [['fox.test.ts']], selected: new Set(selected),
    steps: [] as ReturnType<typeof step>[],
  };
  const summary = () => {
    const result = writeSummary(input, out);
    const report = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'));
    assert.deepEqual(report.result, result);
    assert.ok(readFileSync(join(out, 'summary.md'), 'utf8').includes(`(exit ${result.exitCode})`));
    return report;
  };
  const json = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data));
  const dir = join(out, 'gpu', group.name);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(out, 'node'));
  const run = group.runs[0];
  return { input, summary, group, run, json, out, dir, gpuTitle: `GPU ${group.name}, 1 runs at 300 frames`,
    groupFile: join(dir, 'summary.json'), shot: join(dir, `${run.id}-${run.backend}.json`) };
}

test('a Node-only run reports a GC skip and ignores failures in an unselected stage', t => {
  const { input, out, summary, gpuTitle } = fixture(t, 'node');
  input.steps.push(step(gpuTitle, 1), step('Node suite group 1/1, 1 files'));
  const tap = 'ok 1 - pass\nok 2 - retention # SKIP --expose-gc\n# tests 2\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n';
  const file = join(out, 'node/group-0.tap');
  writeFileSync(file, tap);
  const { result, node } = summary();
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.stages.map((s: { status: string }) => s.status), ['not-selected', 'not-selected', 'not-selected', 'complete']);
  assert.equal(node.total.skipped, 1);
  assert.match(result.stages[3].notes[0], /1 skipped/);
  writeFileSync(file, tap.replace('# pass 1', '# pass 0').replace('# cancelled 0', '# cancelled 1'));
  assert.equal(summary().result.exitCode, 1);
  writeFileSync(file, tap.replace('# pass 1', '# pass 0').replace('# fail 0', '# fail 1'));
  assert.equal(summary().result.exitCode, 1);
  writeFileSync(file, tap.split('# todo')[0]);
  assert.equal(summary().result.exitCode, 2);
});

test('a failed GPU group remains complete on resume and still fails the selected result', t => {
  const { input, summary, gpuTitle, json, groupFile, group, run, shot } = fixture(t, 'gpu');
  input.steps.push(step('build (node tools/build.ts)'), step(gpuTitle, 1));
  const saved = { commit: input.commit, outcomes: [{ ...run, ok: false, error: 'first frame' }], skipped: [] };
  json(groupFile, saved);
  json(shot, { ok: false, error: 'first frame' });
  assert.equal(finished(input.steps, gpuTitle) && completeGpuGroup(saved, group), true);
  const first = summary();
  assert.equal(first.result.exitCode, 1);
  assert.equal(first.gpu.failures[0].error, 'first frame');
  assert.deepEqual(summary().result, first.result);
  input.steps.push(step(gpuTitle, null));
  assert.equal(finished(input.steps, gpuTitle), false);
  assert.equal(summary().result.exitCode, 1);
  input.steps.push(step(gpuTitle));
  assert.equal(summary().result.exitCode, 1);
});

test('a GPU preflight skip, missing group and broken shot are distinct from a fixture failure', t => {
  const { input, summary, gpuTitle, json, groupFile, run, shot } = fixture(t, 'gpu');
  input.steps.push(step('build (node tools/build.ts)'), step(gpuTitle));
  const missing = summary();
  assert.equal(missing.result.exitCode, 2);
  assert.equal(missing.gpu.missingGroups.length, 1);
  json(groupFile, { commit: input.commit, outcomes: [], skipped: [run] });
  const skipped = summary();
  assert.equal(skipped.result.exitCode, 2);
  assert.equal(skipped.gpu.skipped.length, 1);
  assert.deepEqual(skipped.gpu.missingGroups, []);
  assert.deepEqual(skipped.gpu.failures, []);
  json(groupFile, { commit: input.commit, outcomes: [{ ...run, ok: true }], skipped: [] });
  writeFileSync(shot, '{');
  assert.equal(summary().result.exitCode, 2);
  const valid = { ok: true, page: run.page, frames: 300, gpuErrors: { count: 0 }, frameIntervalMs: { count: 300 } };
  json(shot, { ...valid, frameIntervalMs: { count: 299 } });
  assert.equal(summary().result.exitCode, 2);
  json(shot, { ...valid, gpuErrors: { count: 1 } });
  assert.equal(summary().result.exitCode, 1);
  json(shot, { ...valid, adapter: { fallback: true } });
  assert.equal(summary().result.exitCode, 2);
  json(shot, valid);
  assert.equal(summary().result.exitCode, 0);
  json(shot, { ...valid, stats: { failed: 1 } });
  assert.equal(summary().result.exitCode, 1);
  json(shot, valid);
  input.steps.pop();
  assert.equal(summary().result.exitCode, 2);
  input.steps.push(step(gpuTitle, 1));
  assert.equal(summary().result.exitCode, 1);
});

test('quality separates an Apple digest difference from incomplete pictures and failed engines', t => {
  const { input, summary, json, out } = fixture(t, 'quality');
  input.steps.push(step('reference suite build (tools/bench.ts --build-only)'));
  const width = 1280, height = 960;
  const rgb = new Uint8Array(width * height * 3);
  const hash = createHash('sha256').update(rgb).digest('hex');
  const png = encodePng({ width, height, rgb });
  function model(backend: string, referenceOk = true, engineHash = 'unknown (browser code reused from an earlier build; current tree abc)') {
    const name = `q072-${input.id}-${backend}-0`;
    const dir = join('bench', '.runs', name, 'quality');
    mkdirSync(join(out, dir, 'shots/Fox'), { recursive: true });
    const engines = ['zorza', 'three-webgpu', 'babylon-webgpu'];
    const images = Object.fromEntries(engines.map(engine => {
      const shot = join(dir, 'shots/Fox', engine + '.png');
      writeFileSync(join(out, shot), png);
      return [engine, { ok: engine !== 'three-webgpu' || referenceOk, hash, shot }];
    }));
    input.steps.push(step(`reference suite ${name}, 1 models`));
    json(join(out, dir, 'report.json'), { meta: { name, zorzaBackend: backend, engines, engineHash, size: { width, height } }, models: [
      { name: 'Fox', pack: { ok: true }, verdict: { overall: 'differs' }, engines: images },
    ] });
    return join(out, dir, 'shots/Fox');
  }
  model('webgpu');
  assert.equal(summary().result.exitCode, 2);
  const shots = model('webgl2');
  const complete = summary();
  assert.equal(complete.result.exitCode, 0);
  assert.equal(complete.quality.webgpu.same, false);
  assert.match(complete.result.stages[2].notes[0], /Apple digest/);
  rgb[0] = 255;
  writeFileSync(join(shots, 'zorza.png'), encodePng({ width, height, rgb }));
  assert.equal(summary().result.exitCode, 2);
  writeFileSync(join(shots, 'zorza.png'), encodePng({ width: 1, height: 1, rgb: Uint8Array.of(0, 0, 0) }));
  rmSync(join(shots, 'three-webgpu.png'));
  rmSync(join(shots, 'babylon-webgpu.png'));
  const broken = summary();
  assert.equal(broken.result.exitCode, 2);
  assert.equal(broken.result.stages[2].incomplete.filter((issue: string) => issue.includes('picture for Fox')).length, 3);
  model('webgl2', true, 'different build');
  assert.equal(summary().result.exitCode, 2);
  model('webgl2', false);
  assert.equal(summary().result.exitCode, 1);
});

test('a qualification runner cannot reuse a replaced lock', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'qualify-072-lost-'));
  try {
    const dir = join(temp, 'lock');
    const lock = new HeavyLock(dir, 'runner', 1);
    await lock.acquire('first group');
    writeFileSync(join(dir, 'who'), 'another holder\n');
    await assert.rejects(lock.acquire('next group'), /heavy lock changed hands/);
    assert.equal(lock.release(), false);
    assert.equal(existsSync(dir), true);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
