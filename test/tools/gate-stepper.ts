// Fixed-rate scheduling release gate on Chrome, with a new profile for every launch.
import { h3HardwareMatches, readH3ReleaseHost, releaseHostMatches, type BrowserAdapter } from '../../tools/bench/release-070-host.ts';
import { acquireTimingLock } from '../../tools/bench/timing-lock.ts';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from '../../tools/build.ts';
import { controls, pairedBrowserGate } from '../../tools/bench/browser-pair-gate.ts';
import { powerLimits, type LaunchMachine } from '../../tools/bench/machine.ts';
import { cleanTimingLaunchWhenQuiet, parseQuietWait, readTimingHealth, type TimingHealth } from '../../tools/bench/browser-gate-health.ts';


type Mode = typeof controls[number] | 'stepper';
interface Stats {
  variant: Mode;
  batch: number;
  samples: number;
  firstFrameMs: number;
  warmedCpuP99Ms: number;
  meanCpuMs: number;
  cappedP99FrameIntervalMs: number;
  digest: number;
  imageDigest: number;
}
interface Shot {
  ok: boolean;
  error: string | null;
  chrome: { version: string; flags: string[] };
  stats: Stats;
  exceptions: unknown[];
  machine?: LaunchMachine;
  adapter?: BrowserAdapter | null;
}

const { values } = parseArgs({ options: { out: { type: 'string' }, smoke: { type: 'boolean' }, 'quiet-wait': { type: 'string' } } });
const groups = values.smoke ? 1 : 9;
const strict = !values.smoke;
const quietWait = parseQuietWait(values['quiet-wait']);
const releaseHost = strict ? readH3ReleaseHost() : undefined;
const h3Cards = releaseHost?.cards.map(card => card.index);
if (strict) assert.ok(releaseHostMatches(platform(), cpus()[0]?.model, releaseHost),
  'Release timing requires the h3 profile or the Apple M5 Mac. Use --smoke for a harness check on another machine.');
const dir = await mkdtemp(join(tmpdir(), 'zorza-stepper-gate-'));
if (strict) acquireTimingLock();
const root = fileURLToPath(new URL('../..', import.meta.url));
const modes: Mode[] = [...controls, 'stepper'];
const rows: Record<Mode, (Stats & { health: TimingHealth; browserAdapter?: BrowserAdapter | null })[]> = { a: [], b: [], c: [], d: [], stepper: [] };
let imageDigest: number | undefined;
let chrome: Shot['chrome'] | undefined, digest: number | undefined;

try {
  await build({ root, outDir: dir, dirs: ['src/core', 'test/support'] });
  await writeFile(join(dir, 'stepper-bench.html'), '<!doctype html><meta charset="utf-8"><title>Fixed-rate stepper gate</title><script type="module" src="./test/support/stepper-bench-page.js"></script>');
  for (let rep = 0; rep < groups; rep++) {
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[(i + rep) % modes.length];
      const sample = await cleanTimingLaunchWhenQuiet(mode, strict, () => {
        const before = strict ? powerLimits() : null;
        const processResult = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', dir, '--page', 'stepper-bench.html',
          '--mode', 'plain', '--size', '320x240', '--frames', '2', '--url-params', `variant=${mode}`, '--out', join(dir, 'page.png'), ...(strict ? ['--timing-health'] : []),
        ], { encoding: 'utf8', timeout: 40_000 });
        assert.equal(processResult.status, 0, processResult.error?.message ?? processResult.stderr ?? processResult.stdout);
        const shot = JSON.parse(processResult.stdout) as Shot;
        if (releaseHost) assert.ok(h3HardwareMatches('webgpu', shot.adapter), 'Expected the h3 Radeon R9700 Vulkan profile');
        assert.ok(shot.ok && shot.exceptions.length === 0, shot.error ?? 'browser benchmark failed');
        chrome ??= shot.chrome;
        digest ??= shot.stats.digest;
        imageDigest ??= shot.stats.imageDigest;
        assert.deepEqual(shot.chrome, chrome);
        assert.equal(shot.stats.variant, mode);
        assert.ok(Number.isInteger(shot.stats.digest) && Number.isInteger(shot.stats.imageDigest));
        assert.equal(shot.stats.digest, digest);
        assert.equal(shot.stats.imageDigest, imageDigest);
        return { ...shot.stats, health: readTimingHealth(shot.machine, before), browserAdapter: releaseHost ? shot.adapter : undefined };
      }, quietWait, h3Cards);
      rows[mode].push(sample);
    }
    console.error(`Stepper browser gate completed ${rep + 1}/${groups} groups`);
  }
  const comparison = pairedBrowserGate(rows, 'stepper');
  const med = (r: Stats[], field: keyof Omit<Stats, 'variant'>): number => r.map(x => x[field]).sort((a, b) => a - b)[groups >> 1];
  const summary = Object.fromEntries(modes.map(mode => [mode, {
    meanCpuMs: med(rows[mode], 'meanCpuMs'), firstFrameMs: med(rows[mode], 'firstFrameMs'),
    warmedCpuP99Ms: med(rows[mode], 'warmedCpuP99Ms'), cappedP99FrameIntervalMs: med(rows[mode], 'cappedP99FrameIntervalMs'),
  }]));
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const result = JSON.stringify({ revision, releaseHost, host: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model },
    chrome, aaProtocol: 'independent-cd', smoke: values.smoke ?? false, machineQuiet: strict, ...comparison, summary, rows }, null, 2) + '\n';
  if (values.out) await writeFile(values.out, result);
  console.log(result);
  process.exitCode = values.smoke || comparison.passed ? 0 : 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
