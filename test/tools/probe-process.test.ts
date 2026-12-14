// test/support/probe-process.ts: a probe run in a process of its own may take as long as it needs while it reports
// progress, is killed once it goes quiet for too long, and keeps its own stderr apart from its progress lines.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { runProbe } from '../support/probe-process.ts';

const helper = JSON.stringify(new URL('../support/probe-process.ts', import.meta.url).href);
const probe = (body: string): string[] => ['--input-type=module', '-e', `import { reportProbeProgress } from ${helper};\n${body}`];

test('a probe that keeps reporting runs past the silence limit', async () => {
  // Deliberately start later than the idle deadline, then keep reporting for longer than that deadline.
  const run = await runProbe(probe(`
    await new Promise(resolve => setTimeout(resolve, 2100));
    for (let step = 1; step <= 12; step++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      reportProbeProgress('step ' + step);
    }
    console.log('done');
    console.error('a line of its own');`), { idleMs: 2000, startupMs: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stalled, false);
  assert.equal(run.stdout, 'done\n');
  assert.equal(run.stderr.trim(), 'a line of its own');
  assert.deepEqual(run.progress, ['step 10', 'step 11', 'step 12']);
});

test('a probe that goes quiet is killed and says where it stopped', async () => {
  const run = await runProbe(probe(`
    reportProbeProgress('window 1');
    reportProbeProgress('window 2');
    for (;;);`), { idleMs: 2000, startupMs: 30_000 });
  assert.equal(run.stalled, true);
  assert.equal(run.status, null);
  assert.equal(run.signal, 'SIGKILL');
  assert.match(run.stderr, /killed after 2 s without progress; last progress: window 1 \/ window 2$/);
});

test('a probe that fails keeps its exit code and its stderr', async () => {
  const run = await runProbe(probe(`
    reportProbeProgress('window 1');
    console.error('pickLineSets: allocated 12.00 B/frame in window 4 of 4');
    process.exit(3);`));
  assert.equal(run.status, 3);
  assert.equal(run.stalled, false);
  assert.equal(run.stderr.trim(), 'pickLineSets: allocated 12.00 B/frame in window 4 of 4');
  assert.deepEqual(run.progress, ['window 1']);
});

test('a probe run on its own writes no progress', () => {
  const env = { ...process.env };
  delete env.ZORZA_PROBE_PROGRESS;
  const run = spawnSync(process.execPath, probe(`reportProbeProgress('window 1');`), { encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
});

test('a probe that never produces output is killed at its startup deadline', async () => {
  const run = await runProbe(probe('for (;;);'), { startupMs: 500, idleMs: 2000 });
  assert.equal(run.stalled, true);
  assert.equal(run.signal, 'SIGKILL');
  assert.match(run.stderr, /killed after 0\.5 s without progress; last progress: none$/);
});
