// Runs the Vite builds of the first-frame pages (tools/check-package.ts checkFirstFrame) at the same time, each a
// child process, and prints how each went, in order, as JSON. The package check starts this with one synchronous
// spawn, so its main stays synchronous while the builds overlap and cost about the wall time of the longest.
//
//   node tools/first-frame-build.ts <builds.json>
//
// builds.json: { vite: <vite bin>, cwd: <Vite project>, builds: [{ root, config, outDir }] }. Each build is
// `vite build <root> --config <config> --outDir <outDir> --emptyOutDir --manifest --logLevel warn`, in the
// environment this runs in (NODE_ENV=production, as the package check sets it for every Vite build).
// Prints [{ outDir, status, output, ms }]: the exit status, what the build wrote and its wall time.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

interface Build { root: string; config: string; outDir: string }
const file = process.argv[2];
if (file === undefined) throw new Error('usage: node tools/first-frame-build.ts <builds.json>');
const { vite, cwd, builds } = JSON.parse(readFileSync(file, 'utf8')) as { vite: string; cwd: string; builds: Build[] };

const results = await Promise.all(builds.map(({ root, config, outDir }) => new Promise<{ outDir: string; status: number | null; output: string; ms: number }>((resolve) => {
  const started = performance.now();
  const args = [vite, 'build', root, '--config', config, '--outDir', outDir, '--emptyOutDir', '--manifest', '--logLevel', 'warn'];
  const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (s: string) => { output += s; });
  child.stderr.setEncoding('utf8').on('data', (s: string) => { output += s; });
  const done = (status: number | null, more = ''): void => resolve({ outDir, status, output: output + more, ms: Math.round(performance.now() - started) });
  child.on('error', (error) => done(null, error.message));
  child.on('close', (status) => done(status));
})));
process.stdout.write(`${JSON.stringify(results)}\n`);
