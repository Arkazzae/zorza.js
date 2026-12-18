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
import { controlOrder, controlVerdict } from './pixi-controls.ts';
import { productionPlugin } from '../production.ts';

const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

function checkImages(report: Record<string, any>, backend: string) {
  const { stats: s } = report;
  assert(report.ok === true && !report.error && report.gpuErrors?.count === 0);
  assert.deepEqual(report.exceptions, []);
  assert.deepEqual(report.size, { width: 1920, height: 1080 });
  assert.equal(report.devicePixelRatio, 1);
  if (backend === 'webgpu') assert(report.adapter?.vendor && report.adapter.fallback === false);
  assert(s.renderers[0] && s.renderers.length === 2 && s.renderers[0] === s.renderers[1]);
  assert.deepEqual(s.errors, []);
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
  return { backend, paints, renderer: s.renderers[0], medianSubmissionUs: { zorza: medianUs('zorza'), pixi: medianUs('pixi') } };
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
type Launch = Entry & ReturnType<typeof readShot> & {
  sha256: string;
  chrome: { version: string; flags: string[] };
  adapter: { vendor?: string; fallback?: boolean } | null;
  api: Record<'zorza' | 'pixi', Counts>;
};

export function summarizeTiling(rows: Launch[]) {
  const plan = tilingPlan();
  assert.equal(rows.length, plan.length, 'incomplete controls');
  assert.equal(new Set(rows.map(r => r.sha256)).size, rows.length, 'reused shot report');
  for (const [i, row] of rows.entries()) {
    const { group, role, backend, first } = row;
    assert.deepEqual({ group, role, backend, first }, plan[i], 'unexpected tiling launch order');
    assert(row.paints === 8 || row.paints === 32);
    assert.equal(row.paints, rows[0].paints);
    assert(row.chrome.version && Array.isArray(row.chrome.flags));
    assert.deepEqual(row.chrome, rows[0].chrome);
    const base = rows.find(r => r.backend === backend)!;
    assert(row.renderer && !/swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i.test(row.renderer));
    assert.equal(row.renderer, base.renderer);
    if (backend === 'webgpu') assert(row.adapter?.vendor && row.adapter.fallback === false);
    assert.deepEqual(row.adapter, base.adapter);
    assert.equal(row.api.zorza.draws, backend === 'webgpu' ? 1 : 2);
    assert.equal(row.api.pixi.draws, 1);
    for (const work of [row.api.zorza, row.api.pixi]) {
      assert(Number.isSafeInteger(work.draws) && work.draws > 0);
      assert(Number.isSafeInteger(work.bufferBytes) && work.bufferBytes >= 0);
      if (backend === 'webgpu') assert(work.bufferBytes > 0, 'scrolling must update a WebGPU buffer');
      assert.equal(work.textureBytes, 0, 'scrolling should not upload any texture');
    }
    assert.deepEqual(row.api, base.api, 'work counters changed on ' + backend);
  }
  return backends.map(backend => {
    const series = rows.filter(r => r.backend === backend);
    const verdict = controlVerdict(series.map(r => ({
      group: r.group, role: r.role, receipt: r.sha256, ...r.medianSubmissionUs,
    })));
    return { backend, metric: 'submissionUs', use: series[0].paints === 32 ? 'decision' : 'sensitivity', verdict };
  });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    images: { type: 'boolean', default: false }, paints: { type: 'string', default: '32' }, controls: { type: 'boolean', default: false }, pixi: { type: 'string' }, out: { type: 'string' },
  } });
  assert(values.pixi && values.out, 'provide --pixi <dir holding node_modules/pixi.js> --out <empty dir>');
  const controls = values.controls, paints: number = Number(values.paints);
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
    const page = 'bench/render2d/tiling';
    await esbuild.build({ entryPoints: [page + '/page.ts'], outdir: stage, format: 'esm', target: 'es2022',
      splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([process.cwd()])] });
    copyFileSync(page + '/index.html', join(stage, 'index.html'));
    copyFileSync(join(vendor, 'dist/pixi.min.mjs'), join(stage, 'pixi.min.mjs'));
    const revision = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
    const diagnostic = !controls || paints !== 32;
    const identity = { images: values.images, paints, diagnostic,
      ...(controls && { controls, controlsSha256: hash('tools/bench/pixi-controls.ts'), gateSha256: hash('tools/bench/gate.ts') }),
      revision: revision.status === 0 ? revision.stdout.trim() : null,
      host: hostname(), device: process.env.DRI_PRIME, node: process.version, pixi: manifest.version, esbuild: esbuild.version,
      production: true, minified: true, runnerSha256: hash(import.meta.filename), shotSha256: hash('tools/shot.ts'),
      siteSha256: Object.fromEntries(readdirSync(stage).sort().map(file => [file, hash(join(stage, file))])) };
    writeFileSync(join(out, 'machine.json'), JSON.stringify(identity, null, 2), { flag: 'wx' });
    const rows = [];
    const launches: Launch[] = [];
    const plan: (Entry | { backend: string })[] = controls ? tilingPlan() : backends.map(backend => ({ backend }));
    for (const entry of plan) {
      const { backend } = entry;
      const file = 'group' in entry ? [entry.group, entry.role, backend].join('-') : backend;
      const params: URLSearchParams = new URLSearchParams({ backend, paints: String(paints) });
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
        checkImages(report, backend);
        if (values.images) {
          const image = { backend, checks: report.stats.passed, api: report.stats.api };
          rows.push(image);
          console.log(JSON.stringify(image));
          continue;
        }
        const row = readShot(report, backend, paints);
        if ('group' in entry) {
          assert.equal(report.stats.first, entry.first);
          const { chrome, adapter } = report;
          launches.push({ ...entry, ...row, chrome: { version: chrome.version, flags: chrome.flags },
            adapter, api: report.stats.api, sha256: hash(join(out, file + '.json')) });
          console.log(file, row.medianSubmissionUs);
        } else {
          rows.push(row);
          console.log(row);
        }
      } catch (error) {
        if (controls) throw error;
        rows.push({ backend, error: String(error) });
        console.error(backend, error);
        process.exitCode = 1;
      }
    }
    const summary = controls ? { diagnostic, rows: launches, controls: summarizeTiling(launches) }
      : { diagnostic: true, rows };
    if (controls) console.log(JSON.stringify(summary.controls, null, 2));
    writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
