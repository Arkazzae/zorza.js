import { diagonals, expectedCoverage } from './group-poses.ts';
// One diagnostic launch per backend by default. Add --controls for nine independent CPU groups.
// node tools/bench/pixi-render-group.ts --pixi .shots/pixi823 --out .shots/render-group
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readGpuWindow } from './pixi-window.ts';
import { controlOrder, controlVerdict, gpuComparison, gpuControlOrder } from './pixi-controls.ts';
import { productionPlugin } from '../production.ts';

const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function checkImages(report: Record<string, any>, backend: string, move: string, frames: number, surface = 'auto') {
  const { stats: s } = report;
  assert(report.ok === true && !report.error && report.gpuErrors?.count === 0);
  assert.deepEqual(report.exceptions, []);
  assert.deepEqual(report.size, { width: 1024, height: 1024 });
  assert.equal(report.devicePixelRatio, 1);
  if (backend === 'webgpu') assert(report.adapter?.vendor && report.adapter.fallback === false);
  assert(s.renderers[0] && s.renderers.length === 2 && s.renderers[0] === s.renderers[1]);
  assert.deepEqual(s.errors, []);
  assert.equal(s.move, move);
  assert.equal(s.count, 10000);
  assert.equal(s.backend, backend);
  assert.equal(s.pixi, '8.23.0');
  assert.equal(s.checksDone, true);
  const positions = move === 'transform' ? 9 + diagonals.length : 9;
  assert.equal(s.passed, 2 * positions + 3);
  assert.equal(s.failed, 0);
  assert.equal(s.surface, surface);
  if (surface === 'transparent') {
    assert.equal(s.presentation.passCount, 2);
    assert.equal(s.presentation.targetBytes, 1024 * 1024 * 4);
    assert.equal(s.api.zorza.draws, 2);
    assert.equal(s.api.zorza.bufferBytes, backend === 'webgpu' ? 560016 : 560000);
  } else {
    checkWork({ backend, presentation: s.presentation, api: s.api });
    if (surface === 'fallback') assert.equal(s.presentation.passCount, 2);
  }
  assert.equal(s.api.zorza.textureBytes, 0);
  assert(s.api.pixi.draws > 0 && s.api.pixi.textureBytes === 0);
  const checks = new Map<string, any>(s.checks.map((c: any) => [c.name, c.pass === true && c.measured]));
  for (const key of ['replay', ...Array.from({ length: positions }, (_, i) => ['CPU ' + i, 'Pixi ' + i]).flat()]) {
    const diff = checks.get(key);
    const index = key === 'replay' ? 0 : Number(key.split(' ')[1]);
    const expected = index < 9 ? expectedCoverage(index, move) : diff?.covered;
    assert(diff && expected > 0 && diff.alphaErrors === 0 && diff.pixels === 0 && diff.maxDiff === 0 &&
      diff.covered === expected && diff.other === expected, key);
  }
  let sets = 1;
  if (surface === 'transparent') {
    sets = frames;
    // Whole-pixel translations can visit the same coordinate on successive frames.
    if (move === 'translate') {
      let x = 0, y = 24;
      for (let i = 1; i < 256; i++) {
        const a = i * Math.PI / 128, u = Math.round(24 * Math.sin(a)), v = Math.round(24 * Math.cos(a));
        if (x === u && y === v) sets--;
        x = u; y = v;
      }
    }
  }
  assert.deepEqual(checks.get('upload'), { uploads: 560000 * sets, frames });
  assert.deepEqual(checks.get('validation'), { gpuErrors: 0, lateCompiles: 0 });
}

export function readShot(report: Record<string, any>, backend: string, expectedPaints: number) {
  const { stats: s } = report;
  const { clock } = report;
  assert(clock?.isolated === true && Number.isSafeInteger(clock.increments) && clock.increments > 0 &&
    Number.isFinite(clock.minimumStepMs) && clock.minimumStepMs > 0 && clock.minimumStepMs < 0.1, 'invalid isolated clock');
  const { raw, samples, warmup, paints } = s.cpu;
  assert(samples === 48 && raw.length === samples && warmup === 16 && paints === expectedPaints);
  const medianUs = (name: string) => {
    const values: number[] = raw.map((pair: any) => pair[name]);
    assert(values.every(t => Number.isFinite(t) && t * paints >= 2 * clock.minimumStepMs), 'unresolved CPU batch');
    values.sort((a, b) => a - b);
    const median = 500 * (values[23] + values[24]);
    assert(median * paints >= 20 * clock.minimumStepMs * 1000, 'clock step exceeds 5% of median batch');
    return median;
  };
  return { backend, clock, move: String(s.move), paints, renderer: s.renderers[0], presentation: s.presentation as Presentation, medianSubmissionUs: { zorza: medianUs('zorza'), pixi: medianUs('pixi') } };
}

const backends = ['webgpu', 'webgl2'];

export function groupPlan() {
  return Array.from({ length: 9 }, (_, i) => {
    const group = i + 1, first = i % 2 ? 'pixi' : 'zorza';
    const order = i % 2 ? [...backends].reverse() : backends;
    return controlOrder(group).flatMap(role => order.map(backend => ({ group, role, backend, first })));
  }).flat();
}

type Entry = ReturnType<typeof groupPlan>[number];
interface Counts { draws: number; bufferBytes: number; textureBytes: number }
type Launch = Entry & ReturnType<typeof readShot> & Identity;
interface Presentation { drawingBufferFormat: number | null; passCount: number; targetBytes: number }
interface Identity {
  move: string;
  presentation: Presentation;
  backend: string;
  renderer: string;
  sha256: string;
  chrome: { version: string; flags: string[] };
  adapter: { vendor?: string; fallback?: boolean } | null;
  api: Record<'zorza' | 'pixi', Counts>;
}

function checkWork(row: Pick<Identity, 'backend' | 'presentation' | 'api'>) {
  const { backend, presentation } = row;
  const { drawingBufferFormat, passCount, targetBytes } = presentation;
  if (backend === 'webgpu') assert.equal(drawingBufferFormat, null);
  else {
    assert.equal(backend, 'webgl2');
    // SRGB8_ALPHA8, RGBA8, RGB8 or no drawingBufferFormat property.
    assert(drawingBufferFormat === 0x8c43 || drawingBufferFormat === 0x8058 ||
      drawingBufferFormat === 0x8051 || drawingBufferFormat === null, 'unexpected drawing buffer format');
  }
  const fallback = backend === 'webgl2' && drawingBufferFormat !== 0x8c43;
  assert.equal(passCount, fallback ? 2 : 1);
  assert.equal(targetBytes, fallback ? 1024 * 1024 * 4 : 0);
  assert.equal(row.api.zorza.draws, passCount);
  assert.equal(row.api.pixi.draws, 1);
  assert.equal(row.api.zorza.bufferBytes, backend === 'webgpu' ? 32 : 0, 'unexpected group WebGPU buffer or GL upload');
  for (const work of [row.api.zorza, row.api.pixi]) {
    assert(Number.isSafeInteger(work.draws) && work.draws > 0);
    assert(Number.isSafeInteger(work.bufferBytes) && work.bufferBytes >= 0);
    if (backend === 'webgpu') assert(work.bufferBytes > 0, 'moving a group must update a WebGPU buffer');
    assert.equal(work.textureBytes, 0, 'moving a group should not upload any texture');
  }
}

function checkIdentity(row: Identity, first: Identity, base: Identity) {
  const { backend } = row;
  assert(row.move === 'translate' || row.move === 'transform');
  assert.equal(row.move, first.move, 'mixed group motion');
  assert(row.chrome.version && Array.isArray(row.chrome.flags));
  assert.deepEqual(row.chrome, first.chrome);
  assert(row.renderer && !/swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i.test(row.renderer));
  assert.equal(row.renderer, base.renderer);
  if (backend === 'webgpu') assert(row.adapter?.vendor && row.adapter.fallback === false);
  assert.deepEqual(row.adapter, base.adapter);
  checkWork(row);
  assert.deepEqual(row.presentation, base.presentation, 'presentation changed on ' + backend);
  assert.deepEqual(row.api, base.api, 'work counters changed on ' + backend);
}

export function summarizeGroups(rows: Launch[]) {
  const plan = groupPlan();
  assert.equal(rows.length, plan.length, 'incomplete controls');
  assert.equal(new Set(rows.map(r => r.sha256)).size, rows.length, 'reused shot report');
  for (const [i, row] of rows.entries()) {
    const { group, role, backend, first } = row;
    assert.deepEqual({ group, role, backend, first }, plan[i], 'unexpected render-group launch order');
    assert(row.paints === 8 || row.paints === 32);
    assert.equal(row.paints, rows[0].paints);
    checkIdentity(row, rows[0], rows.find(r => r.backend === backend)!);
  }
  return backends.map(backend => {
    const series = rows.filter(r => r.backend === backend);
    const verdict = controlVerdict(series.map(r => ({
      group: r.group, role: r.role, receipt: r.sha256, ...r.medianSubmissionUs,
    })));
    return { backend, presentation: series[0].presentation, metric: 'submissionUs', use: series[0].paints === 32 ? 'decision' : 'sensitivity', verdict };
  });
}

export function groupGpuPlan(backend: string, controls: boolean) {
  assert(backends.includes(backend), 'select --gpu webgpu or --gpu webgl2');
  return Array.from({ length: controls ? 9 : 1 }, (_, i) => {
    const launch = i + 1;
    const roles = controls ? gpuControlOrder(launch) : ['A', 'P'];
    return roles.map(role => ({ backend, launch, role, engine: role === 'P' ? 'pixi' : 'zorza' }));
  }).flat();
}

type GpuEntry = ReturnType<typeof groupGpuPlan>[number];
type GpuLaunch = GpuEntry & Identity & { ms: number; metric: string };

export function readGroupWindow(stats: Record<string, any>, engine: string, backend: string) {
  assert(!stats.cpu && stats.first === engine && stats.backend === backend);
  const data = stats.gpu;
  assert(data.warmup === 16 && data.samples === 48 && data.paints === 1);
  assert.equal(data.stride, 4);
  const ms = readGpuWindow(data, engine, backend);
  if (backend === 'webgpu') assert.equal(data.first.passes.length, 1, 'expected a single render pass');
  return { ms, metric: String(data.metric) };
}

export function summarizeGroupsGpu(rows: GpuLaunch[], backend: string, controls: boolean) {
  const plan = groupGpuPlan(backend, controls);
  assert.equal(rows.length, plan.length, 'incomplete GPU series');
  assert.equal(new Set(rows.map(r => r.sha256)).size, rows.length, 'reused shot report');
  const metric = backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs';
  for (const [i, row] of rows.entries()) {
    const { launch, role, backend, engine } = row;
    assert.deepEqual({ launch, role, backend, engine }, plan[i]);
    assert(/^[a-f0-9]{64}$/.test(row.sha256));
    assert.equal(row.metric, metric);
    assert(Number.isFinite(row.ms) && row.ms > 0);
    checkIdentity(row, rows[0], rows[0]);
  }
  const presentation = rows[0].presentation;
  // An isolated diagnostic pair has no validated A/A margin.
  if (!controls) return { backend, presentation, metric, diagnostic: true, rows };
  return { backend, presentation, metric, diagnostic: false, rows, ...gpuComparison(rows, r => r.ms, 'zorza', 'pixi') };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    move: { type: 'string', default: 'transform' }, surface: { type: 'string', default: 'auto' },
    gpu: { type: 'string' }, images: { type: 'boolean', default: false }, paints: { type: 'string' },
    controls: { type: 'boolean', default: false }, pixi: { type: 'string' }, out: { type: 'string' },
  } });
  assert(values.pixi && values.out, 'provide --pixi <dir holding node_modules/pixi.js> --out <empty dir>');
  const { gpu, controls } = values, paints = Number(values.paints ?? '32');
  if (gpu !== undefined) assert(backends.includes(gpu) && !values.images && values.paints === undefined,
    'use --gpu webgpu|webgl2 separately from --paints and --images');
  assert(paints === 8 || paints === 32, 'expected --paints 8 or 32');
  assert(!(controls && values.images), 'choose either --controls or --images');
  const { move, surface } = values;
  assert(move === 'translate' || move === 'transform');
  assert(surface === 'auto' || surface === 'fallback' || surface === 'transparent');
  if (surface === 'transparent') assert(values.images, 'transparent rendering is a functional fallback check');
  if (surface === 'fallback') assert(gpu !== 'webgpu', 'fallback is a GL presentation mode');
  const vendor = resolve(values.pixi, 'node_modules/pixi.js'), out = resolve(values.out);
  const manifest = JSON.parse(readFileSync(join(vendor, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'pixi.js');
  assert.equal(manifest.version, '8.23.0');
  const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
  assert.equal(esbuild.version, '0.28.2');
  mkdirSync(out, { recursive: true });
  assert.equal(readdirSync(out).length, 0, 'use an empty directory for each run');
  const stage = mkdtempSync(join(tmpdir(), 'zorza-render-group-'));
  try {
    const page = 'bench/render2d/render-group';
    await esbuild.build({ entryPoints: [page + '/page.ts'], outdir: stage, format: 'esm', target: 'es2022',
      splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([process.cwd()])] });
    copyFileSync(page + '/index.html', join(stage, 'index.html'));
    copyFileSync(join(vendor, 'dist/pixi.min.mjs'), join(stage, 'pixi.min.mjs'));
    const revision = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
    const diagnostic = !controls || (!gpu && paints !== 32);
    const identity = { move, surface, images: values.images, paints: gpu ? 1 : paints, diagnostic,
      ...(gpu && { gpu, windowSha256: hash('tools/bench/pixi-window.ts') }),
      ...(controls && { controls, controlsSha256: hash('tools/bench/pixi-controls.ts'), gateSha256: hash('tools/bench/gate.ts') }),
      revision: revision.status === 0 ? revision.stdout.trim() : null,
      host: hostname(), device: process.env.DRI_PRIME, node: process.version, pixi: manifest.version, esbuild: esbuild.version,
      production: true, minified: true, runnerSha256: hash(import.meta.filename), shotSha256: hash('tools/shot.ts'),
      siteSha256: Object.fromEntries(readdirSync(stage).sort().map(file => [file, hash(join(stage, file))])) };
    writeFileSync(join(out, 'machine.json'), JSON.stringify(identity, null, 2), { flag: 'wx' });
    const rows = [];
    const launches: Launch[] = [];
    const gpuRows: GpuLaunch[] = [];
    const plan: (Entry | GpuEntry | { backend: string })[] = gpu
      ? groupGpuPlan(gpu, controls) : controls ? groupPlan() : backends.filter(b => surface !== 'fallback' || b === 'webgl2').map(backend => ({ backend }));
    for (const entry of plan) {
      const { backend } = entry;
      const file = 'engine' in entry ? [entry.launch, entry.role, backend, entry.engine].join('-')
        : 'group' in entry ? [entry.group, entry.role, backend].join('-') : backend;
      const selected = surface === 'fallback' && backend === 'webgpu' ? 'auto' : surface;
      const params: URLSearchParams = new URLSearchParams({ backend, move, surface: selected });
      if ('engine' in entry) params.set('gpu', entry.engine);
      else params.set('paints', String(paints));
      if (values.images) params.set('images', '1');
      if ('group' in entry) params.set('first', entry.first);
      const shot = spawnSync(process.execPath, ['tools/shot.ts', '--root', stage, '--page', 'index.html', '--mode', 'plain',
        ...(!gpu ? ['--isolated-clock'] : []), '--size', '1024x1024', '--frames', '2', '--timeout', '90', '--url-params', params.toString(),
        '--out', join(controls ? stage : out, file + '.png')], { encoding: 'utf8', maxBuffer: 16 << 20 });
      writeFileSync(join(out, file + '.json'), shot.stdout ?? '', { flag: 'wx' });
      if (shot.stderr) writeFileSync(join(out, file + '.log'), shot.stderr, { flag: 'wx' });
      try {
        if (shot.error) throw shot.error;
        const report = JSON.parse(shot.stdout);
        if (shot.status !== 0) {
          for (const check of report.stats?.checks ?? []) if (!check.pass) console.error(backend, check.name, check.measured);
          assert.fail('shot failed, see ' + join(out, file + '.json'));
        }
        checkImages(report, backend, move, 266 + (move === 'transform' ? diagonals.length : 0), selected);
        const { presentation, api } = report.stats;

        if (values.images) {
          const image = { backend, checks: report.stats.passed, presentation, api };
          rows.push(image);
          console.log(JSON.stringify(image));
          continue;
        }
        if ('engine' in entry) {
          const { chrome, adapter, stats } = report;
          const timing = readGroupWindow(stats, entry.engine, backend);
          gpuRows.push({ ...entry, ...timing, move, chrome: { version: chrome.version, flags: chrome.flags },
            renderer: stats.renderers[0], adapter, presentation, api, sha256: hash(join(out, file + '.json')) });
          console.log(file, timing.metric, timing.ms);
          continue;
        }
        const row = readShot(report, backend, paints);
        if ('group' in entry) {
          assert.equal(report.stats.first, entry.first);
          const { chrome, adapter } = report;
          launches.push({ ...entry, ...row, chrome: { version: chrome.version, flags: chrome.flags },
            adapter, api, sha256: hash(join(out, file + '.json')) });
          console.log(file, row.medianSubmissionUs);
        } else {
          rows.push(row);
          console.log(row);
        }
      } catch (error) {
        if (controls || gpu) throw error;
        rows.push({ backend, error: String(error) });
        console.error(backend, error);
        process.exitCode = 1;
      }
    }
    if (gpu) {
      const result = summarizeGroupsGpu(gpuRows, gpu, controls);
      writeFileSync(join(out, 'summary.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
      if ('verdict' in result) console.log(result.verdict?.decision);
    } else {
      const summary = controls ? { diagnostic, rows: launches, controls: summarizeGroups(launches) }
        : { diagnostic: true, rows };
      if (controls) console.log(JSON.stringify(summary.controls, null, 2));
      writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
    }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
