// The particle frame allocates nothing per particle (ARCHITECTURE §1, §18): run the probe in a child process with
// --expose-gc (npm test does not pass it) and check the heap. The same frame with 8 times the spawns (every shape, the
// cone, bursts, an emitter following an instance) and with 4 times the particles of a sorted kind placed and sorted on
// the CPU allocates no more per frame: what is left, under two boxed numbers a frame, does not grow with the particles
// (0.5–7 B/frame measured on Node 26 once settled, at a load average of 20).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('./alloc-probe.ts', import.meta.url));

interface Probe { bytesPerFrame: number; settled: boolean; window: number; windows: number; retainedBytes: number; spawnedPerFrame: number; live: number; sorted: number }

function runProbe(env: Record<string, string>): Probe {
  const r = spawnSync(process.execPath, ['--expose-gc', probe], { encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop() as string);
}

test('spawning, uploading, sorting and drawing particles allocate nothing per particle', (t) => {
  const spawn = 'fire,sparks,burst,trail';
  const one = runProbe({ PROBE_KINDS: spawn, PROBE_API: '0', PROBE_SCALE: '1' });
  const eight = runProbe({ PROBE_KINDS: spawn, PROBE_API: '0', PROBE_SCALE: '8' });
  t.diagnostic(`spawn path: ${one.bytesPerFrame.toFixed(2)} B/frame at ${one.spawnedPerFrame.toFixed(1)} spawns a frame (${one.live} live), `
    + `${eight.bytesPerFrame.toFixed(2)} at ${eight.spawnedPerFrame.toFixed(1)} (${eight.live} live)`);
  assert.ok(eight.spawnedPerFrame > 7 * one.spawnedPerFrame && eight.live > 15000);
  // One boxed number is 16 B: 200 more spawns a frame allocating a byte each would show as 200.
  assert.ok(eight.bytesPerFrame < one.bytesPerFrame + 16, `${one.bytesPerFrame} → ${eight.bytesPerFrame} B/frame`);
  for (const r of [one, eight]) assert.ok(r.settled && r.bytesPerFrame < 32, `${r.bytesPerFrame} B/frame in window ${r.window} of ${r.windows}`);
  const sorted = runProbe({ PROBE_KINDS: 'smoke', PROBE_API: '0', PROBE_SCALE: '1' });
  const sorted4 = runProbe({ PROBE_KINDS: 'smoke', PROBE_API: '0', PROBE_SCALE: '4' });
  t.diagnostic(`sorted kind: ${sorted.bytesPerFrame.toFixed(2)} B/frame with ${sorted.sorted} sorted a frame, ${sorted4.bytesPerFrame.toFixed(2)} with ${sorted4.sorted}`);
  assert.ok(sorted4.sorted > 3 * sorted.sorted);
  assert.ok(sorted4.bytesPerFrame < sorted.bytesPerFrame + 16, `${sorted.bytesPerFrame} → ${sorted4.bytesPerFrame} B/frame`);
  for (const r of [sorted, sorted4]) assert.ok(r.settled && r.bytesPerFrame < 32, `${r.bytesPerFrame} B/frame in window ${r.window} of ${r.windows}`);
  for (const r of [one, eight, sorted, sorted4]) assert.ok(Math.abs(r.retainedBytes) < 128 * 1024, `retained ${r.retainedBytes}`);
});
