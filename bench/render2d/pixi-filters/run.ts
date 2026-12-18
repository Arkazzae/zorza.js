import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { productionPlugin } from '../../../tools/production.ts';
import { modes } from './fixture.ts';

const [vendor, output, timing] = process.argv.slice(2);
if (!vendor || !output || (timing && timing !== '--gpu')) throw Error('run.ts <pixi dir> <new output dir> [--gpu]');
const root = resolve(output);
mkdirSync(root);
const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
await esbuild.build({ entryPoints: { page: join(import.meta.dirname, 'page.ts') }, outdir: root,
  format: 'esm', target: 'es2022', splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'],
  plugins: [productionPlugin([process.cwd()])] });
copyFileSync(join(import.meta.dirname, 'index.html'), join(root, 'index.html'));
copyFileSync(join(vendor, 'node_modules/pixi.js/dist/pixi.min.mjs'), join(root, 'pixi.min.mjs'));
const files = Object.fromEntries(readdirSync(root).map(file => [file, createHash('sha256').update(readFileSync(join(root, file))).digest('hex')]));
writeFileSync(join(root, 'identity.json'), JSON.stringify({ files, revision: execFileSync('git', ['rev-parse','HEAD'], { encoding: 'utf8' }).trim() }));
let failures = 0;
function run(backend: string, extra = '') {
  const base = join(root, backend + extra.replaceAll('&', '-'));
  const r = spawnSync(process.execPath, ['tools/shot.ts', '--root', root, '--page', 'index.html', '--mode', 'plain',
    '--size', '1024x1024', '--frames', '2', '--timeout', '60', '--url-params', 'backend=' + backend + extra, '--out', base + '.png'],
    { encoding: 'utf8', maxBuffer: 16 << 20 });
  writeFileSync(base + '.json', r.stdout);
  const report = JSON.parse(r.stdout || '{}'), stats = report.stats;
  console.log(backend, extra, report.error ?? r.stderr.slice(-500), JSON.stringify(stats?.cases), stats?.renderers, stats?.passed, report.chrome?.version, stats?.gpu?.ms);
  if (r.status || !report.ok || report.exceptions?.length || report.gpuErrors?.count || stats?.passed !== 23 ||
      stats.failed || (extra && !stats.gpu)) failures++;
}
for (const backend of ['webgl2','webgpu']) run(backend);
if (timing && !failures) for (const backend of ['webgl2','webgpu']) for (const mode of modes) {
  for (const engine of ['zorza','pixi']) run(backend, '&mode=' + mode + '&gpu=' + engine);
}
if (failures) throw Error(failures + ' filter checks failed');
