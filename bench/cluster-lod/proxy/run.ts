// Measures the C10 proxy on dense meshes in the GI room (scenes.ts): the gate per scene, ray count and cut, the
// default fraction it supports, and bake times against the full mesh.
//
//   node bench/cluster-lod/proxy/run.ts sweep [--meshes sphere,torus,tube] [--scenes name,...] [--rays 64,256,1024] [--turns 3] [--out f.json]
//   node bench/cluster-lod/proxy/run.ts default <f.json>...        the default each ray count supports, from sweeps
//   node bench/cluster-lod/proxy/run.ts time [--rays 64,1024] [--pairs 5] [--warm 5] [--fraction 1/128] [--out f.json]
//
// The meshes are above the sweep's 32,768-triangle budget (GI_MAX_TRIANGLES, the solver's limit when it was measured;
// the solver takes 262,144 now), so every field here comes from field.ts's bakeField, which
// gives the solver's grid bit for bit (test/cluster-lod/proxy-gate.test.ts). A sweep builds each mesh's DAG once and
// takes the cut at every fraction 2^(−k/2) from 1/8 to 1/4096; fractions that reach the same cut share one bake.
// `time` writes each placed mesh to a scratch file and runs one process per measurement, the proxy and the full mesh
// interleaved, each timing its first bake (cold) and then `warm` more.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDiffuseGi, type DiffuseGiMesh } from '../../../src/gi/index.ts';
import { buildClusterLodDag } from '../../../src/cluster-lod/dag/build.ts';
import type { ClusterLodDag } from '../../../src/cluster-lod/dag/types.ts';
import { sphereMesh, torusMesh } from '../gpu/fixtures.ts';
import { tubeMesh } from '../quality/fixtures.ts';
import type { ClusterLodMesh } from '../types.ts';
import { bakeField } from './field.ts';
import { gate, passes, type GateResult } from './gate.ts';
import { DEFAULT_PROXY_FRACTION, GI_MAX_TRIANGLES, proxyCut, type ProxyMesh } from './proxy.ts';
import { placeMesh, SCENES, sceneExtras, sceneOptions, sourceSphere } from './scenes.ts';

/** The dense fixtures: gpu/fixtures.ts's sphere and torus and the quality tube, at 81,920 to 100,352 triangles. */
export const DENSE: Readonly<Record<string, () => ClusterLodMesh>> = {
  sphere: () => sphereMesh(6, 0x51ab),
  torus: () => torusMesh(250, 200, 0x7041),
  tube: () => tubeMesh(224, 224, 0x7b0e),
};

export const FRACTIONS: readonly number[] = Array.from({ length: 19 }, (_, k) => 2 ** (-(k + 6) / 2));

const load = () => loadavg().map(v => v.toFixed(1)).join(' ');
const label = (f: number) => {
  const k = -2 * Math.log2(f);
  return Number.isInteger(k / 2) ? `1/${2 ** (k / 2)}` : `1/${(2 ** (k / 2)).toFixed(1)}`;
};

function option(args: string[], name: string, fallback: string): string {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : fallback;
}

interface CutRow {
  readonly fractions: readonly number[];
  readonly triangles: number;
  readonly error: number;
  readonly errorOverRadius: number;
  readonly coarsened: boolean;
  readonly gate: GateResult;
}

interface SceneRun {
  readonly scene: string;
  readonly mesh: string;
  readonly sourceTriangles: number;
  readonly rays: number;
  readonly load: string;
  readonly turns: { relativeRms: number; worstProbe: number; nearRelativeRms: number; nearWorstProbe: number }[];
  readonly cuts: CutRow[];
}

function sweep(args: string[]): void {
  const meshes = option(args, 'meshes', 'sphere,torus,tube').split(','), rays = option(args, 'rays', '64,256,1024').split(',').map(Number);
  const turnCount = Number(option(args, 'turns', '3')), out = option(args, 'out', ''), only = option(args, 'scenes', '');
  const runs: SceneRun[] = [];
  for (const name of meshes) {
    const mesh = DENSE[name](), started = performance.now(), dag = buildClusterLodDag(mesh);
    console.log(`${name}: ${mesh.indices.length / 3} triangles, DAG in ${((performance.now() - started) / 1000).toFixed(1)} s, load ${load()}`);
    const sphere = sourceSphere(mesh.positions, mesh.indices);
    // Distinct cuts, keyed by the error reached, with the fractions that reach each.
    const cuts = new Map<number, { proxy: ProxyMesh; fractions: number[] }>();
    for (const fraction of FRACTIONS) {
      // Leave room for the room's 84 triangles and a sealing plate's 12.
      const proxy = proxyCut(dag, { fraction, maxTriangles: GI_MAX_TRIANGLES - 96 });
      const entry = cuts.get(proxy.error);
      if (entry) entry.fractions.push(fraction); else cuts.set(proxy.error, { proxy, fractions: [fraction] });
    }
    for (const spec of SCENES.filter(s => s.mesh === name && (only === '' || only.split(',').includes(s.name)))) {
      for (const count of rays) {
        const place = (p: Float32Array, i: Uint32Array) => sceneOptions(spec, placeMesh(p, i, sphere, spec), count);
        const full = bakeField(place(mesh.positions, mesh.indices));
        const turns = Array.from({ length: turnCount }, (_, t) => bakeField(place(mesh.positions, mesh.indices), t + 1));
        const empty = bakeField(sceneOptions(spec, null, count));
        const run: SceneRun = { scene: spec.name, mesh: name, sourceTriangles: mesh.indices.length / 3, rays: count, load: load(), turns: [], cuts: [] };
        for (const turn of turns) {
          const g = gate({ full, proxy: turn, turns: [turn], empty });
          run.turns.push({ relativeRms: g.x.field.relativeRms, worstProbe: g.x.field.worstProbe, nearRelativeRms: g.x.near.relativeRms, nearWorstProbe: g.x.near.worstProbe });
        }
        for (const { proxy, fractions } of cuts.values()) {
          const g = gate({ full, proxy: bakeField(place(proxy.positions, proxy.indices)), turns, empty });
          run.cuts.push({ fractions, triangles: proxy.triangles, error: proxy.error, errorOverRadius: proxy.error / proxy.radius, coarsened: proxy.coarsened, gate: g });
        }
        runs.push(run);
        print(run);
      }
    }
  }
  if (out) writeFileSync(out, JSON.stringify(runs, null, 1));
}

function print(run: SceneRun): void {
  const t = run.turns, f = (x: number) => x.toFixed(3);
  console.log(`\n${run.scene}, ${run.rays} rays, load ${run.load}; S over ${t.length} turns: field RMS ${t.map(s => f(s.relativeRms)).join(' ')}, `
    + `worst ${t.map(s => f(s.worstProbe)).join(' ')}; near RMS ${t.map(s => f(s.nearRelativeRms)).join(' ')}, worst ${t.map(s => f(s.nearWorstProbe)).join(' ')}`);
  console.log('fractions | triangles | e / R | X/S field RMS, worst | near RMS, worst | paired worst, over | probes moved, activity');
  for (const c of run.cuts) {
    const g = c.gate;
    console.log(`${c.fractions.map(label).join(' ')} | ${c.triangles}${c.coarsened ? ' (limit)' : ''} | ${c.errorOverRadius.toExponential(2)} | `
      + `${g.ratios.map(f).join(' ')} | ${f(g.paired.worst)} ${g.paired.over} | ${g.x.field.offsetChanged} ${g.x.field.activityChanged}`);
  }
}

/**
 * For each ray count, the largest fraction at which it and every finer fraction pass the gate with `margin` on every
 * scene swept (gate.ts, passes): all four X / S and the paired figure at most the margin. Also given with the four
 * figures alone.
 */
function defaults(files: string[], margin = 0.5): void {
  const runs: SceneRun[] = files.flatMap(file => JSON.parse(readFileSync(file, 'utf8')));
  const counts = [...new Set(runs.map(r => r.rays))].sort((a, b) => a - b);
  for (const [rule, ok] of [['with the paired figure', (g: GateResult) => passes(g, margin)], ['four figures alone', (g: GateResult) => g.ratio <= margin]] as const) {
    for (const rays of counts) {
      const at = runs.filter(r => r.rays === rays);
      let best = 0, failure = '';
      for (const fraction of [...FRACTIONS].sort((a, b) => a - b)) {
        const bad = at.flatMap(run => run.cuts.filter(c => c.fractions.some(x => x <= fraction) && !ok(c.gate))
          .map(c => `${run.scene} at ${c.fractions.map(label).join(' ')}: X/S ${c.gate.ratio.toFixed(3)}, paired ${c.gate.paired.worst.toFixed(3)}`));
        if (bad.length > 0) { failure = bad[0]; break; }
        best = fraction;
      }
      console.log(`${rays} rays, ${rule}: ${best ? label(best) : 'none'}; first failure above it: ${failure || 'none'} (${at.length} scenes: ${at.map(r => r.scene).join(', ')})`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Bake time

interface Placed { positions: number[]; indices: number[]; albedo: readonly number[]; position: readonly number[]; doubleSided?: boolean }

function child(args: string[]): void {
  const [file, mode, raysText, warmText, sceneName] = args;
  const placed: Placed = JSON.parse(readFileSync(file, 'utf8')), rays = Number(raysText), warm = Number(warmText);
  const spec = SCENES.find(s => s.name === sceneName)!;
  const mesh: DiffuseGiMesh = { ...placed, positions: Float32Array.from(placed.positions), indices: Uint32Array.from(placed.indices) };
  const options = sceneOptions(spec, mesh, rays);
  const once = () => {
    const started = performance.now();
    if (mode === 'public') createDiffuseGi(options).bake(); else bakeField(options);
    return performance.now() - started;
  };
  const times = Array.from({ length: warm + 1 }, once);
  process.stdout.write(JSON.stringify({ cold: times[0], warm: times.slice(1) }));
}

function time(args: string[]): void {
  const rays = option(args, 'rays', '64,1024').split(',').map(Number), pairs = Number(option(args, 'pairs', '5'));
  const warm = Number(option(args, 'warm', '5')), out = option(args, 'out', '');
  const [top, bottom = '1'] = option(args, 'fraction', `1/${1 / DEFAULT_PROXY_FRACTION}`).split('/'), fraction = Number(top) / Number(bottom);
  const scenes = option(args, 'scenes', 'sphere 1.5 cells,torus on the wall,tube on the wall').split(',');
  const dir = mkdtempSync(join(tmpdir(), 'clod-proxy-')), self = fileURLToPath(import.meta.url), results: unknown[] = [];
  try {
    const dags = new Map<string, { mesh: ClusterLodMesh; dag: ClusterLodDag }>();
    for (const name of scenes) {
      const spec = SCENES.find(s => s.name === name)!;
      let entry = dags.get(spec.mesh);
      if (!entry) { const mesh = DENSE[spec.mesh](); dags.set(spec.mesh, entry = { mesh, dag: buildClusterLodDag(mesh) }); }
      const sphere = sourceSphere(entry.mesh.positions, entry.mesh.indices);
      const proxy = proxyCut(entry.dag, { fraction, maxTriangles: GI_MAX_TRIANGLES - 84 - sceneExtras(spec).meshes.length * 12 });
      const write = (label: string, p: Float32Array, i: Uint32Array) => {
        const m = placeMesh(p, i, sphere, spec), file = join(dir, `${spec.mesh}-${label}.json`);
        writeFileSync(file, JSON.stringify({ ...m, positions: Array.from(m.positions), indices: Array.from(m.indices) }));
        return file;
      };
      const files = { full: write('full', entry.mesh.positions, entry.mesh.indices), proxy: write('proxy', proxy.positions, proxy.indices) };
      for (const count of rays) {
        // Interleaved: proxy through the solver, proxy through bakeField, full mesh through bakeField, in turn.
        const sets: Record<string, { cold: number[]; warm: number[]; load: string[] }> = {};
        const kinds = [['proxy public', files.proxy, 'public'], ['proxy reference', files.proxy, 'reference'], ['full reference', files.full, 'reference']] as const;
        for (let pair = 0; pair < pairs; pair++) {
          for (const [kind, file, mode] of pair % 2 === 0 ? kinds : [...kinds].reverse()) {
            const before = load();
            const result = JSON.parse(execFileSync(process.execPath, [self, 'child', file, mode, String(count), String(warm), name], { encoding: 'utf8', maxBuffer: 1 << 26 }));
            const set = sets[kind] ??= { cold: [], warm: [], load: [] };
            set.cold.push(result.cold);
            set.warm.push(...result.warm);
            set.load.push(before);
          }
        }
        const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
        const row = { scene: name, rays: count, proxyTriangles: proxy.triangles, fullTriangles: entry.mesh.indices.length / 3, fraction,
          sets: Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, { coldMedian: median(v.cold), warmMedian: median(v.warm), cold: v.cold, warm: v.warm, load: v.load }])) };
        results.push(row);
        console.log(`${name}, ${count} rays, proxy ${proxy.triangles} / full ${row.fullTriangles} triangles:`);
        for (const [k, v] of Object.entries(row.sets)) console.log(`  ${k}: first bake median ${v.coldMedian.toFixed(1)} ms, warm median ${v.warmMedian.toFixed(1)} ms, load ${v.load[0]} .. ${v.load[v.load.length - 1]}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (out) writeFileSync(out, JSON.stringify(results, null, 1));
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'sweep') sweep(rest);
else if (command === 'default') defaults(rest);
else if (command === 'time') time(rest);
else if (command === 'child') child(rest);
else if (command !== undefined) throw new Error(`Unknown command ${command}: expected sweep, default or time`);
