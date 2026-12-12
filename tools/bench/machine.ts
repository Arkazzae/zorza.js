import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { median, round } from './stats.ts';

/** Thermal or power limits the OS reports (macOS pmset), or null when none. */
export function powerLimits(): string | null {
  if (process.platform !== 'darwin') return null;
  const t = spawnSync('pmset', ['-g', 'therm'], { encoding: 'utf8' }).stdout ?? '';
  const b = spawnSync('pmset', ['-g', 'batt'], { encoding: 'utf8' }).stdout ?? '';
  const g = spawnSync('pmset', ['-g'], { encoding: 'utf8' }).stdout ?? '';
  const out: string[] = [];
  const speed = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(t);
  if (speed && Number(speed[1]) < 100) out.push(`CPU speed limited to ${speed[1]} %`);
  if (/thermal warning level\s*[:=]\s*[1-9]/i.test(t)) out.push('thermal warning');
  if (/Battery Power/.test(b)) out.push('on battery');
  if (/lowpowermode\s+1/.test(g)) out.push('low power mode');
  return out.length ? out.join(', ') : null;
}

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

/** A card's load as amdgpu reports it (/sys/class/drm/cardN/device/gpu_busy_percent): 0–100, or null. */
export function parseDrmBusy(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n <= 100 ? n : null;
}

/** The GPUs among /sys/class/drm's entries (card0, card1, …, not their connectors such as card0-DP-1), by index. */
export function drmCards(entries: readonly string[]): number[] {
  return entries.map(entry => /^card(\d+)$/.exec(entry)).filter((m): m is RegExpExecArray => m !== null).map(m => Number(m[1])).sort((a, b) => a - b);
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

export const RELEASE_PROFILE_ENV = 'ZORZA_RELEASE_PROFILE';

/** The h3 release lane requires working CPU-pressure, GPU-load and process telemetry for both cards. */
export function linuxQualificationReasons(telemetry?: LinuxTelemetry, cards?: readonly number[], timed = false): string[] {
  const reasons: string[] = [];
  if (!telemetry) return ['missing Linux timing telemetry'];
  const pressure = telemetry.cpuPressure?.stallPercent;
  if (pressure === undefined || !Number.isFinite(pressure) || pressure < 0 || pressure > 100) reasons.push('missing Linux CPU pressure');
  if (telemetry.gamescope.error !== null) reasons.push('missing Linux process census');
  const idle = new Set(telemetry.gpu.samples.filter(sample => sample.phase === 'idle' && hasIdleGpuTelemetry(sample.busyPercent)).map(sample => sample.index));
  const measured = new Set(telemetry.gpu.samples.filter(sample => sample.phase === 'cpu' && hasIdleGpuTelemetry(sample.busyPercent)).map(sample => sample.index));
  if (telemetry.gpu.error !== null || idle.size < 2 || (cards && !cards.every(index => idle.has(index)))) reasons.push('missing Linux idle GPU telemetry for both cards');
  if (timed && cards && !cards.every(index => measured.has(index))) reasons.push('missing Linux GPU telemetry during timing');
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
  // NVIDIA: nvidia-smi gives SM clocks and load. Elsewhere (amdgpu) the kernel gives each card's load in sysfs, and
  // no clocks, so the working-clock check (linuxDirtyReasons) has nothing to compare there.
  const gpu = existsSync('/proc/driver/nvidia/version') ? sampleNvidia(samples, () => phase, atMs, () => ending) : sampleDrm(samples, () => phase, atMs);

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
      const gpuError = await gpu.stop();
      await snapshotGamescope();
      return {
        gpu: { intervalMs: GPU_SAMPLE_MS, samples, error: gpuError },
        cpuPressure: pressure,
        gamescope: { foreignPids: [...pids].sort((a, b) => a - b), error: gamescopeError },
      };
    },
  };
}

interface GpuSampler {
  /** Stops sampling; the reason the samples are missing or incomplete, or null. */
  stop(): Promise<string | null>;
}

/** nvidia-smi every GPU_SAMPLE_MS: SM clock and load per GPU. */
function sampleNvidia(samples: GpuSample[], phase: () => ProbePhase, atMs: () => number, ending: () => boolean): GpuSampler {
  let gpuError: string | null = null, stderr = '';
  const smi = spawn('nvidia-smi', ['--query-gpu=index,clocks.current.sm,utilization.gpu', '--format=csv,noheader,nounits', `--loop-ms=${GPU_SAMPLE_MS}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const output = createInterface({ input: smi.stdout });
  output.on('line', line => {
    const parsed = parseNvidiaReading(line);
    if (parsed && !ending()) samples.push({ atMs: atMs(), phase: phase(), ...parsed });
  });
  smi.stderr.setEncoding('utf8').on('data', (data: string) => { stderr = (stderr + data).slice(-600); });
  smi.on('error', error => { gpuError = error.message; });
  const exited = new Promise<void>(resolve => smi.once('close', (code, signal) => {
    if (!ending() && !gpuError) gpuError = stderr.trim() || `nvidia-smi stopped (${code ?? signal})`;
    resolve();
  }));
  return {
    async stop() {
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
      const noClocks = !samples.some(sample => sample.smMHz !== null);
      return gpuError ?? (noClocks ? stderr.trim() || 'no nvidia-smi SM clocks' : null);
    },
  };
}

/** Each DRM card's gpu_busy_percent (amdgpu) every GPU_SAMPLE_MS; no clocks. */
function sampleDrm(samples: GpuSample[], phase: () => ProbePhase, atMs: () => number): GpuSampler {
  const root = '/sys/class/drm';
  let cards: { index: number; path: string }[] = [];
  try {
    cards = drmCards(readdirSync(root)).map(index => ({ index, path: `${root}/card${index}/device/gpu_busy_percent` })).filter(c => existsSync(c.path));
  } catch { /* no DRM */ }
  if (cards.length === 0) return { stop: async () => 'no GPU load source: neither nvidia-smi nor an amdgpu gpu_busy_percent' };
  let error: string | null = null;
  const read = (): void => {
    const at = atMs(), now = phase();
    for (const card of cards) {
      try {
        const busyPercent = parseDrmBusy(readFileSync(card.path, 'utf8'));
        if (busyPercent !== null) samples.push({ atMs: at, phase: now, index: card.index, smMHz: null, busyPercent });
      } catch (e) { error ??= (e as Error).message; }
    }
  };
  read();
  const timer = setInterval(read, GPU_SAMPLE_MS).unref();
  return {
    async stop() {
      clearInterval(timer);
      return error ?? (samples.length ? null : 'no gpu_busy_percent readings');
    },
  };
}

interface ProcTimes { at: number; procs: Map<number, { sec: number; command: string }> }

/** CPU seconds used so far by every process (ps time: [[dd-]hh:]mm:ss.ss). */
export function procTimes(): ProcTimes {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,time=,command='], { encoding: 'utf8' });
  const procs = new Map<number, { sec: number; command: string }>();
  if (ps.status !== 0) return { at: performance.now(), procs };
  for (const line of (ps.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [days, rest] = m[2].includes('-') ? m[2].split('-') : ['0', m[2]];
    const parts = rest.split(':').map(Number);
    const sec = Number(days) * 86400 + parts.reduce((a, v) => a * 60 + v, 0);
    if (Number.isFinite(sec)) procs.set(Number(m[1]), { sec, command: m[3] });
  }
  return { at: performance.now(), procs };
}

/** A readable name: the app bundle's executable (e.g. "Google Chrome Helper (Renderer)") or the command without option flags. */
function processName(command: string): string {
  const exe = command.split(' --')[0];
  const name = /\.app\/Contents\/MacOS\//.test(exe) ? exe.slice(exe.lastIndexOf('/') + 1) : exe.split(' ').map((t, i) => (i === 0 ? t.slice(t.lastIndexOf('/') + 1) : t)).join(' ');
  return name.slice(0, 60);
}

/**
 * Our own processes: this driver and the Chrome instance of this launch (its profile path is in every helper's command
 * line), with the display server a wrapper starts for it (tools/chrome-xvfb.sh keeps its authority file in the profile).
 */
const isOurs = (pid: number, command: string, profile: string): boolean => pid === process.pid || command.includes(profile);

/** Average CPU cores other processes used between two snapshots, with the busiest of them. */
export function foreignCpu(a: ProcTimes, b: ProcTimes, profile: string): { cores: number; top: { command: string; cores: number }[] } {
  const wall = (b.at - a.at) / 1000;
  if (!a.procs.size || !b.procs.size || !(wall > 0)) return { cores: NaN, top: [] };
  const list: { command: string; cores: number }[] = [];
  let total = 0;
  for (const [pid, p] of b.procs) {
    const q = a.procs.get(pid);
    if (!q || isOurs(pid, p.command, profile)) continue;
    const cores = (p.sec - q.sec) / wall;
    if (cores <= 0) continue;
    total += cores;
    list.push({ command: processName(p.command), cores: round(cores, 2) });
  }
  list.sort((x, y) => y.cores - x.cores);
  return { cores: round(total, 2), top: list.slice(0, 5) };
}

/** GPU utilisation (%) reported by the GPU driver (macOS IOAccelerator statistics), or null where unavailable. */
function gpuUtilization(): number | null {
  if (process.platform !== 'darwin') return null;
  const r = spawnSync('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], { encoding: 'utf8' });
  const m = /"Device Utilization %"=(\d+)/.exec(r.stdout ?? '');
  return m ? Number(m[1]) : null;
}

/** GPU utilisation while none of our browsers runs: median of a few samples, so any of it is someone else's. */
export async function idleGpuSample(): Promise<number | null> {
  const v: number[] = [];
  for (let i = 0; i < 4; i++) { const u = gpuUtilization(); if (u !== null) v.push(u); await sleep(120); }
  return v.length ? median(v) : null;
}

export function hasIdleGpuTelemetry(idleGpu: number | null | undefined): boolean {
  return typeof idleGpu === 'number' && Number.isFinite(idleGpu) && idleGpu >= 0 && idleGpu <= 100;
}

/** Require measured load readings from both Mac counters used for the release gate. */
export function hasMacLoadTelemetry(idleGpu: number | null | undefined, foreignCores: number | undefined): boolean {
  return hasIdleGpuTelemetry(idleGpu) && Number.isFinite(foreignCores) && (foreignCores ?? -1) >= 0;
}

/**
 * The quiet machine every strict timing launch requires: other processes use at most `foreignCores` CPU cores
 * on average, and the GPU is at most `idleGpu` % busy while none of our browsers runs.
 */
export const QUIET_LIMITS: Readonly<{ foreignCores: number; idleGpu: number }> = Object.freeze({ foreignCores: 1.0, idleGpu: 10 });

/** Sample a closed-browser interval so the strict runners can wait out foreign load. */
export async function measureQuietMachine(seconds: number, threshold: { foreignCores: number; idleGpu: number }, h3Cards?: readonly number[]) {
  const started = procTimes();
  const linux = process.platform === 'linux' ? startLinuxProbe() : null;
  await sleep(seconds * 1000);
  const cpu = foreignCpu(started, procTimes(), '\0no-profile');
  const idleGpu = linux ? linux.idleGpuPercent() : await idleGpuSample();
  const telemetry = await linux?.finish();
  const limits = powerLimits();
  const reasons: string[] = [];
  if (process.platform === 'darwin' && !hasMacLoadTelemetry(idleGpu, cpu.cores)) {
    reasons.push('missing Mac idle GPU or foreign CPU telemetry');
  }
  if (process.env[RELEASE_PROFILE_ENV] === 'h3') {
    if (!hasMacLoadTelemetry(idleGpu, cpu.cores)) reasons.push('missing Linux idle GPU or foreign CPU telemetry');
    reasons.push(...linuxQualificationReasons(telemetry, h3Cards));
  }
  if (cpu.cores > threshold.foreignCores) {
    const busiest = cpu.top.slice(0, 3).map(process => `${process.command} ${process.cores}`).join(', ');
    reasons.push(`other processes use ${cpu.cores} CPU cores (${busiest})`);
  }
  if (idleGpu !== null && idleGpu > threshold.idleGpu) reasons.push(`the GPU is ${idleGpu} % busy`);
  if (limits) reasons.push(`power: ${limits}`);
  if (telemetry) reasons.push(...linuxDirtyReasons(telemetry));
  return { quiet: reasons.length === 0, reasons, foreignCores: cpu.cores, top: cpu.top, idleGpu, limits };
}

export interface LaunchMachine {
  platform?: NodeJS.Platform;
  idleGpuPercent: number | null;
  limits: string | null;
  foreignCpu?: ReturnType<typeof foreignCpu>;
  linux?: LinuxTelemetry;
}

/** Start after the launch gate, and stop sampling before shutting down Chrome. */
export function trackMachine(referenceSmMHz?: SmClocks): {
  data: LaunchMachine;
  start(): Promise<void>;
  mark(phase: ProbePhase): void;
  finish(profile?: string): Promise<void>;
} {
  const data: LaunchMachine = { platform: process.platform, idleGpuPercent: null, limits: null };
  let t0: ProcTimes | undefined;
  let linux: ReturnType<typeof startLinuxProbe> | undefined;
  return {
    data,
    async start() {
      t0 = procTimes();
      data.limits = powerLimits();
      if (process.platform === 'linux') {
        linux = startLinuxProbe();
        await sleep(480);
        data.idleGpuPercent = linux.idleGpuPercent();
        linux.mark('setup');
      } else {
        data.idleGpuPercent = await idleGpuSample();
      }
    },
    mark(phase) { linux?.mark(phase); },
    async finish(profile) {
      data.limits ??= powerLimits();
      if (t0) data.foreignCpu = foreignCpu(t0, procTimes(), profile ?? '\0no-profile');
      if (linux) {
        data.linux = await linux.finish();
        if (referenceSmMHz) data.linux.referenceSmMHz = referenceSmMHz;
      }
    },
  };
}
