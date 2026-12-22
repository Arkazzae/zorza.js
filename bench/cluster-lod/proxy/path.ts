// Builds path-page.ts with the sources it imports and runs it in Chrome on the GPU through tools/shot.ts, whose
// environment variables (CHROME, CHROME_HEADLESS, CHROME_FLAGS) apply: docs/development/gpu-testing.md.
//
//   node bench/cluster-lod/proxy/path.ts --out <folder>
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from '../../../tools/build.ts';

const root = resolve(fileURLToPath(import.meta.url), '../../../..');
const { values } = parseArgs({ options: { out: { type: 'string' } } });
if (!values.out) throw new Error('--out <folder> is required');
const dist = join(resolve(values.out), 'dist');
await build({ root, outDir: dist, dirs: ['src', 'shaders', 'examples/terrain-check', 'bench/cluster-lod', 'bench/gi'] });
const shot = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', dist, '--mode', 'origin', '--page',
  'bench/cluster-lod/proxy/path.html', '--frames', '2', '--timeout', '1200'], { stdio: 'inherit' });
process.exit(shot.status ?? 1);
