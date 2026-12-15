import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from '../../../tools/build.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const { values } = parseArgs({ options: {
  out: { type: 'string', default: join(root, '.shots', 'pixi-compare') },
  backend: { type: 'string', default: 'both' },
} });
if (!['both', 'webgpu', 'webgl2'].includes(values.backend)) throw new Error('--backend expects webgpu, webgl2 or both');
const backends = values.backend === 'both' ? ['webgpu', 'webgl2'] : [values.backend];
const out = resolve(values.out);
const pixi = join(root, 'bench/.vendor/node_modules/pixi.js');
const manifest = JSON.parse(await readFile(join(pixi, 'package.json'), 'utf8')) as { version: string };
if (manifest.version !== '8.22.0') throw new Error(`Expected PixiJS 8.22.0, got ${manifest.version}`);
await mkdir(out, { recursive: true });
const stage = await mkdtemp(join(tmpdir(), 'zorza-pixi-compare-'));
try {
  await build({ root, outDir: stage, dirs: ['src', 'shaders', 'bench/render2d/pixi-compare', 'bench/harness', 'examples/lifecycle'] });
  await copyFile(join(pixi, 'dist/pixi.min.mjs'), join(stage, 'bench/render2d/pixi-compare/pixi.min.mjs'));
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const run = { revision, pixi: manifest.version, cpu: cpus()[0]?.model, platform: process.platform, loadBefore: loadavg() };
  await writeFile(join(out, 'machine.json'), JSON.stringify(run, null, 2));
  let failures = 0;
  for (const backend of backends) {
    const result = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', stage,
      '--page', 'bench/render2d/pixi-compare/index.html', '--mode', 'plain', '--frames', '2', '--timeout', '90',
      '--size', '1024x864', '--url-params', `backend=${backend}`, '--out', join(out, `${backend}.png`)],
    { encoding: 'utf8', cwd: root, maxBuffer: 8 * 1024 * 1024 });
    await writeFile(join(out, `${backend}.json`), result.stdout ?? '');
    if (result.stderr) await writeFile(join(out, `${backend}.stderr`), result.stderr);
    const json = result.stdout ? JSON.parse(result.stdout) : { error: result.error?.message ?? 'No browser report' };
    const gpuErrors = json.gpuErrors?.count ?? 0, exceptions = json.exceptions?.length ?? 0;
    const ok = result.status === 0 && json.ok === true && gpuErrors === 0 && exceptions === 0;
    if (!ok) failures++;
    console.log(JSON.stringify({ backend, ok, error: json.error, gpuErrors, exceptions, checks: json.stats?.passed, cases: json.stats?.cases }));
  }
  await writeFile(join(out, 'machine.json'), JSON.stringify({ ...run, loadAfter: loadavg() }, null, 2));
  if (failures) process.exitCode = 1;
} finally { await rm(stage, { recursive: true, force: true }); }
