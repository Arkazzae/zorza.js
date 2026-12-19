// One diagnostic launch per backend by default. Add --controls for nine independent CPU groups.
// node tools/bench/pixi-tiling.ts --pixi .shots/pixi823 --out .shots/tiling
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

function checkImages(report: Record<string, any>, backend: string, mesh?: string) {
  const { stats: s } = report;
  assert(report.ok === true && !report.error && report.gpuErrors?.count === 0);
  assert.deepEqual(report.exceptions, []);
  assert.deepEqual(report.size, { width: 1920, height: 1080 });
  assert.equal(report.devicePixelRatio, 1);
  if (backend === 'webgpu') assert(report.adapter?.vendor && report.adapter.fallback === false);
  assert(s.renderers[0] && s.renderers.length === 2 && s.renderers[0] === s.renderers[1]);
  assert.deepEqual(s.errors, []);
  if (mesh) {
    assert.equal(s.kind, mesh);
    assert.equal(s.pixi, '8.23.0');
    assert.equal(s.backend, backend);
    assert(s.checksDone && s.passed === 12 && !s.failed && s.checks.length === 12);
    const checks = new Map<string, any>(s.checks.map((c: any) => [c.name, c.pass && c.measured]));
    for (const x of [0, 1, -33, 31]) {
      const area = checks.get('coverage ' + x);
      assert(area.covered > 50000 && area.changed > 1000);
    }
    for (const name of ['pixi 0', 'pixi 1', 'pixi -33', 'pixi 31', 'zorza replay', 'pixi replay']) {
      const diff = checks.get(name);
      assert(diff.pixels === 0 && diff.maxDiff === 0 && diff.alphaErrors === 0, name);
    }
    assert.equal(checks.get('streams').bytes, (mesh === 'rope' ? 129 * 2 : 33 * 17) * 16);
    assert.deepEqual(checks.get('validation'), { gpuErrors: 0, lateCompiles: 0 });
    return;
  }
  for (const [key, value] of Object.entries({ backend, pixi: '8.23.0', width: 1920, height: 1080,
    checksDone: true, passed: 21, failed: 0 })) assert.equal(s[key], value, key);
  assert.deepEqual(s.region, { x: 13, y: 19, width: 32, height: 32 });
  assert.equal(s.checks.length, 21);
  const checks = new Map<string, any>(s.checks.map((c: any) => [c.name, c.pass === true && c.measured]));
  function exact(key: string) {
    const diff = checks.get(key);
    assert(diff?.pixels === 0 && diff.maxDiff === 0 && diff.alphaErrors === 0, key);
  }
  for (const [x, y, tiles] of [[0, 0, 2040], [1, -1, 2135], [-33, 65, 2074], [31, 31, 2135],
    [-32, 32, 2040], [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, 2074]]) {
    const key = x + ',' + y;
    exact('tile ' + key);
    exact('pixi ' + key);
    assert.deepEqual(checks.get('atlas ' + key), { invalid: 0, tiles, visibleItems: 1, drawCalls: 1 });
  }
  exact('zorza replay');
  exact('pixi replay');
  assert.deepEqual(checks.get('validation'), { gpuErrors: 0, lateCompiles: 0 });
}

function readShot(report: Record<string, any>, backend: string, expectedPaints: number) {
  const { stats: s } = report;
  const { raw, samples, warmup, paints } = s.cpu;
  assert(samples === 48 && raw.length === samples && warmup === 16 && paints === expectedPaints);
  const medianUs = (name: string) => {
    const values: number[] = raw.map((pair: any) => pair[name]);
    assert(values.every(t => Number.isFinite(t) && t >= 0));
    values.sort((a, b) => a - b);
    const median = 500 * (values[23] + values[24]);
    assert(median > 0, 'timer resolution insufficient');
    return median;
  };
  return { backend, paints, renderer: s.renderers[0], presentation: s.presentation as Presentation, medianSubmissionUs: { zorza: medianUs('zorza'), pixi: medianUs('pixi') } };
}

const backends = ['webgpu', 'webgl2'];

export function tilingPlan() {
  return Array.from({ length: 9 }, (_, i) => {
    const group = i + 1, first = i % 2 ? 'pixi' : 'zorza';
    const order = i % 2 ? [...backends].reverse() : backends;
    return controlOrder(group).flatMap(role => order.map(backend => ({ group, role, backend, first })));
  }).flat();
}

type Entry = ReturnType<typeof tilingPlan>[number];
interface Counts { draws: number; bufferBytes: number; textureBytes: number }
type Launch = Entry & ReturnType<typeof readShot> & Identity;
interface Presentation { drawingBufferFormat: number | null; passCount: number; targetBytes: number }
interface Identity {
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
  assert.equal(targetBytes, fallback ? 1920 * 1080 * 4 : 0);
  assert.equal(row.api.zorza.draws, passCount);
  assert.equal(row.api.pixi.draws, 1);
  for (const work of [row.api.zorza, row.api.pixi]) {
    assert(Number.isSafeInteger(work.draws) && work.draws > 0);
    assert(Number.isSafeInteger(work.bufferBytes) && work.bufferBytes >= 0);
    if (backend === 'webgpu') assert(work.bufferBytes > 0, 'scrolling must update a WebGPU buffer');
    assert.equal(work.textureBytes, 0, 'scrolling should not upload any texture');
  }
}

function checkIdentity(row: Identity, first: Identity, base: Identity) {
  const { backend } = row;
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

export function summarizeTiling(rows: Launch[]) {
  const plan = tilingPlan();
  assert.equal(rows.length, plan.length, 'incomplete controls');
  assert.equal(new Set(rows.map(r => r.sha256)).size, rows.length, 'reused shot report');
  for (const [i, row] of rows.entries()) {
    const { group, role, backend, first } = row;
    assert.deepEqual({ group, role, backend, first }, plan[i], 'unexpected tiling launch order');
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

export function tilingGpuPlan(backend: string, controls: boolean) {
  assert(backends.includes(backend), 'select --gpu webgpu or --gpu webgl2');
  return Array.from({ length: controls ? 9 : 1 }, (_, i) => {
    const launch = i + 1;
    const roles = controls ? gpuControlOrder(launch) : ['A', 'P'];
    return roles.map(role => ({ backend, launch, role, engine: role === 'P' ? 'pixi' : 'zorza' }));
  }).flat();
}

type GpuEntry = ReturnType<typeof tilingGpuPlan>[number];
type GpuLaunch = GpuEntry & Identity & { ms: number; metric: string };

export function readTilingWindow(stats: Record<string, any>, engine: string, backend: string) {
  assert(!stats.cpu && stats.first === engine && stats.backend === backend);
  const data = stats.gpu;
  assert(data.warmup === 16 && data.samples === 48 && data.paints === 1);
  assert.deepEqual(data.phases, [[0, 0], [1, -1], [-33, 65], [31, 31]]);
  const ms = readGpuWindow(data, engine, backend);
  if (backend === 'webgpu') assert.equal(data.first.passes.length, 1, 'expected a single render pass');
  return { ms, metric: String(data.metric) };
}

export function summarizeTilingGpu(rows: GpuLaunch[], backend: string, controls: boolean) {
  const plan = tilingGpuPlan(backend, controls);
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
    fallback: { type: 'boolean' }, mesh: { type: 'string' }, gpu: { type: 'string' }, images: { type: 'boolean', default: false }, paints: { type: 'string' },
    controls: { type: 'boolean', default: false }, pixi: { type: 'string' }, out: { type: 'string' },
  } });
  assert(values.pixi && values.out, 'provide --pixi <dir holding node_modules/pixi.js> --out <empty dir>');
  const mesh = values.mesh;
  if (values.fallback) assert(mesh && values.images, 'use --fallback with --mesh and --images');
  if (mesh !== undefined) assert(['rope', 'grid', 'quad'].includes(mesh));
  const { gpu, controls } = values, paints = Number(values.paints ?? '32');
  if (gpu !== undefined) assert(backends.includes(gpu) && !values.images && values.paints === undefined,
    'use --gpu webgpu|webgl2 separately from --paints and --images');
  assert(paints === 8 || paints === 32, 'expected --paints 8 or 32');
  assert(!(controls && values.images), 'choose either --controls or --images');
  const vendor = resolve(values.pixi, 'node_modules/pixi.js'), out = resolve(values.out);
  const manifest = JSON.parse(readFileSync(join(vendor, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'pixi.js');
  assert.equal(manifest.version, '8.23.0');
  const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
  assert.equal(esbuild.version, '0.28.2');
  mkdirSync(out, { recursive: true });
  assert.equal(readdirSync(out).length, 0, 'use an empty directory for each run');
  const stage = mkdtempSync(join(tmpdir(), 'zorza-tiling-'));
  try {
    const page = mesh ? 'bench/render2d/meshes' : 'bench/render2d/tiling';
    await esbuild.build({ entryPoints: [page + '/page.ts'], outdir: stage, format: 'esm', target: 'es2022',
      splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([process.cwd()])] });
    copyFileSync(page + '/index.html', join(stage, 'index.html'));
    copyFileSync(join(vendor, 'dist/pixi.min.mjs'), join(stage, 'pixi.min.mjs'));
    const revision = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
    const diagnostic = !controls || (!gpu && paints !== 32);
    const identity = { mesh, fallback: values.fallback, images: values.images, paints: gpu ? 1 : paints, diagnostic,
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
      ? tilingGpuPlan(gpu, controls) : controls ? tilingPlan() : backends.map(backend => ({ backend }));
    for (const entry of plan) {
      const { backend } = entry;
      if (values.fallback && backend !== 'webgl2') continue;
      const file = 'engine' in entry ? [entry.launch, entry.role, backend, entry.engine].join('-')
        : 'group' in entry ? [entry.group, entry.role, backend].join('-') : backend;
      const params: URLSearchParams = new URLSearchParams({ backend });
      if ('engine' in entry) params.set('gpu', entry.engine);
      else params.set('paints', String(paints));
      if (mesh) params.set('mesh', mesh);
      if (values.fallback) params.set('fallback', '1');
      if (values.images) params.set('images', '1');
      if ('group' in entry) params.set('first', entry.first);
      const shot = spawnSync(process.execPath, ['tools/shot.ts', '--root', stage, '--page', 'index.html', '--mode', 'plain',
        '--size', '1920x1080', '--frames', '2', '--timeout', '90', '--url-params', params.toString(),
        '--out', join(controls ? stage : out, file + '.png')], { encoding: 'utf8', maxBuffer: 16 << 20 });
      writeFileSync(join(out, file + '.json'), shot.stdout ?? '', { flag: 'wx' });
      if (shot.stderr) writeFileSync(join(out, file + '.log'), shot.stderr, { flag: 'wx' });
      try {
        if (shot.error) throw shot.error;
        assert.equal(shot.status, 0, 'shot failed, see ' + join(out, file + '.json'));
        const report = JSON.parse(shot.stdout);
        checkImages(report, backend, mesh);
        const { presentation, api } = report.stats;
        checkWork({ backend, presentation, api });
        if (values.fallback) assert.equal(presentation.passCount, 2);
        if (mesh) assert.equal(api.zorza.bufferBytes, (mesh === 'rope' ? 258 : 561) * 16 + (backend === 'webgpu' ? 16 : 0));
        if (values.images) {
          const image = { backend, checks: report.stats.passed, presentation, api };
          rows.push(image);
          console.log(JSON.stringify(image));
          continue;
        }
        if ('engine' in entry) {
          const { chrome, adapter, stats } = report;
          const timing = readTilingWindow(stats, entry.engine, backend);
          gpuRows.push({ ...entry, ...timing, chrome: { version: chrome.version, flags: chrome.flags },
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
      const result = summarizeTilingGpu(gpuRows, gpu, controls);
      writeFileSync(join(out, 'summary.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
      if ('verdict' in result) console.log(result.verdict?.decision);
    } else {
      const summary = controls ? { diagnostic, rows: launches, controls: summarizeTiling(launches) }
        : { diagnostic: true, rows };
      if (controls) console.log(JSON.stringify(summary.controls, null, 2));
      writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
    }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
