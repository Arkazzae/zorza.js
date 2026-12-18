// node bench/gi/bound.ts [--rounds 9] [--rings 128 --segments 128] [--other <dir with src/gi>]
// Kept memory, creation time and bake time of a producer and of one worker's core over the bumpy torus proxy. Every
// sample runs in a fresh process, so each one creates its first producer cold, as a page does. With --other, samples of
// that checkout's src/gi alternate with this one's, inside one timed window.
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { torusProxy } from './trace/fixtures.ts';

const { values } = parseArgs({ options: {
  rounds: { type: 'string', default: '9' },
  rings: { type: 'string', default: '128' },
  segments: { type: 'string', default: '128' },
  other: { type: 'string' },
  child: { type: 'string' },
  kind: { type: 'string', default: 'producer' },
} });
const rings = Number(values.rings), segments = Number(values.segments);

interface Sample { bytes: number; createMs: number; bakeMs: number }

async function child(root: string, kind: string): Promise<Sample> {
  const gi = await import(pathToFileURL(join(root, 'src/gi/index.ts')).href);
  const producerModule = await import(pathToFileURL(join(root, 'src/gi/producer.ts')).href);
  const protocol = await import(pathToFileURL(join(root, 'src/gi/protocol.ts')).href);
  const torus = torusProxy(rings, segments).meshes[0];
  const options = {
    bounds: { min: [-1.6, -0.6, -1.6], max: [1.6, 0.6, 1.6] }, size: [8, 4, 8], raysPerProbe: 64, maxRayDistance: 8, bounces: 1,
    meshes: [{ positions: torus.positions, indices: torus.indices, albedo: [0.5, 0.5, 0.5] }],
    lights: [{ kind: 'point', position: [0, 2, 0], intensity: 10 }],
  };
  const gc = (globalThis as { gc?: () => void }).gc!;
  gc(); gc();
  const before = process.memoryUsage(), start = performance.now();
  const made = kind === 'worker'
    ? producerModule.createDiffuseGiCore(protocol.workerOptions(options), false, { workers: 1 })
    : gi.createDiffuseGi(options);
  const created = performance.now();
  gc(); gc();
  const after = process.memoryUsage();
  const bytes = after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers;
  const bakeStart = performance.now();
  // A worker solves generation 0 of its probes, then each bounce generation.
  if (kind === 'worker') { for (let p = 0; p < 256; p++) made.solve(p); for (let p = 0; p < 256; p++) made.gather(p, 1); } else made.bake();
  return { bytes, createMs: created - start, bakeMs: performance.now() - bakeStart };
}

if (values.child !== undefined) {
  console.log(JSON.stringify(await child(values.child, values.kind)));
} else {
  const here = fileURLToPath(new URL('../..', import.meta.url));
  const roots = values.other === undefined ? [['this', here]] : [['this', here], ['other', values.other]];
  const results: Record<string, Record<string, Sample[]>> = {};
  for (let round = 0; round < Number(values.rounds); round++) {
    for (const kind of ['producer', 'worker']) for (const [label, root] of round % 2 ? [...roots].reverse() : roots) {
      const out = execFileSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), '--child', root, '--kind', kind,
        '--rings', String(rings), '--segments', String(segments)], { encoding: 'utf8' });
      ((results[label] ??= {})[kind] ??= []).push(JSON.parse(out));
    }
  }
  const median = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
  const spread = (v: number[]) => [Math.min(...v), Math.max(...v)];
  const summary = Object.fromEntries(Object.entries(results).map(([label, kinds]) => [label, Object.fromEntries(Object.entries(kinds).map(([kind, s]) => [kind, {
    keptBytes: { median: median(s.map(x => x.bytes)), range: spread(s.map(x => x.bytes)) },
    createMs: { median: median(s.map(x => x.createMs)), range: spread(s.map(x => x.createMs)) },
    bakeMs: { median: median(s.map(x => x.bakeMs)), range: spread(s.map(x => x.bakeMs)) },
  }]))]));
  console.log(JSON.stringify({ triangles: rings * segments * 2, rounds: Number(values.rounds), summary }, null, 2));
}
