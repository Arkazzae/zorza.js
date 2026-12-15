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
}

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

/** JS relative imports keep the same tree prefix. Only engine modules use the alternate output. */
export function benchTreeRequest(
  pathname: string, trees: ReadonlyMap<string, BenchTree>, output: string,
): { root: string; path: string } | null {
  const match = /^\/trees\/([^/]+)\/((?:bench|src|shaders)\/.*)$/.exec(pathname);
  if (!match) return null;
  const tree = trees.get(match[1]);
  if (!tree) return null;
  const path = match[2];
  return { root: path.startsWith('bench/') ? output : tree.output, path };
}
