// Chrome's start (tools/cdp.ts) against fake browser executables: one that exits at once, one killed by a signal,
// one that never writes DevToolsActivePort, one that writes it late, and one that fails only its first start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { BrowserStartError, connectToChrome, profileProcesses, removeProfile, startChrome, startFailureLine, stderrTail, stopChrome } from '../../tools/cdp.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { startFakeCdp, type FakeCdp } from './fake-cdp.ts';

// The fake takes Chrome's --user-data-dir and behaves as FAKE_MODE says. A file `started` in its state directory
// counts the starts, so `flaky` can fail the first one only.
const FAKE = `#!/bin/sh
profile=""
for arg in "$@"; do case "$arg" in --user-data-dir=*) profile="\${arg#--user-data-dir=}" ;; esac; done
echo "fake chrome: starting in $profile" >&2
echo x >> "$FAKE_STATE/started"
case "$FAKE_MODE" in
  exit) echo "fake chrome: cannot open display" >&2; exit 7 ;;
  signal) kill -SEGV $$; sleep 5 ;;
  never) touch "$profile/stale"; exec sleep 30 ;;
  helper)
    # A child that keeps writing into the profile for a second after the browser has gone, as Chrome's helpers do.
    ( i=0; while [ $i -lt 10 ]; do mkdir -p "$profile/Default/late$i"; echo x > "$profile/Default/late$i/f"; i=$((i + 1)); sleep 0.1; done ) &
    printf '%s\\n/devtools/browser/fake-id\\n' "$FAKE_PORT" > "$profile/DevToolsActivePort"; exec sleep 30 ;;
  late) sleep 1; printf '%s\\n/devtools/browser/fake-id\\n' "$FAKE_PORT" > "$profile/DevToolsActivePort"; exec sleep 30 ;;
  flaky)
    if [ "$(wc -l < "$FAKE_STATE/started")" -le 1 ]; then touch "$profile/stale"; exec sleep 30; fi
    if [ -e "$profile/stale" ]; then echo "fake chrome: the profile was not emptied" >&2; exit 9; fi
    printf '%s\\n/devtools/browser/fake-id\\n' "$FAKE_PORT" > "$profile/DevToolsActivePort"; exec sleep 30 ;;
esac
`;

interface Fixture { dir: string; fake: string; cdp: FakeCdp; spawned: ChildProcess[] }

async function fixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'zorza-cdp-start-'));
  const fake = join(dir, 'fake-chrome.sh');
  await writeFile(fake, FAKE);
  await chmod(fake, 0o755);
  const cdp = await startFakeCdp(() => ({}));
  return { dir, fake, cdp, spawned: [] };
}

async function done(f: Fixture): Promise<void> {
  for (const p of f.spawned) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  await f.cdp.close();
  await rm(f.dir, { recursive: true, force: true });
}

function spawner(f: Fixture, mode: string, profile: string, file = f.fake): () => ChildProcess {
  return () => {
    const p = spawn(file, ['--remote-debugging-port=0', `--user-data-dir=${profile}`], {
      stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, FAKE_MODE: mode, FAKE_PORT: String(f.cdp.port), FAKE_STATE: f.dir },
    });
    f.spawned.push(p);
    return p;
  };
}

async function gone(p: ChildProcess): Promise<void> {
  if (p.exitCode === null && p.signalCode === null) await once(p, 'exit');
}

test('a browser that exits at once fails at once, with its exit code and stderr', async () => {
  const f = await fixture();
  try {
    const profile = join(f.dir, 'profile');
    const error = (await startChrome(spawner(f, 'exit', profile), profile, { limitMs: 20000 }).then(() => null, e => e)) as BrowserStartError;
    assert.ok(error instanceof BrowserStartError);
    assert.equal(error.failure, 'exited');
    assert.equal(error.attempts.length, 2, 'an exit is retried once');
    assert.deepEqual(error.attempts.map(a => a.exitCode), [7, 7]);
    assert.ok(error.attempts.every(a => a.ms < 10000), `both attempts end long before the limit: ${JSON.stringify(error.attempts)}`);
    assert.match(error.message, /^Chrome did not start: .*exited with code 7, signal none/);
    assert.match(error.message, /fake chrome: cannot open display/);
    assert.match(error.message, /second of two attempts/);
  } finally { await done(f); }
});

test('a browser killed by a signal reports the signal', async () => {
  const f = await fixture();
  try {
    const profile = join(f.dir, 'profile');
    const p = spawner(f, 'signal', profile)();
    const error = await connectToChrome(p, profile, { limitMs: 20000 }).then(() => null, e => e) as BrowserStartError;
    assert.equal(error.failure, 'exited');
    assert.equal(error.attempts[0].signal, 'SIGSEGV');
    assert.match(error.message, /signal SIGSEGV/);
  } finally { await done(f); }
});

test('a browser that never writes its port fails at the limit and is killed', async () => {
  const f = await fixture();
  try {
    const profile = join(f.dir, 'profile');
    const p = spawner(f, 'never', profile)();
    const began = performance.now();
    const error = await connectToChrome(p, profile, { limitMs: 1000 }).then(() => null, e => e) as BrowserStartError;
    const ms = performance.now() - began;
    assert.equal(error.failure, 'timeout');
    assert.ok(ms >= 1000, `waited ${ms} ms`);
    assert.match(error.message, /no DevToolsActivePort .* within 1\.0 s .*still running/);
    assert.match(error.stderrTail, /fake chrome: starting/);
    await gone(p);
    assert.equal(p.signalCode, 'SIGKILL');
    assert.ok(p.stderr?.destroyed, 'stderr is closed');
  } finally { await done(f); }
});

test('a browser that writes its port late is connected and timed', async () => {
  const f = await fixture();
  try {
    const profile = join(f.dir, 'profile');
    const chrome = await startChrome(spawner(f, 'late', profile), profile, { limitMs: 20000 });
    assert.equal(chrome.attempts.length, 1);
    assert.ok(chrome.startMs >= 900, `start ${chrome.startMs} ms after a 1 s sleep`);
    assert.equal(chrome.attempts[0].ms, chrome.startMs);
    assert.equal(f.cdp.connections.opened, 1);
    chrome.cdp.close();
  } finally { await done(f); }
});

test('a start is retried once, printed, with an empty profile; a page never is', async () => {
  const f = await fixture();
  try {
    const profile = join(f.dir, 'profile');
    const lines: string[] = [];
    const chrome = await startChrome(spawner(f, 'flaky', profile), profile, { limitMs: 1500, log: line => lines.push(line) });
    assert.equal(chrome.attempts.length, 2);
    assert.deepEqual(chrome.attempts.map(a => a.ok), [false, true]);
    assert.equal(chrome.attempts[0].failure, 'timeout');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^Chrome did not start: .*; starting it once more with an empty profile$/);
    assert.equal(f.spawned.length, 2);
    assert.notEqual(f.spawned[0].exitCode ?? f.spawned[0].signalCode, null, 'the first process has exited before the second starts');
    assert.deepEqual((await readdir(profile)).sort(), ['DevToolsActivePort']);
    chrome.cdp.close();
  } finally { await done(f); }
});

test('two failed starts end in one error naming both, and no process is left', async () => {
  const f = await fixture();
  try {
    const profile = join(f.dir, 'profile');
    const lines: string[] = [];
    const error = await startChrome(spawner(f, 'never', profile), profile, { limitMs: 700, log: line => lines.push(line) }).then(() => null, e => e) as BrowserStartError;
    assert.ok(error instanceof BrowserStartError);
    assert.deepEqual(error.attempts.map(a => a.failure), ['timeout', 'timeout']);
    assert.equal(lines.length, 1);
    assert.match(error.message, /the first: no DevTools port after/);
    for (const p of f.spawned) await gone(p);
    assert.equal(f.spawned.length, 2);
  } finally { await done(f); }
});

test('a missing executable is not retried', async () => {
  const f = await fixture();
  try {
    const profile = join(f.dir, 'profile');
    const error = await startChrome(spawner(f, 'late', profile, join(f.dir, 'no-such-chrome')), profile, { limitMs: 20000 }).then(() => null, e => e) as BrowserStartError;
    assert.equal(error.failure, 'spawn');
    assert.equal(error.attempts.length, 1);
    assert.match(error.message, /could not be run: .*ENOENT/);
  } finally { await done(f); }
});

test('a start failure is one line, a GitHub error annotation on Actions', () => {
  const saved = process.env.GITHUB_ACTIONS;
  try {
    delete process.env.GITHUB_ACTIONS;
    assert.equal(startFailureLine('2d-check webgpu', 'Chrome did not start: x\nstderr'), 'DID NOT START 2d-check webgpu: Chrome did not start: x');
    process.env.GITHUB_ACTIONS = 'true';
    assert.equal(startFailureLine('replay', 'Chrome did not start: 100% gone\nstderr'),
      '::error title=Chrome did not start::replay: Chrome did not start: 100%25 gone');
  } finally {
    if (saved === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = saved;
  }
  assert.equal(stderrTail('a\nb\nc\n', 2), 'b\nc');
});

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

test('a helper that writes after the browser died outlives a plain kill and refills the profile', async () => {
  const f = await fixture();
  try {
    const profile = join(f.dir, 'profile');
    const chrome = await startChrome(spawner(f, 'helper', profile), profile, { limitMs: 20000 });
    chrome.cdp.close();
    chrome.proc.kill('SIGKILL');
    await gone(chrome.proc);
    // The removal itself may lose the race (ENOTEMPTY); either way the helper writes on.
    await rm(profile, { recursive: true, force: true }).catch(() => {});
    await sleep(400);
    assert.equal(await exists(profile), true, 'the helper wrote into the removed profile again');
    assert.ok(profileProcesses(profile).length > 0, 'the helper still runs');
  } finally {
    await stopChrome(f.spawned[0], join(f.dir, 'profile'));
    await done(f);
  }
});

test('stopChrome ends the helpers before the profile goes, so it stays gone', async () => {
  const f = await fixture();
  try {
    const profile = join(f.dir, 'profile');
    const chrome = await startChrome(spawner(f, 'helper', profile), profile, { limitMs: 20000 });
    await sleep(150);
    await stopChrome(chrome.proc, profile, chrome.cdp, 500);
    assert.deepEqual(profileProcesses(profile), []);
    assert.equal(await removeProfile(profile), true);
    await sleep(1200);
    assert.equal(await exists(profile), false);
  } finally { await done(f); }
});

test('a profile that cannot be removed is a warning with its path, not a failure', async () => {
  const f = await fixture();
  const locked = join(f.dir, 'locked');
  const profile = join(locked, 'profile');
  await mkdir(join(profile, 'Default'), { recursive: true });
  await chmod(locked, 0o555);
  const write = process.stderr.write;
  let warned = '';
  process.stderr.write = ((chunk: string) => { warned += chunk; return true; }) as typeof process.stderr.write;
  try {
    assert.equal(await removeProfile(profile), false);
  } finally {
    process.stderr.write = write;
    await chmod(locked, 0o755);
    await done(f);
  }
  assert.match(warned, new RegExp(`^warning: could not remove the browser profile ${profile}: `));
});
