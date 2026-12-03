import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { comparisonOutput, writeComparisonJson } from '../../tools/bench/paths.ts';
import { build } from '../../tools/build.ts';
import { decodePng } from '../../tools/bench/png.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const sizes = { surface448: '448x252', surface896: '896x504', patch896: '896x504',
  atlas1000: '896x504', atlas10000: '896x504' } as const;
type Scene = keyof typeof sizes;
type Mode = 'canvas2d' | 'zorza-a' | 'zorza-b' | 'region';
type Timing = { mean: number; median: number; p95: number; p99: number; count: number };
type FrameStats = {
  cpu: Timing; frameMs: Timing; gpuPassMs: Timing | null; initMs: number;
  updates: number; drawCalls: number; uploadBytes: number; instanceBytes: number;
  gpuErrors: number; lateCompiles: number; fallbackAdapter: boolean;
};
type Launch = { chrome: { version: string }; adapter: { architecture: string; description: string; fallback: boolean } | null; stats: FrameStats };

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const { values } = parseArgs({
  options: {
    reps: { type: 'string', default: '5' },
    cases: { type: 'string', default: Object.keys(sizes).join(',') },
    timestamps: { type: 'boolean', default: false },
    name: { type: 'string' }, out: { type: 'string' },
  },
});
const output = comparisonOutput(join(root, 'bench'), 'render2d', values);
const reps = Number(values.reps);
if (!Number.isInteger(reps) || reps < 1 || reps > 31) throw new Error('--reps must be an integer from 1 to 31.');
const names = values.cases.split(',');
if (names.some(name => !Object.hasOwn(sizes, name)) || new Set(names).size !== names.length) {
  throw new Error(`--cases takes a comma-separated selection of ${Object.keys(sizes).join(', ')}.`);
}

async function launch(stage: string, scene: Scene, mode: Mode, timestamps = false) {
  const params = new URLSearchParams({ case: scene, mode: mode.startsWith('zorza-') ? 'zorza' : mode });
  if (timestamps) params.set('gpu', '1');
  const screenshot = join(stage, 'frame.png');
  const result = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', stage,
    '--page', 'bench/render2d/index.html', '--mode', 'opaque', '--size', sizes[scene], '--frames', '2',
    '--url-params', params.toString(), '--out', screenshot], { encoding: 'utf8', timeout: 90_000 });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || result.error?.message || 'Chrome benchmark failed.');
  const { chrome, adapter, stats } = JSON.parse(result.stdout) as Launch;
  if (mode !== 'canvas2d' && (!adapter || adapter.fallback || stats.fallbackAdapter)) {
    throw new Error(`${scene}/${mode} did not use a hardware WebGPU adapter.`);
  }
  if (stats.gpuErrors || stats.lateCompiles) throw new Error(`${scene}/${mode} reported GPU errors or late compiles.`);
  if (timestamps && !stats.gpuPassMs) throw new Error(`${scene}/${mode} returned no GPU timestamps.`);
  const { width, height, rgb } = decodePng(await readFile(screenshot));
  if (`${width}x${height}` !== sizes[scene]) throw new Error(`Unexpected screenshot size for ${scene}/${mode}.`);
  if (!rgb.some((value, i) => i % 3 === 0 && value === 201)) {
    throw new Error(`${scene}/${mode} did not capture the fixture palette.`);
  }
  if (mode !== 'canvas2d' && stats.drawCalls !== 1) throw new Error(`${scene}/${mode} should draw one batch.`);
  const pixelHash = createHash('sha256').update(rgb).digest('hex');
  return { chrome: chrome.version, adapter, pixelHash, ...stats };
}

const stage = await mkdtemp(join(tmpdir(), 'zorza-render2d-'));
try {
  await build({ root, outDir: stage, dirs: ['src', 'shaders', 'bench/render2d'] });
  const scenes = [];
  for (const scene of names as Scene[]) {
    const modes: Mode[] = ['canvas2d', 'zorza-a', 'zorza-b'];
    if (scene === 'patch896') modes.push('region');
    type Sample = Awaited<ReturnType<typeof launch>>;
    const samples = new Map(modes.map(mode => [mode, [] as Sample[]]));
    let pixelHash: string | undefined;
    for (let rep = 0; rep < reps; rep++) {
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[(i + rep) % modes.length];
        const sample = await launch(stage, scene, mode);
        pixelHash ??= sample.pixelHash;
        if (sample.pixelHash !== pixelHash) throw new Error(`${scene}/${mode} screenshot differs from the reference.`);
        samples.get(mode)!.push(sample);
      }
    }
    const reference = samples.get('canvas2d')!, a = samples.get('zorza-a')!, b = samples.get('zorza-b')!;
    const rows = [...samples].map(([mode, runs]) => ({
      mode, cpuMeanMs: median(runs.map(run => run.cpu.mean)), frameP95Ms: median(runs.map(run => run.frameMs.p95)),
      frameP99Ms: median(runs.map(run => run.frameMs.p99)), firstDrawMs: median(runs.map(run => run.initMs)),
      uploadBytes: runs[0].uploadBytes, instanceBytes: runs[0].instanceBytes, runs,
    }));
    const gpu = [];
    if (values.timestamps) {
      for (const mode of modes.filter(mode => mode === 'zorza-a' || mode === 'region')) {
        const sample = await launch(stage, scene, mode, true);
        if (sample.pixelHash !== pixelHash) throw new Error(`${scene}/${mode} with timestamps differs from the reference.`);
        gpu.push({ mode, ...sample });
      }
    }
    scenes.push({ scene, pixelHash, rows, gpu,
      referenceToZorza: median(reference.map((sample, i) => sample.cpu.mean / a[i].cpu.mean)),
      maxAaDifference: Math.max(...a.map((sample, i) => Math.abs(sample.cpu.mean - b[i].cpu.mean))),
    });
  }
  const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout?.trim();
  const report = { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')),
    platform: platform(), architecture: arch(), cpu: cpus()[0]?.model, reps, scenes };
  const json = JSON.stringify(report, null, 2) + '\n';
  await writeComparisonJson(output, json);
  process.stdout.write(json);
} finally {
  await rm(stage, { recursive: true, force: true });
}
