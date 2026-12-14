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
//  7. settle: the settling piles (pour, bin, pile1000, cylinders200, rest2000) per engine in
//     its default and its tuned configuration (or, where no candidate passes the tuning, the
//     strongest one tried): one analysis run (runner.ts analyzeScene: sleep, rest, impacts,
//     lost bodies, residual overlap) and timing runs split into the active and the settled
//     phase; plus a probe of how each engine's collision shapes differ from the nominal ones;
//  8. report: bench/.runs/<name>/physics/report.json and report.md.

import { COVERAGE_SCENES, PHYSICS_SCENES } from './scenes.ts';
import { readRunInput, runDirectory } from '../../tools/bench/paths.ts';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { IMPACT_DV, REST_ANGULAR, REST_LINEAR } from './runner.ts';
import { qualifyConfiguration, qualificationSettings } from './qualification.ts';
import { lateralLoss } from './retention.ts';
import { MATCH_SCENES, MATCH_SCAN_VERSION, scanMatch, timeMatch, type MatchScan, type MatchRunResult } from './matched.ts';

export const PHYSICS_ENGINES = ['engine', 'rapier', 'rapier-simd', 'havok', 'jolt', 'cannon'];
export const PHYSICS_SCENE_LIST: string[] = [...PHYSICS_SCENES];
/** Measured by the settle phase only (their own phase-split timing runs). */
const SETTLE_ONLY = ['pour', 'bin'];
const SETTLE = ['pour', 'bin', 'pile1000', 'cylinders200', 'rest2000'];
const BROWSER_SCENES = ['pile1000', 'rest2000', 'cylinders200', 'rays1000', 'chain20', ...COVERAGE_SCENES];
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
  openPage(b: any, url: string, w: number, h: number): Promise<{ evaluate<T = any>(expr: string, timeoutMs?: number): Promise<T>; errors: string[]; close(): Promise<void> }>;
  backgroundLoad(): { loadavg: number[]; top: { cpu: number; command: string }[] };
}

export interface SuiteOptions {
  name: string;
  reps: number;
  engines: string[];
  scenes: string[];
  browser: boolean;
  /** Phases to run. Qualify and seeds are opt-in. Without tune, tuning.json of this run name is reused if present. */
  phases?: string[];
  /** Seeds phase: seeds per engine × configuration × scene (default 12), how many of them also get a timing run (default 3), analysis runs in parallel (default 1). */
  seeds?: number;
  seedTiming?: number;
  jobs?: number;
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

function nodeRun(o: SuiteOptions, engine: string, scene: string, settings: Record<string, number>, extra: string[] = [], mode: string[] = []): Run {
  const r = spawnSync(process.execPath, ['--expose-gc', ...extra, join(o.benchDir, 'physics', 'node-run.ts'), '--engine', engine, '--scene', scene, '--settings', JSON.stringify(settings), ...mode],
    { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 900000 });
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try { return JSON.parse(line); } catch { return { engine, scene, settings, error: `exit ${r.status}: ${(r.stderr ?? '').split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 600)}` }; }
}

/** nodeRun without blocking, for analysis runs that may run side by side (they measure no time). */
function nodeRunAsync(o: SuiteOptions, engine: string, scene: string, settings: Record<string, number>, mode: string[]): Promise<Run> {
  return new Promise(ok => {
    const child = spawn(process.execPath, ['--expose-gc', join(o.benchDir, 'physics', 'node-run.ts'), '--engine', engine, '--scene', scene, '--settings', JSON.stringify(settings), ...mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    // setEncoding decodes across reads, so a character split between two reads survives.
    child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { err = (err + d).slice(-2000); });
    child.on('close', status => {
      const line = out.trim().split('\n').pop() ?? '';
      try { ok(JSON.parse(line)); } catch { ok({ engine, scene, settings, error: `exit ${status}: ${err.split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 600)}` }); }
    });
  });
}

async function pool<T>(tasks: (() => Promise<T>)[], jobs: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, async () => { while (next < tasks.length) { const i = next++; out[i] = await tasks[i](); } }));
  return out;
}

export function summarizeTiming(r: Run): Record<string, unknown> {
  if (r.error || !r.supported) return { error: r.error, supported: r.supported ?? false, note: r.note };
  const s = r.stepMs as number[];
  const valid = (samples: number[]) => Array.isArray(samples) && samples.length === r.steps && samples.every(t => Number.isFinite(t) && t >= 0);
  if (!r.complete || !r.hash || !Number.isSafeInteger(r.steps) || r.steps < 1 || !valid(s) || (r.scene === 'rays1000' && !valid(r.rayMs))) {
    throw new Error(`Incomplete physics timing: ${r.engine} ${r.scene}`);
  }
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
  for (const scene of o.scenes) if (!PHYSICS_SCENE_LIST.includes(scene)) throw new Error(`Unknown physics scene: ${scene}`);
  for (const engine of o.engines) if (!PHYSICS_ENGINES.includes(engine)) throw new Error(`Unknown physics engine: ${engine}`);
  const log = (m: string): void => console.log(`physics: ${m}`);
  const qualificationOnly = o.phases?.length === 1 && o.phases[0] === 'qualify';
  if (!qualificationOnly) log(`engines ${o.engines.join(', ')}; scenes ${o.scenes.join(', ')}; ${o.reps} rep(s); phases ${o.phases?.join(', ') ?? 'all'}${o.browser ? '' : ' (no browser)'}`);
  const runs: Run[] = [];
  const resultsDir = runDirectory(o.benchDir, o.name, 'physics');
  const rawDir = join(resultsDir, 'raw');
  await mkdir(rawDir, { recursive: true });
  const save = (): Promise<void> => writeFile(join(rawDir, 'runs.json'), JSON.stringify(runs, null, 1));

  if (o.phases?.includes('match-scan')) {
    const scenes = MATCH_SCENES.filter(s => o.scenes.includes(s));
    if (!scenes.length) throw new Error('Physics match scan needs at least one O9.2 scene');
    await scanMatch(rawDir, scenes, Math.max(1, Math.floor(o.jobs || 1)),
      (e, s, config, args) => nodeRunAsync(o, e, s, config, args) as Promise<MatchRunResult>, log);
    if (o.phases.length === 1) return;
  }

  if (o.phases?.includes('match-time')) {
    if (!Number.isInteger(o.reps) || o.reps < 1) throw new Error('Physics match timing requires at least one repetition');
    const scan = JSON.parse(await readRunInput(o.benchDir, o.name, 'physics', 'raw/match-scan.json')) as MatchScan;
    if (scan.version !== MATCH_SCAN_VERSION) throw new Error('Physics accuracy scan predates the current benchmark method. Run --physics-phases match-scan again.');
    const scenes = MATCH_SCENES.filter(s => o.scenes.includes(s));
    const missing = scenes.filter(scene => !scan.cases.some(c => c.scene === scene));
    if (!scenes.length || missing.length) throw new Error(`Physics match timing needs a completed scan for every requested O9.2 scene${missing.length ? `: ${missing.join(', ')}` : ''}`);
    scan.cases = scan.cases.filter(c => scenes.includes(c.scene));
    await timeMatch(rawDir, scan, `node/${process.version}`, o.reps,
      async (e, s, config, args) => nodeRun(o, e, s, config, [], args) as MatchRunResult, o.helpers.backgroundLoad, log);
    if (o.browser) {
      const server = await o.helpers.startServer();
      try {
        const browser = await o.helpers.launchChrome(800, 600, false);
        try {
          await timeMatch(rawDir, scan, browser.version as string, o.reps, async (engine, scene, settings, args) => {
            const query = new URLSearchParams({ engine, scene, settings: JSON.stringify(settings) });
            if (args.includes('--analyze')) query.set('analyze', '1');
            const p = await o.helpers.openPage(browser, `http://127.0.0.1:${server.port}/bench/pages/physics.html?${query}`, 800, 600);
            try {
              const timeout = Date.now() + 120000;
              while (Date.now() < timeout) {
                const state = await p.evaluate<{ done: boolean; error: string | null } | null>('globalThis.__physics ? { done: __physics.done, error: __physics.error } : null', 5000).catch(() => null);
                if (state?.error) return { error: state.error };
                if (state?.done) {
                  if (p.errors.length) return { error: p.errors.join(' | ') };
                  return await p.evaluate<MatchRunResult>('__physics.result');
                }
                await new Promise(ok => setTimeout(ok, 100));
              }
              return { error: 'timed out waiting for the physics page' };
            } finally { await p.close(); }
          }, o.helpers.backgroundLoad, log);
        } finally { await o.helpers.closeChrome(browser); }
      } finally { await server.close(); }
    }
    if (o.phases.every(p => p === 'match-scan' || p === 'match-time')) return;
  }

  if (o.phases?.includes('qualify')) {
    log(`qualify on Node: ${o.engines.join(', ')}`);
    const engines = o.engines.map(engine => {
      const settings = qualificationSettings(engine, CANDIDATES[engine] ?? []);
      const trials = settings.map(setting => qualifyConfiguration(setting, scene => {
        const result = nodeRun(o, engine, scene, setting);
        if (result.error) return { error: result.error };
        return { version: result.version, supported: result.supported, note: result.note, checks: result.checks, effective: result.effective, hash: result.hash };
      }));
      log(`qualify ${engine}: ${trials.filter(t => t.eligible).length}/${trials.length} trials eligible`);
      return { engine, trials };
    });
    const output = join(rawDir, 'qualification.json');
    await writeFile(output, JSON.stringify({ node: process.version, engines }, null, 2) + '\n');
    log(`wrote ${relative(process.cwd(), output)}`);
    if (engines.some(e => e.trials.some(t => t.trials.some(s => s.outcome.status === 'error')))) {
      throw new Error('Physics qualification could not run some scenes. See qualification.json for details.');
    }
    if (qualificationOnly) return;
  }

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

  // Seeds and qualification are opt-in.
  const phase = (p: string): boolean => (o.phases ? o.phases.includes(p) : p !== 'seeds');
  // 2. tuning
  let tuned: Record<string, { settings: Record<string, number> | null; tried: Run[] }> = {};
  if (!phase('tune')) tuned = JSON.parse(await readRunInput(o.benchDir, o.name, 'physics', 'raw/tuning.json').catch(() => '{}'));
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
  const nodeScenes = o.scenes.filter(sc => !SETTLE_ONLY.includes(sc));
  const total = phase('node') ? o.reps * nodeScenes.length * o.engines.reduce((a, e) => a + configs(e).length, 0) : 0;
  let done = 0;
  for (let rep = 0; rep < (phase('node') ? o.reps : 0); rep++) {
    for (const scene of nodeScenes) {
      const order = o.engines.map((_, i) => o.engines[(i + rep) % o.engines.length]);
      for (const e of order) for (const c of configs(e)) {
        const bg = o.helpers.backgroundLoad();
        const r = nodeRun(o, e, scene, c.settings);
        const s = summarizeTiming(r);
        runs.push({ env: 'node', engine: e, scene, config: c.config, settings: c.settings, rep, background: bg, startedAt: new Date().toISOString(),
          ...s, stepMs: undefined, rayMs: undefined, checks: r.checks, hash: r.hash, awakeAtEnd: r.awakeAtEnd, dynamicBodies: r.dynamicBodies,
          ttfsMs: r.timeToFirstStepMs, loadMs: r.loadMs, initMs: r.initMs, buildMs: r.buildMs, firstStepMs: r.firstStepMs, effective: r.effective, version: r.version,
          supported: r.supported, complete: r.complete, steps: r.steps, note: r.note, error: r.error });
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
            if (p.errors.length) throw new Error(p.errors.join(' | '));
            rec = { ...rec, ...summarizeTiming(r), checks: r.checks, hash: r.hash, awakeAtEnd: r.awakeAtEnd, dynamicBodies: r.dynamicBodies, ttfsMs: r.timeToFirstStepMs, loadMs: r.loadMs, initMs: r.initMs, buildMs: r.buildMs, supported: r.supported, complete: r.complete, steps: r.steps, note: r.note, coi: r.crossOriginIsolated, errors: p.errors.slice(0, 5) };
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

  // 7. settle
  const settle: Record<string, any> = {};
  const geometry: Record<string, any> = {};
  if (phase('settle')) {
    // Settings that rescale an engine's tolerances (and, for Rapier, its sleep threshold) for
    // millimetre-sized bodies: on the 0.5 m box scenes the stronger configuration also runs without them.
    const SCALE_KEYS = ['lengthUnit', 'slop'];
    const BOX_SCENES = ['pile1000', 'bin', 'rest2000'];
    const settleConfigs = (e: string, scene: string): { config: string; settings: Record<string, number> }[] => {
      const list = [{ config: 'default', settings: {} as Record<string, number> }];
      const t = tuned[e]?.settings, cands = CANDIDATES[e] ?? [{}], strongest = cands[cands.length - 1];
      if (t && JSON.stringify(t) !== '{}') list.push({ config: 'tuned', settings: t });
      else if (!t && JSON.stringify(strongest) !== '{}') list.push({ config: 'strongest', settings: strongest });
      const last = list[list.length - 1];
      if (BOX_SCENES.includes(scene) && last.config !== 'default' && SCALE_KEYS.some(k => k in last.settings)) {
        const unscaled = Object.fromEntries(Object.entries(last.settings).filter(([k]) => !SCALE_KEYS.includes(k)));
        if (Object.keys(unscaled).length) list.push({ config: `${last.config}-unscaled`, settings: unscaled });
      }
      return list;
    };
    for (const e of o.engines) {
      const seen = new Set<string>();
      for (const sc of ['pour', 'bin']) for (const c of settleConfigs(e, sc)) {
        if (seen.has(c.config)) continue;
        seen.add(c.config);
        const g = spawnSync(process.execPath, [join(o.benchDir, 'physics', 'node-run.ts'), '--engine', e, '--probe-geometry', '--settings', JSON.stringify(c.settings)], { encoding: 'utf8', timeout: 300000 });
        let res: Record<string, unknown>;
        try { res = JSON.parse((g.stdout ?? '').trim().split('\n').pop() ?? ''); } catch { res = { error: (g.stderr ?? '').slice(-300) }; }
        geometry[`${e}|${c.config}`] = { ...res, settings: c.settings };
        log(`geometry ${e} ${c.config}: ${JSON.stringify(res)}`);
      }
    }
    const scenes = SETTLE.filter(sc => o.scenes.includes(sc));
    for (const scene of scenes) for (let k = 0; k < o.engines.length; k++) {
      const e = o.engines[k];
      let defaultSeconds = 0;
      for (const c of settleConfigs(e, scene)) {
        const key = `${scene}|${c.config}|${e}`;
        // A configuration stronger than the default costs more per step; when the default run alone took
        // over 30 s, the stronger one is skipped rather than left to run for many minutes.
        if (c.config !== 'default' && defaultSeconds > 30) {
          settle[key] = { engine: e, scene, config: c.config, settings: c.settings, supported: false, note: `skipped: the default configuration already took ${Math.round(defaultSeconds)} s per run` };
          log(`settle ${scene} ${e} ${c.config}: skipped (default took ${Math.round(defaultSeconds)} s)`);
          continue;
        }
        const t0 = Date.now();
        const a = nodeRun(o, e, scene, c.settings, [], ['--analyze']);
        if (c.config === 'default') defaultSeconds = (Date.now() - t0) / 1000;
        const timing: Run[] = [];
        for (let rep = 0; rep < o.reps; rep++) {
          const bg = o.helpers.backgroundLoad();
          const r = nodeRun(o, e, scene, c.settings);
          timing.push({ rep, background: bg, startedAt: new Date().toISOString(), stepMs: r.stepMs, hash: r.hash, error: r.error, supported: r.supported, note: r.note });
        }
        settle[key] = summarizeSettle(e, scene, c, a, timing);
        const sm = settle[key];
        log(`settle ${scene} ${e} ${c.config}: ${sm.error ? `ERROR ${sm.error}` : !sm.supported ? `unsupported (${sm.note})` : `active ${sm.active.median} / ${sm.active.p95} ms, settled ${sm.settled.median ?? '–'} ms, asleep ${sm.asleepAfterImpactS === null ? 'never' : sm.asleepAfterImpactS + ' s after the last impact'}, overlap max ${sm.overlap.maxMm} mm (${sm.overlap.over['0.1mm']} pairs > 0.1 mm)`}`);
        runs.push({ env: 'settle', engine: e, scene, config: c.config, settings: c.settings, analysis: { ...a, allAsleep: undefined, awake: undefined, maxLinear: undefined, maxAngular: undefined, maxDv: undefined }, timing: timing.map(t => ({ ...t, stepMs: undefined })) });
        await save();
      }
    }
  }

  // 8. seeds: the settling piles over many seeds (a settled pile is chaotic at the 0.1 mm level, so
  // one draw cannot say whether an engine reaches a threshold), default and tuned configurations.
  const seeded: Record<string, any> = {};
  if (phase('seeds')) {
    const N = o.seeds ?? 12, K = Math.min(N, o.seedTiming ?? 3);
    const scenes = ['pour', 'bin', 'pile1000', 'cylinders200'].filter(sc => o.scenes.includes(sc));
    const cfgs = (e: string): { config: string; settings: Record<string, number> }[] => {
      const t = tuned[e]?.settings;
      return [{ config: 'default', settings: {} }, ...(t && JSON.stringify(t) !== '{}' ? [{ config: 'tuned', settings: t }] : [])];
    };
    const tasks: { key: string; e: string; scene: string; c: { config: string; settings: Record<string, number> }; seed: number }[] = [];
    for (const scene of scenes) for (const e of o.engines) for (const c of cfgs(e)) for (let seed = 1; seed <= N; seed++) tasks.push({ key: `${scene}|${c.config}|${e}`, e, scene, c, seed });
    log(`seeds: ${tasks.length} analysis runs (${N} seeds), ${o.jobs ?? 1} at a time`);
    let done = 0;
    const results = await pool(tasks.map(t => async () => {
      const r = await nodeRunAsync(o, t.e, t.scene, t.c.settings, ['--analyze', '--seed', String(t.seed)]);
      done++;
      if (done % 20 === 0 || done === tasks.length) log(`seeds: ${done}/${tasks.length} analysis runs done`);
      return r;
    }), o.jobs ?? 1);
    // Timing (one process at a time, nothing else of ours running) for the first K seeds.
    const timing = new Map<string, Run[]>();
    for (const scene of scenes) for (const e of o.engines) for (const c of cfgs(e)) for (let seed = 1; seed <= K; seed++) {
      const r = nodeRun(o, e, scene, c.settings, [], ['--seed', String(seed)]);
      const list = timing.get(`${scene}|${c.config}|${e}`) ?? [];
      list.push({ seed, stepMs: r.stepMs, hash: r.hash, error: r.error });
      timing.set(`${scene}|${c.config}|${e}`, list);
    }
    for (const key of new Set(tasks.map(t => t.key))) {
      const idx = tasks.map((t, i) => (t.key === key ? i : -1)).filter(i => i >= 0);
      const t0 = tasks[idx[0]];
      seeded[key] = summarizeSeeds(t0.e, t0.scene, t0.c, idx.map(i => results[i]), timing.get(key) ?? [], tuned[t0.e]);
      const sm = seeded[key];
      log(`seeds ${key}: deepest overlap median ${sm.deepestMm?.median} mm (worst ${sm.deepestMm?.worst}), ≤0.1 mm in ${sm.fractions?.['overlap≤0.1mm']}, asleep ≤3 s in ${sm.fractions?.['asleep≤3s']}, nothing lost in ${sm.fractions?.nothingLost}`);
      runs.push({ env: 'seeds', key, summary: sm });
    }
    await save();
  }

  await writeReport(resultsDir, o, runs, tuned, sizes, profiles, settle, geometry, seeded);
}

const q = (v: number[], p: number): number => round(pct(v, p), 3);
/** Median, 10th and 90th percentile and worst (largest) over seeds; `null` entries (never) count as worst. */
function spread(v: (number | null)[], worstIsHigh = true): Record<string, number | string> | null {
  const finite = v.filter((x): x is number => x !== null && Number.isFinite(x));
  const never = v.length - finite.length;
  if (!finite.length) return { median: 'never', p10: 'never', p90: 'never', worst: 'never', never };
  const filled = [...finite, ...Array(never).fill(Infinity)];
  return { median: q(filled, 50) === Infinity ? 'never' : q(filled, 50), p10: q(filled, 10) === Infinity ? 'never' : q(filled, 10), p90: q(filled, 90) === Infinity ? 'never' : q(filled, 90), worst: never ? 'never' : worstIsHigh ? round(Math.max(...finite), 3) : round(Math.min(...finite), 3), never };
}

/** One engine × scene × configuration over its seeds. */
function summarizeSeeds(engine: string, scene: string, c: { config: string; settings: Record<string, number> }, list: Run[], timing: Run[], tune: { settings: Record<string, number> | null; tried: Run[] } | undefined): Record<string, any> {
  const ok = list.filter(r => !r.error && r.supported);
  const base = { engine, scene, config: c.config, settings: c.settings, seeds: list.length, ran: ok.length, errors: list.filter(r => r.error).map(r => String(r.error).slice(0, 200)) };
  if (!ok.length) return { ...base, supported: false, note: list[0]?.note ?? list[0]?.error };
  // Does this configuration keep both stacks standing (from the tuning phase's runs of the same settings)?
  const tried = tune?.tried.find(t => JSON.stringify(t.settings) === JSON.stringify(c.settings));
  const stacks = tried ? { cylinderstack20: (tried.outcome as any).cylinderstack20?.pass ?? null, boxstack10: (tried.outcome as any).boxstack10?.pass ?? null } : null;
  const mm = (r: Run, f: string): number => r.overlapsAtEnd[f] * 1000;
  const sleepAfter = (r: Run, from: number): number | null => (from < 0 ? null : (from - Math.max(0, r.lastImpact)) / 60);
  const lostOf = (r: Run): number => r.lost.throughFloor + r.lost.sunkIntoFloor + lateralLoss(r.lost);
  const frac = (f: (r: Run) => boolean): string => `${ok.filter(f).length}/${ok.length}`;
  const active: number[] = [], settled: number[] = [];
  for (const t of timing) {
    const a = ok.find(r => r.seed === t.seed);
    if (!a || t.error || !t.stepMs) continue;
    for (let s = 0; s < t.stepMs.length; s++) { if (a.allAsleep[s]) settled.push(t.stepMs[s]); else if (s >= Math.max(0, a.firstImpact)) active.push(t.stepMs[s]); }
  }
  return {
    ...base, supported: true, stacks,
    deepestMm: spread(ok.map(r => mm(r, 'maxDepth'))),
    flatDeepestMm: spread(ok.map(r => mm(r, 'flatMaxDepth'))),
    pairsOver01: spread(ok.map(r => r.overlapsAtEnd.over['0.1mm'])),
    pairsOver1: spread(ok.map(r => r.overlapsAtEnd.over['1mm'])),
    asleepAfterImpactS: spread(ok.map(r => sleepAfter(r, r.asleepFrom))),
    restAfterImpactS: spread(ok.map(r => sleepAfter(r, r.restFrom))),
    awakeAtEnd: spread(ok.map(r => r.awakeAtEnd)),
    lost: spread(ok.map(lostOf)),
    overWall: spread(ok.map(r => r.lost.overWall)),
    fractions: {
      'overlap≤0.1mm': frac(r => mm(r, 'maxDepth') <= 0.1), 'overlap≤0.5mm': frac(r => mm(r, 'maxDepth') <= 0.5), 'overlap≤1mm': frac(r => mm(r, 'maxDepth') <= 1),
      'asleep≤3s': frac(r => r.asleepFrom >= 0 && sleepAfter(r, r.asleepFrom)! <= 3), nothingLost: frac(r => lostOf(r) === 0),
    },
    timing: { seeds: timing.filter(t => !t.error).length, activeMedian: active.length ? round(med(active), 4) : null, activeP95: active.length ? round(pct(active, 95), 4) : null, settledMedian: settled.length ? round(med(settled), 4) : null },
    effective: ok[0].effective,
  };
}

/** One engine × scene × configuration of the settle phase: analysis outcome plus phase-split step times. */
function summarizeSettle(engine: string, scene: string, c: { config: string; settings: Record<string, number> }, a: Run, timing: Run[]): Record<string, any> {
  const base = { engine, scene, config: c.config, settings: c.settings };
  if (a.error) return { ...base, error: a.error, supported: false };
  if (!a.supported) return { ...base, supported: false, note: a.note };
  // Phases from the analysis run (same engine, settings and initial state: the same trajectory when the engine is deterministic).
  const active: number[] = [], settled: number[] = [];
  const hashes = new Set<string>([a.hash]);
  for (const t of timing) {
    if (t.error || !t.stepMs) continue;
    hashes.add(t.hash);
    for (let s = 0; s < t.stepMs.length; s++) {
      if (a.allAsleep[s]) settled.push(t.stepMs[s]);
      else if (s >= Math.max(0, a.firstImpact)) active.push(t.stepMs[s]);
    }
  }
  const sec = (s: number): number | null => (s < 0 ? null : round(s / 60, 3));
  // Without any impact (bodies placed at rest) the times count from the start.
  const after = (from: number): number | null => (from < 0 ? null : round(Math.max(0, from - Math.max(0, a.lastImpact)) / 60, 3));
  const o = a.overlapsAtEnd, o0 = a.overlapsAtStart;
  return {
    ...base, supported: true, steps: a.steps, dynamicBodies: a.dynamicBodies, effective: a.effective,
    active: { steps: active.length / Math.max(1, timing.length), median: round(med(active), 4), p95: round(pct(active, 95), 4) },
    settled: { steps: settled.length / Math.max(1, timing.length), median: settled.length ? round(med(settled), 4) : null, p95: settled.length ? round(pct(settled, 95), 4) : null },
    firstImpactS: sec(a.firstImpact), lastImpactS: sec(a.lastImpact),
    asleepAtS: sec(a.asleepFrom), asleepAfterImpactS: after(a.asleepFrom),
    restAtS: sec(a.restFrom), restAfterImpactS: after(a.restFrom),
    awakeAtEnd: a.awakeAtEnd, finalMaxLinear: a.finalMaxLinear, finalMaxAngular: a.finalMaxAngular, lost: a.lost,
    overlap: { maxMm: round(o.maxDepth * 1000, 3), over: o.over, flatMaxMm: round(o.flatMaxDepth * 1000, 3), flatOver: o.flatOver, deepest: o.deepest, pairs: o.pairsExamined },
    overlapAtStart: { maxMm: round(o0.maxDepth * 1000, 3), over: o0.over },
    deterministic: hashes.size === 1, hashes: [...hashes],
    timingRuns: timing.filter(t => !t.error).length,
  };
}

async function writeReport(resultsDir: string, o: SuiteOptions, runs: Run[], tuned: Record<string, { settings: Record<string, number> | null; tried: Run[] }>,
  sizes: Record<string, Record<string, number>>, profiles: Record<string, Record<string, number>>, settle: Record<string, any> = {}, geometry: Record<string, any> = {}, seeded: Record<string, any> = {}): Promise<void> {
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
    const error = (list as Run[]).find(r => r.error)?.error;
    const complete = ok.length === o.reps && ok.every(r => r.complete);
    summary[k] = {
      runs: list.length, completed: ok.length, steps: ok[0]?.steps, failed: (list as Run[]).filter(r => r.error).length,
      supported: complete, note: (list as Run[])[0].note, error: error ?? (!complete && ok.length ? `incomplete repetitions ${ok.length}/${o.reps}` : undefined),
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
  const bgs = runs.flatMap(r => [r.background, ...(Array.isArray(r.timing) ? r.timing.map((t: Run) => t.background) : [])]).map(b => b?.loadavg?.[0]).filter(Number.isFinite) as number[];
  const meta = { name: o.name, date: new Date().toISOString(), reps: o.reps, engines: o.engines, scenes: o.scenes, versions, sizes, background: { min: Math.min(...bgs), median: med(bgs), max: Math.max(...bgs) } };
  await writeFile(join(resultsDir, 'report.json'), JSON.stringify({ meta, tuned, summary, heap, profiles, settle, geometry, seeded, runs }, null, 1));
  await writeFile(join(resultsDir, 'report.md'), markdown(o, meta, tuned, summary, heap, profiles) + settleMarkdown(settle, geometry) + seedsMarkdown(seeded, tuned));
  console.log(`physics: wrote ${relative(process.cwd(), join(resultsDir, 'report.json'))} and .md`);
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
      if (COVERAGE_SCENES.some(name => name === scene)) {
        L.push('| engine | config | completed runs | steps per run | first run checks |', '|---|---|---|---|---|');
        for (const k of rows) {
          const [, , config, e] = k.split('|'), a = summary[k];
          if (a.supported) L.push(`| ${e} | ${config} | ${a.completed}/${o.reps} | ${a.steps} | \`${JSON.stringify(a.checks)}\` |`);
        }
        L.push('');
      }
    }
  }
  const anyCorrectness = Object.keys(summary).some(k => k.startsWith('node|cylinderstack20|'));
  if (anyCorrectness) L.push('## Correctness (Node, first repetition)', '', '| engine | config | cylinder stack (20) | box stack (10) | disc, CCD off | disc, CCD on | chain: max joint gap |', '|---|---|---|---|---|---|---|');
  const cell = (c: any): string => !c ? 'n/a' : c.stands !== undefined ? `${c.stands ? 'stands' : '**falls**'}: top ${c.topDriftMm} mm sideways, sag ${c.maxSagMm} mm, tilt ${c.maxTiltDeg}°, ${c.asleep ? 'asleep' : 'awake'}` : c.tunnelled !== undefined ? (c.tunnelled ? '**tunnels**' : `stops (x = ${c.discX} m)`) : c.maxJointGapMm !== undefined ? `${c.maxJointGapMm} mm` : '–';
  for (const e of o.engines) for (const config of ['default', 'tuned']) {
    const g = (s: string): any => summary[`node|${s}|${config}|${e}`];
    if (!g('cylinderstack20')) continue;
    const un = (s: string): string => (g(s) && !g(s).supported ? `not supported` : cell(g(s)?.checks));
    L.push(`| ${e} | ${config} | ${un('cylinderstack20')} | ${un('boxstack10')} | ${un('disc')} | ${un('disc-ccd')} | ${un('chain20')} |`);
  }
  if (anyCorrectness) L.push('');
  if (Object.values(heap).some((h: any) => h.heapGrowth.n > 0)) L.push('## JS heap over 2,000 steps of pile1000 (Node, after 300 warm-up steps, forced GC before and after)', '', 'WebAssembly memory is not part of the JS heap; process RSS growth is shown for it (noisier: it includes everything the process maps).', '', '| engine | JS heap growth | heap allocated in the window (no GC) | RSS growth |', '|---|---|---|---|');
  for (const [e, h] of Object.entries(heap)) if (h.heapGrowth.n > 0) L.push(`| ${e} | ${ms(h.heapGrowth, 0)} B | ${ms(h.heapPeakDelta, 0)} B | ${ms(h.rssGrowth, 0)} B |`);
  L.push('');
  if (Object.keys(profiles).length) {
    L.push('## Where the engine spends its step (V8 CPU profile, % of self time in the run, default settings)', '');
    for (const [scene, p] of Object.entries(profiles)) L.push(`- **${scene}**: ${Object.entries(p).slice(0, 12).map(([k, v]) => `${k} ${v} %`).join('; ')}`);
    L.push('');
  }
  return L.join('\n');
}

function settleMarkdown(settle: Record<string, any>, geometry: Record<string, any>): string {
  if (!Object.keys(settle).length) return '';
  const L: string[] = ['## Settling piles (Node)', ''];
  L.push(`Per engine in its default configuration and in its tuned one (the cheapest candidate that passed the tuning above) or, where none passed, the strongest candidate tried (\`strongest\`); on the box scenes a configuration that sets a small-object tolerance (Rapier's \`lengthUnit\`, which also scales its sleep threshold, or Jolt's \`slop\`) runs once more without it (\`-unscaled\`). One analysis run reads every body's pose after every step (outside any timing); ${'`'}reps${'`'} separate timing runs give the step times, split by the analysis run's per-step state: **active** = from the first impact until every body sleeps, **settled** = every body asleep (the engine's own sleep state). An **impact** is a body's velocity changing by more than ${IMPACT_DV} m/s in one step (free fall changes it by 0.16 m/s). **asleep** = time from the last impact until every body is asleep for good by the engine's own state; **at rest** = the same by speeds alone (every body under ${REST_LINEAR * 1000} mm/s and ${REST_ANGULAR} rad/s from then to the end, from pose differences). **lost** = ended entirely below the floor's top (through it) / past a wall's inner face after crossing it below the wall's top (through it); **sunk** = centre below the floor's top; **over** = left the walled area above the wall's top (toppled off its top edge or thrown out); **off** = off the floor. **Overlap** = residual interpenetration of the final poses against the nominal shapes, measured by bench/physics/overlap.ts for every engine alike (exact for box pairs, numerical within 0.001 mm otherwise): deepest pair, and pairs deeper than 0.1 / 0.5 / 1 mm; **flat** = the same over face-on-face contacts only, where an engine's rounded collision shapes play no part.`, '');
  if (Object.keys(geometry).length) {
    L.push('How far a resting contact sinks below the nominal shapes: a plate resting flat on three box faces (the solver\'s penetration tolerance alone), on three upward box corners and on three upward thin-cylinder rims (tolerance plus any rounding of the collision shape); 0 = exactly on the nominal shape:', '', '| engine | config | box face | box corner | thin-cylinder rim |', '|---|---|---|---|---|');
    for (const [k, g] of Object.entries(geometry)) { const [e, c] = k.split('|'); L.push(`| ${e} | ${c} | ${g.error ? 'error' : `${g.boxFaceBelowMm} mm`} | ${g.error ? '' : `${g.boxCornerBelowMm} mm`} | ${g.error ? '' : `${g.cylinderRimBelowMm} mm`} |`); }
    L.push('');
  }
  const scenes = [...new Set(Object.values(settle).map((v: any) => v.scene))];
  const t = (v: number | null | undefined, d = 3): string => (v === null || v === undefined || !Number.isFinite(v) ? '–' : v.toFixed(d));
  for (const scene of scenes) {
    const rows = Object.values(settle).filter((v: any) => v.scene === scene) as any[];
    const first = rows.find(r => r.supported);
    L.push(`### ${scene}`, '');
    if (first) L.push(`${first.dynamicBodies} dynamic bodies, ${first.steps} steps. The scene as defined starts with ${first.overlapAtStart.over['0.1mm']} overlapping pairs deeper than 0.1 mm (deepest ${first.overlapAtStart.maxMm} mm), the same for every engine.`, '');
    L.push('| engine | config | active ms median / p95 | settled ms median / p95 | last impact | asleep after it (engine) | at rest after it (speeds) | awake at end | through floor / wall | sunk | over / off | overlap max | pairs > 0.1 / 0.5 / 1 mm | flat max | flat > 0.1 mm | deterministic |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of rows) {
      if (!r.supported) { L.push(`| ${r.engine} | ${r.config} | ${r.error ? `error: ${String(r.error).split('\n')[0].slice(0, 80)}` : `not supported (${r.note})`} | | | | | | | | | | | | | |`); continue; }
      const tol = r.effective?.allowedPenetration ?? r.effective?.penetrationSlop;
      L.push(`| ${r.engine} | ${r.config}${r.config !== 'default' ? ` \`${JSON.stringify(r.settings)}\`` : ''}${tol !== undefined ? ` (allowed penetration ${round(tol * 1000, 2)} mm)` : ''} | ${t(r.active.median)} / ${t(r.active.p95)} | ${r.settled.median === null ? 'never all asleep' : `${t(r.settled.median)} / ${t(r.settled.p95)}`} | ${r.lastImpactS === null ? 'none' : `${r.lastImpactS} s`} | ${r.asleepAfterImpactS === null ? '**never**' : `${r.asleepAfterImpactS} s`} | ${r.restAfterImpactS === null ? '**never**' : `${r.restAfterImpactS} s`} | ${r.awakeAtEnd}/${r.dynamicBodies} | ${r.lost.throughFloor} / ${r.lost.throughWall} | ${r.lost.sunkIntoFloor} | ${r.lost.overWall} / ${r.lost.fellOff} | ${r.overlap.maxMm} mm | ${r.overlap.over['0.1mm']} / ${r.overlap.over['0.5mm']} / ${r.overlap.over['1mm']} | ${r.overlap.flatMaxMm} mm | ${r.overlap.flatOver['0.1mm']} | ${r.deterministic ? 'yes' : `no (${r.hashes.length})`} |`);
    }
    L.push('');
  }
  L.push('### Cost of an asleep world', '', 'Median step time once every body sleeps (default configuration), per scene; "–" where the engine never put the whole scene to sleep.', '');
  const engines = [...new Set(Object.values(settle).map((v: any) => v.engine))];
  L.push(`| engine | ${scenes.join(' | ')} |`, `|---|${scenes.map(() => '---').join('|')}|`);
  for (const e of engines) L.push(`| ${e} | ${scenes.map(sc => { const r = settle[`${sc}|default|${e}`]; return r?.supported && r.settled.median !== null ? `${t(r.settled.median)} ms` : '–'; }).join(' | ')} |`);
  L.push('');
  return L.join('\n');
}

function seedsMarkdown(seeded: Record<string, any>, tuned: Record<string, { settings: Record<string, number> | null; tried: Run[] }>): string {
  if (!Object.keys(seeded).length) return '';
  const L: string[] = ['## Settling piles over many seeds (Node)', ''];
  const first = Object.values(seeded)[0];
  L.push(`${first.seeds} seeds per engine, configuration and scene. Seed 1 is the scene as defined; the others draw other start positions and orientations and another creation (drop) order. Each cell: median, 10th–90th percentile and worst over the seeds ("never" where an engine did not get there within the run); the fractions count the seeds that meet the threshold. **lost** = bodies through the floor or a wall, sunk into the floor (centre below its top) or off the floor; **over** = left a walled area above the wall's top (bin: boxes that land on a wall's top edge). Step times: active and settled medians over the first ${first.timing?.seeds ?? '?'} seeds (one timing run each).`, '');
  L.push('Configurations that keep both stacks standing (tuning runs: 20 thin cylinders and 10 boxes stand, the disc does not tunnel):', '');
  for (const [e, t] of Object.entries(tuned)) {
    const pass = t.tried.filter(x => (x.outcome as any)?.cylinderstack20?.pass && (x.outcome as any)?.boxstack10?.pass).map(x => `\`${JSON.stringify(x.settings)}\``);
    const box = t.tried.filter(x => (x.outcome as any)?.boxstack10?.pass).length;
    L.push(`- ${e}: ${pass.length ? pass.join(', ') : 'none of the candidates tried'} (box stack stands in ${box} of ${t.tried.length} candidates; the cylinder stack in ${t.tried.filter(x => (x.outcome as any)?.cylinderstack20?.pass).length})`);
  }
  L.push('');
  const cell = (s: any): string => !s ? '–' : `${s.median} (${s.p10}–${s.p90}; worst ${s.worst})`;
  for (const scene of [...new Set(Object.values(seeded).map((v: any) => v.scene))]) {
    L.push(`### ${scene}`, '', '| engine | config | stacks stand | deepest overlap mm | flat deepest mm | pairs > 1 mm | ≤ 0.1 / 0.5 / 1 mm | asleep after last impact, s | asleep ≤ 3 s | at rest (speeds) after it, s | awake at end | nothing lost | over | active ms (median / p95) | settled ms |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of Object.values(seeded).filter((v: any) => v.scene === scene) as any[]) {
      if (!r.supported) { L.push(`| ${r.engine} | ${r.config} | not supported (${r.note}) | | | | | | | | | | | | |`); continue; }
      const st = r.stacks ? `${r.stacks.cylinderstack20 ? 'yes' : 'no'} / ${r.stacks.boxstack10 ? 'yes' : 'no'}` : '?';
      L.push(`| ${r.engine} | ${r.config}${r.config !== 'default' ? ` \`${JSON.stringify(r.settings)}\`` : ''} | ${st} | ${cell(r.deepestMm)} | ${cell(r.flatDeepestMm)} | ${cell(r.pairsOver1)} | ${r.fractions['overlap≤0.1mm']} / ${r.fractions['overlap≤0.5mm']} / ${r.fractions['overlap≤1mm']} | ${cell(r.asleepAfterImpactS)} | ${r.fractions['asleep≤3s']} | ${cell(r.restAfterImpactS)} | ${cell(r.awakeAtEnd)} | ${r.fractions.nothingLost} | ${cell(r.overWall)} | ${r.timing.activeMedian ?? '–'} / ${r.timing.activeP95 ?? '–'} | ${r.timing.settledMedian ?? 'never all asleep'} |`);
    }
    L.push('');
  }
  return L.join('\n');
}
