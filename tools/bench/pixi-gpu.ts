// Separate GPU windows for the 270-sprite and bitmap text fixtures.
// node tools/bench/pixi-gpu.ts --pixi .shots/pixi823 --controls --case sprites16 --out .shots/gpu16
// node tools/bench/pixi-gpu.ts --pixi .shots/pixi823 --frames --case labels --out .shots/frames-labels
import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, hostname, loadavg, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { productionPlugin } from '../production.ts';
import { CASES, pixiQuery } from './pixi-pairs.ts';
import { readGpuWindow } from './pixi-window.ts';
import { gpuControlOrder, gpuComparison } from './pixi-controls.ts';
import { validateFrameWindow } from './pixi-blocks-frames.ts';

interface Request { backend: string; case: string; engine: string }
const engines = ['zorza', 'pixi'];
const backends = ['webgpu', 'webgl2'];

// Only this WebGL path may move without a buffer write. Require the exact GL work and RGBA
// of both distinct positions, including a no-op repeat that must not qualify as motion.
function checkTransfers(request: Request, api: Record<string, any>, changed: number, replay: unknown): void {
  const shifted = request.backend === 'webgl2' && (request.case === 'sprites16' || request.case === 'sprites17') &&
    api.zorza.bufferBytes === 0;
  for (const name of engines) {
    for (const key of ['draws', 'bufferBytes', 'textureBytes']) {
      const minimum = key === 'textureBytes' || (shifted && name === 'zorza' && key === 'bufferBytes') ? 0 : 1;
      assert(Number.isSafeInteger(api[name][key]) && api[name][key] >= minimum, name + ' invalid ' + key);
    }
  }
  if (!shifted) return assert.equal(replay, undefined, 'unexpected shift evidence');
  assert.deepEqual(api.zorza, { draws: 1, bufferBytes: 0, textureBytes: 0 });
  assert.equal(changed, 9936);
  assert.deepEqual(replay, [0, 1, 1].map((phase, i) => ({
    draws: 1, bufferBytes: 0, textureBytes: 0, instances: 270, phase,
    changed: i === 2 ? 0 : changed, rgba: true, pixels: 0, maxDiff: 0, opaque: true,
    currentX: phase, currentY: 0, writes: i === 2 ? 0 : 1,
    writtenX: i === 2 ? '' : phase, writtenY: i === 2 ? '' : 0,
    uniformBytes: i === 2 ? 0 : 8, uniformMatches: i !== 2,
  })), 'missing or incorrect WebGL shift evidence');
}

export function readGpuShot(report: Record<string, any>, request: Request, frames = false) {
  const { stats: s, chrome, adapter } = report;
  assert(backends.includes(request.backend) && engines.includes(request.engine) && CASES.some(c => c === request.case));
  assert(report.ok === true && !report.error && report.gpuErrors?.count === 0, 'shot or GPU error');
  assert.deepEqual(report.exceptions, []);
  assert(chrome?.version && Array.isArray(chrome.flags), 'missing Chrome identity');
  assert.deepEqual(report.size, { width: 1024, height: 288 });
  assert.equal(report.devicePixelRatio, 1);
  for (const [key, value] of Object.entries({ ...request, pixi: '8.23.0', width: 512, height: 288,
    warmup: 16, paints: 1, samples: frames ? 120 : 48, checksDone: true, passed: 8, failed: 0 })) assert.equal(s[key], value, key);
  assert.deepEqual(s.errors, []);
  assert(Array.isArray(s.checks) && s.checks.length === 8 && s.checks.every((c: any) => c.pass === true));
  const checks = new Map<string, any>(s.checks.map((c: any) => [c.name, c.measured]));
  assert.equal(checks.get('no validation errors')?.errors, '');
  assert(Number.isInteger(s.changed) && s.changed > 0 && s.changed <= 512 * 288 && checks.get('motion')?.changed === s.changed);
  for (const name of ['phase 0', 'phase 1', 'zorza replay', 'pixi replay']) {
    const diff = checks.get(name);
    assert(diff?.pixels === 0 && diff.maxDiff === 0 && diff.opaque === true, name + ' pixel mismatch');
  }
  for (const name of engines) {
    const work = s.api[name];
    assert.deepEqual(work, checks.get(name + ' draws'));
  }
  checkTransfers(request, s.api, s.changed, s.shiftReplay);
  const renderer = s.renderers[0];
  assert(typeof renderer === 'string' && renderer.trim() && !/swiftshader|llvmpipe|software|softpipe|WARP/i.test(renderer));
  assert.deepEqual(s.renderers, [renderer, renderer]);
  if (request.backend === 'webgpu') assert(adapter?.vendor && adapter.fallback === false);
  assert(!s.raw && !s.times, 'mixed CPU and GPU samples');
  const common = { chrome: { version: chrome.version, flags: chrome.flags }, renderer, adapter, api: s.api, changed: s.changed,
    ...(s.shiftReplay === undefined ? {} : { shiftReplay: s.shiftReplay as unknown }) };
  if (frames) {
    assert(!s.gpu && s.frames, 'expected only frame intervals');
    const frame = validateFrameWindow(s.frames, request.engine, request.backend, request.engine === 'zorza',
      512 * 288, 1, s.api[request.engine].draws);
    return { ...request, ms: frame.p99Ms, metric: 'frameP99Ms', ...common, frame };
  }
  assert(!s.frames, 'unexpected frame intervals');
  const ms = readGpuWindow(s.gpu, request.engine, request.backend);
  return { ...request, ms, metric: s.gpu.metric, ...common };
}

interface Entry { role?: string; request: Request }
type Shot = ReturnType<typeof readGpuShot> & {
  launch: number; role?: string; sha256: string; frame?: ReturnType<typeof validateFrameWindow>;
};

// Each control group measures Zorza four times and PixiJS once, adjacent to A.
export function gpuPlan(launches: number, controls = false, scene?: string, frames = false): Entry[][] {
  assert(Number.isSafeInteger(launches) && launches > 0, 'expected a positive launch count');
  if (!controls) {
    if (frames) assert(scene && CASES.some(c => c === scene), '--frames requires --case sprites16|sprites17|labels');
    else assert(scene === undefined, '--case requires --controls or --frames');
    const cases = CASES.filter(c => !frames || c === scene);
    const entries = backends.flatMap(backend => cases.flatMap(name =>
      engines.map(engine => ({ request: { backend, case: name, engine } }))));
    return Array.from({ length: launches }, (_, i) => i % 2 ? [...entries].reverse() : entries);
  }
  assert(!frames, 'run --frames separately from --controls');
  assert(launches === 9 && scene && CASES.some(c => c === scene),
    '--controls requires nine groups and --case sprites16|sprites17|labels');
  return Array.from({ length: launches }, (_, i) => {
    const roles = gpuControlOrder(i + 1);
    return (i % 2 ? [...backends].reverse() : backends).flatMap(backend => roles.map(role => ({
      role, request: { backend, case: scene, engine: role === 'P' ? 'pixi' : 'zorza' },
    })));
  });
}

function sameWork(row: ReturnType<typeof readGpuShot>, first: ReturnType<typeof readGpuShot>) {
  checkTransfers(row, row.api, row.changed, row.shiftReplay);
  assert.deepEqual(row.shiftReplay, first.shiftReplay);
  assert.deepEqual(row.adapter, first.adapter);
  assert.equal(row.renderer, first.renderer);
  assert.equal(row.changed, first.changed);
  assert.deepEqual(row.api, first.api);
}

export function gpuVerdicts(rows: Shot[], scene: string) {
  const groups = gpuPlan(9, true, scene);
  assert.equal(rows.length, 90, 'incomplete GPU controls');
  const receipts = new Set<string>();
  let next = 0;
  for (const [i, group] of groups.entries()) {
    for (const { role, request } of group) {
      const row = rows[next++];
      assert.equal(row.launch, i + 1);
      assert.equal(row.role, role);
      const { backend, engine, case: name } = row;
      assert.deepEqual({ backend, engine, case: name }, request);
      assert.equal(row.metric, backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs');
      assert(Number.isFinite(row.ms) && row.ms > 0, 'invalid GPU time');
      assert(/^[a-f0-9]{64}$/.test(row.sha256) && !receipts.has(row.sha256), 'invalid or repeated shot');
      receipts.add(row.sha256);
      assert.deepEqual(row.chrome, rows[0].chrome);
      assert(row.api && row.changed > 0);
      sameWork(row, rows.find(r => r.backend === backend)!);
    }
  }
  return backends.map(backend => {
    const series = rows.filter(r => r.backend === backend);
    return { backend, case: scene, metric: series[0].metric, launches: 9,
      ...gpuComparison(series, r => r.ms, 'zorza', 'pixi') };
  });
}

export function frameSummary(rows: Shot[], scene: string, launches: number) {
  const plan = gpuPlan(launches, false, scene, true).flat();
  assert.equal(rows.length, plan.length);
  assert.equal(new Set(rows.map(r => r.sha256)).size, rows.length, 'reused frame report');
  for (const [i, row] of rows.entries()) {
    const { backend, engine, case: name } = row;
    assert.deepEqual({ backend, engine, case: name }, plan[i].request);
    assert.equal(row.launch, 1 + Math.floor(i / 4));
    assert(row.frame && row.metric === 'frameP99Ms' && /^[a-f0-9]{64}$/.test(row.sha256));
    assert.deepEqual(row.chrome, rows[0].chrome);
    sameWork(row, rows.find(r => r.backend === backend)!);
  }
  return backends.flatMap(backend => engines.map(engine => {
    const series = rows.filter(r => r.backend === backend && r.engine === engine);
    const median = (key: 'firstDrawMs' | 'firstUseMs' | 'p99Ms') => {
      const sorted = series.map(s => s.frame![key]).sort((a, b) => a - b);
      return (sorted[(launches - 1) >> 1] + sorted[launches >> 1]) / 2;
    };
    return { backend, case: scene, engine, launches, draws: series[0].api[engine].draws,
      firstUseMs: median('firstUseMs'), firstDrawMs: median('firstDrawMs'), frameP99Ms: median('p99Ms'),
      peakTargetBytes: Math.max(...series.map(s => s.frame!.peakTargetBytes)) };
  }));
}

const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    pixi: { type: 'string' }, out: { type: 'string' }, launches: { type: 'string' },
    controls: { type: 'boolean', default: false }, frames: { type: 'boolean', default: false }, case: { type: 'string' },
  } });
  assert(values.pixi && values.out, 'provide --pixi <dir holding node_modules/pixi.js> --out <empty dir>');
  const { controls, frames, case: scene } = values;
  const launches = Number(values.launches ?? (controls || frames ? 9 : 1));
  const plan = gpuPlan(launches, controls, scene, frames);
  const out = resolve(values.out), vendor = resolve(values.pixi, 'node_modules/pixi.js');
  const manifest = JSON.parse(readFileSync(join(vendor, 'package.json'), 'utf8'));
  pixiQuery('8.22.0', manifest, '8.23.0');
  const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
  assert.equal(esbuild.version, '0.28.2');
  mkdirSync(out, { recursive: true });
  assert.equal(readdirSync(out).length, 0, 'use an empty directory for each series');
  const stage = mkdtempSync(join(tmpdir(), 'zorza-pixi-gpu-'));
  try {
    const page = 'bench/render2d/pixi-compare';
    await esbuild.build({ entryPoints: { page: page + '/gpu.ts' }, outdir: stage, format: 'esm', target: 'es2022',
      define: { PIXI_SMALL_FRAMES: String(frames) },
      splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([process.cwd()])] });
    copyFileSync(page + '/index.html', join(stage, 'index.html'));
    copyFileSync(join(vendor, 'dist/pixi.min.mjs'), join(stage, 'pixi.min.mjs'));
    const identity = {
      revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      pixi: manifest.version, launches, production: true, esbuild: esbuild.version, node: process.version,
      ...(frames && { frames, case: scene, framesSha256: hash('tools/bench/pixi-blocks-frames.ts') }),
      ...(controls && { controls, case: scene, controlsSha256: hash('tools/bench/pixi-controls.ts'),
        gateSha256: hash('tools/bench/gate.ts'), windowSha256: hash('tools/bench/pixi-window.ts') }),
      host: hostname(), os: release(), cpu: cpus()[0]?.model, device: process.env.DRI_PRIME,
      runnerSha256: hash(import.meta.filename), shotSha256: hash('tools/shot.ts'),
      siteSha256: Object.fromEntries(readdirSync(stage).sort().map(file => [file, hash(join(stage, file))])),
    };
    writeFileSync(join(out, 'machine.json'), JSON.stringify(identity, null, 2), { flag: 'wx' });
    const rows: (Shot & { file: string; loadBefore: number[]; loadAfter: number[] })[] = [];
    for (const [i, group] of plan.entries()) {
      for (const { role, request: item } of group) {
        const file = ['launch', i + 1, ...(role ? [role] : []), item.backend, item.case, item.engine].join('-') + '.json';
        const params = new URLSearchParams({ ...item, 'pixi-version': manifest.version });
        const before = loadavg();
        const shot: SpawnSyncReturns<string> = spawnSync(process.execPath, ['tools/shot.ts', '--root', stage, '--page', 'index.html', '--mode', 'plain',
          '--size', '1024x288', '--frames', '2', '--timeout', '90', '--url-params', params.toString(), '--out', join(stage, role ? file + '.png' : 'shot.png')],
        { encoding: 'utf8', maxBuffer: 16 << 20 });
        const path = join(out, file);
        writeFileSync(path, shot.stdout ?? '', { flag: 'wx' });
        if (shot.error) throw shot.error;
        assert.equal(shot.status, 0, file + ' failed, see ' + path + '\n' + shot.stderr.slice(-500));
        const result = readGpuShot(JSON.parse(shot.stdout), item, frames);
        const first = rows.find(row => row.backend === item.backend && row.case === item.case);
        if (first) sameWork(result, first);
        if (rows.length) assert.deepEqual(result.chrome, rows[0].chrome);
        rows.push({ launch: i + 1, ...(role && { role }), ...result, loadBefore: before, loadAfter: loadavg(), file, sha256: hash(path) });
        console.log(file, result.metric, result.ms);
      }
    }
    const summary = frames ? frameSummary(rows, scene!, launches) : controls ? gpuVerdicts(rows, scene!) : undefined;
    writeFileSync(join(out, 'summary.json'), JSON.stringify({ identity, rows, summary }, null, 2) + '\n', { flag: 'wx' });
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
