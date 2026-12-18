// Builds the GPU runtime's archives offline and strips its pages into a build directory made by tools/build.ts.
//
//   node tools/build.ts --out .shots/clod-gpu-dist
//   node bench/cluster-lod/gpu/prepare.ts .shots/clod-gpu-dist [--fixtures ridge,sphere,torus,tube,field,terrain]
//
// tools/build.ts prunes files it does not produce, so run it first and this script after it. Each fixture
// gets <name>.zclp, its pool (pool.ts), and <name>.zclb, the comparison meshes (baseline.ts), beside the
// pages in <out>/bench/cluster-lod/gpu/. The fixtures of the WebGL 2 page (C7_FIXTURES) also get <name>.zcll,
// the archive of levels.ts with the hand-made levels of hand.ts at each cut's triangle count. Pages are stripped
// with the build's own functions, following their relative imports, so a file added under dag/ is picked up.
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { rewriteSpecifiers, stripFile } from '../../../tools/build.ts';
import { buildClusterLodDag } from '../../../src/cluster-lod/dag/build.ts';
import type { ClusterLodDagTiming } from '../../../src/cluster-lod/dag/types.ts';
import { writeBaseline } from './baseline.ts';
import { fixedErrorCuts } from './cuts.ts';
import { fixtures } from './fixtures.ts';
import { handLevels } from './hand.ts';
import { writeLevels } from './levels.ts';
import { sourceBytes, writeClusterLodPool } from './pool.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const PAGES = ['parity', 'page', 'webgl2'];
/** Small enough for the old simplifier, which runs once per level on the whole mesh. */
const C7_FIXTURES = new Set(['ridge', 'sphere', 'torus', 'tube']);

/** Strips a bench module and the bench modules it imports. src/, shaders/ and examples/ come from tools/build.ts. */
async function emit(file: string, out: string, done: Set<string>): Promise<void> {
  if (done.has(file)) return;
  done.add(file);
  const rel = relative(root, file);
  const target = join(out, rel.replace(/\.ts$/, '.js'));
  if (!rel.startsWith('bench' + '/')) {
    if (!existsSync(target)) throw new Error(`${rel} is missing from ${out}: run node tools/build.ts --out ${out} first`);
    return;
  }
  const found: string[] = [];
  const code = rewriteSpecifiers(stripFile(await readFile(file, 'utf8'), rel), found);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, code);
  for (const spec of found) await emit(resolve(dirname(file), spec), out, done);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { fixtures: { type: 'string', default: 'ridge,sphere,torus,tube,field,terrain' } } });
  const out = resolve(positionals[0] ?? 'dist');
  const dir = join(out, 'bench/cluster-lod/gpu');
  await mkdir(dir, { recursive: true });
  const done = new Set<string>();
  for (const page of PAGES) {
    await emit(join(here, page + '.ts'), out, done);
    await copyFile(join(here, page + '.html'), join(dir, page + '.html'));
  }
  const manifestPath = join(dir, 'manifest.json');
  const manifest: Record<string, unknown> = existsSync(manifestPath) ? JSON.parse(await readFile(manifestPath, 'utf8')) : {};
  for (const name of values.fixtures.split(',')) {
    const make = fixtures[name];
    if (!make) throw new Error(`Unknown fixture ${name}`);
    const mesh = make(), timing: ClusterLodDagTiming = { simplifyMilliseconds: 0, totalMilliseconds: 0 };
    const dag = buildClusterLodDag(mesh, { timing });
    const pool = writeClusterLodPool(dag);
    await writeFile(join(dir, name + '.zclp'), pool.words);
    const baseline = writeBaseline(dag, pool);
    await writeFile(join(dir, name + '.zclb'), baseline);
    const vertices = mesh.positions.length / 3, triangles = mesh.indices.length / 3;
    manifest[name] = {
      triangles, vertices, dagVertices: dag.positions.length / 3, clusters: dag.clusters.length, groups: dag.groups.length,
      levels: dag.levels.map(l => l.triangles), buildMs: Math.round(timing.totalMilliseconds),
      poolBytes: pool.words.byteLength, sourceBytes: sourceBytes(vertices, triangles), gridStep: Array.from(pool.grid.step),
      baselineBytes: baseline.byteLength, cuts: Array.from({ length: baseline[3] }, (_, k) => baseline[7 + 4 * k]),
    };
    if (C7_FIXTURES.has(name)) {
      const t0 = performance.now(), cuts = fixedErrorCuts(dag);
      const hand = handLevels(mesh, cuts.slice(1).map(c => c.indices.length / 3));
      const levels = writeLevels(name, mesh, dag, hand);
      await writeFile(join(dir, name + '.zcll'), levels);
      Object.assign(manifest[name] as object, {
        levelsBytes: levels.byteLength, hand: hand.map(h => h.indices.length / 3), handMs: Math.round(performance.now() - t0),
      });
    }
    console.log(name, JSON.stringify(manifest[name]));
  }
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
}

await main();
