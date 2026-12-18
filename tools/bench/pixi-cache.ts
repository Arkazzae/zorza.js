// Functional image checks only. Run with --pixi <dir holding node_modules/pixi.js> --out <new directory>.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { productionPlugin } from '../production.ts';

const { values } = parseArgs({ options: { pixi: { type: 'string' }, out: { type: 'string' } } });
assert(values.pixi && values.out);
const vendor = resolve(values.pixi, 'node_modules/pixi.js'), out = resolve(values.out);
assert.equal(JSON.parse(readFileSync(join(vendor, 'package.json'), 'utf8')).version, '8.23.0');
const stage = join(out, 'site'), page = 'bench/render2d/pixi-cache';
mkdirSync(out, { recursive: true });
mkdirSync(stage);
const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
await esbuild.build({ entryPoints: { page: page + '/page.ts' }, outdir: stage, format: 'esm', target: 'es2022',
  splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([process.cwd()])] });
copyFileSync(page + '/index.html', join(stage, 'index.html'));
copyFileSync(join(vendor, 'dist/pixi.min.mjs'), join(stage, 'pixi.min.mjs'));
for (const backend of ['webgl2', 'webgpu']) {
  const shot = spawnSync(process.execPath, ['tools/shot.ts', '--root', stage, '--page', 'index.html',
    '--mode', 'plain', '--size', '512x512', '--frames', '2', '--timeout', '90', '--url-params', 'backend=' + backend,
    '--out', join(out, backend + '.png')], { encoding: 'utf8', maxBuffer: 16 << 20 });
  writeFileSync(join(out, backend + '.json'), shot.stdout ?? '');
  try {
    const report = JSON.parse(shot.stdout);
    console.log(backend, report.error, JSON.stringify(report.stats));
    assert.equal(shot.status, 0);
    assert(report.ok && report.stats.backend === backend && report.stats.version === '8.23.0');
    assert.equal(report.stats.passed, 7);
    assert.equal(report.stats.failed, 0);
    assert.equal(report.gpuErrors.count, 0);
    assert.deepEqual(report.exceptions, []);
  } catch (error) {
    console.error(backend, error, shot.stderr?.slice(-500));
    process.exitCode = 1;
  }
}
