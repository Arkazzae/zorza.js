import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

/**
 * The checkout content a 0.7.0 qualification row builds, serves or runs, as git pathspecs. Recorded progress and
 * 3D checkpoints pin these trees rather than HEAD, so a commit outside them (documentation, archived results,
 * other tests and examples) leaves collected rows valid. gate-safe-area also copies the other examples into its
 * served tree, but its page loads only the safe-area fixture, the lifecycle harness and src.
 */
export const MEASURED_TREES = {
  engine: { label: 'engine tree', scope: 'src, shaders, package.json, package-lock.json',
    paths: ['src', 'shaders', 'package.json', 'package-lock.json'] },
  harness: { label: 'harness tree', scope: 'bench without results, tools, the browser gate scripts and the examples the pages load',
    paths: ['bench', ':(exclude)bench/results', 'tools', ':(exclude)tools/bench/verdict-070.ts', ':(exclude)tools/bench/allocation-evidence-070.ts', 'test/support', 'test/tools/gate-safe-area.ts',
      'test/tools/gate-stepper.ts', 'examples/2d-check', 'examples/2d-data-check', 'examples/2d-target-check', 'examples/lifecycle',
      'examples/safe-area-check', 'examples/shared'] },
} as const;
export type MeasuredTree = keyof typeof MEASURED_TREES;
export type MeasuredInputs = Record<MeasuredTree, string>;

/** No page or runner reads Markdown, though builds copy it. The rest are generated or fetched, never committed. */
const UNMEASURED = [':(exclude)*.md', ':(exclude)bench/.models', ':(exclude)bench/.vendor', ':(exclude)bench/.runs', ':(exclude)bench/.out'];
const TREES = Object.keys(MEASURED_TREES) as MeasuredTree[];

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr.trim());
  return result.stdout;
}

/** SHA-256 of each measured tree's index entries (mode, blob and path), which equal HEAD once the trees are clean. */
export function measuredInputs(cwd: string): MeasuredInputs {
  if (git(cwd, ['status', '--porcelain', '--', ...TREES.flatMap(tree => MEASURED_TREES[tree].paths), ...UNMEASURED]).trim()) {
    throw new Error(`Qualification requires committed engine and harness inputs: ${cwd}`);
  }
  return Object.fromEntries(TREES.map(tree => [tree,
    createHash('sha256').update(git(cwd, ['ls-files', '-s', '--', ...MEASURED_TREES[tree].paths, ...UNMEASURED])).digest('hex')])) as MeasuredInputs;
}

export const describeTree = (tree: MeasuredTree): string => `${MEASURED_TREES[tree].label} (${MEASURED_TREES[tree].scope})`;

/** The trees whose content differs, described for a refusal message. */
export function changedTrees(before: Partial<Record<string, unknown>> | undefined, after: MeasuredInputs): string[] {
  return TREES.filter(tree => before?.[tree] !== after[tree]).map(describeTree);
}
