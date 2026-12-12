// Run from the release checkout after integrating the stepper and 2D probes. Output is bound to the measured revision.
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measuredInputs } from '../../tools/bench/measured-inputs.ts';
import { ALLOCATION_PROFILES, readAllocationEvidence, type AllocationRun } from '../../tools/bench/allocation-evidence-070.ts';

const [out, ...selection] = process.argv.slice(2);
if (!out) throw new Error('Usage: node test/tools/capture-allocations-070.ts <output.json> [stepper] [shapes] [safe-area] [anchors] [cameras]');
const output = resolve(out);
const root = fileURLToPath(new URL('../..', import.meta.url));
const probes = [
  ['stepper', 'test/core/stepper-alloc-probe.ts', true],
  ['cameras', 'test/2d/camera-alloc-probe.ts', true],
  ['anchors', 'test/allocations/anchors-2d.ts', true],
  ['shapes', 'test/allocations/packed-shapes.ts', false],
  ['safe-area', 'test/allocations/safe-area.ts', false],
] as const;
if (selection.some(name => !probes.some(([key]) => key === name))) throw new Error('Unknown allocation probe');
const scripts = probes.filter(([name]) => !selection.length || selection.includes(name));
const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const revision = git(['rev-parse', 'HEAD']);
const requireClean = (): void => {
  if (revision !== git(['rev-parse', 'HEAD']) || git(['status', '--porcelain', '--', 'src', 'shaders',
    'test/allocations', 'test/gpu', 'test/support/frame-allocations.ts', ...scripts.map(([, script]) => script)])) {
    throw new Error('Allocation evidence requires stable, committed probe and engine inputs');
  }
};
requireClean();
const inputs = measuredInputs(root);
const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
const runs: AllocationRun[] = [];
for (const [, script, variants] of scripts) {
  const extras = [[], ['--max-inlined-bytecode-size=100'], ['--max-inlined-bytecode-size-cumulative=0']];
  for (const [index, profile] of ALLOCATION_PROFILES.slice(0, variants ? 3 : 1).entries()) {
    const run = spawnSync(process.execPath, [...flags, ...extras[index], script], { cwd: root, encoding: 'utf8', timeout: 60_000 });
    if (run.error || run.status !== 0) throw new Error(`${script}/${profile}: ${run.error ?? run.stderr ?? run.signal}`);
    const captured = run.stdout.trim().split('\n').map(line => ({ ...JSON.parse(line), profile }));
    runs.push(...captured);
  }
}
requireClean();
const evidence = readAllocationEvidence({ scheme: 'node-inspector-070-v1', revision, inputs, runtime: process.version,
  sampledFrames: 1000, samplingInterval: 1, includesCollected: true, runs });
writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n');
