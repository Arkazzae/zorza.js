import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const GPU_SAMPLE_MS = 100;
const GAMESCOPE_SAMPLE_MS = 1000;
const BUSY_GPU_PERCENT = 50;
const MIN_WORKING_CLOCK_RATIO = 0.90;
const MEASURED_PHASES = ['cpu', 'gpu', 'heap', 'load'] as const;

type MeasuredPhase = typeof MEASURED_PHASES[number];
export type ProbePhase = 'idle' | 'setup' | 'reference' | MeasuredPhase;
export type SmClocks = Record<number, number>;

interface GpuReading { index: number; smMHz: number | null; busyPercent: number | null }
export interface GpuSample extends GpuReading { atMs: number; phase: ProbePhase }
interface PressureReading { atMs: number; totalUs: number }

export interface LinuxTelemetry {
  gpu: { intervalMs: number; samples: GpuSample[]; error: string | null };
  cpuPressure: { before: PressureReading; after: PressureReading; stallPercent: number } | null;
  gamescope: { foreignPids: number[]; error: string | null };
  referenceSmMHz?: SmClocks;
}

export function parseNvidiaReading(line: string): GpuReading | null {
  const fields = line.split(',').map(field => field.trim());
  if (fields.length !== 3 || !/^\d+$/.test(fields[0])) return null;
  const [index, clock, utilization] = fields;
  const smMHz = /^\d+$/.test(clock) ? Number(clock) : 0;
  const busyPercent = /^\d+$/.test(utilization) ? Number(utilization) : NaN;
  return { index: Number(index), smMHz: smMHz > 0 ? smMHz : null, busyPercent: busyPercent <= 100 ? busyPercent : null };
}

export function parseCpuPressure(text: string): number | null {
  const match = /^some\s[^\n]*\btotal=(\d+)\b/m.exec(text);
  return match ? Number(match[1]) : null;
}

export function pressureBetween(before: PressureReading | null, after: PressureReading | null): LinuxTelemetry['cpuPressure'] {
  if (!before || !after || after.atMs <= before.atMs || after.totalUs < before.totalUs) return null;
  const stallPercent = (after.totalUs - before.totalUs) / ((after.atMs - before.atMs) * 10);
  return { before, after, stallPercent };
}

/** Any Gamescope outside the benchmark's process tree shares the machine with this launch. */
export function foreignGamescope(ps: string, ownerPid: number): number[] {
  const processes = new Map<number, { parent: number; command: string }>();
  for (const line of ps.split('\n')) {
    const fields = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)/.exec(line);
    if (fields) processes.set(Number(fields[1]), { parent: Number(fields[2]), command: /^[XZ]/.test(fields[3]) ? '' : fields[4] });
  }
  const belongsToOwner = (pid: number): boolean => {
    const seen = new Set<number>();
    while (pid && !seen.has(pid)) {
      if (pid === ownerPid) return true;
      seen.add(pid);
      pid = processes.get(pid)?.parent ?? 0;
    }
    return false;
  };
  return [...processes].filter(([pid, proc]) => proc.command === 'gamescope' && !belongsToOwner(pid)).map(([pid]) => pid);
}

function medianByGpu(samples: readonly GpuSample[], value: (sample: GpuSample) => number | null): SmClocks {
  const groups = new Map<number, number[]>();
  for (const sample of samples) {
    const n = value(sample);
    if (n === null) continue;
    const group = groups.get(sample.index);
    if (group) group.push(n);
    else groups.set(sample.index, [n]);
  }
  return Object.fromEntries([...groups].map(([index, group]) => {
    group.sort((a, b) => a - b);
    const middle = Math.floor(group.length / 2);
    const median = (group[middle] + group[Math.floor((group.length - 1) / 2)]) / 2;
    return [index, median];
  }));
}

const loadedClock = (sample: GpuSample): number | null => (sample.busyPercent ?? 0) >= BUSY_GPU_PERCENT ? sample.smMHz : null;

export function linuxIdleGpu(samples: readonly GpuSample[]): number | null {
  const medians = Object.values(medianByGpu(samples, sample => sample.phase === 'idle' ? sample.busyPercent : null));
  return medians.length ? Math.max(...medians) : null;
}

export function workingSmClocks(samples: readonly GpuSample[]): SmClocks {
  return medianByGpu(samples, sample => sample.phase === 'reference' ? loadedClock(sample) : null);
}

export function linuxDirtyReasons(telemetry: LinuxTelemetry): string[] {
  const reasons: string[] = [];
  const pids = telemetry.gamescope.foreignPids;
  if (pids.length) reasons.push(`concurrent Gamescope (PID ${pids.join(', ')})`);
  const samples = telemetry.gpu.samples;
  const localClocks = workingSmClocks(samples);
  for (const phase of MEASURED_PHASES) {
    const clocks = medianByGpu(samples, sample => sample.phase === phase ? loadedClock(sample) : null);
    for (const [index, measured] of Object.entries(clocks)) {
      const gpu = Number(index);
      const reference = Math.max(localClocks[gpu] ?? 0, telemetry.referenceSmMHz?.[gpu] ?? 0);
      if (measured < reference * MIN_WORKING_CLOCK_RATIO) {
        const ratio = (100 * measured / reference).toFixed(2);
        reasons.push(`GPU ${gpu} SM clock ${ratio} % of working clock during ${phase} (${measured} MHz vs ${reference} MHz)`);
      }
    }
  }
  return reasons;
}

interface LinuxProbe {
  mark(phase: ProbePhase): void;
  idleGpuPercent(): number | null;
  finish(): Promise<LinuxTelemetry>;
}

export function startLinuxProbe(): LinuxProbe {
  const start = performance.now();
  const atMs = (): number => Math.round(performance.now() - start);
  const readPressure = (): PressureReading | null => {
    try {
      const totalUs = parseCpuPressure(readFileSync('/proc/pressure/cpu', 'utf8'));
      return totalUs === null ? null : { atMs: atMs(), totalUs };
    } catch { return null; }
  };
  const before = readPressure();
  let phase: ProbePhase = 'idle', ending = false;
  const samples: GpuSample[] = [];
  let gpuError: string | null = null, stderr = '';
  const smi = spawn('nvidia-smi', ['--query-gpu=index,clocks.current.sm,utilization.gpu', '--format=csv,noheader,nounits', `--loop-ms=${GPU_SAMPLE_MS}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const output = createInterface({ input: smi.stdout });
  output.on('line', line => {
    const parsed = parseNvidiaReading(line);
    if (parsed && !ending) samples.push({ atMs: atMs(), phase, ...parsed });
  });
  smi.stderr.setEncoding('utf8').on('data', (data: string) => { stderr = (stderr + data).slice(-600); });
  smi.on('error', error => { gpuError = error.message; });
  const exited = new Promise<void>(resolve => smi.once('close', (code, signal) => {
    if (!ending && !gpuError) gpuError = stderr.trim() || `nvidia-smi stopped (${code ?? signal})`;
    resolve();
  }));

  const pids = new Set<number>();
  let gamescopeError: string | null = null;
  let pending: Promise<void> | null = null;
  const snapshotGamescope = (): Promise<void> => {
    pending ??= new Promise<void>(resolve => {
      execFile('ps', ['-A', '-o', 'pid=,ppid=,stat=,comm='], { timeout: 2000 }, (error, stdout) => {
        if (error) gamescopeError = error.message;
        else for (const pid of foreignGamescope(stdout, process.pid)) pids.add(pid);
        resolve();
      });
    }).finally(() => { pending = null; });
    return pending;
  };
  void snapshotGamescope();
  const timer = setInterval(() => { void snapshotGamescope(); }, GAMESCOPE_SAMPLE_MS).unref();

  return {
    mark(next) { phase = next; },
    idleGpuPercent: () => linuxIdleGpu(samples),
    async finish() {
      clearInterval(timer);
      const pressure = pressureBetween(before, readPressure());
      ending = true;
      smi.kill();
      const stopped = await Promise.race([exited.then(() => true), sleep(1000, false, { ref: false })]);
      if (!stopped) {
        smi.kill('SIGKILL');
        smi.unref();
        gpuError ??= 'nvidia-smi did not stop';
      }
      output.close();
      smi.stdout.destroy();
      smi.stderr.destroy();
      await snapshotGamescope();
      const noClocks = !samples.some(sample => sample.smMHz !== null);
      return {
        gpu: { intervalMs: GPU_SAMPLE_MS, samples, error: gpuError ?? (noClocks ? stderr.trim() || 'no nvidia-smi SM clocks' : null) },
        cpuPressure: pressure,
        gamescope: { foreignPids: [...pids].sort((a, b) => a - b), error: gamescopeError },
      };
    },
  };
}
