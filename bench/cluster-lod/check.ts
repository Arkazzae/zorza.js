// An exhaustive offline audit of this fixture's deterministic trajectories, separate from the timed loop.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPack } from '../../src/index.ts';
import { auditClusterLodCut } from './audit.ts';
import { readTree, type Manifest } from './inputs.ts';
import { sharedRanges } from './ranges.ts';
import { createClusterLodSelector, type ClusterLodSelection } from './selector.ts';
import { frames, instances, viewpoint } from './track.ts';
import type { ClusterLodTree } from './types.ts';

export function checkRanges(tree: ClusterLodTree, cut: ClusterLodSelection, shared: ReturnType<typeof sharedRanges>) {
  const count = shared.choose(cut);
  if (!count || count > cut.count) throw Error('Empty or inflated shared cut');
  const expected = new Set(cut.nodes.subarray(0, cut.count));
  const order = [tree.root];
  for (const id of order) order.push(...tree.nodes[id].children);
  let range = 0, at = shared.start[0], n = 0;
  for (const id of order) {
    if (!expected.delete(id)) continue;
    const { indexOffset, indexCount } = tree.nodes[id];
    for (let i = 0; i < indexCount; i++, n++) {
      if (at === shared.start[range] + shared.count[range]) at = shared.start[++range];
      if (range >= count || shared.indices[at++] !== tree.indices[indexOffset + i]) throw Error('Different shared index');
    }
  }
  if (expected.size || n !== cut.triangles * 3 || range !== count - 1 || at !== shared.start[range] + shared.count[range]) {
    throw Error('Incorrect shared range coverage');
  }
  return count;
}

async function audit(root: string) {
  const path = join(root, 'bench/cluster-lod');
  const manifest: Manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
  const packed = await openPack(await readFile(join(path, 'ridge.bin')));
  const mesh = (await packed.content()).meshes[0];
  const tree = await readTree(mesh, await readFile(join(path, 'ridge.clusterlod')), manifest);
  const selector = createClusterLodSelector(tree), shared = sharedRanges(tree);
  const seen = new Set<string>();
  let poses = 0, maxRanges = 0;
  for (const multi of [false, true]) for (const instance of instances(multi)) {
    for (const second of [false, true]) for (let f = 0; f < frames; f++) {
      const view = viewpoint(f, 1280, 720, multi, second);
      for (const mode of ['object', 'cluster'] as const) {
        const cut = selector.select(view, instance, 9, mode);
        poses++;
        const key = cut.nodes.subarray(0, cut.count).join();
        if (seen.has(key)) continue;
        seen.add(key);
        const result = auditClusterLodCut(tree, cut);
        if (!result.valid) throw Error(key + ': ' + result.issues.join(', '));
        maxRanges = Math.max(maxRanges, checkRanges(tree, cut, shared));
      }
    }
  }
  console.log({ poses, distinctCuts: seen.size, maxRanges });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await audit(process.argv[2] ?? 'dist');
