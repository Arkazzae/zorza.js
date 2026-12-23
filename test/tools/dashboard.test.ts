// The regression dashboard over real artifacts: reports written by the experiment of `zorzajs bench` with a measurer that
// measures nothing, and traces written by `zorzajs profile`'s writer. The expected figures are worked out by hand.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapture, createTrace, exportTrace } from '../../src/devtools/index.ts';
import { runExperiment, type Experiment, type Measure, type Settings } from '../../tools/bench/ab-experiment.ts';
import { profileFile } from '../../tools/bench/profile.ts';
import { runDashboardCli } from '../../tools/dashboard/cli.ts';
import { dashboardPage } from '../../tools/dashboard/page.ts';
import { readArtifacts, type Row } from '../../tools/dashboard/read.ts';
import { sample } from './ab-fixtures.ts';
import { traceStats } from './profile-stats.ts';

const SETTINGS: Settings = {
  scene: 'static10k', backend: 'webgpu', width: 640, height: 360, quality: 'high', pairs: 5, warmupFrames: 10,
  cpuFrames: 100, gpuFrames: 100, uncapped: false, hardware: true,
};
const OLD = 'a'.repeat(40), NEW = 'b'.repeat(40);
const revision = (commit: string) => ({ rev: commit.slice(0, 8), commit, engineHash: commit.slice(0, 4), workingTree: false });
const order = (commit: string): number => (commit === OLD ? 1 : 2);

async function folder(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'zorza-dashboard-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function report(out: string, measure: Measure, patch: Partial<Experiment> = {}): Promise<void> {
  await mkdir(out, { recursive: true });
  await runExperiment({
    command: 'bench', settings: SETTINGS, out, noise: 'run', checks: { limits: {}, compare: { maxIncrease: null } },
    baseline: { ...revision(OLD), variant: { tree: 'base', params: '' } },
    candidate: { ...revision(NEW), variant: { tree: 'candidate', params: '' } },
    ...patch,
  }, measure);
}

/** A trace of `zorzajs profile` whose interval, CPU and GPU samples are each a shuffled 1 to 100 ms. */
function trace(commit: string, gpu = true): string {
  const recorder = createTrace({ capacity: 128 });
  const shuffled = (i: number, step: number): number => (i * step) % 100 + 1;
  let now = 0;
  for (let i = 0; i <= 100; i++) {
    if (i > 0) now += shuffled(i - 1, 37);
    const stats = traceStats(i + 1);
    stats.cpuMs.total = i === 0 ? 0 : shuffled(i - 1, 3);
    recorder.record(now, stats, 0, 1);
    if (gpu && i > 0) recorder.sample({ run: 1, frame: i + 1, view: 0, spanMs: shuffled(i - 1, 7), arrivalFrame: i + 2 });
  }
  // The first row has no interval; without its CPU and GPU time either, every series is exactly 1 to 100.
  const file = exportTrace(recorder);
  return profileFile({
    trace: file, load: 0.5, startup: { initMs: 100, buildMs: 20, firstFrameMs: 8 },
    inputs: { browser: 'Chrome/1', adapter: 'gpu', software: false, backend: 'webgpu', width: 640, height: 360, quality: 'high', renderScale: 1, dynamicResolution: false },
    counts: { drawCalls: 10, trackedGpuMiB: 64, lateCompiles: 0, gpuErrors: 0 },
  }, revision(commit), { ...SETTINGS, pairs: 1, cpuFrames: 101, gpuFrames: 101 }).json;
}

const of = (rows: readonly Row[], side: Row['side']): Row => rows.find(r => r.side === side)!;
const page = (data: Awaited<ReturnType<typeof readArtifacts>>, dir: string): string => dashboardPage(data, { out: join(dir, 'd.html'), order });

test('the percentiles of a trace are the nearest ranks of its samples', async t => {
  const dir = await folder(t);
  await writeFile(join(dir, 'trace.json'), trace(NEW));
  const [row] = (await readArtifacts([dir])).rows;
  assert.deepEqual(row.timings.interval, [50, 95, 99]);
  // The first row counts a CPU time of 0: of 101 samples 0 to 100 the ranks 51, 96 and 100 hold 50, 95 and 99.
  assert.deepEqual(row.timings.cpu, [50, 95, 99]);
  assert.deepEqual(row.timings.gpu, [50, 95, 99]);
  assert.deepEqual([row.startup, row.peakMiB, row.commit], [[100, 20, 8], 64, NEW]);
});

test('a report gives the median of its runs and marks a wide spread as noisy', async t => {
  const dir = await folder(t);
  // Baseline runs all take 5 ms; the candidate's five take 6, 7, 8, 9 and 14 ms, whose median is 8.
  const candidate = [6, 14, 8, 7, 9];
  let next = 0;
  await report(dir, async variant => sample(variant.tree === 'base' ? 5 : candidate[next++ % 5]));
  const { rows } = await readArtifacts([dir]);
  assert.equal(rows.length, 2);
  assert.deepEqual([of(rows, 'baseline').timings.cpu, of(rows, 'baseline').noisy, of(rows, 'baseline').status], [[5, 5, 5], false, 'recorded']);
  assert.deepEqual([of(rows, 'candidate').timings.cpu, of(rows, 'candidate').noisy], [[8, 8, 8], true]);
  assert.equal(of(rows, 'candidate').runs, 5);
  assert.equal(of(rows, 'candidate').peakMiB, 100);
  assert.match(of(rows, 'candidate').traces[0].file, /raw\/ab-\d-candidate\.json$/);
});

test('a missing timer, a failed run and a wrong revision stay on the page and never pass', async t => {
  const dir = await folder(t);
  await report(join(dir, 'no-timer'), async () => sample(5, null));
  let launches = 0;
  await report(join(dir, 'crash'), async variant => {
    if (variant.tree === 'candidate') throw new Error('the page crashed <script>alert(1)</script>');
    launches++;
    return sample(5);
  });
  assert.ok(launches > 0);
  await report(join(dir, 'unnamed'), async () => sample(5), { candidate: { ...revision(NEW), commit: 'main', variant: { tree: 'candidate', params: '' } } });
  // The trace's own metadata names another build than the record of the run.
  const wrong = JSON.parse(trace(NEW));
  wrong.profile.revision.commit = OLD;
  await writeFile(join(dir, 'wrong.json'), JSON.stringify(wrong));
  await writeFile(join(dir, 'blind.json'), trace(NEW, false));
  const data = await readArtifacts([dir]);
  const rows = (name: string): Row => data.rows.find(r => r.source.includes(name) && r.side !== 'baseline')!;

  assert.deepEqual(rows('no-timer').timings.gpu, [null, null, null]);
  assert.ok(rows('no-timer').reasons.includes('gpu time is missing'));
  assert.equal(rows('crash').status, 'failed');
  assert.deepEqual(rows('crash').timings.cpu, [null, null, null]);
  assert.ok(rows('crash').reasons.some(r => r.includes('the page crashed')));
  assert.deepEqual([rows('unnamed').commit, rows('unnamed').status === 'pass'], [null, false]);
  assert.deepEqual([rows('wrong.json').commit, rows('wrong.json').status], [null, 'incomplete']);
  assert.ok(rows('wrong.json').reasons.some(r => r.startsWith('wrong revision')));
  assert.equal(rows('blind').status, 'incomplete');
  assert.deepEqual(rows('blind').timings.gpu, [null, null, null]);
  for (const name of ['no-timer', 'crash', 'unnamed', 'wrong.json', 'blind']) assert.notEqual(rows(name).status, 'pass', name);

  const html = page(data, dir);
  for (const part of ['status failed', 'status incomplete', 'gpu time is missing', 'wrong revision', 'the page crashed &lt;script&gt;']) {
    assert.ok(html.includes(part), part);
  }
  assert.ok(!html.includes('<script'));
  // Nothing is fetched: no address, import or url of a stylesheet anywhere in the page.
  assert.ok(!/https?:|@import|url\(|<link|<img|\ssrc=/.test(html.replace("http-equiv", '')));
});

test('only matching profiles share a section, and links are relative to the page', async t => {
  const dir = await folder(t);
  await report(join(dir, 'small'), async () => sample(5));
  await report(join(dir, 'large run'), async () => sample(6), { settings: { ...SETTINGS, width: 1280, height: 720 } });
  const data = await readArtifacts([dir]);
  assert.equal(new Set(data.rows.map(r => r.profile)).size, 2);
  const html = page(data, dir);
  assert.equal(html.match(/<section>/g)!.length, 2);
  assert.match(html, /href="\.\/large%20run\/raw\/ab-\d-candidate\.json"/);
  // The older commit comes first.
  const section = html.slice(html.indexOf('<tbody>'), html.indexOf('</tbody>'));
  assert.ok(section.indexOf(OLD.slice(0, 8)) < section.indexOf(NEW.slice(0, 8)));
});

test('the two values of a knob are not mixed into one profile', async t => {
  const dir = await folder(t);
  const twice = revision(NEW);
  await report(join(dir, 'merge'), async variant => sample(variant.params === 'merge=1' ? 4 : 8), {
    settings: { ...SETTINGS, knob: { name: 'merge', a: '1', b: '0' } },
    baseline: { ...twice, variant: { tree: 'candidate', params: 'merge=1' } },
    candidate: { ...twice, variant: { tree: 'candidate', params: 'merge=0' } },
  });
  await report(join(dir, 'backend'), async () => sample(5), { settings: { ...SETTINGS, knob: { name: 'backend', a: 'webgpu', b: 'webgl2' } } });
  const { rows } = await readArtifacts([dir]);
  const merge = rows.filter(r => r.source.includes('merge')), backend = rows.filter(r => r.source.includes('backend'));
  assert.deepEqual(merge.map(r => [r.profile.split(' | ').at(-1), r.timings.cpu[1], r.noisy]), [['merge=1', 4, false], ['merge=0', 8, false]]);
  assert.deepEqual(backend.map(r => r.profile.split(' | ')[2]), ['webgpu', 'webgl2']);
});

test('a summary of several profiles reads once, alone or with its folders', async t => {
  const dir = await folder(t);
  await report(join(dir, '0-static10k-webgpu'), async () => sample(5));
  await report(join(dir, '1-static10k-webgl2'), async () => sample(6), { settings: { ...SETTINGS, backend: 'webgl2' } });
  // The shape `perf` writes for a budget file of several profiles (tools/bench/ab-cli.ts).
  const profiles = await Promise.all(['0-static10k-webgpu', '1-static10k-webgl2']
    .map(async name => JSON.parse(await readFile(join(dir, name, 'report.json'), 'utf8'))));
  await writeFile(join(dir, 'report.json'), JSON.stringify({ schema: 'zorzajs-perf/1', command: 'perf', verdict: 'pass', profiles }));
  assert.equal((await readArtifacts([dir])).rows.length, 4);
  const alone = (await readArtifacts([join(dir, 'report.json')])).rows;
  assert.deepEqual(alone.map(r => [r.runs, r.timings.cpu[1]]), [[5, 5], [5, 5], [5, 6], [5, 6]]);
});

test('a capture is linked to the rows of its scene and commit, and listed when there is none', async t => {
  const dir = await folder(t);
  await writeFile(join(dir, 'trace.json'), trace(NEW));
  const capture = (build: string): string => {
    const recorder = createCapture({ meta: { scene: 'static10k', sceneHash: 'static10k', backend: 'webgpu', width: 1, height: 1, build }, warmupFrames: 0 });
    recorder.frame(0, [1]);
    recorder.checkpoint({ width: 1, height: 1, data: new Uint8Array(4) });
    return recorder.finish();
  };
  await writeFile(join(dir, 'mine.json'), capture(NEW));
  await writeFile(join(dir, 'other.json'), capture(OLD));
  await writeFile(join(dir, 'package.json'), '{"name":"x"}');
  const data = await readArtifacts([dir]);
  assert.deepEqual(data.rows.map(r => r.captures), [[join(dir, 'mine.json')]]);
  assert.deepEqual(data.otherCaptures, [join(dir, 'other.json')]);
  const html = page(data, dir);
  assert.ok(html.includes('capture <a href="./mine.json">') && html.includes('Captures of no listed run'));
  assert.ok(html.includes('not a zorzajs artifact'));
});

test('a malformed raw run is a reason on its row, and the healthy reports still read', async t => {
  const dir = await folder(t);
  await report(join(dir, 'healthy'), async () => sample(5));
  await report(join(dir, 'broken'), async () => sample(5));
  const raw = join(dir, 'broken', 'raw');
  const patch = async (name: string, change: Record<string, unknown>): Promise<void> => {
    await writeFile(join(raw, name), JSON.stringify({ ...JSON.parse(await readFile(join(raw, name), 'utf8')), ...change }));
  };
  await patch('ab-0-candidate.json', { frames: { cpu: [5], interval: {}, gpu: null } });
  await patch('ab-1-candidate.json', { startup: { initMs: 'x', buildMs: 1, firstFrameMs: 1 } });
  await patch('ab-2-candidate.json', { counts: { trackedGpuMiB: null } });
  const data = await readArtifacts([dir]);
  assert.equal(data.rows.length, 4);
  const candidate = data.rows.find(r => r.source.includes('broken') && r.side === 'candidate')!;
  assert.equal(candidate.status, 'incomplete');
  assert.equal(candidate.runs, 2);
  for (const [run, why] of [['ab-0-candidate', 'frames.interval'], ['ab-1-candidate', 'startup.initMs'], ['ab-2-candidate', 'counts.']]) {
    assert.ok(candidate.reasons.some(reason => reason.includes(`${run}.json could not be read`) && reason.includes(why)), `${run}: ${candidate.reasons}`);
  }
  assert.ok(data.rows.filter(r => r.source.includes('healthy')).every(r => r.runs === 5 && r.status !== 'incomplete'));
  assert.match(page(data, dir), /frames\.interval must be an array of numbers/);
});

test('bad files are refused with a clear message', async t => {
  const dir = await folder(t);
  const errors: string[] = [];
  t.mock.method(console, 'error', (text: string) => { errors.push(text); });
  t.mock.method(console, 'log', () => {});
  const out = join(dir, 'd.html');
  await writeFile(join(dir, 'other.txt'), '{"some": "thing"}');
  assert.equal(await runDashboardCli([join(dir, 'other.txt'), '--out', out]), 2);
  assert.match(errors.at(-1)!, /other\.txt: not a zorzajs artifact/);
  assert.equal(await runDashboardCli([join(dir, 'gone.json'), '--out', out]), 2);
  assert.match(errors.at(-1)!, /gone\.json does not exist/);
  await assert.rejects(readFile(out), /ENOENT/);

  // In a folder, a broken artifact is a row and a failed exit status, not a silent gap.
  await writeFile(join(dir, 'trace.json'), trace(NEW));
  await writeFile(join(dir, 'cut.json'), trace(NEW).slice(0, 200));
  await writeFile(join(dir, 'edited.json'), trace(NEW).replace('"version": 1', '"version": 2').replace('"version":1', '"version":2'));
  assert.equal(await runDashboardCli([dir, '--out', out]), 1);
  assert.ok(errors.some(e => /cut\.json: not JSON/.test(e)), errors.join('\n'));
  assert.ok(errors.some(e => /edited\.json: readTrace: trace\.version 2/.test(e)), errors.join('\n'));
  const html = await readFile(out, 'utf8');
  assert.ok(html.includes('status unreadable') && html.includes('cut.json'));
});
