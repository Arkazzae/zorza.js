// Fixed-rate scheduling release gate on Chrome, with a new profile for every launch.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from '../../tools/build.ts';
import { judgePairedRatios, noiseMargin, pairedRatio } from '../../tools/bench/gate.ts';
import { powerLimits, type LaunchMachine } from '../../tools/bench/machine.ts';
import { cleanTimingLaunch, readTimingHealth, type TimingHealth } from '../../tools/bench/browser-gate-health.ts';


type Mode = 'a' | 'b' | 'c' | 'stepper';
interface Stats {
  variant: Mode;
  batch: number;
  samples: number;
  firstFrameMs: number;
  warmedCpuP99Ms: number;
  meanCpuMs: number;
  cappedP99FrameIntervalMs: number;
  digest: number;
}
interface Shot {
  ok: boolean;
  error: string | null;
  chrome: { version: string; flags: string[] };
  stats: Stats;
  exceptions: unknown[];
  machine?: LaunchMachine;
}

const { values } = parseArgs({ options: { out: { type: 'string' }, smoke: { type: 'boolean' } } });
const groups = values.smoke ? 1 : 9;
const strict = !values.smoke;
const dir = await mkdtemp(join(tmpdir(), 'zorza-stepper-gate-'));
const root = fileURLToPath(new URL('../..', import.meta.url));
const modes: Mode[] = ['a', 'b', 'c', 'stepper'];
const rows: Record<Mode, (Stats & { health: TimingHealth })[]> = { a: [], b: [], c: [], stepper: [] };
let chrome: Shot['chrome'] | undefined, digest: number | undefined;

try {
  await build({ root, outDir: dir, dirs: ['src/core', 'test/support'] });
  await writeFile(join(dir, 'stepper-bench.html'), '<!doctype html><meta charset="utf-8"><title>Fixed-rate stepper gate</title><script type="module" src="./test/support/stepper-bench-page.js"></script>');
  for (let rep = 0; rep < groups; rep++) {
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[(i + rep) % modes.length];
      const sample = cleanTimingLaunch(mode, strict, () => {
        const before = strict ? powerLimits() : null;
        const processResult = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', dir, '--page', 'stepper-bench.html',
          '--mode', 'plain', '--size', '320x240', '--frames', '2', '--url-params', `variant=${mode}`, '--out', join(dir, 'page.png'), ...(strict ? ['--timing-health'] : []),
        ], { encoding: 'utf8', timeout: 40_000 });
        assert.equal(processResult.status, 0, processResult.error?.message ?? processResult.stderr ?? processResult.stdout);
        const shot = JSON.parse(processResult.stdout) as Shot;
        assert.ok(shot.ok && shot.exceptions.length === 0, shot.error ?? 'browser benchmark failed');
        chrome ??= shot.chrome;
        digest ??= shot.stats.digest;
        assert.deepEqual(shot.chrome, chrome);
        assert.equal(shot.stats.variant, mode);
        assert.equal(shot.stats.digest, digest);
        return { ...shot.stats, health: readTimingHealth(shot.machine, before) };
      });
      rows[mode].push(sample);
    }
    console.error(`Stepper browser gate completed ${rep + 1}/${groups} groups`);
  }
  const ratios = (mode: Mode): number[] => rows[mode].map((r, i) => pairedRatio(r.meanCpuMs, rows.a[i].meanCpuMs) ?? NaN);
  const calibrated = noiseMargin(ratios('b').slice(0, 5));
  const validation = judgePairedRatios(ratios('c').slice(0, 5), calibrated, 5);
  const replay = judgePairedRatios(ratios('c'), validation.verdict === 'tie' ? calibrated : null, 9);
  const margin = replay.verdict === 'tie' ? calibrated : null;
  const gate = judgePairedRatios(ratios('stepper'), margin, 9);
  const med = (r: Stats[], field: keyof Omit<Stats, 'variant'>): number => r.map(x => x[field]).sort((a, b) => a - b)[groups >> 1];
  const summary = Object.fromEntries(modes.map(mode => [mode, {
    meanCpuMs: med(rows[mode], 'meanCpuMs'), firstFrameMs: med(rows[mode], 'firstFrameMs'),
    warmedCpuP99Ms: med(rows[mode], 'warmedCpuP99Ms'), cappedP99FrameIntervalMs: med(rows[mode], 'cappedP99FrameIntervalMs'),
  }]));
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const result = JSON.stringify({ revision, host: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model },
    chrome, smoke: values.smoke ?? false, machineQuiet: strict, calibrated, validation, replay, margin, gate, summary, rows }, null, 2) + '\n';
  if (values.out) await writeFile(values.out, result);
  console.log(result);
  process.exitCode = values.smoke || gate.verdict === 'win' || gate.verdict === 'tie' ? 0 : 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
