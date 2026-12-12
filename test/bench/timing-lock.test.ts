import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const moduleUrl = new URL('../../tools/bench/timing-lock.ts', import.meta.url).href;

test('timing locks exclude other checkouts and allow only the queue’s own children', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-timing-lock-'));
  const checkout = join(temp, 'another-checkout'), lock = join(temp, 'machine.lock');
  await mkdir(checkout);
  const acquire = `import { acquireTimingLock } from ${JSON.stringify(moduleUrl)}; acquireTimingLock(process.argv[1]);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
${acquire}
import { spawnSync } from 'node:child_process';
const direct = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(acquire)}, process.argv[1]], { encoding: 'utf8' });
if (direct.status !== 0) throw new Error(direct.stderr);
process.stdout.write('locked');
process.stdin.resume();
`, lock], { cwd: checkout, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  try {
    child.stdout.setEncoding('utf8');
    const ready = await Promise.race([once(child.stdout, 'data'), closed]);
    assert.deepEqual(ready, ['locked']);
    const contender = spawnSync(process.execPath, ['--input-type=module', '-e', acquire, lock], { cwd: temp, encoding: 'utf8' });
    assert.equal(contender.status, 1, contender.stderr);
    assert.match(contender.stderr, new RegExp(`Benchmark timing is locked.*PID ${child.pid}`));
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.equal(existsSync(lock), false);
    const later = spawnSync(process.execPath, ['--input-type=module', '-e', acquire, lock], { cwd: temp, encoding: 'utf8' });
    assert.equal(later.status, 0, later.stderr);
    assert.equal(existsSync(lock), false);
  } finally {
    child.stdin.destroy();
    await closed;
    await rm(temp, { recursive: true, force: true });
  }
});
