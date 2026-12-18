// The 2D comparison with PixiJS as launches that add up (plan-0.8.0 section 11, "2D against PixiJS"). Each launch opens
// the checkout's own bench/render2d/pixi-compare page once per backend, alternating which backend goes first; the page
// checks every pixel, then reports the median of its 24 measured pairs per case. One launch gives one paired sample per
// case and backend; nine give a verdict.
//
//   node tools/bench/pixi-pairs.ts run --root <checkout> --pixi <dir holding node_modules/pixi.js> --out <dir>
//        [--production] [--controls] [--isolated-clock] [--pixi-version 8.23.0] [--paints 8|32] [--launches 9] [--backends webgpu,webgl2] [--deadline <unix s>] [--estimate 120]
//   node tools/bench/pixi-pairs.ts judge --out <dir>   (legacy summaries are diagnostic only)
//
// The page, the engine and the build tool come from --root; this checkout supplies the driver and tools/shot.ts. A
// launch whose JSON is on disk is not run again, so a part stopped by --deadline resumes with the same command.
// --production uses the checkout's production transform and vendored esbuild. Keep each configuration in its own --out.
//
// --controls runs a fresh, complete set of independent controls and writes controls.json.
// Diagnostic judging without --controls: the paired ratio is PixiJS's median over Zorza's (above 1 favours Zorza), judged by gate.ts over nine
// launches. The page has no Zorza-against-Zorza row, so the margin is a proxy: noiseMargin over the ratios between
// every two launches of the same case and backend (their spread across browsers). It is not an A/A control; a
// comparison inside that spread stays a tie, and fewer than nine launches leave it undecided.
import assert from 'node:assert/strict';
import { controlOrder, controlVerdict } from './pixi-controls.ts';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, hostname, loadavg, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { judgePairedRatios, noiseMargin, pairedRatio } from './gate.ts';

export const CASES = ['sprites16', 'sprites17', 'labels'] as const;
const SHOT = fileURLToPath(new URL('../shot.ts', import.meta.url));
const PAGE = 'bench/render2d/pixi-compare/index.html';
const FORMAT = 2;
const engines = ['zorza', 'pixi'] as const;
type Pair = Record<typeof engines[number], number>;
interface Clock { isolated: boolean; minimumStepMs: number; increments: number }
type Case = Pair & {
  medianWindowSteps?: Pair;
  samples: Pair[]; paintsPerSample: number; changed: number; picking: Pair | null;
  api: Record<typeof engines[number], Record<'idle' | 'update', { draws: number; bufferBytes: number; textureBytes: number }>>;
};
interface Check { name: string; pass: boolean; measured: Record<string, unknown> }

export interface LaunchResult {
  clock?: Clock;
  format?: number; first?: string;
  launch: number; backend: string; ok: boolean; error: string | null; at: string; loadBefore: number[]; loadAfter: number[];
  chrome: unknown; adapter: unknown; glRenderers: unknown;
  checks: { passed: number; failed: number; done: boolean; results: Check[] } | null;
  cases: Record<string, Case | null>;
}

/** Odd launches run WebGPU first, even launches WebGL 2 first. */
export function backendOrder(launch: number, backends: readonly string[]): string[] {
  return launch % 2 ? [...backends] : [...backends].reverse();
}

function positiveCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Recheck the saved evidence on resume as well as when the page first reports it. */
function invalidEvidence(result: LaunchResult, paints: number, isolatedClock: boolean): string | null {
  const { checks, cases, clock } = result;
  // Subtracting timestamps can put a 100 µs step just below 0.1 ms.
  if (isolatedClock) {
    if (clock?.isolated !== true || !Number.isFinite(clock.minimumStepMs) || clock.minimumStepMs <= 0 ||
      clock.minimumStepMs >= 0.1 - 1e-9 || !positiveCount(clock.increments) || clock.increments > 10000) return 'invalid isolated clock';
  } else if (clock !== undefined) return 'unexpected isolated clock';
  if (result.first !== firstRenderer(result.launch)) return 'wrong renderer order';
  if (paints !== 8 && paints !== 32) return 'unsupported number of paints';
  if (!checks || checks.done !== true || checks.passed !== 15 || checks.failed !== 0 ||
    !Array.isArray(checks.results) || checks.results.length !== checks.passed) return 'incomplete page checks';
  const measured = new Map<string, Check['measured']>();
  for (const check of checks.results) {
    if (check?.pass !== true || measured.has(check.name)) return 'failed or duplicate page check';
    measured.set(check.name, check.measured);
  }
  if (measured.get('renderers report no validation errors')?.errors !== '') return 'missing or failed validation check';
  for (const name of CASES) {
    const row = cases?.[name];
    if (!row || row.paintsPerSample !== paints || !Array.isArray(row.samples) || row.samples.length !== 24) {
      return `${name} needs 24 pairs of ${paints} paints`;
    }
    for (const phase of [0, 1]) {
      const diff = measured.get(`${name} matches every pixel in phase ${phase}`);
      if (diff?.pixels !== 0 || diff.maxDiff !== 0 || diff.opaque !== true || diff.left !== 512 || diff.right !== 512) {
        return `${name} invalid pixel comparison in phase ${phase}`;
      }
    }
    if (!positiveCount(row.changed) || row.changed > 512 * 288 ||
      measured.get(`${name} phase change produces new pixels`)?.changed !== row.changed) return `${name} invalid changed pixels`;
    if (name !== 'labels') {
      const hits = measured.get(`${name === 'sprites16' ? 16 : 17} textures match topmost pointer hits`);
      if (hits?.wrong !== 0 || hits.samples !== 1024 || !positiveCount(hits.hits) || hits.hits >= hits.samples) return `${name} invalid pointer hits`;
    }
    const draws = measured.get(`${name} observed both renderers' draws`);
    for (const engine of engines) {
      const api = row.api?.[engine];
      if (!positiveCount(api?.idle?.draws) || !positiveCount(api?.update?.draws) || api.update.draws !== draws?.[engine]) {
        return `${name} invalid ${engine} draw counts`;
      }
      const values: number[] = [];
      for (const pair of row.samples) {
        const time = pair?.[engine];
        // A short sample can fall within one clock tick. The median must be measurable.
        if (!Number.isFinite(time) || time < 0) return `${name} invalid ${engine} sample`;
        values.push(time);
      }
      values.sort((a, b) => a - b);
      const median = (values[11] + values[12]) / 2;
      if (!Number.isFinite(median) || median <= 0 || row[engine] !== median) return `${name} invalid ${engine} median`;
      if (clock) {
        const steps = median * paints / clock.minimumStepMs;
        if (!Number.isFinite(steps) || steps < 10 - 1e-9 || row.medianWindowSteps?.[engine] !== steps) {
          return `${name} invalid ${engine} median window (requires at least 10 clock steps)`;
        }
      } else if (row.medianWindowSteps !== undefined) return 'unexpected clock steps';
    }
  }
  return null;
}

/** Keep the original pairs in measurement order alongside their independently checked medians. */
export function summarizeShot(report: Record<string, any>, launch: number, backend: string, loads: { before: number[]; after: number[] },
  paints = 8, isolatedClock = false): LaunchResult {
  const stats = report.stats ?? {};
  const clock: Clock | undefined = report.clock;
  const cases = Object.fromEntries(CASES.map(name => {
    const row = stats.cases?.[name];
    const t = row?.timing?.median;
    return [name, t ? { zorza: t.zorza, pixi: t.pixi, samples: row.timing.samples, paintsPerSample: row.timing.paintsPerSample,
      ...(clock && { medianWindowSteps: { zorza: t.zorza * paints / clock.minimumStepMs, pixi: t.pixi * paints / clock.minimumStepMs } }),
      api: row.api, changed: row.changed, picking: row.picking?.medianMicroseconds ?? null } : null];
  }));
  const result: LaunchResult = {
    ...(clock !== undefined && { clock }),
    format: FORMAT, launch, backend, first: stats.first, ok: false, error: null,
    at: new Date().toISOString(), loadBefore: loads.before, loadAfter: loads.after, chrome: report.chrome ?? null, adapter: report.adapter ?? null,
    glRenderers: stats.glRenderers ?? null, cases,
    checks: { passed: stats.passed, failed: stats.failed, done: stats.checksDone, results: stats.checks },
  };
  result.error = report.error ?? (report.ok !== true ? 'shot failed' : report.gpuErrors?.count !== 0 ? 'GPU errors or missing counter' :
    !Array.isArray(report.exceptions) || report.exceptions.length ? 'exceptions or missing exception log' :
    stats.backend !== backend || !['webgpu', 'webgl2'].includes(backend) ? 'wrong backend' : invalidEvidence(result, paints, isolatedClock));
  result.ok = result.error === null;
  return result;
}

function firstRenderer(launch: number) { return launch % 2 ? 'zorza' : 'pixi'; }

export function judge(results: readonly LaunchResult[], launches = 9) {
  const isolatedClock = results.find(row => row.ok)?.clock !== undefined;
  assert(results.every(row => !row.ok || (row.clock !== undefined) === isolatedClock), 'mixed clock modes');
  const diagnosticOnly = results.some(r => r.format !== FORMAT);
  const backends = [...new Set(results.map(r => r.backend))];
  return backends.flatMap(backend => CASES.map(name => {
    const kept = results.filter(r => r.backend === backend && r.ok && r.cases[name]).sort((a, b) => a.launch - b.launch);
    const ratios = kept.map(r => pairedRatio(r.cases[name]!.zorza, r.cases[name]!.pixi)).filter((r): r is number => r !== null);
    const between: number[] = [];
    for (let i = 0; i < ratios.length; i++) for (let j = i + 1; j < ratios.length; j++) between.push(ratios[i] / ratios[j]);
    const margin = noiseMargin(between);
    const verdict = judgePairedRatios(ratios.slice(0, launches), margin, 9);
    const word = verdict.verdict === 'win' ? 'ahead' : verdict.verdict === 'loss' ? 'behind' : verdict.verdict === 'tie' ? 'tie within the spread' : 'undecided';
    return { backend, case: name, diagnosticOnly, ...(isolatedClock && { isolatedClock }), launches: ratios.length, ratios, marginProxy: margin, medianRatio: verdict.medianRatio,
      favourZorza: verdict.higher, favourPixi: verdict.lower, verdict: word,
      zorzaMs: kept.map(r => r.cases[name]!.zorza), pixiMs: kept.map(r => r.cases[name]!.pixi) };
  }));
}

/** The alternate comparison must still use the same pinned fixture and a matching PixiJS install. */
export function pixiQuery(pin: string | undefined, manifest: { name: string; version: string }, requested = '8.22.0'): string {
  if (pin !== '8.22.0') throw new Error('Expected the PixiJS 8.22.0 fixture');
  if (requested !== pin && requested !== '8.23.0') throw new Error('--pixi-version must be 8.22.0 or 8.23.0');
  if (manifest.name !== 'pixi.js' || manifest.version !== requested) throw new Error('--pixi must hold pixi.js@' + requested);
  return requested === pin ? '' : '&pixi-version=8.23.0';
}

export function checkResume(out: string, machine: { paints?: number; [key: string]: unknown }): void {
  if (!readdirSync(out).some(f => /^launch-\d+-\w+\.json$/.test(f))) return;
  const path = join(out, 'machine.json');
  if (!existsSync(path) || JSON.stringify(JSON.parse(readFileSync(path, 'utf8'))) !== JSON.stringify(machine)) {
    throw new Error('Saved PixiJS launches have other inputs. Use a separate --out directory.');
  }
  readResults(out, machine.paints ?? 8, machine.isolatedClock === true);
}

/** Hash each output by relative name and content. Temporary directory names change between launches. */
export function pageDigest(stage: string): string {
  const hash = createHash('sha256');
  for (const file of readdirSync(stage, { recursive: true, encoding: 'utf8' }).sort()) {
    if (!/\.(?:[cm]?js|html)$/.test(file)) continue;
    const bytes = readFileSync(join(stage, file));
    hash.update(JSON.stringify([file, bytes.length])).update(bytes);
  }
  return hash.digest('hex');
}

function readResults(out: string, requestedPaints?: number, isolatedClock = false): LaunchResult[] {
  return existsSync(out) ? readdirSync(out).filter(f => /^launch-\d+-\w+\.json$/.test(f))
    .map(f => {
      const row = JSON.parse(readFileSync(join(out, f), 'utf8')) as LaunchResult;
      if (row.format === undefined && requestedPaints === undefined && !isolatedClock && row.clock === undefined) return row; // Legacy judge only.
      if (row.format !== FORMAT || f !== `launch-${row.launch}-${row.backend}.json` || !positiveCount(row.launch) ||
        !['webgpu', 'webgl2'].includes(row.backend)) throw new Error(`Invalid or old launch in ${f}. Use a separate --out directory.`);
      if (row.ok) {
        const error = row.error ?? invalidEvidence(row, requestedPaints ?? row.cases?.labels?.paintsPerSample ?? 0, isolatedClock);
        if (error !== null) throw new Error(`${f}: ${error}`);
      }
      return row;
    }) : [];
}

type ControlRow = LaunchResult & { role: string; receipt: string };

export function summarizeControls(rows: ControlRow[], isolatedClock = rows[0]?.clock !== undefined) {
  assert.equal(rows.length, 72, 'incomplete controls');
  assert.equal(new Set(rows.map(r => r.receipt)).size, rows.length, 'reused shot report');
  const backends = ['webgpu', 'webgl2'];
  let next = 0;
  for (let group = 1; group <= 9; group++) {
    for (const role of controlOrder(group)) {
      for (const backend of backendOrder(group, backends)) {
        const row = rows[next++];
        assert(row.ok && !row.error && row.format === FORMAT && row.launch === group && row.role === role && row.backend === backend);
        assert.equal(invalidEvidence(row, 32, isolatedClock), null);
        const first = rows.find(r => r.backend === backend)!;
        const chrome = row.chrome as { version: string; flags: string[] };
        const initial = rows[0].chrome as typeof chrome;
        assert(chrome?.version && Array.isArray(chrome.flags), 'missing Chrome identity');
        assert.equal(chrome.version, initial.version);
        assert.deepEqual(chrome.flags, initial.flags);
        assert.deepEqual(row.glRenderers, first.glRenderers);
        assert.deepEqual(row.adapter, first.adapter);
        if (backend === 'webgpu') {
          const adapter = row.adapter as { fallback: boolean; vendor: string };
          assert(adapter?.vendor && adapter.fallback === false, 'missing or fallback WebGPU adapter');
        } else {
          const gl = row.glRenderers as { zorza: string; pixi: string };
          assert(typeof gl?.zorza === 'string' && gl.zorza.trim() && gl.zorza === gl.pixi &&
            !/swiftshader|llvmpipe|software|softpipe|WARP/i.test(gl.zorza), 'different, unknown or software GL renderer');
        }
        for (const name of CASES) {
          const work = row.cases[name]!;
          assert.deepEqual(work.api, first.cases[name]!.api, 'inconsistent work counters');
          assert.equal(work.changed, first.cases[name]!.changed);
          for (const engine of engines) {
            for (const count of Object.values(work.api[engine])) {
              assert([count.bufferBytes, count.textureBytes].every(n => Number.isSafeInteger(n) && n >= 0), 'invalid transfer size');
            }
          }
        }
      }
    }
  }
  return backends.flatMap(backend => CASES.map(name => {
    const samples = rows.filter(r => r.backend === backend).map(row => ({
      group: row.launch, role: row.role, receipt: row.receipt,
      zorza: row.cases[name]!.zorza, pixi: row.cases[name]!.pixi,
    }));
    return { backend, case: name, metric: 'submissionMs', ...(isolatedClock && { isolatedClock }), verdict: controlVerdict(samples) };
  }));
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({ args: rest, options: {
    'isolated-clock': { type: 'boolean', default: false },
    controls: { type: 'boolean', default: false }, root: { type: 'string' }, pixi: { type: 'string' }, out: { type: 'string' }, launches: { type: 'string', default: '9' },
    'pixi-version': { type: 'string' }, production: { type: 'boolean', default: false }, paints: { type: 'string', default: '8' },
    backends: { type: 'string', default: 'webgpu,webgl2' }, deadline: { type: 'string' }, estimate: { type: 'string', default: '120' },
  } });
  if (!values.out) throw new Error('pixi-pairs: --out <dir> is required');
  if (command !== 'run' && values['pixi-version'] !== undefined) throw new Error('--pixi-version applies only to run');
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const controlled = values.controls;
  if (controlled && (command !== 'run' || readdirSync(out).length)) throw new Error('--controls requires run and an empty directory');
  const saved = existsSync(join(out, 'machine.json')) && JSON.parse(readFileSync(join(out, 'machine.json'), 'utf8'));
  if (saved?.controls) {
    throw new Error('Controls use a separate directory. See controls.json for completed runs.');
  }
  if (command !== 'run' && values['isolated-clock']) throw new Error('--isolated-clock applies only to run');
  const isolatedClock = command === 'run' ? values['isolated-clock'] : saved?.isolatedClock === true;
  if (command === 'run') {
    if (!values.root || !values.pixi) throw new Error('pixi-pairs run: --root <checkout> and --pixi <dir> are required');
    const root = resolve(values.root), pixiDir = join(resolve(values.pixi), 'node_modules/pixi.js');
    const pinned = readFileSync(join(root, 'bench/render2d/pixi-compare/run.ts'), 'utf8').match(/Expected PixiJS ([\d.]+)/)?.[1];
    const manifest = JSON.parse(readFileSync(join(pixiDir, 'package.json'), 'utf8'));
    const query = pixiQuery(pinned, manifest, values['pixi-version']);
    const version = manifest.version as string;
    const backends = values.backends!.split(','), launches = Number(values.launches), estimate = Number(values.estimate) * 1000;
    const deadline = values.deadline === undefined ? null : Number(values.deadline) * 1000;
    const paints = Number(values.paints);
    if (paints !== 8 && paints !== 32) throw new Error('pixi-pairs: --paints must be 8 or 32');
    if (controlled) {
      assert(version === '8.23.0' && values.production && paints === 32 && launches === 9 && deadline === null &&
        values.backends === 'webgpu,webgl2', '--controls requires PixiJS 8.23.0, production, 32 paints, nine full groups and both backends');
    }
    const esbuild = values.production ? await import(pathToFileURL(join(root, 'bench/.vendor/node_modules/esbuild/lib/main.js')).href) : null;
    const revision = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    if (!revision) throw new Error('Cannot identify the benchmark revision');
    const stage = mkdtempSync(join(tmpdir(), 'zorza-pixi-pairs-'));
    try {
      if (esbuild) {
        const { productionPlugin } = await import(pathToFileURL(join(root, 'tools/production.ts')).href);
        const page = 'bench/render2d/pixi-compare/page.ts';
        await esbuild.build({ entryPoints: [join(root, page)], outbase: root, outdir: stage, format: 'esm', target: 'es2022',
          splitting: true, minify: true, bundle: true, external: ['./pixi.min.mjs'], plugins: [productionPlugin([root])] });
        copyFileSync(join(root, PAGE), join(stage, PAGE));
      } else {
        const { build } = await import(pathToFileURL(join(root, 'tools/build.ts')).href);
        await build({ root, outDir: stage, dirs: ['src', 'shaders', 'bench/render2d/pixi-compare', 'bench/harness', 'examples/lifecycle'] });
      }
      const pageSha256 = pageDigest(stage);
      const pixiFile = join(stage, 'bench/render2d/pixi-compare/pixi.min.mjs');
      copyFileSync(join(pixiDir, 'dist/pixi.min.mjs'), pixiFile);
      const pixiSha256 = createHash('sha256').update(readFileSync(pixiFile)).digest('hex');
      const machine = { format: FORMAT, controls: controlled, ...(isolatedClock && { isolatedClock }),
        runnerSha256: createHash('sha256').update(readFileSync(import.meta.filename)).digest('hex'),
        controlsSha256: createHash('sha256').update(readFileSync(new URL('./pixi-controls.ts', import.meta.url))).digest('hex'),
        shotSha256: createHash('sha256').update(readFileSync(SHOT)).digest('hex'), revision, pixi: version, paints, production: values.production, esbuild: esbuild?.version, pageSha256, pixiSha256,
        host: hostname(), os: release(), cpu: cpus()[0]?.model, node: process.version, chromeFlags: process.env.CHROME_FLAGS ?? '' };
      checkResume(out, machine);
      writeFileSync(join(out, 'machine.json'), JSON.stringify(machine, null, 2));
      const rows: ControlRow[] = [];
      const plan = Array.from({ length: launches }, (_, i) => i + 1).flatMap(launch =>
        (controlled ? controlOrder(launch) : ['']).map(role => ({ launch, role })));
      outer: for (const { launch, role } of plan) {
        for (const backend of backendOrder(launch, backends)) {
          const name = `launch-${launch}-${backend}` + (role ? '-' + role : '');
          const file = join(out, name + '.json');
          if (existsSync(file) && (JSON.parse(readFileSync(file, 'utf8')) as LaunchResult).ok) continue;
          if (deadline !== null && Date.now() + estimate > deadline) { console.log(`stopping before launch ${launch} ${backend}: deadline`); break outer; }
          const before = loadavg();
          const shot: SpawnSyncReturns<string> = spawnSync(process.execPath, [SHOT, '--root', stage, '--page', PAGE, '--mode', 'plain', '--frames', '2', '--timeout', '90',
            ...(isolatedClock ? ['--isolated-clock'] : []),
            '--size', '1024x864', '--url-params', `backend=${backend}&paints=${paints}&first=${firstRenderer(launch)}${query}`, '--out', join(stage, `${backend}.png`)], { encoding: 'utf8', maxBuffer: 16 << 20 });
          let report: Record<string, any>;
          try { report = JSON.parse(shot.stdout); } catch { report = { ok: false, error: `no shot report (exit ${shot.status}): ${(shot.stderr ?? '').slice(-400)}` }; }
          const result = summarizeShot(report, launch, backend, { before, after: loadavg() }, paints, isolatedClock);
          if (controlled) {
            writeFileSync(file, shot.stdout, { flag: 'wx' });
            assert(shot.status === 0 && result.ok, name + ' failed: ' + result.error);
            rows.push({ ...result, role, receipt: createHash('sha256').update(shot.stdout).digest('hex') });
          } else writeFileSync(file, JSON.stringify(result, null, 1));
          if (launch === 1 && (!controlled || role === 'A') && result.ok) copyFileSync(join(stage, `${backend}.png`), join(out, `${backend}.png`));
          console.log(JSON.stringify({ launch, role, backend, ok: result.ok, error: result.error,
            ratios: Object.fromEntries(CASES.map(c => [c, result.cases[c] ? Number((result.cases[c]!.pixi / result.cases[c]!.zorza).toFixed(3)) : null])) }));
        }
      }
      if (controlled) {
        const controls = summarizeControls(rows, isolatedClock);
        writeFileSync(join(out, 'controls.json'), JSON.stringify({ rows, controls }, null, 2) + '\n', { flag: 'wx' });
        for (const r of controls) console.log(r.backend, r.case, r.verdict.decision.verdict, r.verdict.decision.medianRatio);
      }
    } finally { rmSync(stage, { recursive: true, force: true }); }
  } else if (command !== 'judge') {
    throw new Error('usage: node tools/bench/pixi-pairs.ts run|judge --out <dir> …');
  }
  if (!controlled) {
    const verdicts = judge(readResults(out, command === 'run' ? Number(values.paints) : undefined, isolatedClock), Number(values.launches));
    if (verdicts.some(v => v.diagnosticOnly)) console.warn('Diagnostic only. Legacy launches lack the original pairs and page checks.');
    writeFileSync(join(out, 'verdicts.json'), JSON.stringify(verdicts, null, 2) + '\n');
    for (const v of verdicts) console.log(`${v.backend} ${v.case}: ${v.verdict}, ${v.launches} launches, median ratio ${v.medianRatio}, margin proxy ${v.marginProxy}`);
  }
}
