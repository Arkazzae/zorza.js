// Physics suite driver (Node only), called by tools/bench.ts --suite physics|all.
//
//  1. sizes: gzip of what each engine downloads (minified bundle, plus the
//     .wasm file where it is separate);
//  2. tuning: per engine, the cheapest setting (in a fixed, increasing-cost
//     candidate list) at which the stack scenes stand and the disc does not
//     tunnel (with the engine's continuous-collision option where it has one);
//  3. Node runs: every scene × {default, tuned} × engine, one fresh process
//     per run (cold module load and WebAssembly instantiation), engines
//     interleaved with a rotating order, repeated;
//  4. heap: JS heap and ArrayBuffer growth over 2,000 steps of pile1000;
//  5. browser runs: the performance scenes in headless Chrome, default settings;
//  6. profile: where the engine's step time goes (V8 CPU profile, self time per source file);
//  7. report: bench/results/<name>-physics.json and .md.

import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';

export const PHYSICS_ENGINES = ['engine', 'rapier', 'rapier-simd', 'havok', 'jolt', 'cannon'];
export const PHYSICS_SCENE_LIST = ['pile1000', 'rest2000', 'cylinders200', 'cylinderstack20', 'boxstack10', 'disc', 'disc-ccd', 'rays1000', 'chain20'];
const BROWSER_SCENES = ['pile1000', 'rest2000', 'cylinders200', 'rays1000', 'chain20'];
const CORRECTNESS = ['cylinderstack20', 'boxstack10', 'disc', 'disc-ccd'];

/** Increasing cost; {} is the engine's documented default. */
const CANDIDATES: Record<string, Record<string, number>[]> = {
  engine: [{ substeps: 1 }, { substeps: 2 }, { substeps: 3 }, {}, { substeps: 4, iterations: 2 }, { substeps: 8 }],
  rapier: [{ iterations: 1 }, { iterations: 1, lengthUnit: 0.01 }, { iterations: 2 }, { iterations: 2, lengthUnit: 0.01 }, {}, { lengthUnit: 0.01 }, { iterations: 8 }, { iterations: 8, lengthUnit: 0.01 }, { iterations: 16, lengthUnit: 0.01 }],
  'rapier-simd': [{ iterations: 1 }, { iterations: 1, lengthUnit: 0.01 }, { iterations: 2 }, { iterations: 2, lengthUnit: 0.01 }, {}, { lengthUnit: 0.01 }, { iterations: 8 }, { iterations: 8, lengthUnit: 0.01 }, { iterations: 16, lengthUnit: 0.01 }],
  havok: [{}],
  jolt: [{ velocity: 2 }, { velocity: 2, slop: 0.001 }, { velocity: 5 }, { velocity: 5, slop: 0.001 }, {}, { slop: 0.001 }, { collision: 2, slop: 0.001 }, { collision: 4, slop: 0.001 }, { collision: 4, velocity: 20, slop: 0.001 }],
  cannon: [{ iterations: 5 }, {}, { iterations: 20 }, { iterations: 40 }, { iterations: 80 }],
};

export interface SuiteHelpers {
  startServer(): Promise<{ port: number; close(): Promise<void> }>;
  launchChrome(w: number, h: number, uncapped: boolean): Promise<any>;
  closeChrome(b: any): Promise<void>;
  openPage(b: any, url: string, w: number, h: number): Promise<{ evaluate<T = any>(expr: string, timeoutMs?: number): Promise<T>; errors: string[] }>;
  backgroundLoad(): { loadavg: number[]; top: { cpu: number; command: string }[] };
}

export interface SuiteOptions {
  name: string;
  reps: number;
  engines: string[];
  scenes: string[];
  browser: boolean;
  /** Phases to run (default all): tune, node, heap, browser, profile. Without tune, tuning.json of this run name is reused if present. */
  phases?: string[];
  engineRoot: string;
  benchDir: string;
  outDir: string;
  vendorDir: string;
  helpers: SuiteHelpers;
}

type Run = Record<string, any>;

const round = (v: number, d = 3): number => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);
function pct(v: readonly number[], p: number): number {
  if (!v.length) return NaN;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}
const med = (v: readonly number[]): number => pct(v.filter(Number.isFinite), 50);

function nodeRun(o: SuiteOptions, engine: string, scene: string, settings: Record<string, number>, extra: string[] = []): Run {
  const r = spawnSync(process.execPath, ['--expose-gc', ...extra, join(o.benchDir, 'physics', 'node-run.ts'), '--engine', engine, '--scene', scene, '--settings', JSON.stringify(settings)],
    { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 900000 });
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try { return JSON.parse(line); } catch { return { engine, scene, settings, error: `exit ${r.status}: ${(r.stderr ?? '').split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 600)}` }; }
}

function summarize(r: Run): Record<string, unknown> {
  if (r.error || !r.supported) return { error: r.error, supported: r.supported ?? false, note: r.note };
  const s = r.stepMs as number[];
  return {
    median: round(pct(s, 50), 4), p95: round(pct(s, 95), 4), max: round(Math.max(...s), 3), mean: round(s.reduce((a, b) => a + b, 0) / s.length, 4),
    lateMedian: round(pct(s.slice(Math.floor(s.length / 2)), 50), 4),
    rayMedian: r.rayMs ? round(pct(r.rayMs, 50), 4) : null,
  };
}

async function gz(file: string): Promise<number> {
  return gzipSync(await readFile(file), { level: 9 }).length;
}

export async function runPhysicsSuite(o: SuiteOptions): Promise<void> {
  const log = (m: string): void => console.log(`physics: ${m}`);
  log(`engines ${o.engines.join(', ')}; scenes ${o.scenes.join(', ')}; ${o.reps} rep(s); phases ${o.phases?.join(', ') ?? 'all'}${o.browser ? '' : ' (no browser)'}`);
  const runs: Run[] = [];
  const rawDir = join(o.benchDir, 'results', 'raw', `${o.name}-physics`);
  await mkdir(rawDir, { recursive: true });
  const save = (): Promise<void> => writeFile(join(rawDir, 'runs.json'), JSON.stringify(runs, null, 1));

  // 1. sizes
  const bundles = join(o.outDir, 'bench', 'bundles');
  const sizes: Record<string, Record<string, number>> = {};
  const sizeOf = async (id: string, js: string, wasm?: string): Promise<void> => {
    const f = join(bundles, js);
    if (!(await stat(f).catch(() => null))) return;
    const e: Record<string, number> = { jsBytes: (await stat(f)).size, jsGzip: await gz(f) };
    if (wasm) { e.wasmBytes = (await stat(wasm)).size; e.wasmGzip = await gz(wasm); }
    e.totalGzip = e.jsGzip + (e.wasmGzip ?? 0);
    sizes[id] = e;
  };
  await sizeOf('engine', 'physics-engine-size.js');
  await sizeOf('rapier', 'physics-rapier.js');
  await sizeOf('rapier-simd', 'physics-rapier-simd.js');
  await sizeOf('havok', 'physics-havok.js', join(o.vendorDir, '@babylonjs/havok/lib/esm/HavokPhysics.wasm'));
  await sizeOf('jolt', 'physics-jolt.js');
  await sizeOf('cannon', 'physics-cannon.js');
  log(`sizes (gzip): ${Object.entries(sizes).map(([k, v]) => `${k} ${(v.totalGzip / 1024).toFixed(0)} KiB`).join(', ')}`);

  const phase = (p: string): boolean => !o.phases || o.phases.includes(p);
  // 2. tuning
  let tuned: Record<string, { settings: Record<string, number> | null; tried: Run[] }> = {};
  if (!phase('tune')) tuned = JSON.parse(await readFile(join(rawDir, 'tuning.json'), 'utf8').catch(() => '{}'));
  for (const e of phase('tune') ? o.engines : []) {
    const tried: Run[] = [];
    let found: Record<string, number> | null = null;
    for (const cand of CANDIDATES[e] ?? [{}]) {
      const outcome: Record<string, unknown> = {};
      let pass = true;
      for (const sc of CORRECTNESS) {
        const r = nodeRun(o, e, sc, cand);
        if (r.error) { outcome[sc] = { error: r.error }; pass = false; continue; }
        outcome[sc] = r.supported ? r.checks : { unsupported: r.note };
        if (r.supported && (sc === 'cylinderstack20' || sc === 'boxstack10') && !r.checks.pass) pass = false;
      }
      const ccd = outcome['disc-ccd'] as Record<string, unknown>;
      const plain = outcome['disc'] as Record<string, unknown>;
      const discPass = ccd && !('unsupported' in ccd) && !('error' in ccd) ? ccd.pass === true : plain?.pass === true;
      if (!discPass) pass = false;
      tried.push({ settings: cand, pass, outcome });
      log(`tune ${e} ${JSON.stringify(cand)}: ${pass ? 'PASS' : 'fail'}`);
      if (pass) { found = cand; break; }
    }
    tuned[e] = { settings: found, tried };
  }
  if (phase('tune')) await writeFile(join(rawDir, 'tuning.json'), JSON.stringify(tuned, null, 1));

  // 3. Node runs
  const configs = (e: string): { config: string; settings: Record<string, number> }[] => {
    const t = tuned[e]?.settings;
    const list = [{ config: 'default', settings: {} as Record<string, number> }];
    if (t && JSON.stringify(t) !== '{}') list.push({ config: 'tuned', settings: t });
    return list;
  };
  const total = phase('node') ? o.reps * o.scenes.length * o.engines.reduce((a, e) => a + configs(e).length, 0) : 0;
  let done = 0;
  for (let rep = 0; rep < (phase('node') ? o.reps : 0); rep++) {
    for (const scene of o.scenes) {
      const order = o.engines.map((_, i) => o.engines[(i + rep) % o.engines.length]);
      for (const e of order) for (const c of configs(e)) {
        const bg = o.helpers.backgroundLoad();
        const r = nodeRun(o, e, scene, c.settings);
        const s = summarize(r);
        runs.push({ env: 'node', engine: e, scene, config: c.config, settings: c.settings, rep, background: bg, startedAt: new Date().toISOString(),
          ...s, stepMs: undefined, rayMs: undefined, checks: r.checks, hash: r.hash, awakeAtEnd: r.awakeAtEnd, dynamicBodies: r.dynamicBodies,
          ttfsMs: r.timeToFirstStepMs, loadMs: r.loadMs, initMs: r.initMs, buildMs: r.buildMs, firstStepMs: r.firstStepMs, effective: r.effective, version: r.version,
          supported: r.supported, note: r.note, error: r.error });
        done++;
        log(`[${done}/${total}] node ${e} ${scene} ${c.config} rep ${rep}: ${r.error ? `ERROR ${r.error}` : !r.supported ? `unsupported (${r.note})` : `median ${s.median} ms, p95 ${s.p95} ms${s.rayMedian !== null ? `, rays ${s.rayMedian} ms` : ''}`}`);
        await save();
      }
    }
  }

  // 4. heap
  for (let rep = 0; rep < (phase('heap') ? o.reps : 0); rep++) for (const e of o.engines) {
    const r = spawnSync(process.execPath, ['--expose-gc', join(o.benchDir, 'physics', 'node-run.ts'), '--engine', e, '--heap'], { encoding: 'utf8', timeout: 900000 });
    let h: Run;
    try { h = JSON.parse((r.stdout ?? '').trim().split('\n').pop() ?? ''); } catch { h = { engine: e, error: (r.stderr ?? '').slice(-400) }; }
    runs.push({ env: 'node-heap', engine: e, rep, ...h });
    log(`heap ${e} rep ${rep}: ${h.error ?? `${h.heapGrowthBytes} B heap, ${h.arrayBufferGrowthBytes} B array buffers, ${h.rssGrowthBytes} B RSS`}`);
    await save();
  }

  // 5. browser runs (default settings)
  if (o.browser && phase('browser')) {
    const server = await o.helpers.startServer();
    try {
      for (let rep = 0; rep < o.reps; rep++) for (const scene of BROWSER_SCENES.filter(s => o.scenes.includes(s))) {
        const order = o.engines.map((_, i) => o.engines[(i + rep) % o.engines.length]);
        for (const e of order) {
          const bg = o.helpers.backgroundLoad();
          const b = await o.helpers.launchChrome(800, 600, false);
          let rec: Run = { env: 'browser', engine: e, scene, config: 'default', rep, background: bg, startedAt: new Date().toISOString() };
          try {
            const p = await o.helpers.openPage(b, `http://127.0.0.1:${server.port}/bench/pages/physics.html?engine=${e}&scene=${scene}`, 800, 600);
            const t0 = Date.now();
            let st: any = null;
            while (Date.now() - t0 < 900000) {
              st = await p.evaluate('globalThis.__physics ? { done: __physics.done, error: __physics.error } : null', 10000).catch(() => null);
              if (st?.done) break;
              await new Promise(ok => setTimeout(ok, 250));
            }
            if (!st?.done) throw new Error('timed out');
            if (st.error) throw new Error(st.error);
            const r = await p.evaluate('__physics.result');
            rec = { ...rec, ...summarize(r), checks: r.checks, hash: r.hash, awakeAtEnd: r.awakeAtEnd, dynamicBodies: r.dynamicBodies, ttfsMs: r.timeToFirstStepMs, loadMs: r.loadMs, initMs: r.initMs, buildMs: r.buildMs, supported: r.supported, note: r.note, coi: r.crossOriginIsolated, errors: p.errors.slice(0, 5) };
          } catch (err) { rec.error = (err as Error).message.slice(0, 600); }
          finally { await o.helpers.closeChrome(b); }
          runs.push(rec);
          log(`browser ${e} ${scene} rep ${rep}: ${rec.error ? `ERROR ${rec.error.split('\n')[0]}` : !rec.supported ? 'unsupported' : `median ${rec.median} ms, ttfs ${round(rec.ttfsMs, 1)} ms`}`);
          await save();
        }
      }
    } finally { await server.close(); }
  }

  // 6. profile the engine (self time per source file of src/physics)
  const profiles: Record<string, Record<string, number>> = {};
  if (o.engines.includes('engine') && phase('profile')) {
    for (const scene of ['pile1000', 'cylinders200', 'rest2000']) {
      const dir = join(tmpdir(), `zorza-physics-prof-${process.pid}`);
      await rm(dir, { recursive: true, force: true });
      nodeRun(o, 'engine', scene, {}, ['--cpu-prof', `--cpu-prof-dir=${dir}`]);
      const files = (await readdir(dir).catch(() => [] as string[])).filter(f => f.endsWith('.cpuprofile'));
      if (!files.length) continue;
      const prof = JSON.parse(await readFile(join(dir, files[0]), 'utf8'));
      const byId = new Map<number, any>();
      for (const n of prof.nodes) byId.set(n.id, n);
      const self = new Map<number, number>();
      for (let i = 0; i < prof.samples.length; i++) self.set(prof.samples[i], (self.get(prof.samples[i]) ?? 0) + (prof.timeDeltas[i] ?? 0));
      const perFile: Record<string, number> = {};
      let totalUs = 0;
      for (const [id, us] of self) {
        const n = byId.get(id);
        const url: string = n?.callFrame?.url ?? '';
        const key = url.includes('/src/physics/') ? `src/physics/${url.split('/src/physics/')[1]}#${n.callFrame.functionName || '(anon)'}` : url.includes('/bench/') ? 'bench harness' : n?.callFrame?.functionName === '(garbage collector)' ? 'GC' : 'other';
        perFile[key] = (perFile[key] ?? 0) + us;
        totalUs += us;
      }
      const top = Object.entries(perFile).sort((a, b) => b[1] - a[1]).slice(0, 25);
      profiles[scene] = Object.fromEntries(top.map(([k, v]) => [k, round((v / totalUs) * 100, 1)]));
      await rm(dir, { recursive: true, force: true });
    }
  }

  await writeReport(o, runs, tuned, sizes, profiles);
}

async function writeReport(o: SuiteOptions, runs: Run[], tuned: Record<string, { settings: Record<string, number> | null; tried: Run[] }>,
  sizes: Record<string, Record<string, number>>, profiles: Record<string, Record<string, number>>): Promise<void> {
  const agg: Record<string, any> = {};
  const key = (r: Run): string => `${r.env}|${r.scene}|${r.config}|${r.engine}`;
  for (const r of runs.filter(r => r.env === 'node' || r.env === 'browser')) (agg[key(r)] ??= []).push(r);
  const stat = (list: Run[], f: string): { median: number; min: number; max: number; n: number } => {
    const v = list.map(r => r[f]).filter((x: unknown) => typeof x === 'number' && Number.isFinite(x)) as number[];
    return { median: round(med(v), 4), min: round(Math.min(...v), 4), max: round(Math.max(...v), 4), n: v.length };
  };
  const summary: Record<string, any> = {};
  for (const [k, list] of Object.entries(agg)) {
    const ok = (list as Run[]).filter(r => !r.error && r.supported);
    const hashes = [...new Set(ok.map(r => r.hash))];
    summary[k] = {
      runs: list.length, failed: (list as Run[]).filter(r => r.error).length, supported: ok.length > 0, note: (list as Run[])[0].note, error: (list as Run[]).find(r => r.error)?.error,
      median: stat(ok, 'median'), mean: stat(ok, 'mean'), p95: stat(ok, 'p95'), max: stat(ok, 'max'), lateMedian: stat(ok, 'lateMedian'), rays: stat(ok, 'rayMedian'), ttfs: stat(ok, 'ttfsMs'),
      checks: ok[0]?.checks ?? null, awakeAtEnd: ok[0]?.awakeAtEnd, dynamicBodies: ok[0]?.dynamicBodies,
      deterministic: ok.length > 1 ? hashes.length === 1 : null, hashes,
    };
  }
  const heap: Record<string, any> = {};
  for (const e of o.engines) {
    const list = runs.filter(r => r.env === 'node-heap' && r.engine === e && !r.error);
    heap[e] = { heapGrowth: stat(list, 'heapGrowthBytes'), arrayBufferGrowth: stat(list, 'arrayBufferGrowthBytes'), heapPeakDelta: stat(list, 'heapPeakDeltaBytes'), rssGrowth: stat(list, 'rssGrowthBytes') };
  }
  const versions: Record<string, string> = {};
  for (const p of ['@dimforge/rapier3d-compat', '@dimforge/rapier3d-simd-compat', '@babylonjs/havok', 'jolt-physics', 'cannon-es']) {
    versions[p] = JSON.parse(await readFile(join(o.vendorDir, p, 'package.json'), 'utf8')).version;
  }
  const bgs = runs.map(r => r.background?.loadavg?.[0]).filter(Number.isFinite) as number[];
  const meta = { name: o.name, date: new Date().toISOString(), reps: o.reps, engines: o.engines, scenes: o.scenes, versions, sizes, background: { min: Math.min(...bgs), median: med(bgs), max: Math.max(...bgs) } };
  const resultsDir = join(o.benchDir, 'results');
  await writeFile(join(resultsDir, `${o.name}-physics.json`), JSON.stringify({ meta, tuned, summary, heap, profiles, runs }, null, 1));
  await writeFile(join(resultsDir, `${o.name}-physics.md`), markdown(o, meta, tuned, summary, heap, profiles));
  console.log(`physics: wrote ${relative(process.cwd(), join(resultsDir, `${o.name}-physics.json`))} and .md`);
}

const ms = (a: { median: number; min: number; max: number; n: number } | undefined, d = 3): string =>
  !a || !Number.isFinite(a.median) ? 'n/a' : `${a.median.toFixed(d)}${a.n > 1 ? ` (${a.min.toFixed(d)}–${a.max.toFixed(d)})` : ''}`;
const ratio = (v: number, ref: number): string => (Number.isFinite(v) && Number.isFinite(ref) && ref > 0 && v > 0 ? `${(v / ref).toFixed(2)}×` : '–');

function markdown(o: SuiteOptions, meta: Record<string, any>, tuned: Record<string, { settings: Record<string, number> | null; tried: Run[] }>,
  summary: Record<string, any>, heap: Record<string, any>, profiles: Record<string, Record<string, number>>): string {
  const L: string[] = [];
  L.push(`# Physics benchmark ${meta.date.slice(0, 16)}`, '');
  L.push(`Versions: ${Object.entries(meta.versions).map(([k, v]) => `${k} ${v}`).join(', ')}; ${o.engines.includes('engine') ? "the engine's src/physics from the working tree" : "the engine's own physics module was not measured (not present)"}. ${o.reps} repetition(s), engines interleaved, one fresh Node process per run. Background load (1-min average) ${round(meta.background.min, 1)} / ${round(meta.background.median, 1)} / ${round(meta.background.max, 1)} (min / median / max).`, '');
  L.push('Times are milliseconds per 1/60 s step, scene construction excluded: median over repetitions of each run\'s median and mean step time (min–max over repetitions). The mean is total time ÷ steps (it includes the expensive settling steps a median hides once bodies sleep). **× (mean)** = competitor mean ÷ engine mean (same configuration), so **> 1× means the engine is faster**. Time to first step: Node = module load + WebAssembly instantiation + scene build + first step (process start excluded); browser = from navigation start, download included.', '');
  L.push('## Download size (gzip -9)', '', '| engine | JS | JS gzip | wasm | wasm gzip | total gzip |', '|---|---|---|---|---|---|');
  for (const [e, s] of Object.entries(meta.sizes as Record<string, Record<string, number>>)) {
    L.push(`| ${e} | ${(s.jsBytes / 1024).toFixed(0)} KiB | ${(s.jsGzip / 1024).toFixed(0)} KiB | ${s.wasmBytes ? `${(s.wasmBytes / 1024).toFixed(0)} KiB` : 'embedded in JS'} | ${s.wasmGzip ? `${(s.wasmGzip / 1024).toFixed(0)} KiB` : '–'} | **${(s.totalGzip / 1024).toFixed(0)} KiB** |`);
  }
  L.push('');
  L.push('## Tuned settings (cheapest candidate at which both stacks stand and the disc does not tunnel)', '');
  L.push('| engine | tuned setting | candidates tried (pass/fail) |', '|---|---|---|');
  for (const [e, t] of Object.entries(tuned)) {
    L.push(`| ${e} | ${t.settings ? (JSON.stringify(t.settings) === '{}' ? 'defaults' : `\`${JSON.stringify(t.settings)}\``) : '**none passes**'} | ${t.tried.map(x => `\`${JSON.stringify(x.settings)}\` ${x.pass ? '✓' : '✗'}`).join(', ')} |`);
  }
  L.push('');
  for (const env of ['node', 'browser']) {
    const scenes = [...new Set(Object.keys(summary).filter(k => k.startsWith(env + '|')).map(k => k.split('|')[1]))];
    if (!scenes.length) continue;
    L.push(`## ${env === 'node' ? 'Node' : 'Browser (headless Chrome, default settings)'}`, '');
    for (const scene of scenes) {
      L.push(`### ${scene}`, '', '| engine | config | median ms | mean ms | × (mean) | p95 ms | max ms | 2nd-half median ms | rays ms | time to first step ms | awake at end | fell through | deterministic |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
      const rows = Object.keys(summary).filter(k => k.startsWith(`${env}|${scene}|`));
      for (const k of rows) {
        const [, , config, e] = k.split('|');
        const a = summary[k];
        const ref = summary[`${env}|${scene}|${config}|engine`] ?? summary[`${env}|${scene}|default|engine`];
        if (!a.supported) { L.push(`| ${e} | ${config} | ${a.error ? `error: ${String(a.error).split('\n')[0].slice(0, 80)}` : `not supported (${a.note})`} | | | | | | | | | | |`); continue; }
        L.push(`| ${e} | ${config} | ${ms(a.median)} | ${ms(a.mean)} | ${e === 'engine' ? '1×' : ratio(a.mean.median, ref?.mean?.median)} | ${ms(a.p95)} | ${ms(a.max, 2)} | ${ms(a.lateMedian)} | ${Number.isFinite(a.rays.median) ? ms(a.rays) : '–'} | ${ms(a.ttfs, 1)} | ${a.awakeAtEnd}/${a.dynamicBodies} | ${a.checks?.lostThroughFloor ?? '–'} | ${a.deterministic === null ? '–' : a.deterministic ? 'yes' : `no (${a.hashes.length} results)`} |`);
      }
      L.push('');
    }
  }
  L.push('## Correctness (Node, first repetition)', '', '| engine | config | cylinder stack (20) | box stack (10) | disc, CCD off | disc, CCD on | chain: max joint gap |', '|---|---|---|---|---|---|---|');
  const cell = (c: any): string => !c ? 'n/a' : c.stands !== undefined ? `${c.stands ? 'stands' : '**falls**'}: top ${c.topDriftMm} mm sideways, sag ${c.maxSagMm} mm, tilt ${c.maxTiltDeg}°, ${c.asleep ? 'asleep' : 'awake'}` : c.tunnelled !== undefined ? (c.tunnelled ? '**tunnels**' : `stops (x = ${c.discX} m)`) : c.maxJointGapMm !== undefined ? `${c.maxJointGapMm} mm` : '–';
  for (const e of o.engines) for (const config of ['default', 'tuned']) {
    const g = (s: string): any => summary[`node|${s}|${config}|${e}`];
    if (!g('cylinderstack20')) continue;
    const un = (s: string): string => (g(s) && !g(s).supported ? `not supported` : cell(g(s)?.checks));
    L.push(`| ${e} | ${config} | ${un('cylinderstack20')} | ${un('boxstack10')} | ${un('disc')} | ${un('disc-ccd')} | ${un('chain20')} |`);
  }
  L.push('');
  L.push('## JS heap over 2,000 steps of pile1000 (Node, after 300 warm-up steps, forced GC before and after)', '', 'WebAssembly memory is not part of the JS heap; process RSS growth is shown for it (noisier: it includes everything the process maps).', '', '| engine | JS heap growth | heap allocated in the window (no GC) | RSS growth |', '|---|---|---|---|');
  for (const [e, h] of Object.entries(heap)) L.push(`| ${e} | ${ms(h.heapGrowth, 0)} B | ${ms(h.heapPeakDelta, 0)} B | ${ms(h.rssGrowth, 0)} B |`);
  L.push('');
  if (Object.keys(profiles).length) {
    L.push('## Where the engine spends its step (V8 CPU profile, % of self time in the run, default settings)', '');
    for (const [scene, p] of Object.entries(profiles)) L.push(`- **${scene}**: ${Object.entries(p).slice(0, 12).map(([k, v]) => `${k} ${v} %`).join('; ')}`);
    L.push('');
  }
  return L.join('\n');
}
