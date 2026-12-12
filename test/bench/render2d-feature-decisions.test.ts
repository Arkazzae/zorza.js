import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateFeature, type FeatureReport } from '../../bench/render2d/feature-decisions.ts';
import { featureCases, featureRequirements, type FeatureCase } from '../../bench/render2d/feature-requirements.ts';

const digest = '0'.repeat(64);
const pixiSha256 = '66257bc46776898bf8c54daaed402ed8f9ac109379c47b2dfa8aa048544d2953';
const baselineRevision = 'ec9611e1ec3318190520be7695f78928c723dbff';
// Saved h3 feature reports, trimmed to the fields the decisions read.
const file = (name: string) => new URL(`fixtures/${name}`, import.meta.url);

function build(name: FeatureCase): FeatureReport {
  const fixture = featureRequirements(name);
  const lanes = [...new Set(fixture.comparisons.map(rule => rule.reference))];
  const series = (mode: string, cost: number) => Array.from({ length: 9 }, () => ({
    mode, backend: mode === 'canvas2d' ? 'canvas2d' : 'webgpu', hash: digest, cpuMeanMs: cost,
    cpuP99Ms: cost, frameP99Ms: cost * 16.8, firstFrameMs: cost, firstDrawMs: cost,
    gpuMs: cost, gpuSamples: 24, lumaGain: 12, targetBytes: 64, drawCalls: 1,
    captures: [cost, cost, cost, cost], captureMs: 99,
    health: { machine: { idleGpuPercent: 0, limits: null, foreignCpu: { cores: 0, top: [] } }, power: null },
  }));
  return {
    case: name, backend: 'webgpu', revision: '1'.repeat(40), harnessRevision: '1'.repeat(40), baselineRevision,
    strict: true, releaseMachine: true, platform: 'darwin', cpu: 'Apple M5', harnessDirty: false, powerLimit: null,
    reps: 9, aaProtocol: 'independent-cd', match: fixture.match, hardware: { fallback: false, architecture: 'metal-3' },
    chrome: { version: 'Chrome/158', flags: [`--window-size=${fixture.width},${fixture.height}`] },
    pixi: '8.22.0', pixiFilters: '6.1.5', pixiSha256,
    samples: Object.fromEntries([...['a', 'b', 'c', 'd'].map(key => [key, series(fixture.native, 1)]),
      ...lanes.map(lane => [lane, series(lane, 1.2)])]),
  };
}

test('standalone catalogue matches all 28 stock feature rows', async () => {
  const { qualificationRows } = await import('../../tools/bench/release-070-plan.ts');
  const expected = qualificationRows('/source', 'test', '/baseline').filter(row => row.kind === 'feature').map(row => row.id);
  assert.deepEqual(['webgpu', 'webgl2'].flatMap(backend => featureCases.map(name => `2d-${backend}-${name}`)).sort(), expected.sort());
});

test('data requires wins for all three references and validates provenance separately', () => {
  const report = build('data448');
  const verify = () => evaluateFeature('data448', 'webgpu', report);
  assert.equal(verify().timingStatus, 'pass');
  assert.equal(verify().status, 'review');
  report.samples!.pixi = report.samples!.pixi.map(run => ({ ...run, cpuMeanMs: 1 }));
  assert.equal(verify().timingStatus, 'fail');
  report.baselineRevision = '2'.repeat(40);
  assert.equal(verify().decisions.find(rule => rule.requirement.endsWith('rgba060'))?.status, 'hold');
  delete report.samples!.canvas2d;
  assert.equal(verify().decisions.find(rule => rule.requirement.endsWith('canvas2d'))?.status, 'incomplete');
  assert.equal(verify().decisions.find(rule => rule.requirement.endsWith('pixi'))?.status, 'fail');
  report.pixiSha256 = digest;
  assert.equal(verify().decisions.find(rule => rule.requirement.endsWith('pixi'))?.status, 'hold');
});

test('no regression uses the validated margin, and an A/A tie still needs a bounded median', () => {
  const report = build('blend-alpha1000');
  const reference = report.samples!.alpha060;
  reference.forEach(run => { run.cpuMeanMs = 0.96; });
  assert.equal(evaluateFeature(report.case, report.backend, report).timingStatus, 'pass');
  reference.forEach(run => { run.cpuMeanMs = 0.94; });
  assert.equal(evaluateFeature(report.case, report.backend, report).timingStatus, 'fail');
  const firstFive = [1.2, 1.2, 1.2, 1.2, 0.9];
  report.samples!.d.forEach((run, i) => { run.cpuMeanMs = firstFive[i] ?? 1; });
  const held = evaluateFeature(report.case, report.backend, report);
  assert.equal(held.timingStatus, 'hold');
  assert.match(held.decisions[0].reason ?? '', /independent A\/A/);
});

test('bloom requires matched luma, 24 GPU timestamps and no added target-byte regression', () => {
  const report = build('bloom448');
  assert.equal(evaluateFeature(report.case, report.backend, report).timingStatus, 'pass');
  report.samples!.pixi[0].targetBytes = 63;
  assert.equal(evaluateFeature(report.case, report.backend, report).status, 'fail');
  report.samples!.pixi[0].gpuSamples = 23;
  assert.equal(evaluateFeature(report.case, report.backend, report).timingStatus, 'incomplete');
  report.samples!.pixi[0].lumaGain = 12.61;
  assert.equal(evaluateFeature(report.case, report.backend, report).timingStatus, 'hold');
});

test('capture uses the four raw times and leaves capture-window timing for review', () => {
  const report = build('targets');
  report.samples!.canvas2d.forEach(run => { run.frameP99Ms = 1; });
  const result = evaluateFeature(report.case, report.backend, report);
  assert.equal(result.timingStatus, 'pass');
  assert.equal(result.decisions.find(rule => rule.requirement === 'frameP99Ms / canvas2d')?.status, 'review');
  assert.equal(result.decisions.find(rule => rule.requirement === 'p99 of frames surrounding captures')?.status, 'review');
  report.samples!.canvas2d[0].captures = [1, 2, 3];
  assert.equal(evaluateFeature(report.case, report.backend, report).timingStatus, 'incomplete');
});

test('M5 health is checked even from Linux, and supplemental observations keep their scope', () => {
  const report = build('shapes-debug');
  report.samples!.a[0].health!.machine!.idleGpuPercent = null;
  assert.match(evaluateFeature(report.case, report.backend, report).decisions[0].reason ?? '', /missing idle GPU/);
  report.samples!.a[0].health!.machine!.idleGpuPercent = 0;
  report.platform = 'linux';
  report.releaseMachine = false;
  const supplemental = evaluateFeature(report.case, report.backend, report);
  assert.equal(supplemental.timingStatus, 'hold');
  assert.equal(supplemental.decisions[0].status, 'hold');
  assert.match(JSON.stringify(supplemental.decisions[0].evidence), /"verdict":"win"/);
});

test('saved h3 reports preserve legacy observations and cannot qualify absent independent controls', () => {
  const legacy = JSON.parse(readFileSync(file('render2d-data448-h3.json'), 'utf8')) as FeatureReport;
  const row = evaluateFeature('data448', 'webgpu', legacy);
  assert.equal(row.timingStatus, 'incomplete');
  assert.equal(row.scope, 'supplementary');
  assert.match(row.decisions[0].reason ?? '', /independent C\/D/);
  assert.match(JSON.stringify(row.decisions[0].evidence), /"verdict":"win"/);
  const packed = file('render2d-packed-flow-h3-webgl2.json');
  const result = spawnSync(process.execPath, ['bench/render2d/decide-features.ts', fileURLToPath(packed)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const replay = spawnSync(process.execPath, ['bench/render2d/decide-features.ts', fileURLToPath(packed)], { encoding: 'utf8' });
  assert.equal(replay.stdout, result.stdout);
  const output = JSON.parse(result.stdout);
  assert.equal(output.rows.length, 28);
  assert.equal(output.counts.incomplete, 28);
  assert.equal(output.rows.find((row: { id: string }) => row.id === '2d-webgl2-shapes-flow').scope, 'supplementary');
});

test('hooks gate the Pixi GPU and Canvas CPU lanes and check the first draw separately', () => {
  const report = build('hooks');
  report.samples!.pixi.forEach(run => { run.cpuMeanMs = 0.1; });
  report.samples!.canvas2d.forEach(run => { run.gpuMs = undefined; });
  const result = () => evaluateFeature(report.case, report.backend, report);
  assert.equal(result().timingStatus, 'pass');
  assert.equal(result().decisions.find(rule => rule.requirement === 'zero late hook compilations')?.status, 'review');
  report.samples!.a.forEach(run => { run.firstDrawMs = 1.01; run.lateCompiles = 1; });
  const checks = result().decisions;
  assert.equal(checks.find(rule => rule.requirement === 'first hook draw stays within warmed CPU p99')?.status, 'fail');
  assert.equal(checks.find(rule => rule.requirement === 'zero late hook compilations')?.status, 'fail');
});

test('cameras compare to the CSS viewport and leave allocation evidence separate', () => {
  const report = build('cameras');
  report.samples!.canvas2d.forEach(run => { run.cpuMeanMs = 1; });
  const result = evaluateFeature(report.case, report.backend, report);
  assert.equal(result.timingStatus, 'pass');
  assert.match(JSON.stringify(result.decisions[0].evidence), /CSS-transform viewport/);
  assert.equal(result.decisions.find(rule => rule.requirement === 'zero steady-state allocations')?.status, 'review');
});
