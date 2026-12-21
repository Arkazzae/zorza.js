// The experiment around the verdicts (tools/bench/ab-experiment.ts) with a measurer that measures nothing: run order,
// raw files, report fields, A/A reuse, cancellation, and the removal of temporary builds (ab-builds.ts).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExperiment, type Experiment, type Measure, type Settings } from '../../tools/bench/ab-experiment.ts';
import { withBuilds } from '../../tools/bench/ab-builds.ts';
import { engineTrees } from '../../tools/bench-driver/suite-paths.ts';
import { sample } from './ab-fixtures.ts';

const SETTINGS: Settings = {
  scene: 'static10k', backend: 'webgpu', width: 1920, height: 1080, quality: 'high', pairs: 5, warmupFrames: 10,
  cpuFrames: 100, gpuFrames: 100, uncapped: false, hardware: true,
};

async function experiment(t: TestContext, patch: Partial<Experiment> = {}): Promise<Experiment> {
  const out = await mkdtemp(join(tmpdir(), 'zorza-ab-test-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const revision = { commit: 'c'.repeat(40), engineHash: 'abc', workingTree: false };
  return {
    command: 'perf', settings: SETTINGS, out, noise: 'run', checks: { limits: { cpuP95Ms: 10 }, relative: { metric: 'cpuP95Ms', maxIncrease: 0.03 } },
    baseline: { ...revision, rev: 'main', variant: { tree: 'base', params: 'p' } },
    candidate: { ...revision, rev: 'working tree', variant: { tree: 'candidate', params: 'p' } },
    ...patch,
  };
}

test('A/A pairs come first, the order alternates, and the raw runs and report are written', async t => {
  const order: string[] = [];
  const measure: Measure = async variant => { order.push(variant.tree[0]); return sample(variant.tree === 'base' ? 5 : 8); };
  const plan = await experiment(t);
  const report = await runExperiment(plan, measure);
  // A/A serves the baseline on both sides; then A B, B A, A B, B A, A B.
  assert.equal(order.join(''), 'b'.repeat(10) + 'bccbbccbbc');
  assert.equal(report.verdict, 'fail');
  assert.equal(report.runs.length, 20);
  for (const run of report.runs) assert.ok(JSON.parse(await readFile(run.file, 'utf8')).frames.cpu.length === 100);
  const relative = report.metrics.find(m => m.rule === 'relative')!;
  assert.deepEqual([relative.metric, relative.threshold, relative.baseline, relative.candidate, relative.verdict], ['cpuP95Ms', 0.03, 5, 8, 'fail']);
  assert.equal(report.metrics.find(m => m.rule === 'limit')!.verdict, 'pass');
  assert.equal(report.baseline!.commit, 'c'.repeat(40));
  const markdown = await readFile(join(plan.out, 'report.md'), 'utf8');
  for (const part of ['**cpuP95Ms** fail', 'threshold 0.03, baseline 5, candidate 8', report.runs[0].file, 'main = cccccccccccc']) {
    assert.ok(markdown.includes(part), part);
  }
});

test('an absolute budget alone runs the candidate only', async t => {
  const order: string[] = [];
  const plan = await experiment(t, { baseline: null, noise: null, checks: { limits: { cpuP95Ms: 10, gpuSpanP95Ms: 12 } } });
  const report = await runExperiment(plan, async variant => { order.push(variant.tree); return sample(5); });
  assert.deepEqual(order, Array.from({ length: 5 }, () => 'candidate'));
  assert.equal(report.verdict, 'pass');

  const noTimer = await runExperiment(plan, async () => sample(5, null));
  assert.equal(noTimer.verdict, 'incomplete');
  const relative = await runExperiment(await experiment(t, { baseline: null, noise: null }), async () => sample(5));
  assert.equal(relative.verdict, 'incomplete');
  assert.ok(relative.reasons.some(r => r.includes('without a baseline')));
});

test('a stored A/A estimate is reused only for matching inputs', async t => {
  const measure: Measure = async () => sample(5);
  const aa = await runExperiment(await experiment(t, { noise: 'only' }), measure);
  assert.equal(aa.verdict, 'inconclusive');
  assert.equal(aa.runs.length, 10);
  assert.ok(aa.runs.every(r => r.phase === 'aa'));
  const stored = { settings: aa.settings, machine: aa.machine!, metrics: aa.noise!.metrics, report: 'aa.json' };
  const reused = await runExperiment(await experiment(t, { noise: stored }), measure);
  assert.equal(reused.verdict, 'pass');
  assert.equal(reused.runs.length, 10);
  const moved = await runExperiment(await experiment(t, { noise: { ...stored, settings: { ...stored.settings, width: 1280 }, machine: { browser: 'Chrome/0', adapter: 'vendor gpu' } } }), measure);
  assert.equal(moved.verdict, 'incomplete');
  assert.ok(moved.reasons.some(r => r.includes("'width'")) && moved.reasons.some(r => r.includes("'browser'")));
});

test('launches that keep failing stop the experiment; cancellation stops it at once', async t => {
  let launches = 0;
  const report = await runExperiment(await experiment(t), async () => { launches++; throw new Error('no browser\nstack'); });
  assert.equal(launches, 3);
  assert.equal(report.verdict, 'incomplete');
  assert.ok(report.reasons.includes('A/A: a base run failed: no browser'));

  const cancel = new AbortController();
  launches = 0;
  await assert.rejects(runExperiment(await experiment(t), async () => {
    if (++launches === 2) cancel.abort(new Error('cancelled'));
    return sample(5);
  }, cancel.signal), /cancelled/);
  assert.equal(launches, 2);
});

test('temporary builds are removed and the engine trees restored after success and after an error', async () => {
  const before = engineTrees;
  let folder = '';
  const port = await withBuilds([{ tree: 'base', from: 'HEAD' }, { tree: 'candidate', from: undefined }], async builds => {
    folder = builds.folder;
    assert.match(builds.revisions.base!.commit, /^[0-9a-f]{40}$/);
    assert.equal(builds.revisions.base!.workingTree, false);
    const page = await fetch(`http://127.0.0.1:${builds.port}/trees/base/src/engine.js`);
    assert.equal(page.status, 200);
    return builds.port;
  });
  assert.equal(existsSync(folder), false);
  assert.equal(engineTrees, before);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));

  await assert.rejects(withBuilds([{ tree: 'candidate', from: undefined }], async builds => { folder = builds.folder; throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(folder), false);
  assert.equal(engineTrees, before);
  await assert.rejects(withBuilds([{ tree: 'base', from: 'no-such-revision' }], async () => 0), /'no-such-revision' is not a commit/);
});
