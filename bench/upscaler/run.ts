// Runs the upscaler comparison (page.ts): builds the page, copies the fetched reference beside it, and prints one table
// per case. Fetch the reference once: sh bench/upscaler/fetch.sh
//
//   node bench/upscaler/run.ts [--cases 1080-2x,1080-1.5x,4k-1.5x] [--out .shots/upscaler]
//
// CHROME, CHROME_BIN, CHROME_HEADLESS as for tools/shot.ts; CHROME_FLAGS default to WebGPU on Linux. Take timings with
// the card to yourself.

import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from '../../tools/build.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { values } = parseArgs({
  options: { cases: { type: 'string', default: '1080-2x,1080-1.5x,4k-1.5x' }, out: { type: 'string', default: join(ROOT, '.shots', 'upscaler') } },
});
const out = resolve(values.out), dist = join(out, 'dist');
await build({ root: ROOT, outDir: dist, dirs: ['src', 'shaders', 'examples', 'bench/upscaler'] });
await copyFile(join(ROOT, 'bench/.vendor/upscaler/reference-core.js'), join(dist, 'bench/upscaler/reference-core.js'));
await mkdir(out, { recursive: true });
let failed = 0;
for (const name of values.cases.split(',')) {
  const run = spawnSync(process.execPath, [
    join(ROOT, 'tools/shot.ts'), '--root', dist, '--mode', 'plain', '--page', 'bench/upscaler/index.html',
    '--url-params', `case=${name}`, '--frames', '1', '--timeout', '240',
  ], {
    env: { ...process.env, CHROME_FLAGS: process.env.CHROME_FLAGS ?? '--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist' },
    encoding: 'utf8', maxBuffer: 64 << 20,
  });
  let report;
  try { report = JSON.parse(run.stdout); } catch { report = { ok: false, error: `${run.stderr.slice(-2000)}${run.stdout.slice(-2000)}` }; }
  await writeFile(join(out, `${name}.json`), JSON.stringify(report, null, 1));
  if (!report.ok) failed++;
  process.stdout.write(`${name}: ${report.ok ? 'ok' : `FAILED ${String(report.error).slice(0, 1500)}`} ${report.adapter?.fallback ? 'SOFTWARE ADAPTER' : ''}\n`);
  process.stdout.write(`${JSON.stringify(report.stats?.table ?? report.checks ?? null)}\n`);
}
process.exitCode = failed ? 1 : 0;
