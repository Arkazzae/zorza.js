import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('./views-alloc-probe.ts', import.meta.url));

test('WebGPU temporal views allocate nothing per frame beyond the same views without the resolve', t => {
  const result = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 90_000 });
  t.diagnostic(result.stdout.trim());
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
