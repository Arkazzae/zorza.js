// Rays per second of the tracing core on the probe solver's own rays, and its build time and size.
//
//   node bench/gi/trace/speed.ts                  every case, five runs each, one process per run; prints medians
//   node bench/gi/trace/speed.ts <case> <tracer>  one run; prints one JSON line
//   node bench/gi/trace/speed.ts build <rings> <segments>  one build of a torus; prints one JSON line
//
// Room cases replay the calls a bake of one bench/gi room state makes (preparePrimary, closest primary rays, shadow
// rays), recorded once and replayed in order. A first bake is mostly closest rays; a bake with every hit cached traces
// only shadow rays from surfaces, where the replaced tracer stayed ahead at 69891321: 1.18 times as fast in the bench
// room and 1.13 times with a 32,512-triangle torus in it, on rays recorded from such a bake. Torus cases trace uniform random rays through the 32,768-triangle proxy:
// closest hits without prepared origins, and shadow rays with a random maximum. Tracers: `core` (ProbeRayQuery, the
// probe solver's adapter) and, for the torus, `raw` (trace on a one-instance TraceScene). The two agree on every hit:
// each torus case prints one hit count and distance sum, or several if they differ. RECORDED holds the last figures of
// the double tracer the core replaced, measured interleaved with the core on one machine; compare ratios, not rates.
import { execFileSync } from 'node:child_process';
import { cpus, loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';
import { box } from '../../../src/asset/primitives.ts';
import { DiffuseMesh } from '../../../src/gi/geometry.ts';
import { createDiffuseGi, type DiffuseGiMesh } from '../../../src/gi/index.ts';
import { buildBottomTree } from '../../../src/gi/trace/bottom.ts';
import { ProbeRayQuery, ProbeScene } from '../../../src/gi/trace/probe.ts';
import { ANY_HIT, ORIGIN_FRONT, trace, TraceQuery } from '../../../src/gi/trace/traverse.ts';
import { boxesFor, gridBounds, gridSize, maxRayDistance, states } from '../rig.ts';
import { random, torusProxy } from './fixtures.ts';

/**
 * The replaced double tracer (DiffuseRayQuery over a median-split BVH of leaf size 4) against the core, from the
 * interleaved runs before its removal: core rate over its rate per case, and its build time over the core's.
 */
const RECORDED: {
  note: string;
  coreOverReplaced: Record<string, number>;
  build: Record<number, { timeRatio: number; bytesPerTriangle: number }>;
} = {
  note: 'DiffuseRayQuery against the core of commit 8140f712, five interleaved runs each, Apple M5, load 13.2 to 10.6',
  coreOverReplaced: {
    room0: 1.23, room1: 1.36, room2: 1.43, room3: 1.41, room4: 1.25, room5: 1.19, 'torus-closest': 1.57, 'torus-shadow': 1.23,
  },
  // Its double v0, e1, e2 per triangle and its tree: 104 bytes per triangle.
  build: { 32768: { timeRatio: 1.05, bytesPerTriangle: 104 }, 1048576: { timeRatio: 2.63, bytesPerTriangle: 104 } },
};

const PREPARE = 0, CLOSEST = 1, SHADOW = 2;
interface Calls {
  sources: readonly DiffuseGiMesh[]; meshes: readonly DiffuseMesh[]; kinds: Uint8Array; rays: Float64Array; count: number;
}

/** The ProbeRayQuery calls of one bake of a room state, in order. */
function recordRoom(state: number): Calls {
  const kinds: number[] = [], rays: number[] = [];
  let meshes: readonly DiffuseMesh[] = [];
  const proto = ProbeRayQuery.prototype, original = { prepare: proto.preparePrimary, trace: proto.trace };
  proto.preparePrimary = function (this: ProbeRayQuery, list, ray) {
    meshes = list; kinds.push(PREPARE); rays.push(...ray);
    original.prepare.call(this, list, ray);
  };
  proto.trace = function (this: ProbeRayQuery, list, ray, any) {
    meshes = list; kinds.push(any ? SHADOW : CLOSEST); rays.push(...ray);
    return original.trace.call(this, list, ray, any);
  };
  const sources = boxesFor(states[state]).map(item => ({ ...box(...item.size), albedo: item.albedo, position: item.position }));
  try {
    createDiffuseGi({
      bounds: gridBounds, size: gridSize, raysPerProbe: 128, maxRayDistance, meshes: sources,
      lights: [{ kind: 'point', ...states[state].light }],
    }).bake();
  } finally {
    proto.preparePrimary = original.prepare;
    proto.trace = original.trace;
  }
  return { sources, meshes, kinds: Uint8Array.from(kinds), rays: Float64Array.from(rays), count: kinds.length };
}

/** Uniform random rays from the proxy's box, every other one a shadow ray with a random maximum. */
function recordTorus(any: boolean): Calls {
  const fixture = torusProxy(), mesh = fixture.meshes[0];
  const sources: DiffuseGiMesh[] = [{ positions: mesh.positions, indices: mesh.indices, albedo: [0.5, 0.5, 0.5] }];
  const meshes = sources.map(source => new DiffuseMesh(source));
  const count = 200_000, kinds = new Uint8Array(count).fill(any ? SHADOW : CLOSEST), rays = new Float64Array(count * 8), next = random(17);
  for (let n = 0; n < count; n++) {
    const o = n * 8;
    for (let k = 0; k < 3; k++) rays[o + k] = fixture.min[k] + next() * (fixture.max[k] - fixture.min[k]);
    const z = next() * 2 - 1, phi = next() * 2 * Math.PI, radial = Math.sqrt(1 - z * z);
    rays[o + 3] = radial * Math.cos(phi); rays[o + 4] = radial * Math.sin(phi); rays[o + 5] = z;
    rays[o + 6] = any ? next() * 2 : Infinity; rays[o + 7] = any ? 1e-4 : 0;
  }
  return { sources, meshes, kinds, rays, count };
}

interface Tracer { prepare(ray: Float64Array): void; closest(ray: Float64Array): boolean; shadow(ray: Float64Array): boolean; distance(): number }

function tracer(name: string, { sources, meshes }: Calls): Tracer {
  if (name === 'core') {
    const probe = new ProbeScene(meshes, sources);
    const primary = new ProbeRayQuery(probe, meshes.length), plain = new ProbeRayQuery(probe), shadow = new ProbeRayQuery(probe);
    let prepared = false;
    return {
      prepare: ray => { primary.preparePrimary(meshes, ray); prepared = true; },
      closest: ray => (prepared ? primary : plain).trace(meshes, ray, false),
      shadow: ray => shadow.trace(meshes, ray, true),
      distance: () => (prepared ? primary : plain).distance,
    };
  }
  // raw: the traversal itself on the same f32 records, no adapter.
  const probe = new ProbeScene(meshes, sources), scene = probe.scene, query = new TraceQuery(scene);
  return {
    prepare: () => {},
    closest: ray => trace(scene, ray, query, ORIGIN_FRONT),
    shadow: ray => trace(scene, ray, query, ANY_HIT),
    distance: () => query.hit[0],
  };
}

function pass(calls: Calls, t: Tracer, ray: Float64Array): { traced: number; hits: number; sum: number } {
  let traced = 0, hits = 0, sum = 0;
  const { kinds, rays, count } = calls;
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 8; k++) ray[k] = rays[i * 8 + k];
    const kind = kinds[i];
    if (kind === PREPARE) { t.prepare(ray); continue; }
    traced++;
    if (kind === CLOSEST ? t.closest(ray) : t.shadow(ray)) {
      hits++;
      if (kind === CLOSEST) sum += t.distance();
    }
  }
  return { traced, hits, sum };
}

function run(name: string, tracerName: string): void {
  const calls = name === 'torus-closest' ? recordTorus(false) : name === 'torus-shadow' ? recordTorus(true) : recordRoom(Number(name.slice(4)));
  const t = tracer(tracerName, calls), ray = new Float64Array(8);
  // Six passes reach V8's optimizing tier (a background compile that can finish late); five are timed.
  let check = pass(calls, t, ray);
  for (let r = 1; r < 6; r++) check = pass(calls, t, ray);
  const start = performance.now();
  for (let r = 0; r < 5; r++) pass(calls, t, ray);
  const ms = performance.now() - start;
  console.log(JSON.stringify({ case: name, tracer: tracerName, rays: check.traced * 5, ms, raysPerSecond: check.traced * 5 / ms * 1000, hits: check.hits, distanceSum: check.sum }));
}

/** Build time and bytes per triangle of the core's bottom tree, for a torus of 2 × rings × segments triangles. */
function build(rings: number, segments: number): void {
  const mesh = torusProxy(rings, segments).meshes[0], triangles = mesh.indices.length / 3;
  const start = performance.now();
  const tree = buildBottomTree(mesh.positions, mesh.indices);
  console.log(JSON.stringify({
    triangles, coreMs: performance.now() - start, coreNodes: tree.nodeCount, coreDepth: tree.depth,
    coreBytesPerTriangle: (tree.nodes.byteLength + tree.triangles.byteLength) / triangles,
  }));
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

if (process.argv[2] === 'build') build(Number(process.argv[3]), Number(process.argv[4]));
else if (process.argv.length > 2) run(process.argv[2], process.argv[3]);
else {
  const self = fileURLToPath(import.meta.url), runs = 5;
  const cases: [string, string[]][] = [
    ...states.map((state, i) => [`room${i}`, ['core']] as [string, string[]]),
    ['torus-closest', ['core', 'raw']], ['torus-shadow', ['core', 'raw']],
  ];
  console.log(`${cpus()[0]?.model}, ${cpus().length} cores, Node ${process.version}, load average ${loadavg().map(v => v.toFixed(1)).join(' ')}`);
  console.log(`recorded: ${RECORDED.note}`);
  for (const [name, tracers] of cases) {
    // Rounds interleave the tracers, so a change in the machine's load reaches each of them alike.
    const rates: Record<string, number[]> = {}, hits = new Set<string>();
    let rays = 0;
    for (let r = 0; r < runs; r++) {
      for (const tracerName of tracers) {
        const line = JSON.parse(execFileSync(process.execPath, [self, name, tracerName], { encoding: 'utf8' }));
        (rates[tracerName] ??= []).push(line.raysPerSecond);
        hits.add(`${line.hits} hits, distance sum ${line.distanceSum.toPrecision(12)}`);
        rays = line.rays / 5;
      }
    }
    const result = Object.fromEntries(Object.entries(rates).map(([k, v]) => [k, median(v)]));
    const recorded = RECORDED.coreOverReplaced[name];
    console.log(`${name}${name.startsWith('room') ? ` (${states[Number(name.slice(4))].name})` : ''}, ${rays} rays per pass: `
      + `${Object.entries(result).map(([k, v]) => `${k} ${(v / 1e6).toFixed(2)}`).join(', ')} M rays/s`
      + `${result.raw ? `; core/raw ${(result.core / result.raw).toFixed(2)}` : ''}`
      + `${recorded ? `; recorded core/replaced ${recorded.toFixed(2)}` : ''}; ${[...hits].join(' | ')}`);
  }
  for (const [rings, segments] of [[128, 128], [1024, 512]]) {
    const lines = Array.from({ length: runs }, () => JSON.parse(execFileSync(process.execPath, [self, 'build', String(rings), String(segments)], { encoding: 'utf8' })));
    const first = lines[0], recorded = RECORDED.build[first.triangles];
    console.log(`build, ${first.triangles} triangles: core ${median(lines.map(l => l.coreMs)).toFixed(1)} ms (${first.coreNodes} nodes, depth ${first.coreDepth}, `
      + `${first.coreBytesPerTriangle.toFixed(1)} B per triangle)`
      + `${recorded ? `; recorded replaced/core build time ${recorded.timeRatio.toFixed(2)}, replaced ${recorded.bytesPerTriangle.toFixed(1)} B per triangle` : ''}`);
  }
  console.log(`load average after ${loadavg().map(v => v.toFixed(1)).join(' ')}`);
}
