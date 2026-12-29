import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runProbe } from '../support/probe-process.ts';

const probe = fileURLToPath(new URL('./gl-frame-alloc-probe.ts', import.meta.url));

test('WebGL 2 with movers, display-space fog and shadows stays within the heap measurement noise', async t => {
  for (const args of [[probe], [probe, '--poses'], [probe, '--lamps']]) {
    const result = await runProbe(args);
    t.diagnostic(result.stdout.trim());
    assert.equal(result.status, 0, result.stderr);
  }
});
