// The update allocates nothing per instance: run the probe in a child process
// with --expose-gc (npm test does not pass it) and check the heap.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runProbe as runProcess } from '../support/probe-process.ts';

const probe = fileURLToPath(new URL('./alloc-probe.ts', import.meta.url));

async function runProbe(...args: string[]): Promise<{ bytesPerUpdate: number; retainedBytes: number; gcs: number; events: number }> {
  const r = await runProcess(['--expose-gc', probe, ...args]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop() as string);
}

test('update is allocation-free in steady state (48 instances: layers, transitions, interrupts, IK, look-at, springs)', async (t) => {
  const r = await runProbe();
  t.diagnostic(`timings off: ${r.bytesPerUpdate.toFixed(1)} B per update (the boxed dt argument at the API boundary), ${r.gcs} GCs, retained ${r.retainedBytes} B`);
  assert.equal(r.gcs, 0, 'no garbage collection during 5000 updates');
  assert.ok(r.bytesPerUpdate < 48, `${r.bytesPerUpdate} B per update`);
  assert.ok(Math.abs(r.retainedBytes) < 64 * 1024, `retained ${r.retainedBytes}`);
  assert.ok(r.events > 0, 'events fired during the run');
  const timed = await runProbe('--timings');
  t.diagnostic(`timings on: ${timed.bytesPerUpdate.toFixed(1)} B per update (Node's performance.now allocates per call)`);
  assert.ok(Math.abs(timed.retainedBytes) < 64 * 1024, `retained ${timed.retainedBytes}`);
});
