// Machine state: is anything else using the CPU or the GPU while we measure? The limits of a clean launch, the best
// reference times a run has seen, why a launch is dirty, and the waits for a quiet machine (--strict).
import { existsSync } from 'node:fs';
import { get, type Run } from '../bench/report.ts';
import { median, round } from '../bench/stats.ts';
import { hasMacLoadTelemetry, linuxDirtyReasons, measureQuietMachine, QUIET_LIMITS } from '../bench/machine.ts';

/** A deliberate stop (--strict on a busy machine, bad options): printed as a message, not a stack trace. */
export class StopRun extends Error {}

/**
 * A launch is clean when, during it, other processes used at most `foreignCores` CPU cores on
 * average, the GPU was at most `idleGpu` % busy before our browser started (both QUIET_LIMITS), the OS
 * reported no power or thermal limit, and the reference workloads in the page (bench/harness/calibrate.ts)
 * ran within `cpu` / `gpu` of the best this run has seen (or of the quiet reference --strict takes).
 */
export const CLEAN = { ...QUIET_LIMITS, cpu: 0.10, gpu: 0.15, update: 0.30, updateMinMs: 0.2 };

/**
 * Best (lowest) reference times seen: the calibration workloads, and per engine, scene and resolution the
 * shared scene update in uncapped windows. The update is identical code in every engine and runs
 * on the page's main thread every frame, so it is an in-window probe of how fast that thread ran
 * (the calibration only sees the moments before and after the windows).
 */
export interface Best { cpu: number; gpu: number; update: Record<string, number> }
export const newBest = (): Best => ({ cpu: Infinity, gpu: Infinity, update: {} });
// Per engine: what the engine does on the same thread around the update (caches, memory traffic) changes its cost.
const updateKey = (r: Run): string => `${r.engine}|${r.scene}|${r.width}x${r.height}`;
export const calMedian = (c: { cpuMs: number[]; gpuMs: number[] | null } | undefined, k: 'cpuMs' | 'gpuMs'): number => (c && c[k] ? median(c[k]!) : NaN);

/** Lowers the reference with this launch's calibration (only the fastest ever seen counts). */
export function updateBest(best: Best, r: Run, includeCalibration = true): void {
  if (includeCalibration) {
    for (const c of [r.calibrationStart, r.calibrationEnd]) {
      const cpu = calMedian(c, 'cpuMs'), gpu = calMedian(c, 'gpuMs');
      if (Number.isFinite(cpu)) best.cpu = Math.min(best.cpu, cpu);
      if (Number.isFinite(gpu)) best.gpu = Math.min(best.gpu, gpu);
    }
  }
  const u = get(r, 'cpu.update.mean');
  if (r.mode === 'uncapped' && Number.isFinite(u)) best.update[updateKey(r)] = Math.min(best.update[updateKey(r)] ?? Infinity, u);
}

/** Why a launch is not clean (empty: clean). */
export function dirtyReasons(r: Run, best: Best, strict = Boolean(r.strictReference), macGate = false): string[] {
  const out: string[] = [];
  const m = r.machine ?? {};
  if (m.foreignCpu && m.foreignCpu.cores > CLEAN.foreignCores) out.push(`other processes used ${m.foreignCpu.cores} CPU cores (${m.foreignCpu.top.slice(0, 3).map((t: { command: string; cores: number }) => `${t.command} ${t.cores}`).join(', ')})`);
  if (m.idleGpuPercent !== null && m.idleGpuPercent !== undefined && m.idleGpuPercent > CLEAN.idleGpu) out.push(`GPU ${m.idleGpuPercent} % busy before the launch`);
  const platform = m.platform ?? (m.linux ? 'linux' : process.platform);
  if (strict && (macGate || platform === 'darwin') && !hasMacLoadTelemetry(m.idleGpuPercent, m.foreignCpu?.cores)) {
    out.push('missing Mac idle GPU or foreign CPU telemetry');
  }
  if (strict && macGate && (m.linux || (m.platform && m.platform !== 'darwin'))) out.push('launch was captured outside macOS');
  if (m.limits) out.push(`power: ${m.limits}`);
  if (m.linux) out.push(...linuxDirtyReasons(m.linux));
  const streamWindow = r.streaming?.window;
  if (streamWindow && streamWindow.seen < streamWindow.expected) {
    out.push(`stream displayed ${streamWindow.seen}/${streamWindow.expected} tiles during the measured windows`);
  }
  const worst = (k: 'cpuMs' | 'gpuMs'): number => Math.max(calMedian(r.calibrationStart, k), calMedian(r.calibrationEnd, k));
  const cpu = worst('cpuMs'), gpu = worst('gpuMs');
  if (Number.isFinite(cpu) && Number.isFinite(best.cpu) && cpu > best.cpu * (1 + CLEAN.cpu)) out.push(`CPU reference ${round((cpu / best.cpu - 1) * 100, 0)} % slow`);
  if (Number.isFinite(gpu) && Number.isFinite(best.gpu) && gpu > best.gpu * (1 + CLEAN.gpu)) out.push(`GPU reference ${round((gpu / best.gpu - 1) * 100, 0)} % slow`);
  const u = get(r, 'cpu.update.mean'), bu = best.update[updateKey(r)];
  if (r.mode === 'uncapped' && Number.isFinite(u) && bu >= CLEAN.updateMinMs && u > bu * (1 + CLEAN.update)) out.push(`shared scene update ${round((u / bu - 1) * 100, 0)} % slower than in this engine's best launch (main thread slowed during the window)`);
  return out;
}

/** Wait with Chrome closed so background work can finish before calibration or retry. */
export async function waitForQuiet(seconds: number, sampleSeconds: number, note: (message: string) => void,
  checkStop?: () => void, sample = measureQuietMachine,
): Promise<Awaited<ReturnType<typeof measureQuietMachine>>> {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    checkStop?.();
    const state = await sample(sampleSeconds, CLEAN);
    checkStop?.();
    if (state.quiet) return state;
    const reason = state.reasons.join('; ');
    if (performance.now() >= deadline) throw new StopRun(`--strict: the machine did not become quiet within ${seconds} s: ${reason}`);
    note(`waiting for quiet: ${reason}`);
  }
}

/** Leave a rejected cell in the raw record if stopped before its replacement can run. */
export async function waitForDirtyRetry(run: Run, seconds: number, note: (message: string) => void,
  stopFile?: string, sample = measureQuietMachine,
): Promise<void> {
  await waitForQuiet(seconds, 5, note, stopFile ? () => {
    if (existsSync(stopFile)) throw new StopRun('Stopped while waiting to retry a dirty launch');
  } : undefined, sample);
  run.superseded = true;
}
