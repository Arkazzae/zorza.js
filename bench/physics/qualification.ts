import type { RunResult, Settings } from './runner.ts';

const SCENES = ['cylinderstack20', 'boxstack10', 'disc-ccd'] as const;
type Scene = typeof SCENES[number];
type TrialRun = Pick<RunResult, 'version' | 'supported' | 'note' | 'checks' | 'effective' | 'hash'>;
type Outcome =
  | { status: 'pass' | 'fail'; version: string; checks: TrialRun['checks']; effective: TrialRun['effective']; hash: string }
  | { status: 'unsupported'; version: string; note: string }
  | { status: 'error'; error: string };

export function qualificationSettings(engine: string, previous: readonly Settings[]): Settings[] {
  const sweep: Settings[] = [];
  if (engine === 'rapier' || engine === 'rapier-simd') {
    for (const lengthUnit of [0.01, 0.02, 0.1]) {
      for (const iterations of [4, 8, 16]) {
        for (const pgs of [1, 4, 8]) sweep.push({ lengthUnit, iterations, pgs });
      }
    }
  }
  if (engine === 'jolt') {
    for (const slop of [0.00005, 0.0005, 0.001]) {
      for (const velocity of [5, 10, 20]) {
        for (const position of [2, 8]) sweep.push({ slop, velocity, position });
      }
    }
  }
  // Keep the default first and include the earlier tune candidates. Cannon
  // lacks CCD, so exercising the default records why it cannot qualify.
  const settings = engine === 'cannon' ? [{}] : [{}, ...previous, ...sweep];
  const unique = new Map(settings.map(setting => [JSON.stringify(Object.entries(setting).sort(([a], [b]) => a.localeCompare(b))), setting]));
  return [...unique.values()];
}

export function qualifyConfiguration(settings: Settings, run: (scene: Scene) => TrialRun | { error: string }) {
  const trials: { scene: Scene; outcome: Outcome }[] = SCENES.map(scene => {
    const r = run(scene);
    if ('error' in r) return { scene, outcome: { status: 'error', error: r.error } };
    if (!r.supported) return { scene, outcome: { status: 'unsupported', version: r.version, note: r.note ?? 'unsupported scene' } };
    return { scene, outcome: {
      status: r.checks.pass === true ? 'pass' : 'fail',
      version: r.version, checks: r.checks, effective: r.effective, hash: r.hash,
    } };
  });
  return { settings, eligible: trials.every(({ outcome }) => outcome.status === 'pass'), trials };
}
