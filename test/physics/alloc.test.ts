import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'alloc-scenes.ts');

test('stepping running scenes does not allocate or grow the heap', () => {
  // Synchronous optimisation makes when V8 optimises depend on the number of
  // steps run, not on how busy the machine is, so other load cannot change the result.
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = spawnSync(process.execPath, [...flags, script], { encoding: 'utf8', env: { ...process.env, WARMUP: '3000', WINDOWS: '6', STEPS_PER_WINDOW: '250' }, timeout: 600000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  const results = JSON.parse(run.stdout.trim().split('\n').pop()!) as Record<string, { windows: number[]; stepsPerWindow: number; discarded: number; retained: number }>;
  for (const [name, r] of Object.entries(results)) {
    assert.ok(r.windows.length >= 3, `${name}: only ${r.windows.length} windows without a collection (${r.discarded} discarded)`);
    const rates = r.windows.map(b => b / r.stepsPerWindow).sort((a, b) => a - b);
    // The step code allocates nothing itself. A window where V8 re-optimises a
    // rarely taken branch can show some boxing, so the best window must be
    // (nearly) zero and the median small.
    assert.ok(rates[0] < 32, `${name}: best window allocated ${rates[0].toFixed(1)} bytes per step (${rates.map(x => x.toFixed(0)).join(', ')})`);
    assert.ok(rates[rates.length >> 1] < 128, `${name}: median window allocated ${rates[rates.length >> 1].toFixed(1)} bytes per step (${rates.map(x => x.toFixed(0)).join(', ')})`);
    assert.ok(r.retained < 64 * 1024, `${name}: heap grew by ${r.retained} bytes`);
  }
});
