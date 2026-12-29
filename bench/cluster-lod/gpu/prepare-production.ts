// Build the ordinary engine and its public ClusterStream inputs outside the timed run.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildClusterMesh, packClusterGroups, packClusterMesh } from '../../../src/cluster-lod/index.ts';
import { build } from '../../../tools/build.ts';
import { fixtures } from './fixtures.ts';

const outDir = process.argv[2] ?? '.shots/production';
await build({ root: process.cwd(), outDir, dirs: ['src', 'shaders', 'bench/cluster-lod/gpu', 'examples/cone-culling-experiment'] });
const dir = join(outDir, 'assets');
await mkdir(dir, { recursive: true });
for (const name of ['field', 'terrain'] as const) {
  const mesh = buildClusterMesh({ ...fixtures[name](), name });
  if (!mesh.clusterLod) throw new Error(mesh.fallbackReason ?? name);
  const { manifest, pages } = packClusterMesh(mesh);
  const offsets = [0];
  for (const p of pages) offsets.push(offsets.at(-1)! + p.length);
  await writeFile(join(dir, name + '.bin'), Buffer.concat(pages));
  await writeFile(join(dir, name + '.json'), JSON.stringify({ manifest, offsets }));
  console.log(name, 'groups', manifest.groupCount, 'pages', pages.length, 'bytes', offsets.at(-1));
  const paged = packClusterGroups(mesh), at = [0];
  for (const p of paged.pages) at.push(at.at(-1)! + p.length);
  await writeFile(join(dir, name + '.groups.bin'), Buffer.concat(paged.pages));
  await writeFile(join(dir, name + '.groups.json'), JSON.stringify({ manifest: paged.manifest, offsets: at }));
  console.log(name, 'group pages', paged.manifest.pages.length, 'bytes', at.at(-1));
}
