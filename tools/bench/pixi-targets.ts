// Independent pixel diagnostics. No performance verdict.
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
import { readGpuWindow } from './pixi-window.ts';

const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

function inspect(report: Record<string, any>, backend: string, engine: string, timing: boolean) {
  const { stats, chrome, adapter } = report;
  assert(report.ok === true && !report.error && report.gpuErrors?.count === 0);
  assert.deepEqual(report.exceptions, []);
  assert(chrome?.version && Array.isArray(chrome.flags));
  assert.deepEqual(report.size, { width: 1024, height: 576 });
  assert.equal(report.devicePixelRatio, 1);
  if (backend === 'webgpu') assert(adapter?.vendor && adapter.fallback === false);
  for (const [key, expected] of Object.entries({ backend, engine, timing, pixi: '8.23.0', width: 512, height: 288,
    checksDone: true, failed: 0, passed: 9, tolerance: 3, alphaTolerance: 0.02, diagnostic: true })) {
    assert.equal(stats[key], expected, key);
  }
  assert.deepEqual(stats.errors, []);
  assert(stats.renderers.length === 2 && stats.renderers[0] && stats.renderers[0] === stats.renderers[1]);
  assert(stats.checks.length === 9 && stats.checks.every((c: any) => c.pass === true));
  for (const name of ['zorza', 'pixi']) {
    const row = stats.api[name];
    assert(Number.isSafeInteger(row.draws) && row.draws >= (name === 'pixi' ? 2 : 5));
    assert(Number.isSafeInteger(row.bufferBytes) && row.bufferBytes >= 0 && row.textureBytes === 0);
    for (const phase of [0, 1]) {
      const probe = stats.images[name + phase];
      assert(probe.model === 'linear' || (name === 'pixi' && probe.model === 'encoded'));
      assert.equal(probe.model, stats.images[name + '0'].model);
      const m = probe[probe.model];
      assert(m.matches && !m.exactErrors && !m.nonOpaque && !m.wrong && m.max <= 3 && m.alphaError <= 0.02);
      assert.equal(probe.layerBytes, 512 * 288 * (name === 'pixi' ? 4 : 8));
    }
  }
  assert.equal(stats.comparisons.length, 2);
  assert.equal(stats.parity, stats.comparisons.every((c: any) => c.pixels === 0 && c.alpha === 0 && c.maxDiff === 0));
  const gpuMs = timing ? readGpuWindow(stats.gpu, engine, backend) : undefined;
  if (timing && backend === 'webgpu') assert(stats.gpu.counts[0] >= (engine === 'pixi' ? 2 : 4));
  return { backend, engine, renderer: stats.renderers[0], chrome: chrome.version, gpuMs, parity: stats.parity,
    comparisons: stats.comparisons, api: stats.api, models: [stats.images.zorza0.model, stats.images.pixi0.model] };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    pixi: { type: 'string' }, out: { type: 'string' }, gpu: { type: 'boolean', default: false }, backend: { type: 'string' },
  } });
  assert(values.pixi && values.out, 'provide --pixi <dir holding node_modules/pixi.js> --out <empty dir>');
  const backends = values.backend ? [values.backend] : ['webgpu', 'webgl2'];
  assert(backends.every(b => b === 'webgl2' || b === 'webgpu'));
  const out = resolve(values.out), vendor = resolve(values.pixi, 'node_modules/pixi.js');
  const manifest = JSON.parse(readFileSync(join(vendor, 'package.json'), 'utf8'));
  pixiQuery('8.22.0', manifest, '8.23.0');
  const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
  assert.equal(esbuild.version, '0.28.2');
  mkdirSync(out, { recursive: true });
  assert.equal(readdirSync(out).length, 0, 'use an empty directory for each series');
  const stage = mkdtempSync(join(tmpdir(), 'zorza-layers-'));
  try {
    const page = 'bench/render2d/pixi-targets';
    await esbuild.build({ entryPoints: { page: page + '/page.ts' }, outdir: stage, format: 'esm', target: 'es2022',
      splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([process.cwd()])] });
    copyFileSync(page + '/index.html', join(stage, 'index.html'));
    copyFileSync(join(vendor, 'dist/pixi.min.mjs'), join(stage, 'pixi.min.mjs'));
    const identity = {
      revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      pixi: manifest.version, timing: values.gpu, production: true, esbuild: esbuild.version, node: process.version,
      host: hostname(), os: release(), cpu: cpus()[0]?.model, device: process.env.DRI_PRIME,
      runnerSha256: hash(import.meta.filename), shotSha256: hash('tools/shot.ts'),
      siteSha256: Object.fromEntries(readdirSync(stage).sort().map(file => [file, hash(join(stage, file))])),
    };
    writeFileSync(join(out, 'machine.json'), JSON.stringify(identity, null, 2), { flag: 'wx' });

    const rows: ReturnType<typeof inspect>[] = [], failures: string[] = [];
    for (const backend of backends) {
      for (const engine of values.gpu ? ['zorza', 'pixi'] : ['zorza']) {
        const name = backend + '-' + engine, base = join(out, name);
        const params = new URLSearchParams({ backend, engine, gpu: values.gpu ? '1' : '0' });
        const shot: SpawnSyncReturns<string> = spawnSync(process.execPath, ['tools/shot.ts', '--root', stage, '--page', 'index.html',
          '--mode', 'plain', '--size', '1024x576', '--frames', '2', '--timeout', '90', '--url-params', params.toString(),
          '--out', base + '.png'], { encoding: 'utf8', maxBuffer: 16 << 20 });
        writeFileSync(base + '.json', shot.stdout ?? '', { flag: 'wx' });
        try {
          if (shot.error) throw shot.error;
          assert.equal(shot.status, 0, name + ' failed, see its JSON report. ' + shot.stderr.slice(-500));
          const row = inspect(JSON.parse(shot.stdout), backend, engine, values.gpu);
          const prior = rows.find(previous => previous.backend === backend);
          if (prior) {
            assert.equal(row.renderer, prior.renderer);
            assert.deepEqual(row.comparisons, prior.comparisons);
            assert.deepEqual(row.api, prior.api);
          }
          rows.push(row);
          console.log(name, row.models, 'exact parity', row.parity);
        } catch (error) { failures.push(name + ' ' + String(error)); }
      }
    }
    const exactParity = failures.length === 0 && rows.every(row => row.parity);
    writeFileSync(join(out, 'summary.json'), JSON.stringify({ diagnostic: true, exactParity, verdict: null, reason: exactParity ? 'diagnostic only' : 'image parity not established', rows, failures }, null, 2), { flag: 'wx' });
    assert.equal(failures.length, 0, failures.join('\n'));
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
