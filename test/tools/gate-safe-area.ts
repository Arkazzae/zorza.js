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


type Mode = typeof controls[number] | 'safe-area';
type Backend = 'webgpu' | 'webgl2';

interface Timings {
  firstFrameMs: number;
  warmedCpuP99Ms: number;
  meanCpuMs: number;
  cappedP99FrameIntervalMs: number;
}
interface Stats extends Timings {
  variant: Mode;
  backend: Backend;
  adapter: string;
  fallback: boolean;
  width: number;
  height: number;
  stable: boolean;
  workDigest: number;
  imageDigest: number;
  drawCalls: number;
  direct: boolean;
  targets: number;
  lateCompiles: number;
  gpuErrors: number;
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

const { values } = parseArgs({ options: { out: { type: 'string' }, smoke: { type: 'boolean' }, 'quiet-wait': { type: 'string' }, backend: { type: 'string' } } });
assert.ok(values.backend === undefined || values.backend === 'webgpu' || values.backend === 'webgl2');
const backends: Backend[] = values.backend === undefined ? ['webgpu', 'webgl2'] : [values.backend];
const groups = values.smoke ? 1 : 9;
const strict = !values.smoke;
const quietWait = parseQuietWait(values['quiet-wait']);
const releaseHost = strict ? readH3ReleaseHost() : undefined;
const h3Cards = releaseHost?.cards.map(card => card.index);
if (strict) assert.ok(releaseHostMatches(platform(), cpus()[0]?.model, releaseHost),
  'Release timing requires the h3 profile or the Apple M5 Mac. Use --smoke for a harness check on another machine.');
if (strict) acquireTimingLock();
const root = fileURLToPath(new URL('../..', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'zorza-safe-area-gate-'));
const modes: Mode[] = [...controls, 'safe-area'];
let chrome: Shot['chrome'] | undefined;

function launch(backend: Backend, mode: Mode): Stats & { health: TimingHealth; browserAdapter?: BrowserAdapter | null } {
  const before = strict ? powerLimits() : null;
  const result = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', dir, '--page', 'examples/safe-area-check/index.html',
    '--mode', 'plain', '--size', '960x640', '--frames', '2', '--url-params', `backend=${backend}&variant=${mode}`, '--out', join(dir, 'page.png'), ...(strict ? ['--timing-health'] : []),
  ], { encoding: 'utf8', timeout: 40_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? result.stdout);
  const shot = JSON.parse(result.stdout) as Shot;
  assert.ok(shot.ok && shot.exceptions.length === 0, shot.error ?? 'browser benchmark failed');
  chrome ??= shot.chrome;
  assert.deepEqual(shot.chrome, chrome);
  const s = shot.stats;
  if (releaseHost) assert.ok(h3HardwareMatches(backend, shot.adapter, s.adapter), 'Expected the h3 Radeon R9700 Vulkan profile');
  assert.equal(s.backend, backend);
  assert.equal(s.fallback, false, 'safe-area gate requires a hardware adapter');
  assert.equal(s.variant, mode);
  assert.equal(s.lateCompiles + s.gpuErrors, 0);
  assert.ok(s.stable, `draw count or forward route varied within ${backend}/${mode}`);
  return { ...s, health: readTimingHealth(shot.machine, before), browserAdapter: releaseHost ? shot.adapter : undefined };
}

try {
  await build({ root, outDir: dir });
  const result = [];
  for (const backend of backends) {
    const rows: Record<Mode, ReturnType<typeof launch>[]> = { a: [], b: [], c: [], d: [], 'safe-area': [] };
    let reference: Stats | undefined;
    let shiftedDigest: number | undefined;
    for (let rep = 0; rep < groups; rep++) {
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[(i + rep) % modes.length];
        const stats = await cleanTimingLaunchWhenQuiet(`${backend}/${mode}`, strict, () => launch(backend, mode), quietWait, h3Cards);
        reference ??= stats;
        assert.equal(stats.adapter, reference.adapter);
        assert.equal(stats.drawCalls, reference.drawCalls);
        assert.equal(stats.direct, reference.direct);
        assert.equal(stats.targets, reference.targets);
        assert.equal(stats.workDigest, reference.workDigest);
        assert.ok(Number.isInteger(stats.imageDigest));
        if (mode === 'safe-area') {
          shiftedDigest ??= stats.imageDigest;
          assert.equal(stats.imageDigest, shiftedDigest, 'shifted replay changed between launches');
          assert.notEqual(stats.imageDigest, reference.imageDigest, 'safe area did not shift the rendered scene');
        } else {
          assert.equal(stats.imageDigest, reference.imageDigest, 'centred replay changed between controls');
        }
        rows[mode].push(stats);
      }
      console.error(`Safe-area ${backend} gate completed ${rep + 1}/${groups} groups`);
    }
    const comparison = pairedBrowserGate(rows, 'safe-area');
    const med = (r: Stats[], field: keyof Timings): number => r.map(x => x[field]).sort((a, b) => a - b)[groups >> 1];
    const summary = Object.fromEntries(modes.map(mode => [mode, {
      meanCpuMs: med(rows[mode], 'meanCpuMs'), firstFrameMs: med(rows[mode], 'firstFrameMs'),
      warmedCpuP99Ms: med(rows[mode], 'warmedCpuP99Ms'), cappedP99FrameIntervalMs: med(rows[mode], 'cappedP99FrameIntervalMs'),
    }]));
    result.push({ backend, ...comparison, summary, rows });
  }
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const json = JSON.stringify({ revision, releaseHost, host: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model },
    chrome, aaProtocol: 'independent-cd', smoke: values.smoke ?? false, machineQuiet: strict, result }, null, 2) + '\n';
  if (values.out) await writeFile(values.out, json);
  console.log(json);
  process.exitCode = values.smoke || result.every(row => row.passed) ? 0 : 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
