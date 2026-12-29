import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runProbe } from '../support/probe-process.ts';

test('stepping and writing cloth allocates nothing that stays, and next to nothing at all', async () => {
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = await runProbe([...flags, join(dirname(fileURLToPath(import.meta.url)), 'alloc-probe.ts')]);
  assert.equal(run.status, 0, run.stderr || run.signal || 'cloth allocation probe failed');
  const bytes = JSON.parse(run.stdout.trim()) as Record<string, number>;
  // Numbers a function V8 did not inline hands back can be boxed now and then; a query that boxed its numbers would
  // show as thousands of bytes, a leak or an array a frame as far more.
  for (const [wall, perStep] of Object.entries(bytes)) assert.ok(perStep < 128, `${wall}: ${perStep.toFixed(0)} bytes a step`);
});
