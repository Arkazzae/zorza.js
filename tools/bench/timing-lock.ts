import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';

/** Shared by Linux and Mac timing processes, regardless of checkout or per-user TMPDIR. */
export const TIMING_LOCK = '/tmp/zorzajs-bench-timing.lock';
const TOKEN = 'ZORZA_BENCH_TIMING_TOKEN';

function owner(path: string): { pid: number; token: string } | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Hold the lock for this process. A direct timing child of the queue borrows its parent's lock. */
export function acquireTimingLock(path = TIMING_LOCK): void {
  const running = owner(path);
  if (running?.pid === process.ppid && running.token && running.token === process.env[TOKEN]) return;
  const token = randomUUID();
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, token }) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const pid = owner(path)?.pid;
    throw new Error(`Benchmark timing is locked at ${path}${pid ? ` (PID ${pid})` : ''}. Remove a stale lock only after its runner and browsers have exited.`);
  }
  process.env[TOKEN] = token;
  process.once('exit', () => {
    const current = owner(path);
    if (current?.pid === process.pid && current.token === token) unlinkSync(path);
  });
}
