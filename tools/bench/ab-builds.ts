// The two sides of an experiment as engine builds in a temporary folder: a revision is exported with `git archive`
// (the repository's refs, index and worktree list stay untouched), a directory or the working tree is read in place.
// Both are type-stripped beside the harness of this checkout and served as named engine trees (bench/trees.ts).
import { execFileSync, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from '../build.ts';
import { hashTree } from '../bench-driver/hash-and-load.ts';
import { buildEngineTrees } from '../bench-driver/suite-build.ts';
import { startBenchServer } from '../bench-driver/server.ts';
import { engineTrees, ENGINE_ROOT, setEngineTrees } from '../bench-driver/suite-paths.ts';
import { TREE_ADAPTER_DIRS, type BenchTree } from './trees.ts';
import type { Revision } from './ab-experiment.ts';

/** What one side is built from: a git revision, a checkout directory, or (undefined) this checkout as it stands. */
export interface Source { tree: 'base' | 'candidate'; from: string | undefined }

const git = (root: string, args: string[]): string => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function resolveCommit(rev: string, root = ENGINE_ROOT): string {
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]);
  } catch {
    throw new Error(`'${rev}' is not a commit of ${root} (fetch it, or give a branch, tag or hash)`);
  }
}

const isDirectory = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Refuses a source that is neither a directory nor a commit, before anything is built. */
export function checkSource(from: string | undefined): void {
  if (from !== undefined && !isDirectory(resolve(from))) resolveCommit(from);
}

async function exportRevision(commit: string, to: string): Promise<void> {
  const wanted = ['src', 'shaders', ...TREE_ADAPTER_DIRS];
  const present = wanted.filter(path => git(ENGINE_ROOT, ['ls-tree', '--name-only', commit, '--', path]) !== '');
  await mkdir(to, { recursive: true });
  const archive = spawnSync('git', ['-C', ENGINE_ROOT, 'archive', commit, '--', ...present], { maxBuffer: 1 << 29 });
  if (archive.status !== 0) throw new Error(`git archive ${commit} failed: ${archive.stderr}`);
  const unpack = spawnSync('tar', ['-x', '-C', to], { input: archive.stdout });
  if (unpack.status !== 0) throw new Error(`unpacking ${commit} failed: ${unpack.stderr}`);
}

export interface Builds {
  port: number;
  revisions: Partial<Record<Source['tree'], Revision>>;
  folder: string;
}

/**
 * Builds the sides, serves them, runs `body`, and removes the folder, the server and the engine trees again, whether
 * `body` returned, was cancelled or threw.
 */
export async function withBuilds<T>(sources: readonly Source[], body: (builds: Builds) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), 'zorza-ab-'));
  const previous = engineTrees;
  let server: Awaited<ReturnType<typeof startBenchServer>> | undefined;
  try {
    const trees = new Map<string, BenchTree>();
    const revisions: Builds['revisions'] = {};
    for (const { tree, from } of sources) {
      let root = ENGINE_ROOT, commit: string, workingTree = true;
      if (from === undefined) commit = resolveCommit('HEAD');
      else if (isDirectory(resolve(from))) {
        root = resolve(from);
        commit = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim() || 'unknown';
      } else {
        commit = resolveCommit(from);
        workingTree = false;
        root = join(folder, 'source', tree);
        await exportRevision(commit, root);
      }
      revisions[tree] = { rev: from ?? 'working tree', commit, workingTree, // What the side brings of its own: the engine, and the adapter with what it imports.
        engineHash: await hashTree(['src', 'shaders', ...TREE_ADAPTER_DIRS], root) };
      trees.set(tree, { name: tree, root, output: join(folder, 'trees', tree) });
    }
    const out = join(folder, 'harness');
    // The harness is this checkout's on both sides.
    await build({
      root: ENGINE_ROOT, outDir: out,
      dirs: ['src', 'shaders', 'tools/bench', 'examples/shared', ...['adapters', 'gen', 'geometry', 'harness', 'pages', 'quality', 'shared'].map(dir => `bench/${dir}`)],
    });
    setEngineTrees(trees);
    // A tree holds what its adapter can import; other pages of those folders reach outside and are never opened here.
    await buildEngineTrees(false, false, message => { if (!/(will be missing from dist\/|does not exist)$/.test(message)) console.warn(message); });
    server = await startBenchServer(out);
    return await body({ port: server.port, revisions, folder });
  } finally {
    await server?.close();
    setEngineTrees(previous);
    await rm(folder, { recursive: true, force: true });
  }
}
