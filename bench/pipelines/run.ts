// Runs the pipeline and batching audit (docs/development/experiments/pipeline-and-batching-audit.md) through
// tools/shot.ts, one scene and backend per page load, and writes each page's report as JSON.
//
//   node bench/pipelines/run.ts [--scenes city100k,…] [--backends webgpu,webgl2] [--mode count|time] [--direct]
//     [--pack <file.bin>] [--out .shots/pipelines]
//
// CHROME, CHROME_BIN, CHROME_HEADLESS as for tools/shot.ts; the backend's CHROME_FLAGS are chosen here (Linux). The
// pack scene needs a pack: node tools/pack.ts <a.glb> … --out <file.bin>. Take timings with the card to yourself.

import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from '../../tools/build.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const SCENES = ['city100k', 'interior', 'forest1m', 'materials', 'sun', 'pack', 'glass', 'particles'];
const FLAGS: Record<string, string> = {
  webgpu: '--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist',
  webgl2: '--ignore-gpu-blocklist --use-angle=gl',
};

const { values } = parseArgs({
  options: {
    scenes: { type: 'string', default: SCENES.join(',') }, backends: { type: 'string', default: 'webgpu,webgl2' },
    mode: { type: 'string', default: 'count' }, direct: { type: 'boolean', default: false }, pack: { type: 'string' },
    out: { type: 'string', default: join(ROOT, '.shots', 'pipelines') },
  },
});
const out = resolve(values.out), dist = join(out, 'dist');
await build({ root: ROOT, outDir: dist, dirs: ['src', 'shaders', 'examples', 'bench/adapters', 'bench/quality', 'bench/shared', 'bench/tracks', 'bench/pipelines'] });
if (values.pack) await copyFile(resolve(values.pack), join(dist, 'bench/pipelines/sample.bin'));
await mkdir(out, { recursive: true });
let failed = 0;
for (const backend of values.backends.split(',')) {
  for (const scene of values.scenes.split(',')) {
    if (scene === 'pack' && !values.pack) continue;
    const query = new URLSearchParams({ scene, backend, mode: values.mode, ...(values.direct ? { direct: '1' } : {}) });
    const run = spawnSync(process.execPath, [
      join(ROOT, 'tools/shot.ts'), '--root', dist, '--mode', 'plain', '--page', 'bench/pipelines/index.html',
      '--url-params', query.toString(), '--frames', '1', '--timeout', '180',
    ], { env: { ...process.env, CHROME_FLAGS: process.env.CHROME_FLAGS ?? FLAGS[backend] }, encoding: 'utf8', maxBuffer: 64 << 20 });
    let report;
    try { report = JSON.parse(run.stdout); } catch { report = { ok: false, error: `${run.stderr.slice(-2000)}${run.stdout.slice(-2000)}` }; }
    const name = `${scene}-${backend}-${values.mode}${values.direct ? '-direct' : ''}`;
    await writeFile(join(out, `${name}.json`), JSON.stringify(report, null, 1));
    if (!report.ok) failed++;
    process.stdout.write(`${name}: ${report.ok ? 'ok' : `FAILED ${String(report.error).slice(0, 1500)}`} ${report.adapter?.fallback ? 'SOFTWARE ADAPTER' : ''}\n`);
  }
}
process.exitCode = failed ? 1 : 0;
