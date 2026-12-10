import { linuxDirtyReasons, powerLimits, type LaunchMachine } from '../../tools/bench/machine.ts';

export interface TimingHealth {
  readonly machine?: LaunchMachine;
  readonly power: string | null;
}

export function readTimingHealth(machine: LaunchMachine | undefined, before: string | null): TimingHealth {
  return { machine, power: before ?? machine?.limits ?? powerLimits() };
}

function reasons(health: TimingHealth): string[] {
  const { machine, power } = health;
  const out: string[] = [];
  if (power) out.push(power);
  if (!machine?.foreignCpu) out.push('missing machine telemetry');
  else if (machine.foreignCpu.cores > 0.5) out.push(`foreign CPU ${machine.foreignCpu.cores} cores`);
  if (machine?.idleGpuPercent != null && machine.idleGpuPercent > 10) out.push(`idle GPU ${machine.idleGpuPercent}% busy`);
  if (machine?.linux) out.push(...linuxDirtyReasons(machine.linux));
  return out;
}

export function cleanTimingLaunch<T extends { health: TimingHealth }>(name: string, strict: boolean, launch: () => T): T {
  for (let retry = 0; ; retry++) {
    const sample = launch();
    if (!strict) return sample;
    const dirty = reasons(sample.health);
    if (dirty.length === 0) return sample;
    const reason = `${name}: ${dirty.join('; ')}`;
    if (retry >= 2) throw new Error(`Timing launch stayed dirty: ${reason}`);
    console.error(`Retrying dirty launch ${reason}`);
  }
}
