import { join, resolve } from 'node:path';

export interface BenchBuild {
  engineHash: string;
  builtAt: string;
}

export interface BenchTree {
  name: string;
  root: string;
  output: string;
  build?: BenchBuild;
  /** Whether the tree's row draws through the tree's own bench/adapters/zorza.ts (set when the tree is built). */
  ownAdapter?: boolean;
}

/**
 * A named checkout keeps its own Zorza adapter, so a row of an older release still drives that release's API after
 * this checkout's API and adapter have changed. The page, the harness (counters, timers, health) and the scene data
 * stay this checkout's; the adapter, everything it imports from bench/ and examples/shared, and the engine come from
 * the tree. The two meet only at the adapter module's `createAdapter(): Adapter` (bench/harness/adapter.ts).
 */
export const TREE_ADAPTER = 'bench/adapters/zorza.js';
/** What the tree's adapter can import, built from the tree beside src and shaders (where the tree has them). */
export const TREE_ADAPTER_DIRS = ['tools/bench', 'examples/shared', 'bench/adapters', 'bench/gen', 'bench/geometry', 'bench/harness',
  'bench/quality', 'bench/shared'];
/** The module served for a tree row's adapter: it re-exports the tree's own adapter from the tree's `own/` namespace. */
export const TREE_ADAPTER_ENTRY = 'tree-entry/zorza.js';
export const treeAdapterEntry = (): string => `export * from '../../own/${TREE_ADAPTER}';\n`;

export function parseBenchTrees(
  specs: readonly string[], output: string, reserved: readonly string[],
): Map<string, BenchTree> {
  const trees = new Map<string, BenchTree>();
  const taken = new Set(reserved.map(name => name.split(':')[0].toLowerCase()));
  for (const spec of specs) {
    const split = spec.indexOf('=');
    const name = spec.slice(0, split);
    if (split < 1 || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) || split === spec.length - 1) {
      throw new Error(`--zorza-tree expects name=path, got ${spec}`);
    }
    if (taken.has(name.toLowerCase())) throw new Error(`--zorza-tree name is already in use: ${name}`);
    taken.add(name.toLowerCase());
    trees.set(name, { name, root: resolve(spec.slice(split + 1)), output: join(output, '.engine-trees', name) });
  }
  return trees;
}

/** A named checkout can select its backend on cold loads. Other variants only describe frame workloads. */
export function coldRows(engines: readonly string[], trees: ReadonlyMap<string, BenchTree>): string[] {
  return engines.filter(engine => {
    const split = engine.indexOf(':');
    if (split < 0) return true;
    const name = engine.slice(0, split), params = engine.slice(split + 1);
    if (!new URLSearchParams(params).has('backend')) return false;
    if (!trees.has(name) || (params !== 'backend=webgl2' && params !== 'backend=webgpu')) {
      throw new Error(`Unsupported cold row ${engine}. Use zorza-webgl2 or NAME:backend=webgl2 with --zorza-tree NAME=PATH.`);
    }
    return true;
  });
}

/**
 * JS relative imports keep the same tree prefix. Engine modules come from the tree's output; bench/ from this
 * checkout's, except the Zorza adapter of a tree that has its own: that request gets a module re-exporting the tree's
 * adapter under /trees/<name>/own/, where every path (and so every import the adapter makes) is the tree's.
 */
export function benchTreeRequest(
  pathname: string, trees: ReadonlyMap<string, BenchTree>, output: string,
): { root: string; path: string } | null {
  const own = /^\/trees\/([^/]+)\/own\/((?:bench|src|shaders|examples|tools)\/.*)$/.exec(pathname);
  if (own) {
    const tree = trees.get(own[1]);
    return tree?.ownAdapter ? { root: tree.output, path: own[2] } : null;
  }
  const match = /^\/trees\/([^/]+)\/((?:bench|src|shaders)\/.*)$/.exec(pathname);
  if (!match) return null;
  const tree = trees.get(match[1]);
  if (!tree) return null;
  const path = match[2];
  if (tree.ownAdapter && path === TREE_ADAPTER) return { root: tree.output, path: TREE_ADAPTER_ENTRY };
  return { root: path.startsWith('bench/') ? output : tree.output, path };
}
