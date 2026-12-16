// The shader validation step must fail, not pass, when a validator is not installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./validate-shaders.ts', import.meta.url));

for (const [name, variable] of [['naga', 'NAGA'], ['glslangValidator', 'GLSLANG_VALIDATOR']] as const) {
  test(`a missing ${name} fails the validation`, () => {
    // A stand-in that accepts everything takes the place of the other validator, so only the missing one can fail.
    const env = { ...process.env, NAGA: 'true', GLSLANG_VALIDATOR: 'true', [variable]: '/nonexistent/zorza-no-validator' };
    const run = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
    assert.notEqual(run.status, 0, run.stdout);
    assert.match(run.stderr, /ENOENT/);
    assert.doesNotMatch(run.stdout, /^Validated/m);
  });
}
