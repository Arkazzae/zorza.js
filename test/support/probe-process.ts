import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';

// Set in a probe's environment by runProbe: the probe then reports its progress on stderr, each line marked.
const PROGRESS = 'ZORZA_PROBE_PROGRESS';
const MARK = '#zorza-probe-progress ';

export interface ProbeRun {
  /** Exit code, or null when the process ended on a signal. */
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  /** What the probe wrote to stderr without its progress lines, and why it was killed if it was. */
  readonly stderr: string;
  /** Whether the probe exceeded its startup or progress deadline. */
  readonly stalled: boolean;
  /** Its progress lines, the last ones. */
  readonly progress: readonly string[];
}

/**
 * Tells the test that runs this probe in a process of its own that the probe is still making progress: one line on
 * stderr, written at once (a stream would hold it until the probe's loop yields). Nothing when the probe runs alone.
 */
export function reportProbeProgress(what: string): void {
  if (process.env[PROGRESS]) writeSync(2, `${MARK}${what}\n`);
}

/**
 * Runs `node ...args` in a process of its own and collects its output. A loaded machine stretches a probe to many times
 * what it takes alone, so the run as a whole has no time limit; its silences do. The probe reports progress (the frame
 * allocation windows report each window), any output counts as progress, and a probe that goes `idleMs` without any has
 * hung, or spends that long on one step, and is killed: its stderr then says so and quotes its last progress lines.
 */
export function runProbe(
  args: readonly string[], options: { env?: NodeJS.ProcessEnv; idleMs?: number; startupMs?: number } = {},
): Promise<ProbeRun> {
  const idleMs = options.idleMs ?? 120_000;
  // Loading Node and the TS module graph can outlast a deliberately short test interval.
  // Any output ends the boot allowance, including ordinary stdout and stderr.
  const startupMs = options.startupMs ?? idleMs;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...options.env, [PROGRESS]: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', stalled = false, heard = performance.now(), limit = startupMs;
    const progress = (): void => { heard = performance.now(); limit = idleMs; };
    // When the timer fires, what the probe wrote meanwhile may still wait to be read (a process that was not running
    // while the machine was loaded runs its timers first on waking): it is read before the silence is measured.
    const listen = (): void => {
      setImmediate(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const quiet = performance.now() - heard;
        // Poll at most one idle interval apart so first output can shorten the deadline immediately.
        if (quiet < limit) timer = setTimeout(listen, Math.min(limit - quiet, idleMs));
        else { stalled = true; child.kill('SIGKILL'); }
      });
    };
    let timer = setTimeout(listen, Math.min(startupMs, idleMs));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; progress(); });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; progress(); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      const lines = stderr.split('\n');
      const progress = lines.filter(line => line.startsWith(MARK)).slice(-3).map(line => line.slice(MARK.length));
      let text = lines.filter(line => !line.startsWith(MARK)).join('\n');
      if (stalled) text += `\nkilled after ${limit / 1000} s without progress; last progress: ${progress.join(' / ') || 'none'}`;
      resolve({ status, signal, stdout, stderr: text, stalled, progress });
    });
  });
}
