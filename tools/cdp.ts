import { spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

interface CdpEvent {
  method: string;
  sessionId?: string;
  params: Record<string, any>;
}

interface CdpReply {
  id: number;
  result?: Record<string, any>;
  error?: { message: string };
}

interface PendingCommand {
  method: string;
  timer?: ReturnType<typeof setTimeout>;
  resolve(value: Record<string, any>): void;
  reject(error: Error): void;
}

export class Cdp {
  private socket: WebSocket;
  /** How long a command without a limit of its own waits for its reply; unset, it waits as long as the connection lasts. */
  replyLimitMs?: number;
  private nextId = 0;
  private pending = new Map<number, PendingCommand>();
  private listeners = new Set<(event: CdpEvent) => void>();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.onmessage = event => {
      const message = JSON.parse(String(event.data)) as CdpReply | CdpEvent;
      if ('id' in message) {
        const request = this.pending.get(message.id);
        if (!request) return;
        this.pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
        else request.resolve(message.result ?? {});
      } else {
        for (const listener of this.listeners) listener(message);
      }
    };
    socket.onclose = () => {
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error(`${request.method}: DevTools connection closed`));
      }
      this.pending.clear();
      this.listeners.clear();
    };
  }

  static connect(url: string, signal?: AbortSignal): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const socket = new WebSocket(url);
      function abort(): void {
        socket.close();
        reject(signal?.reason);
      }
      function failed(): void {
        signal?.removeEventListener('abort', abort);
        reject(new Error(`cannot connect to DevTools at ${url}`));
      }
      signal?.addEventListener('abort', abort, { once: true });
      socket.onopen = () => {
        signal?.removeEventListener('abort', abort);
        resolve(new Cdp(socket));
      };
      socket.onerror = failed;
      socket.onclose = failed;
    });
  }

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = this.replyLimitMs): Promise<Record<string, any>> {
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error(`${method}: DevTools connection closed`);
    const id = ++this.nextId;
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no DevTools reply within ${timeoutMs} ms`));
      }, timeoutMs).unref();
      this.pending.set(id, { method, timer, resolve, reject });
    });
  }

  /** The methods that still wait for their reply, oldest first. */
  waiting(): string[] {
    return [...this.pending.values()].map(command => command.method);
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Closes the connection only: a browser this process did not start keeps running. */
  close(): void {
    this.socket.close();
  }
}

/**
 * How long Chrome may take to write DevToolsActivePort. On GitHub's hosted ubuntu-24.04 runner (64 browser-smoke jobs,
 * 2026-12-15/16) the first launch of a job took up to 20 s from the replay step's Node line to its result, start and
 * 17 scenes together, and 10 launches did not write the file within the former 15 s while Chrome was still running.
 * The time from spawn to the file was not logged then, so 60 s is three times the largest bound seen, not a fitted tail:
 * every launch now reports `startMs`, and the CI logs carry it.
 */
export const CHROME_START_LIMIT_MS = 60_000;

/** The exit status of a tool whose browser did not start (EX_TEMPFAIL): apart from 1, a failed check. */
export const BROWSER_DID_NOT_START = 75;

/** How a start failed: the process could not be spawned, exited first, or did not write its port in time. */
export type StartFailure = 'spawn' | 'exited' | 'timeout';

export interface StartAttempt {
  ok: boolean;
  /** Milliseconds from the call to a connected DevTools socket, or to the failure. */
  ms: number;
  failure?: StartFailure;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
}

/** A browser that did not start, as distinct from a check that failed in one that did. */
export class BrowserStartError extends Error {
  readonly failure: StartFailure;
  readonly attempts: StartAttempt[];
  readonly stderrTail: string;
  constructor(message: string, failure: StartFailure, attempts: StartAttempt[], stderrTail: string) {
    super(message);
    this.name = 'BrowserStartError';
    this.failure = failure;
    this.attempts = attempts;
    this.stderrTail = stderrTail;
  }
}

/** The last lines of a process's stderr, for an error that has to say why it stopped. */
export function stderrTail(text: string, lines = 40, chars = 6000): string {
  return text.trimEnd().split('\n').slice(-lines).join('\n').slice(-chars);
}

/**
 * Waits for Chrome, spawned with `--remote-debugging-port=0 --user-data-dir=<profile>`, to write its debugger port and
 * browser WebSocket path into the profile, and connects. Fails at once when the process exits or cannot be spawned, and
 * after `limitMs` of monotonic time otherwise; on any failure the process is killed (SIGKILL) and its stderr closed.
 * The caller still owns the profile directory.
 */
export async function connectToChrome(proc: ChildProcess, profile: string, options: { limitMs?: number } = {}): Promise<{ cdp: Cdp; stderr: () => string; startMs: number }> {
  const limitMs = options.limitMs ?? CHROME_START_LIMIT_MS;
  const began = performance.now();
  let stderr = '';
  let stderrDone = proc.stderr === null;
  proc.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-20000); });
  proc.stderr?.once('close', () => { stderrDone = true; });
  let spawnError: Error | undefined;
  // An exit or spawn error ends the wait at once instead of at the next poll.
  const ended = new Promise<void>(resolve => {
    proc.once('error', error => { spawnError = error; resolve(); });
    proc.once('exit', () => resolve());
  });
  const portFile = join(profile, 'DevToolsActivePort');
  const seconds = (ms: number): string => (ms / 1000).toFixed(1);
  const fail = async (failure: StartFailure, describe: () => string): Promise<never> => {
    const ms = performance.now() - began;
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    // The exit event can come before the last stderr bytes; a crash handler can hold the pipe open, so wait briefly.
    for (let i = 0; i < 10 && !stderrDone; i++) await sleep(20);
    proc.stderr?.destroy();
    const tail = stderrTail(stderr);
    const attempt: StartAttempt = { ok: false, ms: Math.round(ms), failure, exitCode: proc.exitCode, signal: proc.signalCode };
    throw new BrowserStartError(`${describe()}${tail ? `\n${tail}` : ''}`, failure, [attempt], tail);
  };
  while (true) {
    if (spawnError) {
      const error = spawnError;
      return fail('spawn', () => `Chrome did not start: ${proc.spawnfile} could not be run: ${error.message}`);
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      const code = proc.exitCode, signal = proc.signalCode;
      return fail('exited', () => `Chrome did not start: ${proc.spawnfile} exited with code ${code}, signal ${signal ?? 'none'}, after ${seconds(performance.now() - began)} s`);
    }
    const endpoint = await readFile(portFile, 'utf8').catch(() => '');
    const [port, path] = endpoint.trim().split('\n');
    if (port && path) {
      const left = limitMs - (performance.now() - began);
      try {
        const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`, AbortSignal.timeout(Math.max(1, Math.ceil(left))));
        return { cdp, stderr: () => stderr, startMs: Math.round(performance.now() - began) };
      } catch (error) {
        return fail('timeout', () => `Chrome did not start: no DevTools connection at port ${port} within ${seconds(limitMs)} s (${proc.spawnfile}): ${(error as Error)?.message ?? error}`);
      }
    }
    if (performance.now() - began >= limitMs) {
      return fail('timeout', () => `Chrome did not start: no DevToolsActivePort in ${profile} within ${seconds(limitMs)} s (${proc.spawnfile}, still running)`);
    }
    await Promise.race([sleep(50), ended]);
  }
}

export interface ChromeStart {
  proc: ChildProcess;
  cdp: Cdp;
  stderr: () => string;
  /** The successful attempt's start time, in milliseconds. */
  startMs: number;
  /** One entry per attempt, the last one successful. */
  attempts: StartAttempt[];
  profile: string;
}

/**
 * Starts Chrome through `spawnChrome` (which passes `--user-data-dir=<profile>`) and connects. A start that exits or
 * times out is tried once more, after the first process has exited and with the profile emptied, and `log` says so;
 * a spawn error is not retried. Pages and checks are never retried here, only the start.
 */
export async function startChrome(spawnChrome: () => ChildProcess, profile: string,
  options: { limitMs?: number; log?: (line: string) => void } = {}): Promise<ChromeStart> {
  const attempts: StartAttempt[] = [];
  for (let attempt = 1; ; attempt++) {
    await mkdir(profile, { recursive: true });
    const proc = spawnChrome();
    try {
      const { cdp, stderr, startMs } = await connectToChrome(proc, profile, options);
      attempts.push({ ok: true, ms: startMs });
      return { proc, cdp, stderr, startMs, attempts, profile };
    } catch (error) {
      if (!(error instanceof BrowserStartError)) {
        proc.kill('SIGKILL');
        throw error;
      }
      attempts.push(...error.attempts);
      await stopChrome(proc, profile);
      if (attempt === 2 || error.failure === 'spawn') {
        throw new BrowserStartError(attempt === 2 ? `${error.message}\n(second of two attempts; the first: ${describeAttempt(attempts[0])})` : error.message,
          error.failure, attempts, error.stderrTail);
      }
      options.log?.(`${error.message.split('\n')[0]}; starting it once more with an empty profile`);
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}

function describeAttempt(a: StartAttempt): string {
  return a.failure === 'exited' ? `exited with code ${a.exitCode}, signal ${a.signal ?? 'none'}, after ${(a.ms / 1000).toFixed(1)} s`
    : a.failure === 'timeout' ? `no DevTools port after ${(a.ms / 1000).toFixed(1)} s` : 'could not be run';
}

/**
 * One line for a browser that did not start, apart from failed checks. On GitHub Actions it is an error annotation
 * titled "Chrome did not start", so the job's summary names it.
 */
export function startFailureLine(what: string, message: string): string {
  const first = message.split('\n')[0];
  if (process.env.GITHUB_ACTIONS !== 'true') return `DID NOT START ${what}: ${first}`;
  const escape = (text: string): string => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return `::error title=Chrome did not start::${escape(`${what}: ${first}`)}`;
}

/**
 * Processes whose command line names `profile`: a Chrome's helpers (renderer, GPU, network, crash handler) carry its
 * --user-data-dir, and an Xvfb from tools/chrome-xvfb.sh its authority file there. A profile from mkdtemp is unique to
 * one launch, so these are that launch's own processes.
 */
export function profileProcesses(profile: string): number[] {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' });
  const pids: number[] = [];
  for (const line of (ps.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m && Number(m[1]) !== process.pid && m[2].includes(profile)) pids.push(Number(m[1]));
  }
  return pids;
}

/**
 * Ends a Chrome this process started and everything it left behind, and waits for them: Browser.close over DevTools
 * when connected, SIGKILL if the browser has not exited after `graceMs`, then SIGKILL to every process that still
 * names the profile until none is left (at most 5 s). Only then can the profile be removed: helpers outlive the
 * browser for a moment and keep writing into it.
 */
export async function stopChrome(proc: ChildProcess, profile: string, cdp?: Pick<Cdp, 'send' | 'close'>, graceMs = 5000): Promise<void> {
  if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
    const gone = once(proc, 'exit').then(() => true, () => true);
    // The DevTools socket can close before the reply.
    cdp?.send('Browser.close', {}, undefined, graceMs).catch(() => {});
    if (!cdp || !await Promise.race([gone, sleep(graceMs, false, { ref: false })])) {
      proc.kill('SIGKILL');
      await Promise.race([gone, sleep(5000, false, { ref: false })]);
    }
  }
  cdp?.close();
  // Chrome's crash handler can hold our end of stderr open.
  proc.stderr?.destroy();
  for (let i = 0; i < 50; i++) {
    const left = profileProcesses(profile);
    if (left.length === 0) return;
    for (const pid of left) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    await sleep(100);
  }
}

/**
 * Removes a browser profile (or the directory holding one), retrying while a late write races the removal. A profile
 * that still cannot be removed is a warning on stderr with its path, never a failed check: the result says which.
 */
export async function removeProfile(path: string): Promise<boolean> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    return true;
  } catch (error) {
    process.stderr.write(`warning: could not remove the browser profile ${path}: ${(error as Error).message}\n`);
    return false;
  }
}
