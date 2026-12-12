import { hasIdleGpuTelemetry, linuxDirtyReasons, linuxQualificationReasons, RELEASE_PROFILE_ENV, measureQuietMachine, powerLimits, QUIET_LIMITS, type LaunchMachine } from './machine.ts';

export const DEFAULT_QUIET_WAIT = 300;

export function parseQuietWait(value?: string): number {
  if (value === undefined) return DEFAULT_QUIET_WAIT;
  const seconds = Number(value);
  if (!value.trim() || !Number.isFinite(seconds * 1000) || seconds < 0) {
    throw new Error('--quiet-wait expects a nonnegative finite number of seconds');
  }
  return seconds;
}

export interface TimingHealth {
  readonly machine?: LaunchMachine;
  readonly power: string | null;
}

export function readTimingHealth(machine: LaunchMachine | undefined, before: string | null): TimingHealth {
  return { machine, power: before ?? machine?.limits ?? powerLimits() };
}

export function timingHealthReasons(health: TimingHealth, platform = process.platform, h3Cards?: readonly number[]): string[] {
  const { machine, power } = health;
  const out: string[] = [];
  if (power) out.push(power);
  const foreignCores = machine?.foreignCpu?.cores ?? NaN;
  if (!Number.isFinite(foreignCores) || foreignCores < 0) out.push('missing machine telemetry');
  else if (foreignCores > QUIET_LIMITS.foreignCores) {
    // Name the busiest processes as the 3D runner and the quiet wait do, so a stopped queue row can record them.
    const top = machine?.foreignCpu?.top.slice(0, 3).map(process => `${process.command} ${process.cores}`).join(', ');
    out.push(`foreign CPU ${foreignCores} cores${top ? ` (${top})` : ''}`);
  }
  if (platform === 'darwin' && !hasIdleGpuTelemetry(machine?.idleGpuPercent)) out.push('missing idle GPU telemetry');
  else if (machine?.idleGpuPercent != null && machine.idleGpuPercent > QUIET_LIMITS.idleGpu) out.push(`idle GPU ${machine.idleGpuPercent}% busy`);
  if (machine?.linux) out.push(...linuxDirtyReasons(machine.linux));
  if (h3Cards || (platform === 'linux' && process.env[RELEASE_PROFILE_ENV] === 'h3')) {
    if (platform !== 'linux' || machine?.platform !== 'linux') out.push('not a Linux timing launch');
    if (!hasIdleGpuTelemetry(machine?.idleGpuPercent)) out.push('missing Linux idle GPU telemetry');
    out.push(...linuxQualificationReasons(machine?.linux, h3Cards, true));
  }
  return out;
}

/** Validate saved launch telemetry with the same rules as a new strict launch. */
export function acceptedTimingHealth(health: TimingHealth): boolean {
  return timingHealthReasons(health).length === 0;
}

export function cleanTimingLaunch<T extends { health: TimingHealth }>(name: string, strict: boolean, launch: () => T): T {
  for (let retry = 0; ; retry++) {
    const sample = launch();
    if (!strict) return sample;
    const dirty = timingHealthReasons(sample.health);
    if (dirty.length === 0) return sample;
    const reason = `${name}: ${dirty.join('; ')}`;
    if (retry >= 2) throw new Error(`Timing launch stayed dirty: ${reason}`);
    console.error(`Retrying dirty launch ${reason}`);
  }
}


/** Wait with Chrome closed so foreign processes can finish before a launch. */
export async function waitForQuietTiming(name: string, waitSeconds = DEFAULT_QUIET_WAIT, h3Cards?: readonly number[]): Promise<void> {
  const deadline = performance.now() + waitSeconds * 1000;
  for (;;) {
    const idle = await measureQuietMachine(3, QUIET_LIMITS, h3Cards);
    if (idle.quiet) return;
    const message = `${name}: ${idle.reasons.join('; ')}`;
    if (performance.now() >= deadline) throw new Error(`The machine did not become quiet within ${waitSeconds} s: ${message}`);
    console.error(`Waiting for quiet before ${message}`);
  }
}

/** Apply the postlaunch check only after a quiet opportunity, retrying a dirty launch at most twice. */
export async function cleanTimingLaunchWhenQuiet<T extends { health: TimingHealth }>(
  name: string, strict: boolean, launch: () => T, waitSeconds = DEFAULT_QUIET_WAIT, h3Cards?: readonly number[],
): Promise<T> {
  if (!strict) return launch();
  for (let retry = 0; ; retry++) {
    await waitForQuietTiming(name, waitSeconds, h3Cards);
    const sample = launch();
    const dirty = timingHealthReasons(sample.health, process.platform, h3Cards);
    if (!dirty.length) return sample;
    const message = `${name}: ${dirty.join('; ')}`;
    if (retry >= 2) throw new Error(`Timing launch stayed dirty: ${message}`);
    console.error(`Retrying dirty launch ${message}`);
  }
}

export function requireMatchingBrowser() {
  let reference: string | undefined;
  return (browser: { version: string; flags: readonly string[] }, gpu: {
    vendor?: string; architecture?: string; description?: string; fallback: boolean;
  } | string): void => {
    const key = JSON.stringify([browser.version, browser.flags, typeof gpu === 'string' ? gpu :
      [gpu.vendor, gpu.architecture, gpu.description, gpu.fallback]]);
    if (reference !== undefined && reference !== key) throw new Error('Browser or hardware changed during comparison');
    reference = key;
  };
}
