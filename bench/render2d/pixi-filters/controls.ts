// One backend and filter per series. The existing diagnostic page supplies all image checks and timing windows.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { modes, width, height } from './fixture.ts';
import { summarizePassTimestamps } from '../../harness/gpu-timer.ts';
import { productionPlugin } from '../../../tools/production.ts';
import { gpuComparison, gpuControlOrder } from '../../../tools/bench/pixi-controls.ts';
import { readGpuWindow } from '../../../tools/bench/pixi-window.ts';

type Report = Record<string, any>;
const version = '8.23.0';
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const exact = { rgb: 0, alpha: 0, peak: 0, first: '' };

function select(backend: string, filter: string) {
  assert(backend === 'webgpu' || backend === 'webgl2', 'select --gpu webgl2 or webgpu');
  assert(modes.some(mode => mode === filter), 'select --filter blur, matrix, offset or sequence');
}

export function filterPlan(backend: string, filter: string) {
  select(backend, filter);
  return Array.from({ length: 9 }, (_, i) => gpuControlOrder(i + 1).map(role => ({
    backend, filter, launch: i + 1, role, engine: role === 'P' ? 'pixi' : 'zorza',
  }))).flat();
}

type Entry = ReturnType<typeof filterPlan>[number];
type Request = Omit<Entry, 'launch' | 'role'> & Partial<Pick<Entry, 'launch' | 'role'>>;

function query(q: Request) {
  const params = new URLSearchParams({ backend: q.backend, mode: q.filter, gpu: q.engine });
  if (q.role !== undefined) {
    params.set('launch', String(q.launch));
    params.set('role', q.role);
  }
  return params.toString();
}

function movement(diff: Report) {
  assert(Number.isSafeInteger(diff.alpha) && diff.alpha > 0 && diff.alpha <= width * height);
  assert(Number.isSafeInteger(diff.rgb) && diff.rgb > 0 && diff.rgb <= 3 * width * height);
  assert(Number.isInteger(diff.peak) && diff.peak > 0 && diff.peak <= 255 && diff.first);
}

function checkCases(stats: Report) {
  assert(stats.checksDone === true && stats.passed === 23 && stats.failed === 0 && stats.checks.length === 23);
  const checks = new Map<string, Report>();
  for (const c of stats.checks) {
    assert(c.pass === true && !checks.has(c.name), 'failed or repeated check');
    checks.set(c.name, c.measured);
  }
  assert.deepEqual(checks.get('GPU validation'), { errors: '' });
  assert.deepEqual(checks.get('same hardware'), { renderer: stats.renderers[0] });
  assert.deepEqual(checks.get('four distinct filtered images'), { count: modes.length });
  assert.deepEqual(Object.keys(stats.cases).sort(), [...modes].sort());
  const work = [];
  for (const mode of modes) {
    const { bytes, counts, diffs, oracle, mapDiffs } = stats.cases[mode];
    assert.deepEqual(oracle, [exact, exact, exact]);
    assert.deepEqual(diffs, [exact, exact, exact]);
    assert.deepEqual(checks.get(mode + ' reference'), exact);
    assert.deepEqual(checks.get(mode + ' exact RGBA'), exact);
    const motion = checks.get(mode + ' motion/replay 0')!;
    movement(motion);
    assert.deepEqual(checks.get(mode + ' motion/replay 1'), motion);
    if (mode === 'offset' || mode === 'sequence') {
      assert.deepEqual(checks.get(mode + ' full map write'), exact);
      assert.deepEqual(checks.get(mode + ' region restore'), exact);
      movement(mapDiffs[0].motion);
      assert.deepEqual(mapDiffs, [{ cpu: exact, pixi: exact, motion: mapDiffs[0].motion },
        { cpu: exact, pixi: exact, motion: exact }]);
    } else assert.deepEqual(mapDiffs, []);
    assert.deepEqual(bytes, [bytes[0], null]);
    assert(Number.isSafeInteger(bytes[0]) && bytes[0] >= width * height * 8);
    assert(Array.isArray(counts) && counts.length === 2);
    for (const count of counts) {
      assert(Number.isSafeInteger(count.draws) && count.draws >= 2);
      assert(Number.isSafeInteger(count.bufferBytes) && count.bufferBytes > 0);
      assert.equal(count.textureBytes, 0);
    }
    work.push({ mode, bytes, counts, motion, mapMotion: mapDiffs[0]?.motion ?? null });
  }
  return work;
}

function checkPasses(data: Report, engine: string, draws: number) {
  const passes: Report[] = data.first.passes;
  // Pixi clears its canvas in a separate pass before drawing the filtered group.
  assert.equal(passes.length, draws + Number(engine === 'pixi'));
  const intervals: bigint[] = [];
  const attachments = passes.map(({ kind, colors, startMs, endMs }) => {
    assert.equal(kind, 'render');
    assert(Number.isFinite(startMs) && startMs >= 0 && Number.isFinite(endMs) && endMs >= startMs);
    intervals.push(BigInt(Math.round(startMs * 1e6)), BigInt(Math.round(endMs * 1e6)));
    assert.equal(colors.length, 1);
    const { width: w, height: h, sampleCount, format } = colors[0].view.texture;
    assert(w >= width && h >= height && sampleCount === 1 && format && colors[0].storeOp === 'store');
    return colors;
  });
  const first = summarizePassTimestamps(intervals);
  assert(first && first.firstNs === 0n && first.busyMs === data.ms[0] &&
    first.spanMs === data.spans[0] && first.sumMs === data.sums[0], 'inconsistent first frame');
  return attachments;
}

export function readFilterShot(report: Report, q: Request) {
  select(q.backend, q.filter);
  assert(q.engine === 'zorza' || q.engine === 'pixi');
  assert(report.ok === true && !report.error && report.mode === 'plain' && report.frames === 2);
  assert.deepEqual(report.gpuErrors, { count: 0, messages: [] });
  assert.deepEqual(report.exceptions, []);
  assert.deepEqual(report.console.errors, []);
  assert.deepEqual(report.size, { width: 1024, height: 1024 });
  assert(report.dpr === 1 && report.devicePixelRatio === 1);
  // The unmodified page chooses the timed engine and mode from these URL parameters.
  const url = new URL(report.url);
  assert(url.pathname === '/index.html' && url.search.slice(1) === query(q), 'wrong launch URL');
  const { stats, chrome, adapter } = report;
  assert(stats.backend === q.backend && stats.pixi === version && !stats.cpu);
  assert(chrome.version && Array.isArray(chrome.flags));
  if (q.backend === 'webgpu') assert(adapter?.vendor && adapter.fallback === false);
  assert.deepEqual(stats.errors, []);
  const renderer = stats.renderers[0];
  assert(typeof renderer === 'string' && renderer.trim() && !/swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i.test(renderer));
  assert.deepEqual(stats.renderers, [renderer, renderer]);
  const work = checkCases(stats);
  const data = stats.gpu;
  const ms = readGpuWindow({ name: q.engine, ...data }, q.engine, q.backend);
  const draws = stats.cases[q.filter].counts[Number(q.engine === 'pixi')].draws;
  const passes = q.backend === 'webgpu' ? checkPasses(data, q.engine, draws) : null;
  return { ms, metric: String(data.metric), passes, identity: {
    chrome: { version: chrome.version, flags: chrome.flags }, adapter: adapter ?? null, renderer, work,
  } };
}

type Row = Entry & ReturnType<typeof readFilterShot> & { sha256: string };
export function summarizeFilters(rows: Row[], backend: string, filter: string) {
  const plan = filterPlan(backend, filter);
  assert.equal(rows.length, plan.length, 'incomplete controls');
  assert.equal(new Set(rows.map(r => r.sha256)).size, rows.length, 'duplicate shot');
  const metric = backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs';
  const pixi = rows.find(row => row.engine === 'pixi')!;
  for (const [i, row] of rows.entries()) {
    const { backend, filter, launch, role, engine } = row;
    assert.deepEqual({ backend, filter, launch, role, engine }, plan[i], 'launch order');
    assert.match(row.sha256, /^[a-f0-9]{64}$/);
    assert(row.metric === metric && Number.isFinite(row.ms) && row.ms > 0);
    assert.deepEqual(row.identity, rows[0].identity, 'browser, adapter, image or work changed');
    assert.deepEqual(row.passes, (engine === 'pixi' ? pixi : rows[0]).passes, 'attachment layout changed');
  }
  return { backend, filter, metric, identity: rows[0].identity,
    rows: rows.map(({ identity, ...row }) => row), ...gpuComparison(rows, r => r.ms, 'zorza', 'pixi') };
}

export function filterMachine(backend: string, filter: string) {
  select(backend, filter);
  return {
    backend, filter, controls: true, pixi: version, production: true, minified: true, esbuild: '0.28.2',
    runnerSha256: hash(import.meta.filename), shotSha256: hash('tools/shot.ts'),
    controlsSha256: hash('tools/bench/pixi-controls.ts'), windowSha256: hash('tools/bench/pixi-window.ts'),
    gateSha256: hash('tools/bench/gate.ts'), timerSha256: hash('bench/harness/gpu-timer.ts'),
    fixtureSha256: hash('bench/render2d/pixi-filters/fixture.ts'),
  };
}

export function readFilterSeries(dir: string, backend: string, filter: string) {
  const file = (name: string) => join(dir, name + '.json');
  const read = (name: string) => JSON.parse(readFileSync(file(name), 'utf8'));
  const machine = read('machine');
  for (const [key, value] of Object.entries(filterMachine(backend, filter))) {
    assert.equal(machine[key], value, 'machine field changed: ' + key);
  }
  assert.match(machine.revision, /^[a-f0-9]{40}$/);
  assert(machine.host && machine.node);
  for (const entry of ['index.html', 'page.js', 'pixi.min.mjs']) assert(Object.hasOwn(machine.siteSha256, entry));
  for (const digest of Object.values(machine.siteSha256)) assert.match(String(digest), /^[a-f0-9]{64}$/);
  const rows = filterPlan(backend, filter).map(q => {
    const name = q.launch + '-' + q.role;
    return { ...q, ...readFilterShot(read(name), q), sha256: hash(file(name)) };
  });
  return { machineSha256: hash(file('machine')), ...summarizeFilters(rows, backend, filter) };
}

async function collect(out: string, vendor: string, plan: Entry[]) {
  const pkg = resolve(vendor, 'node_modules/pixi.js');
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  assert(manifest.name === 'pixi.js' && manifest.version === version);
  const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
  assert.equal(esbuild.version, '0.28.2');
  mkdirSync(out, { recursive: true });
  assert.equal(readdirSync(out).length, 0, 'use an empty output directory');
  const stage = mkdtempSync(join(tmpdir(), 'zorza-filters-'));
  try {
    const page = 'bench/render2d/pixi-filters';
    await esbuild.build({ entryPoints: { page: page + '/page.ts' }, outdir: stage, format: 'esm', target: 'es2022',
      splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([process.cwd()])] });
    copyFileSync(page + '/index.html', join(stage, 'index.html'));
    copyFileSync(join(pkg, 'dist/pixi.min.mjs'), join(stage, 'pixi.min.mjs'));
    const identity = {
      ...filterMachine(plan[0].backend, plan[0].filter),
      host: hostname(), device: process.env.DRI_PRIME, node: process.version,
      revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      siteSha256: Object.fromEntries(readdirSync(stage).sort().map(file => [file, hash(join(stage, file))])),
    };
    writeFileSync(join(out, 'machine.json'), JSON.stringify(identity, null, 2), { flag: 'wx' });
    for (const q of plan) {
      const file = q.launch + '-' + q.role;
      const shot = spawnSync(process.execPath, ['tools/shot.ts', '--root', stage, '--page', 'index.html', '--mode', 'plain',
        '--size', '1024x1024', '--frames', '2', '--timeout', '60', '--url-params', query(q),
        '--out', join(stage, file + '.png')], { encoding: 'utf8', maxBuffer: 16 << 20 });
      const path = join(out, file + '.json');
      writeFileSync(path, shot.stdout ?? '', { flag: 'wx' });
      if (shot.stderr) writeFileSync(join(out, file + '.log'), shot.stderr, { flag: 'wx' });
      if (shot.error) throw shot.error;
      assert.equal(shot.status, 0, 'shot failed, see ' + path);
      const result = readFilterShot(JSON.parse(shot.stdout), q);
      console.log(file, q.engine, result.metric, result.ms);
    }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    gpu: { type: 'string' }, filter: { type: 'string' }, controls: { type: 'boolean' },
    pixi: { type: 'string' }, out: { type: 'string' }, replay: { type: 'string' },
  } });
  const { gpu, filter, controls, pixi, out, replay } = values;
  assert(gpu && filter, 'provide --gpu and --filter');
  const plan = filterPlan(gpu, filter);
  if (replay) {
    assert(!controls && !pixi && !out, 'replay reads existing shots only');
    const result = readFilterSeries(replay, gpu, filter);
    assert.deepEqual(result, JSON.parse(readFileSync(join(replay, 'summary.json'), 'utf8')), 'summary or reports changed');
    console.log(result.verdict.decision);
  } else {
    assert(controls && pixi && out, 'provide --controls --pixi <dir> --out <new dir>');
    await collect(out, pixi, plan);
    const result = readFilterSeries(out, gpu, filter);
    writeFileSync(join(out, 'summary.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(result.verdict.decision);
  }
}
