import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTrace, exportTrace, readTrace } from '../../src/devtools/index.ts';
import { withBuilds } from '../../tools/bench/ab-builds.ts';
import type { Settings } from '../../tools/bench/ab-experiment.ts';
import { baselinePath, planProfile, profileFile, runProfile, type ProfileMeasured } from '../../tools/bench/profile.ts';
import { traceStats } from './profile-stats.ts';

const SCENES = ['static10k', 'lights500'];

/** A recorded run of `frames` frames, with GPU time on `gpu` of them. */
function measured(frames: number, gpu = frames, changes: Partial<ProfileMeasured['inputs']> = {}): ProfileMeasured {
  const trace = createTrace({ capacity: 64 });
  for (let i = 0; i < frames; i++) {
    trace.record(i * 16, traceStats(i + 1), 0, 1);
    if (i < gpu) trace.sample({ run: 1, frame: i + 1, view: 0, spanMs: 4, arrivalFrame: i + 2 });
  }
  return {
    trace: exportTrace(trace), load: 0.5, startup: { initMs: 100, buildMs: 20, firstFrameMs: 8 },
    inputs: {
      browser: 'Chrome/1', adapter: 'gpu', software: false, backend: 'webgpu', width: 640, height: 360, quality: 'high',
      renderScale: 1, dynamicResolution: false, ...changes,
    },
    counts: { drawCalls: 10, trackedGpuMiB: 64, lateCompiles: 0, gpuErrors: 0 },
  };
}

const plan = (args: string[]) => planProfile(args, SCENES);
const REVISION = { rev: 'main', commit: 'a'.repeat(40), engineHash: 'e1', workingTree: false };

test('the command shares the settings of bench, and refuses what bench refuses', () => {
  const { settings, out, compare } = plan(['--scene', 'static10k:merge=0', '--res', '640x360', '--frames', '40', '--compare', 'main', '--out', '/tmp/a/trace.json']);
  assert.deepEqual(settings, {
    scene: 'static10k:merge=0', backend: 'webgpu', width: 640, height: 360, quality: 'high', pairs: 1, warmupFrames: 180,
    cpuFrames: 40, gpuFrames: 40, uncapped: false, hardware: true,
  });
  assert.deepEqual([out, compare, baselinePath(out)], ['/tmp/a/trace.json', 'main', '/tmp/a/trace.base.json']);
  assert.throws(() => plan([]), /needs --scene/);
  assert.throws(() => plan(['--scene', 'city']), /unknown bench scene 'city'/);
  assert.throws(() => plan(['--scene', 'static10k', '--frames', '2']), /--frames/);
  assert.throws(() => plan(['--scene', 'static10k', '--backend', 'metal']), /--backend/);
});

test('the file is a readable trace that names its commit; what was not recorded keeps it incomplete', () => {
  const settings = plan(['--scene', 'static10k', '--frames', '31']).settings;
  const whole = profileFile(measured(31), REVISION, settings);
  assert.equal(whole.profile.status, 'complete');
  const file = readTrace(whole.json);
  assert.equal(file.meta.build, 'a'.repeat(40));
  assert.equal(file.meta.sceneHash, 'static10k');
  assert.deepEqual(JSON.parse(whole.json).profile.revision, REVISION);

  assert.deepEqual(profileFile(measured(20), REVISION, settings).profile.reasons, ['20 of 31 frames were recorded']);
  assert.deepEqual(profileFile(measured(31, 0), REVISION, settings).profile.reasons, ['GPU time is missing for 31 of 31 frames']);
  assert.equal(profileFile(measured(31, 31, { software: true }), REVISION, settings).profile.status, 'incomplete');
  assert.equal(readTrace(profileFile(measured(31), { ...REVISION, workingTree: true }, settings).json).meta.build, `${'a'.repeat(40)}+working-tree`);
});

test('a baseline is resolved to its commit hash and saved with its trace', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'zorza-profile-'));
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const parent = execFileSync('git', ['rev-parse', 'HEAD~1'], { encoding: 'utf8' }).trim();
    const asked: string[] = [];
    // The builds are withBuilds' own work (test/tools/ab-cli.test.ts); here only the revisions matter.
    const builds: typeof withBuilds = async (sources, body) => body({
      port: 0, folder,
      revisions: Object.fromEntries(sources.map(s => [s.tree, { rev: s.from ?? 'working tree', commit: s.from ? parent : head, engineHash: s.tree, workingTree: !s.from }])),
    });
    const out = join(folder, 'trace.json');
    const written = await runProfile(plan(['--scene', 'static10k', '--frames', '31', '--compare', 'HEAD~1', '--out', out]),
      () => async (variant) => { asked.push(`${variant.tree} ${variant.params}`); return measured(31); }, builds);
    assert.deepEqual(asked, ['base backend=webgpu&tier=high&timestamps=1', 'candidate backend=webgpu&tier=high&timestamps=1']);
    assert.deepEqual(written.map(w => [w.file, w.profile.revision.commit]), [[join(folder, 'trace.base.json'), parent], [out, head]]);
    assert.equal(JSON.parse(await readFile(baselinePath(out), 'utf8')).profile.revision.rev, 'HEAD~1');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
