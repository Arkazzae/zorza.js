import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const driver = '../tools/bench.ts';
const suites = new Map([
  ['render', {
    script: driver, doc: 'render.md', description: '3D frame time, memory and cold load',
    example: '--quick --scenes static10k --engines zorza,three-webgpu',
  }],
  ['physics', {
    script: driver, doc: 'physics/README.md', description: '3D rigid bodies in Node and Chrome',
    example: '--no-browser --physics-engines engine --physics-phases node --physics-scenes boxstack10',
  }],
  ['quality', {
    script: driver, doc: 'quality/README.md', description: 'glTF and lighting image comparisons',
    example: '--models UnlitTest --tolerance-from g6-khronos-full',
  }],
  ['render2d', {
    script: 'render2d/run.ts', doc: 'render2d/README.md', description: 'WebGPU and Canvas2D rendering',
    example: '--cases surface448 --reps 1',
  }],
  ['physics2d', {
    script: 'physics2d/run.ts', doc: 'physics2d/README.md', description: '2D rigid bodies against Rapier',
    example: '--no-browser --scene pile --reps 1',
  }],
  ['all', {
    script: driver, doc: 'README.md', description: '3D render and physics timing suites',
    example: '--quick',
  }],
]);

const [suite, ...args] = process.argv.slice(2);
const entry = suites.get(suite);
if (suite === undefined || suite === '--help' || suite === '-h') {
  console.log('npm run bench -- <suite> [options]\n');
  for (const [name, { description }] of suites) console.log(`  ${name.padEnd(10)} ${description}`);
  console.log('\nUse <suite> --help for its guide. Setup and published results are in bench/README.md.');
} else if (!entry || args.some(arg => arg === '--suite' || arg.startsWith('--suite='))) {
  console.error(`Choose one benchmark suite: ${[...suites.keys()].join(', ')}.`);
  process.exitCode = 1;
} else if (args.includes('--help') || args.includes('-h')) {
  console.log(`${entry.description}\n\nnpm run bench -- ${suite} ${entry.example}`);
  console.log(`Use --name trial to group reports under bench/.runs/trial/. Full options: bench/${entry.doc}`);
} else {
  const script = fileURLToPath(new URL(entry.script, import.meta.url));
  const flags = entry.script === driver ? ['--suite', suite, ...args] : args;
  const result = spawnSync(process.execPath, [script, ...flags], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) process.kill(process.pid, result.signal);
  process.exitCode = result.status ?? 1;
}
