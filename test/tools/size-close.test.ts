import { strict as assert } from 'node:assert';
import { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeSizeBrowser } from '../../tools/size.ts';

// No process is spawned. A real ChildProcess event emitter lets the test decide when Chrome exits.
function browser() {
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  const proc = Object.assign(new ChildProcess(), {
    pid: 123,
    kill(signal?: NodeJS.Signals | number) { signals.push(signal); return true; },
  });
  return { proc, signals };
}

test('size leaves the profile available for the last Chrome write until browser exit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zorza-size-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile');
  await mkdir(join(profile, 'Default'), { recursive: true });
  const { proc, signals } = browser();
  const commands: string[] = [];
  const done = closeSizeBrowser(proc, profile, {
    async send(method) { commands.push(method); return {}; },
    close() { commands.push('disconnect'); },
  });
  try {
    await writeFile(join(profile, 'Default', 'Preferences'), 'last write');
    assert.deepEqual(commands, ['Browser.close']);
    assert.ok(existsSync(profile));
  } finally {
    proc.emit('exit', 0, null);
    await done;
  }
  assert.deepEqual(commands, ['Browser.close', 'disconnect']);
  assert.deepEqual(signals, []);
  assert.ok(!existsSync(profile));
  assert.ok(existsSync(dir));
});

test('size waits for SIGKILL to take effect and propagates a persistent profile error', async () => {
  const { proc, signals } = browser();
  const busy = Object.assign(new Error('profile still busy'), { code: 'ENOTEMPTY' });
  let removed = false;
  const done = closeSizeBrowser(proc, 'own-profile', undefined, async (path, options) => {
    removed = true;
    assert.equal(path, 'own-profile');
    assert.ok(options?.recursive && options.maxRetries && options.maxRetries <= 5 && options.retryDelay);
    throw busy;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(signals, ['SIGKILL']);
  assert.equal(removed, false);
  proc.emit('exit', null, 'SIGKILL');
  await assert.rejects(done, error => error === busy);
  assert.equal(removed, true);
});

test('size keeps a live profile if the killed process never exits', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { proc, signals } = browser();
  const done = closeSizeBrowser(proc, 'own-profile', undefined, async () => assert.fail('still running'));
  t.mock.timers.tick(10_000);
  await assert.rejects(done, /Chrome did not exit/);
  assert.deepEqual(signals, ['SIGKILL']);
});

test('size falls back to SIGKILL when DevTools stops responding', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { proc, signals } = browser();
  let removed = false;
  const done = closeSizeBrowser(proc, 'own-profile', {
    send: () => new Promise(() => {}),
    close() {},
  }, async () => { removed = true; });
  assert.deepEqual(signals, []);
  t.mock.timers.tick(3000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(signals, ['SIGKILL']);
  assert.equal(removed, false);
  proc.emit('exit', null, 'SIGKILL');
  await done;
  assert.equal(removed, true);
});

test('size never signals a browser that already exited', async () => {
  const { proc, signals } = browser();
  Object.assign(proc, { exitCode: 0 });
  let removed = false;
  await closeSizeBrowser(proc, 'own-profile', undefined, async () => { removed = true; });
  assert.deepEqual(signals, []);
  assert.equal(removed, true);
});
