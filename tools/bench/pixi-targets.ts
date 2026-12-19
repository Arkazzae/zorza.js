// Native PixiJS and explicit linear presentation are separate workloads. Only exact images can enter timing.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, hostname, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { productionPlugin } from '../production.ts';
import { pixiQuery } from './pixi-pairs.ts';
import { readTargetWindow, summarizeTargets, targetPlan } from './pixi-targets-series.ts';

const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function inspectTargets(report: Record<string, any>, entry: ReturnType<typeof targetPlan>[number]) {
  const { backend, engine, space, scene, mode } = entry;
  const timing = mode === 'gpu', direct = scene === 'canvas', linear = space !== 'native';
  const { stats, chrome, adapter } = report;
  assert(report.ok === true && !report.error && report.gpuErrors?.count === 0);
  assert.deepEqual(report.exceptions, []);
  assert(chrome?.version && Array.isArray(chrome.flags));
  assert.deepEqual(report.size, { width: 1024, height: 576 });
  assert.equal(report.devicePixelRatio, 1);
  if (backend === 'webgpu') assert(adapter?.vendor && adapter.fallback === false);
  for (const [key, expected] of Object.entries({ backend, engine, timing, direct, batchTextures: scene === 'layer-batched', linear, space, mode, pixi: '8.23.0', width: 512, height: 288,
    checksDone: true, failed: 0, passed: 9, tolerance: 3, alphaTolerance: 0.02, diagnostic: true })) {
    assert.equal(stats[key], expected, key);
  }
  assert.deepEqual(stats.errors, []);
  assert(stats.renderers.length === 2 && stats.renderers[0] && stats.renderers[0] === stats.renderers[1]);
  assert(stats.checks.length === 9 && stats.checks.every((c: any) => c.pass === true));
  for (const name of ['zorza', 'pixi']) {
    const row = stats.api[name];
    assert(Number.isSafeInteger(row.draws) && row.draws === (name === 'pixi' ? (stats.direct ? 1 : 2) + Number(stats.linear) : stats.direct ? 2 : scene === 'layer-batched' ? 4 : 5));
    assert(Number.isSafeInteger(row.bufferBytes) && row.bufferBytes >= 0 && row.textureBytes === 0);
    if (backend === 'webgpu') assert(row.bufferBytes > 0);
    for (const phase of [0, 1]) {
      const probe = stats.images[name + phase];
      assert.equal(probe.model, name === 'zorza' || linear ? 'linear' : 'encoded');
      assert.equal(probe.model, stats.images[name + '0'].model);
      const m = probe[probe.model];
      assert(m.matches && !m.exactErrors && !m.nonOpaque && !m.wrong && m.max <= 3 && m.alphaError <= 0.02);
      assert.equal(probe.format, name === 'pixi' && space !== 'linear' ? 'rgba8unorm' : 'rgba8unorm-srgb');
      assert.equal(probe.targetBytes, 512 * 288 * 4 * (name === 'pixi'
        ? Number(!direct) + Number(linear) : direct ? 1 : 3));
      assert.equal(probe.layerBytes, stats.direct ? 0 : 512 * 288 * (name === 'pixi' ? 4 : 8));
    }
  }
  assert.equal(stats.comparisons.length, 2);
  assert.equal(stats.parity, stats.comparisons.every((c: any) => c.pixels === 0 && c.alpha === 0 && c.maxDiff === 0));
  for (const c of stats.comparisons) {
    for (const n of [c.alpha, c.pixels, c.maxDiff]) assert(Number.isSafeInteger(n) && n >= 0);
    assert.equal(c.exact, !c.alpha && !c.pixels && !c.maxDiff);
  }
  assert(!/software|swiftshader|llvmpipe|lavapipe|softpipe|basic render|warp/i.test(stats.renderers[0]));
  const identity = { renderer: stats.renderers[0], chrome: { version: chrome.version, flags: chrome.flags },
    adapter: adapter ?? null, api: stats.api, comparisons: stats.comparisons, images: stats.images };
  return { entry, identity, parity: stats.parity === true, first: stats.first, window: readTargetWindow(stats, entry) };
}

export function inspectMasks(report: Record<string, any>, backend: string, scaled: boolean) {
  const { stats } = report;
  assert(report.ok === true && !report.error && report.gpuErrors?.count === 0);
  assert.deepEqual(report.exceptions, []);
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.scaled, scaled);
  assert(stats.backend === backend && stats.pixi === '8.23.0' && stats.checksDone && stats.passed === 30 && stats.failed === 0);
  assert(stats.checks.length === 30 && stats.checks.every((c: any) => c.pass === true));
  assert(stats.renderers.length === 2 && stats.renderers[0] && stats.renderers[0] === stats.renderers[1]);
  assert(stats.comparisons.length === 12 && stats.comparisons.every((c: any) =>
    c.differences === 0 && c.zorzaErrors === 0 && c.pixiErrors === 0));
  assert(stats.api.length === 8 && stats.api.every((w: any) => w.textureBytes === 0 && w.draws > 0));
  return { renderer: stats.renderers[0], comparisons: stats.comparisons, api: stats.api };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    scaled: { type: 'boolean', default: false }, masks: { type: 'boolean', default: false },
    mode: { type: 'string' }, controls: { type: 'boolean', default: false }, paints: { type: 'string' },
    space: { type: 'string', default: 'native' }, scene: { type: 'string', default: 'layer' }, pixi: { type: 'string' }, out: { type: 'string' }, gpu: { type: 'boolean', default: false }, backend: { type: 'string' },
  } });
  assert(values.pixi && values.out, 'provide --pixi <dir holding node_modules/pixi.js> --out <empty dir>');
  const backends = values.backend ? [values.backend] : ['webgpu', 'webgl2'];
  assert(backends.every(b => b === 'webgl2' || b === 'webgpu'));
  assert(!values.gpu || values.mode === undefined);
  const mode = values.mode ?? (values.gpu ? 'gpu' : 'images');
  assert(!values.controls || values.backend, 'run one backend per control series');
  assert(mode === 'cpu' || values.paints === undefined);
  const request = { mode, controls: values.controls, scene: values.scene!, space: values.space!,
    paints: mode === 'cpu' ? Number(values.paints ?? 32) : 1 };
  for (const backend of backends) targetPlan({ ...request, backend });
  const out = resolve(values.out), vendor = resolve(values.pixi, 'node_modules/pixi.js');
  const manifest = JSON.parse(readFileSync(join(vendor, 'package.json'), 'utf8'));
  pixiQuery('8.22.0', manifest, '8.23.0');
  const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
  assert.equal(esbuild.version, '0.28.2');
  mkdirSync(out, { recursive: true });
  assert.equal(readdirSync(out).length, 0, 'use an empty directory for each series');
  const stage = mkdtempSync(join(tmpdir(), 'zorza-layers-'));
  try {
    assert(!values.scaled || values.masks);
    assert(!values.masks || (mode === 'images' && !values.controls && request.scene === 'layer' &&
      request.space === 'native'), 'masks are correctness only');
    const page = values.masks ? 'bench/render2d/pixi-masks' : 'bench/render2d/pixi-targets';
    await esbuild.build({ entryPoints: { page: page + '/page.ts' }, outdir: stage, format: 'esm', target: 'es2022',
      splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([process.cwd()])] });
    copyFileSync(page + '/index.html', join(stage, 'index.html'));
    copyFileSync(join(vendor, 'dist/pixi.min.mjs'), join(stage, 'pixi.min.mjs'));
    const identity = {
      revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      pixi: manifest.version, request, masks: values.masks, scaled: values.scaled, production: true,
      helpers: Object.fromEntries(['pixi-targets-series', 'pixi-controls', 'pixi-window', 'gate'].map(file => [file, hash('tools/bench/' + file + '.ts')])), esbuild: esbuild.version, node: process.version,
      host: hostname(), os: release(), cpu: cpus()[0]?.model, device: process.env.DRI_PRIME,
      runnerSha256: hash(import.meta.filename), shotSha256: hash('tools/shot.ts'),
      siteSha256: Object.fromEntries(readdirSync(stage).sort().map(file => [file, hash(join(stage, file))])),
    };
    writeFileSync(join(out, 'machine.json'), JSON.stringify(identity, null, 2), { flag: 'wx' });

    const failures: string[] = [];
    for (const backend of backends) {
      const q = { ...request, backend };
      const rows = [];
      let summary: unknown = null;
      let reason: string | null = null;
      try {
        for (const entry of targetPlan(q)) {
          const { engine, launch, role } = entry;
          const name = [backend, launch, role, engine].join('-'), base = join(out, name);
          const params = new URLSearchParams({ backend, engine, mode, scene: q.scene, space: q.space,
            gpu: mode === 'gpu' ? '1' : '0', paints: String(q.paints) });
          if (values.scaled) params.set('scaled', '1');
          const shot: SpawnSyncReturns<string> = spawnSync(process.execPath, ['tools/shot.ts', '--root', stage, '--page', 'index.html',
            '--mode', 'plain', '--size', '1024x576', '--frames', '2', '--timeout', '90', '--url-params', params.toString(),
            '--out', base + '.png'], { encoding: 'utf8', maxBuffer: 16 << 20 });
          writeFileSync(base + '.json', shot.stdout ?? '', { flag: 'wx' });
          if (shot.error) throw shot.error;
          assert.equal(shot.status, 0, name + ' failed, see its JSON report. ' + shot.stderr.slice(-500));
          const report = JSON.parse(shot.stdout);
          if (values.masks) {
            const row = inspectMasks(report, backend, values.scaled);
            summary = { diagnostic: true, verdict: null, exactParity: true, scaled: values.scaled,
              sha256: hash(base + '.json'), ...row };
            console.log(name, 'exact mask parity');
            continue;
          }
          const row = { ...inspectTargets(report, entry), sha256: hash(base + '.json') };
          rows.push(row);
          console.log(name, 'exact parity', row.parity, row.identity.comparisons.map((c: any) => [c.pixels, c.maxDiff, c.alpha]));
          if (!row.parity) {
            reason = 'RGBA mismatch: timing blocked';
            if (mode !== 'images') failures.push(backend + ' ' + reason);
            break;
          }
        }
        if (!reason && !values.masks) summary = summarizeTargets(q, rows);
      } catch (error) {
        reason = String(error);
        failures.push(backend + ' ' + reason);
      }
      writeFileSync(join(out, backend + '-summary.json'), JSON.stringify({ request: q, reason, rows,
        result: summary ?? { diagnostic: true, verdict: null } }, null, 2), { flag: 'wx' });
    }
    assert.equal(failures.length, 0, failures.join('\n'));
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
