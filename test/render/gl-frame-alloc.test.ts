import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('./gl-frame-alloc-probe.ts', import.meta.url));

test('WebGL 2 with movers, display-space fog and shadows stays within the heap measurement noise', t => {
  const result = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 45_000 });
  t.diagnostic(result.stdout.trim());
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
