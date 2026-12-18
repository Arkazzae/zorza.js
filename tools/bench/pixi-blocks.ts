// node tools/bench/pixi-blocks.ts --pixi bench/.vendor --out .shots/blocks [--gpu|--frames|--controls] [--launches 9] [--angles repeat|unique|mixed]
// CPU submission or separate GPU timings for 10,000 moving sprites. The GPU mode opens one
// browser per implementation. CPU controls use PixiJS 8.23.0 with --controls --angles repeat or unique.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, hostname, loadavg, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { productionPlugin } from '../production.ts';
import { readGpuWindow } from './pixi-window.ts';
import { controlOrder, controlVerdict } from './pixi-controls.ts';
import { framePlan, readFrameWindow, summarizeFrames } from './pixi-blocks-frames.ts';

const names = ['addSprite', 'Sprite', 'addMany2D', 'ParticleContainer'];
function workloads(selection?: string) {
  const patterns = selection === undefined ? ['repeat', 'unique'] : [selection];
  assert(patterns.every(p => ['repeat', 'unique', 'mixed'].includes(p)), 'expected --angles repeat, unique or mixed');
  return ['webgpu', 'webgl2'].flatMap(backend => patterns.map(angles => ({ backend, angles })));
}
interface Request { backend: string; angles: string; pixi: string; order: number }

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  return (values[(values.length - 1) >> 1] + values[values.length >> 1]) / 2;
}

export function readLaunch(report: Record<string, any>, request: Request, gpu = false, frames = false) {
  const { stats: s, chrome, adapter } = report;
  assert(report.ok === true && !report.error && report.gpuErrors?.count === 0, 'shot or GPU error');
  assert.deepEqual(report.exceptions, []);
  assert(chrome?.version && Array.isArray(chrome.flags), 'missing Chrome identity');
  assert.deepEqual(report.size, { width: 1000, height: 1000 });
  assert.equal(report.devicePixelRatio, 1);
  for (const [key, value] of Object.entries({ ...request, N: 10000, W: 1000, H: 1000, warmup: 16, paints: gpu || frames ? 1 : 4, samples: frames ? 120 : 48,
    checksDone: true, passed: 27, failed: 0 })) assert.equal(s[key], value, key);
  assert.deepEqual(s.errors, []);
  assert(Array.isArray(s.checks) && s.checks.length === 27 && s.checks.every((c: any) => c.pass === true), 'failed checks');
  const checks = new Map<string, any>(s.checks.map((c: any) => [c.name, c.measured]));
  assert(checks.has('no validation errors') && checks.get('motion')?.changed > 0, 'missing motion or validation check');
  for (const name of names) {
    for (const frame of [30, 31, 0]) {
      for (const reference of name === 'addSprite' ? [' CPU RGB '] : [' CPU RGB ', ' vs addSprite RGB ']) {
        const diff = checks.get(name + reference + frame);
        assert.equal(diff?.pixels, 0);
        assert.equal(diff?.alphaDiff, 0);
      }
    }
    const work = s.api[name], measured = checks.get(name + ' draws');
    for (const key of ['draws', 'bufferBytes', 'textureBytes']) {
      const value = work[key];
      assert(Number.isSafeInteger(value) && value >= (key === 'textureBytes' ? 0 : 1), name + ' invalid ' + key);
      assert.equal(value, measured?.[key], name + ' inconsistent ' + key);
    }
  }

  const renderer = s.renderers[0];
  assert(typeof renderer === 'string' && renderer.trim() && !/swiftshader|llvmpipe|software|softpipe|WARP/i.test(renderer), 'software or unknown GPU');
  assert.deepEqual(s.renderers, names.map(() => renderer));
  if (request.backend === 'webgpu') assert(adapter?.vendor && adapter.fallback === false, 'missing or fallback WebGPU adapter');

  const identity = { ...request, chrome: { version: chrome.version, flags: chrome.flags }, renderer, adapter };
  if (frames) {
    assert(!gpu && !s.raw && !s.times && !s.gpu, 'mixed frame timings');
    const name = names[request.order], frame = readFrameWindow(s.frames, name, request.backend);
    return { ...identity, ms: { [name]: frame.p99Ms }, frame };
  }
  assert(!s.frames, 'unexpected frame intervals');
  if (gpu) {
    assert(!s.raw && !s.times, 'mixed CPU and GPU samples');
    const value = readGpuWindow(s.gpu, names[request.order], request.backend);
    return { ...identity, ms: { [names[request.order]]: value } };
  }
  assert(!s.gpu, 'unexpected GPU samples');
  assert(Array.isArray(s.raw) && s.raw.length === 48, 'incomplete sample series');
  for (const [i, sample] of s.raw.entries()) {
    const shift = (request.order + (i >> 1)) % 4;
    const order = names.slice(shift).concat(names.slice(0, shift));
    assert.deepEqual(sample.order, i % 2 ? order.reverse() : order);
    for (const name of names) assert(Number.isFinite(sample.ms[name]) && sample.ms[name] > 0, 'invalid CPU time for ' + name);
  }
  const ms = Object.fromEntries(names.map(name => {
    const value = median(s.raw.map((sample: any) => sample.ms[name]));
    assert.equal(s.times.find((t: any) => t.name === name)?.medianMs, value, 'inconsistent median for ' + name);
    return [name, value];
  }));
  return { ...identity, ms };
}

export function summarize(rows: ReturnType<typeof readLaunch>[], launches: number, pixi: string, selection?: string, gpu = false) {
  const cases = workloads(selection);
  const size = gpu ? launches * names.length : launches;
  assert(Number.isSafeInteger(launches) && launches > 0 && rows.length === size * cases.length, 'incomplete series');
  return cases.map(({ backend, angles }) => {
    const group = rows.filter(r => r.backend === backend && r.angles === angles);
    assert.equal(group.length, size);
    for (const [i, row] of group.entries()) {
      assert.equal(row.pixi, pixi);
      assert.equal(row.order, launchOrder(i, gpu));
      assert.deepEqual(Object.keys(row.ms).sort(), gpu ? [names[row.order]] : [...names].sort());
      assert.deepEqual(row.chrome, rows[0].chrome);
      const first = rows.find(r => r.backend === backend)!;
      assert.equal(row.renderer, first.renderer);
      assert.deepEqual(row.adapter, first.adapter);
    }
    const medianMs = Object.fromEntries(names.map((name, k) => {
      const series = gpu ? group.filter(r => r.order === k) : group;
      assert.equal(series.length, launches);
      return [name, median(series.map(r => r.ms[name]))];
    }));
    const metric = gpu ? (backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs') : 'submissionMs';
    return { backend, angles, metric, launches, medianMs };
  });
}

// In GPU mode one browser measures one row. Alternate the order of complete groups.
function launchOrder(i: number, gpu: boolean): number {
  return gpu && Math.floor(i / 4) % 2 ? 3 - i % 4 : i % 4;
}

export function launchPlan(launches: number, pixi: string, selection?: string, gpu = false, controls = false) {
  const cases = workloads(selection);
  const plan: { group: number; role: string | undefined; request: Request }[] = [];
  if (controls) {
    assert(!gpu && pixi === '8.23.0' && launches === 9 && (selection === 'repeat' || selection === 'unique'),
      '--controls requires CPU, PixiJS 8.23.0, nine launches and --angles repeat or unique');
  }
  for (let i = 0; i < (gpu ? launches * names.length : launches); i++) {
    const group = i + 1;
    for (const role of controls ? controlOrder(group) : [undefined]) {
      for (const item of i % 2 ? [...cases].reverse() : cases) {
        plan.push({ group, role, request: { ...item, pixi, order: launchOrder(i, gpu) } });
      }
    }
  }
  return plan;
}

export type Launch = ReturnType<typeof readLaunch> & {
  launch: number; role?: string; sha256: string; api?: object; frame?: ReturnType<typeof readFrameWindow>;
};

export function summarizeControls(rows: Launch[], angles?: string) {
  const plan = launchPlan(9, '8.23.0', angles, false, true);
  assert.equal(rows.length, plan.length, 'incomplete controls');
  assert.equal(new Set(rows.map(r => r.sha256)).size, rows.length, 'reused shot report');
  for (const [i, row] of rows.entries()) {
    const { group, role, request } = plan[i];
    assert.equal(row.launch, group);
    assert.equal(row.role, role);
    const { backend, angles, pixi, order } = row;
    assert.deepEqual({ backend, angles, pixi, order }, request);
    assert.deepEqual(Object.keys(row.ms).sort(), [...names].sort());
    assert.deepEqual(row.chrome, rows[0].chrome);
    const first = rows.find(r => r.backend === backend)!;
    assert.equal(row.renderer, first.renderer);
    assert.deepEqual(row.adapter, first.adapter);
    assert(row.api);
    assert.deepEqual(row.api, first.api, 'work counters changed on ' + backend);
  }
  return workloads(angles).flatMap(({ backend, angles }) => {
    const group = rows.filter(r => r.backend === backend);
    return [['addSprite', 'Sprite'], ['addMany2D', 'ParticleContainer']].map(([zorza, pixi]) => {
      const samples = group.map(row => ({ group: row.launch, role: row.role!, receipt: row.sha256,
        zorza: row.ms[zorza], pixi: row.ms[pixi] }));
      return { backend, angles, zorza, pixi, metric: 'submissionMs', verdict: controlVerdict(samples) };
    });
  });
}

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

interface Series {
  pixi: string; out: string; launches: number; gpu: boolean; controls: boolean; angles?: string; frames?: boolean;
}

// Keep production assets, browser options, and image and timing checks identical for both drivers.
export async function collectBlockShots(values: Series, planFor: (pixi: string) => ReturnType<typeof launchPlan>, runner: string) {
  const { launches, gpu } = values, cases = workloads(values.angles);
  assert(Number.isSafeInteger(launches) && launches > 0, '--launches must be a positive integer');
  const root = process.cwd(), out = resolve(values.out), vendor = resolve(values.pixi, 'node_modules/pixi.js');
  const manifest = JSON.parse(readFileSync(join(vendor, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'pixi.js');
  const pixi = manifest.version as string;
  assert(pixi === '8.22.0' || pixi === '8.23.0', 'expected PixiJS 8.22.0 or 8.23.0');
  const plan = planFor(pixi);
  const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
  assert.equal(esbuild.version, '0.28.2');
  mkdirSync(out, { recursive: true });
  assert.equal(readdirSync(out).length, 0, 'use an empty --out directory for each series');
  const stage = mkdtempSync(join(tmpdir(), 'zorza-pixi-blocks-'));
  try {
    const page = 'bench/render2d/pixi-blocks';
    const define = { PIXI_BLOCKS_GPU: String(gpu), PIXI_BLOCKS_FRAMES: String(!!values.frames) };
    await esbuild.build({ entryPoints: [page + '/page.ts'], outdir: stage, define, format: 'esm', target: 'es2022',
      splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([root])] });
    copyFileSync(page + '/index.html', join(stage, 'index.html'));
    copyFileSync(join(vendor, 'dist/pixi.min.mjs'), join(stage, 'pixi.min.mjs'));
    const identity = {
      revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      pixi, launches, cases, gpu, production: true, esbuild: esbuild.version, node: process.version,
      ...(values.controls && { controls: true, controlsSha256: sha256('tools/bench/pixi-controls.ts') }),
      ...(values.frames && { frames: true, framesSha256: sha256('tools/bench/pixi-blocks-frames.ts') }),
      host: hostname(), os: release(), cpu: cpus()[0]?.model, device: process.env.DRI_PRIME,
      runnerSha256: sha256(runner), shotSha256: sha256('tools/shot.ts'),
      ...(gpu && { blocksSha256: sha256(import.meta.filename), windowSha256: sha256('tools/bench/pixi-window.ts') }),
      siteSha256: Object.fromEntries(readdirSync(stage).sort().map(file => [file, sha256(join(stage, file))])),
    };
    writeFileSync(join(out, 'machine.json'), JSON.stringify(identity, null, 2), { flag: 'wx' });
    const rows = [];
    for (const { group, role, request } of plan) {
      const file = ['launch', group, ...(role ? [role] : []), request.backend, request.angles].join('-');
      const params: URLSearchParams = new URLSearchParams({ ...request, order: String(request.order) });
      const before = loadavg();
      const shot: SpawnSyncReturns<string> = spawnSync(process.execPath, ['tools/shot.ts', '--root', stage, '--page', 'index.html', '--mode', 'plain',
        '--size', '1000x1000', '--frames', '2', '--timeout', '90', '--url-params', params.toString(), '--out', join(stage, role ? file + '.png' : 'shot.png')],
      { encoding: 'utf8', maxBuffer: 16 << 20 });
      const path = join(out, file + '.json');
      writeFileSync(path, shot.stdout ?? '', { flag: 'wx' });
      if (shot.error) throw shot.error;
      assert.equal(shot.status, 0, file + ' failed, see ' + path + '\n' + shot.stderr.slice(-500));
      const report = JSON.parse(shot.stdout);
      const result = readLaunch(report, request, gpu, values.frames);
      rows.push({ launch: group, ...result, ...(role && { role, api: report.stats.api }),
        loadBefore: before, loadAfter: loadavg(), file: file + '.json', sha256: sha256(path) });
      console.log(file, result.ms);
    }
    return { identity, rows, out };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    controls: { type: 'boolean', default: false }, frames: { type: 'boolean', default: false },
    gpu: { type: 'boolean', default: false }, pixi: { type: 'string' }, out: { type: 'string' }, launches: { type: 'string', default: '9' }, angles: { type: 'string' },
  } });
  const { pixi, out, angles, gpu, frames, controls: calibrate } = values, launches = Number(values.launches);
  assert(pixi && out, 'provide --pixi <dir holding node_modules/pixi.js> --out <empty dir>');
  assert(!frames || (!gpu && !calibrate), 'run --frames separately from --gpu and --controls');
  const { identity, rows } = await collectBlockShots({ pixi, out, angles, gpu, frames, launches, controls: calibrate },
    version => frames ? framePlan(launches, version, angles) : launchPlan(launches, version, angles, gpu, calibrate), import.meta.filename);
  const controls = calibrate ? summarizeControls(rows, angles) : undefined;
  const summary = frames ? summarizeFrames(rows, launches, angles)
    : summarize(controls ? rows.filter(r => r.role === 'A') : rows, launches, identity.pixi, angles, gpu);
  writeFileSync(join(out, 'summary.json'), JSON.stringify({ identity, summary, rows, controls }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary, null, 2));
}
