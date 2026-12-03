// Benchmark suite driver (ARCHITECTURE §1): runs the same scenes
// in Zorza.js, three.js, Babylon.js and PlayCanvas in headless Chrome on
// the real GPU and writes bench/results/<date>.json plus a Markdown summary.
//
//   node tools/bench.ts [--scenes a,b] [--engines a,b] [--res 1920x1080,2560x1664]
//                       [--reps 3] [--quick] [--no-load] [--skip-build] [--out <name>]
//
// One command re-runs everything: it type-strips src/, shaders/ and bench/ with
// tools/build.ts into bench/.out (never dist/), bundles each competitor adapter
// with the vendored esbuild (sh bench/fetch-vendors.sh), generates the ~50 MB
// load scene once, serves bench/.out with COOP/COEP (cross-origin isolation:
// performance.now() resolves 5 µs instead of 100 µs), and interleaves engines
// (A B C … A B C …) across repetitions because the machine may be shared.
//
// Per engine × scene × resolution × repetition there are two Chrome launches:
//   capped    (60 Hz vsync): CPU split over the CPU window, frame-interval
//             percentiles, GPU timer window; at the first resolution also the
//             heap window (900 frames, traced GCs).
//   uncapped  (--disable-gpu-vsync --disable-frame-rate-limit): throughput,
//             CPU split under load, GPU timer window at full clocks.
// Every launch proves it rendered: it photographs a fixed frame before the
// windows (lit, and the same picture as this engine's earlier launches), checks
// for a lost GPU device or WebGL context and page errors after each window,
// and renders the photographed frame again at the end (it must match). A failed
// launch is retried (--retries, default 2); a cell that never succeeds is
// recorded as failed and its numbers are never used.
//
// Two more suites share the build, the server and the Chrome driver, each with
// its own module: --suite physics (bench/physics/suite.ts) and --suite quality
// (bench/quality/suite.ts: pictures of reference glTF models against three.js
// and Babylon.js, no timings; not part of the default `all`).
// See bench/README.md for the methodology and every fairness decision.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { cpus, loadavg, tmpdir, totalmem } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { bundleSizes } from './bench-bundles.ts';
import {
  BABYLON_SNAPSHOT, BUNDLE_METRICS, calibrateGateMargins, evaluatePerformanceGate, evaluateReleaseGate,
  FRAME_METRICS, LOAD_METRIC, LOAD_SCENES, MAC_RELEASE_MANIFEST, metricsFor, releaseMetrics, RENDER_COMPARISONS,
  STANDARD_FRAME_SCENES, type GateMargins, type GateReport, type GateRun,
} from './bench-gate.ts';
import { linuxDirtyReasons, startLinuxProbe, workingSmClocks, type LinuxTelemetry, type ProbePhase, type SmClocks } from './bench-machine.ts';
import { benchTreeRequest, parseBenchTrees, type BenchBuild, type BenchTree } from './bench-trees.ts';
import { build } from './build.ts';
import { ADAPTER_PROBE, CHROME, CHROME_FLAGS, CHROME_HEADLESS } from './chrome.ts';
import { decodePng, encodePng } from './png.ts';

const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BENCH = join(ENGINE_ROOT, 'bench');
// BENCH_OUT moves the build output (e.g. to test changes while a suite run is serving bench/.out).
const OUT = process.env.BENCH_OUT ? resolve(process.env.BENCH_OUT) : join(BENCH, '.out');
const DATA = join(BENCH, '.data');
const VENDOR = join(BENCH, '.vendor');
/** The quality suite's reference models (bench/fetch-models.sh). */
const MODELS = join(BENCH, '.models');

// `null` is the harness floor and a drift control (same work in every run); Babylon's WebGPU
// engine runs twice: default rendering and snapshot rendering (its documented WebGPU fast path).
const ALL_ENGINES = ['null', 'zorza', ...RENDER_COMPARISONS];
const BUNDLES = ['three-webgpu', 'three-webgl', 'babylon-webgpu', 'babylon-webgl', 'playcanvas-webgpu', 'playcanvas-webgl'];
/** Physics bundles (bench/physics/entries): competitors for the browser runs, and the engine module for its size. */
const PHYSICS_BUNDLES = ['rapier', 'rapier-simd', 'havok', 'jolt', 'cannon', 'engine-size'];
/**
 * Quality bundles (bench/quality/entries): the two reference engines with their glTF loaders, and
 * three.js's WebGLRenderer, which --references can put in place of one (bench/README.md, Fog).
 */
const QUALITY_BUNDLES = ['three-webgpu', 'babylon-webgpu', 'three-webgl'];
type LoadScene = typeof LOAD_SCENES[number];
const isStreamScene = (value: string): boolean => value.split(':')[0] === 'stream';
const isLoadScene = (value: string): value is LoadScene => value === 'load' || value === 'load:ktx2';
const AA_ENGINES = ['zorza-aa1', 'zorza-aa2'];

let engineTrees = new Map<string, BenchTree>();
const treeOf = (engine: string): BenchTree | undefined => engineTrees.get(engine.split(':')[0]);
const engineBuild = (engine: string): string => AA_ENGINES.includes(engine) || engineTrees.has(engine) ? 'zorza' : engine;
type GateOptions = { mode: GateReport['mode']; marginsFile?: string; columns?: string[]; platform: 'linux' | 'darwin'; rerun?: string; strict: boolean };

/**
 * Engine and scene names may carry URL parameters after a colon, e.g.
 * `babylon-webgpu:snapshot=fast` or `static10k:merge=0`; the full string is
 * the key in the results.
 */
function specQuery(engineSpec: string, sceneSpec: string): string {
  const [engine, ep = ''] = engineSpec.split(':');
  const [scene, sp = ''] = sceneSpec.split(':');
  return [`engine=${engineBuild(engine)}`, `scene=${scene}`, ep, sp].filter(Boolean).join('&');
}

function benchPageUrl(port: number, engine: string, scene: string, width: number, height: number): string {
  const tree = treeOf(engine);
  const prefix = tree ? `/trees/${tree.name}` : '';
  const stream = tree && isStreamScene(scene) ? `&streamDir=${encodeURIComponent('/stream-assets/' + tree.name)}` : '';
  return `http://127.0.0.1:${port}${prefix}/bench/pages/index.html?${specQuery(engine, scene)}&w=${width}&h=${height}${stream}`;
}

/** Frame counts: both modes stop and photograph frame `shot` before the measured windows. */
interface Frames { shot: number; cpu: number; gpu: number; heap: number }
const FULL: Frames = { shot: 180, cpu: 480, gpu: 240, heap: 900 };
const QUICK: Frames = { shot: 180, cpu: 300, gpu: 150, heap: 900 };

/** The build being measured (engine tree hash and build time), stamped on every run record. */
const currentBuild: BenchBuild = { engineHash: '?', builtAt: '?' };
const launchOptions: { when?: string; cpuList?: string } = {};

// ---------------------------------------------------------------------------
// small utilities

const round = (v: number, d = 3): number => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);
function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}
const mean = (v: readonly number[]): number => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);
const median = (v: readonly number[]): number => percentile(v.filter(Number.isFinite), 50);
function dist(v: readonly number[]): { mean: number; p50: number; p95: number; p99: number; max: number } {
  return { mean: round(mean(v), 4), p50: round(percentile(v, 50), 4), p95: round(percentile(v, 95), 4), p99: round(percentile(v, 99), 4), max: round(Math.max(...v), 4) };
}

async function hashTree(dirs: string[], root = ENGINE_ROOT): Promise<string> {
  const h = createHash('sha256');
  const walk = async (d: string): Promise<void> => {
    const entries = (await readdir(d, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else { h.update(relative(root, p)); h.update(await readFile(p)); }
    }
  };
  for (const d of dirs) await walk(join(root, d));
  return h.digest('hex').slice(0, 16);
}

function backgroundLoad(): { loadavg: number[]; top: { cpu: number; command: string }[] } {
  const ps = spawnSync('ps', ['-A', '-o', '%cpu=,comm='], { encoding: 'utf8' });
  const top = (ps.stdout ?? '').split('\n').map(l => l.trim()).filter(Boolean)
    .map(l => { const m = /^([\d.]+)\s+(.*)$/.exec(l); return m ? { cpu: Number(m[1]), command: m[2].replace(/^.*\//, '') } : null; })
    .filter((x): x is { cpu: number; command: string } => x !== null && x.cpu > 0)
    .sort((a, b) => b.cpu - a.cpu).slice(0, 6);
  return { loadavg: loadavg().map(v => round(v, 2)), top };
}

// ---------------------------------------------------------------------------
// machine state: is anything else using the CPU or the GPU while we measure?

interface ProcTimes { at: number; procs: Map<number, { sec: number; command: string }> }

/** CPU seconds used so far by every process (ps time: [[dd-]hh:]mm:ss.ss). */
function procTimes(): ProcTimes {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,time=,command='], { encoding: 'utf8' });
  const procs = new Map<number, { sec: number; command: string }>();
  for (const line of (ps.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [days, rest] = m[2].includes('-') ? m[2].split('-') : ['0', m[2]];
    const parts = rest.split(':').map(Number);
    const sec = Number(days) * 86400 + parts.reduce((a, v) => a * 60 + v, 0);
    if (Number.isFinite(sec)) procs.set(Number(m[1]), { sec, command: m[3] });
  }
  return { at: performance.now(), procs };
}

/** A readable name: the app bundle's executable (e.g. "Google Chrome Helper (Renderer)") or the command without option flags. */
function processName(command: string): string {
  const exe = command.split(' --')[0];
  const name = /\.app\/Contents\/MacOS\//.test(exe) ? exe.slice(exe.lastIndexOf('/') + 1) : exe.split(' ').map((t, i) => (i === 0 ? t.slice(t.lastIndexOf('/') + 1) : t)).join(' ');
  return name.slice(0, 60);
}

/** Our own processes: this driver and the Chrome instance of this launch (its profile path is in every helper's command line). */
const isOurs = (pid: number, command: string, profile: string): boolean => pid === process.pid || command.includes(profile);

/** Average CPU cores other processes used between two snapshots, with the busiest of them. */
function foreignCpu(a: ProcTimes, b: ProcTimes, profile: string): { cores: number; top: { command: string; cores: number }[] } {
  const wall = (b.at - a.at) / 1000;
  const list: { command: string; cores: number }[] = [];
  let total = 0;
  for (const [pid, p] of b.procs) {
    const q = a.procs.get(pid);
    if (!q || isOurs(pid, p.command, profile)) continue;
    const cores = (p.sec - q.sec) / wall;
    if (cores <= 0) continue;
    total += cores;
    list.push({ command: processName(p.command), cores: round(cores, 2) });
  }
  list.sort((x, y) => y.cores - x.cores);
  return { cores: round(total, 2), top: list.slice(0, 5) };
}

/** GPU utilisation (%) reported by the GPU driver (macOS IOAccelerator statistics), or null where unavailable. */
function gpuUtilization(): number | null {
  if (process.platform !== 'darwin') return null;
  const r = spawnSync('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], { encoding: 'utf8' });
  const m = /"Device Utilization %"=(\d+)/.exec(r.stdout ?? '');
  return m ? Number(m[1]) : null;
}

/** GPU utilisation while none of our browsers runs: median of a few samples, so any of it is someone else's. */
async function idleGpuSample(): Promise<number | null> {
  const v: number[] = [];
  for (let i = 0; i < 4; i++) { const u = gpuUtilization(); if (u !== null) v.push(u); await sleep(120); }
  return v.length ? median(v) : null;
}

/** Thermal or power limits the OS reports (macOS pmset), or null when none. */
function powerLimits(): string | null {
  if (process.platform !== 'darwin') return null;
  const t = spawnSync('pmset', ['-g', 'therm'], { encoding: 'utf8' }).stdout ?? '';
  const b = spawnSync('pmset', ['-g', 'batt'], { encoding: 'utf8' }).stdout ?? '';
  const g = spawnSync('pmset', ['-g'], { encoding: 'utf8' }).stdout ?? '';
  const out: string[] = [];
  const speed = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(t);
  if (speed && Number(speed[1]) < 100) out.push(`CPU speed limited to ${speed[1]} %`);
  if (/thermal warning level\s*[:=]\s*[1-9]/i.test(t)) out.push('thermal warning');
  if (/Battery Power/.test(b)) out.push('on battery');
  if (/lowpowermode\s+1/.test(g)) out.push('low power mode');
  return out.length ? out.join(', ') : null;
}

interface LaunchMachine {
  idleGpuPercent: number | null;
  limits: string | null;
  foreignCpu?: ReturnType<typeof foreignCpu>;
  linux?: LinuxTelemetry;
}

/** Start after the launch gate, and stop sampling before shutting down Chrome. */
function trackMachine(referenceSmMHz?: SmClocks): {
  data: LaunchMachine;
  start(): Promise<void>;
  mark(phase: ProbePhase): void;
  finish(profile?: string): Promise<void>;
} {
  const data: LaunchMachine = { idleGpuPercent: null, limits: null };
  let t0: ProcTimes | undefined;
  let linux: ReturnType<typeof startLinuxProbe> | undefined;
  return {
    data,
    async start() {
      t0 = procTimes();
      data.limits = powerLimits();
      if (process.platform === 'linux') {
        linux = startLinuxProbe();
        await sleep(480);
        data.idleGpuPercent = linux.idleGpuPercent();
        linux.mark('setup');
      } else {
        data.idleGpuPercent = await idleGpuSample();
      }
    },
    mark(phase) { linux?.mark(phase); },
    async finish(profile) {
      if (t0) data.foreignCpu = foreignCpu(t0, procTimes(), profile ?? '\0no-profile');
      if (linux) {
        data.linux = await linux.finish();
        if (referenceSmMHz) data.linux.referenceSmMHz = referenceSmMHz;
      }
    },
  };
}

/**
 * A launch is clean when, during it, other processes used at most `foreignCores` CPU cores on
 * average, the GPU was at most `idleGpu` % busy before our browser started, the OS reported no
 * power or thermal limit, and the reference workloads in the page (bench/harness/calibrate.ts)
 * ran within `cpu` / `gpu` of the best this run has seen (or of the quiet reference --strict takes).
 */
const CLEAN = { foreignCores: 0.5, idleGpu: 10, cpu: 0.10, gpu: 0.15, update: 0.30, updateMinMs: 0.2 };

/**
 * Best (lowest) reference times seen: the calibration workloads, and per engine, scene and resolution the
 * shared scene update in uncapped windows. The update is identical code in every engine and runs
 * on the page's main thread every frame, so it is an in-window probe of how fast that thread ran
 * (the calibration only sees the moments before and after the windows).
 */
interface Best { cpu: number; gpu: number; update: Record<string, number> }
const newBest = (): Best => ({ cpu: Infinity, gpu: Infinity, update: {} });
// Per engine: what the engine does on the same thread around the update (caches, memory traffic) changes its cost.
const updateKey = (r: Run): string => `${r.engine}|${r.scene}|${r.width}x${r.height}`;
const calMedian = (c: { cpuMs: number[]; gpuMs: number[] | null } | undefined, k: 'cpuMs' | 'gpuMs'): number => (c && c[k] ? median(c[k]!) : NaN);

/** Lowers the reference with this launch's calibration (only the fastest ever seen counts). */
function updateBest(best: Best, r: Run, includeCalibration = true): void {
  if (includeCalibration) {
    for (const c of [r.calibrationStart, r.calibrationEnd]) {
      const cpu = calMedian(c, 'cpuMs'), gpu = calMedian(c, 'gpuMs');
      if (Number.isFinite(cpu)) best.cpu = Math.min(best.cpu, cpu);
      if (Number.isFinite(gpu)) best.gpu = Math.min(best.gpu, gpu);
    }
  }
  const u = get(r, 'cpu.update.mean');
  if (r.mode === 'uncapped' && Number.isFinite(u)) best.update[updateKey(r)] = Math.min(best.update[updateKey(r)] ?? Infinity, u);
}

/** Why a launch is not clean (empty: clean). */
function dirtyReasons(r: Run, best: Best): string[] {
  const out: string[] = [];
  const m = r.machine ?? {};
  if (m.foreignCpu && m.foreignCpu.cores > CLEAN.foreignCores) out.push(`other processes used ${m.foreignCpu.cores} CPU cores (${m.foreignCpu.top.slice(0, 3).map((t: { command: string; cores: number }) => `${t.command} ${t.cores}`).join(', ')})`);
  if (m.idleGpuPercent !== null && m.idleGpuPercent !== undefined && m.idleGpuPercent > CLEAN.idleGpu) out.push(`GPU ${m.idleGpuPercent} % busy before the launch`);
  if (m.limits) out.push(`power: ${m.limits}`);
  if (m.linux) out.push(...linuxDirtyReasons(m.linux));
  const streamWindow = r.streaming?.window;
  if (streamWindow && streamWindow.seen < streamWindow.expected) {
    out.push(`stream displayed ${streamWindow.seen}/${streamWindow.expected} tiles during the measured windows`);
  }
  const worst = (k: 'cpuMs' | 'gpuMs'): number => Math.max(calMedian(r.calibrationStart, k), calMedian(r.calibrationEnd, k));
  const cpu = worst('cpuMs'), gpu = worst('gpuMs');
  if (Number.isFinite(cpu) && Number.isFinite(best.cpu) && cpu > best.cpu * (1 + CLEAN.cpu)) out.push(`CPU reference ${round((cpu / best.cpu - 1) * 100, 0)} % slow`);
  if (Number.isFinite(gpu) && Number.isFinite(best.gpu) && gpu > best.gpu * (1 + CLEAN.gpu)) out.push(`GPU reference ${round((gpu / best.gpu - 1) * 100, 0)} % slow`);
  const u = get(r, 'cpu.update.mean'), bu = best.update[updateKey(r)];
  if (r.mode === 'uncapped' && Number.isFinite(u) && bu >= CLEAN.updateMinMs && u > bu * (1 + CLEAN.update)) out.push(`shared scene update ${round((u / bu - 1) * 100, 0)} % slower than in this engine's best launch (main thread slowed during the window)`);
  return out;
}

/** The machine right now, over `seconds`: every process except this one counts. */
async function machineNow(seconds: number): Promise<{ quiet: boolean; reasons: string[]; foreignCores: number; top: { command: string; cores: number }[]; idleGpu: number | null; limits: string | null }> {
  const t0 = procTimes();
  const linux = process.platform === 'linux' ? startLinuxProbe() : null;
  await sleep(seconds * 1000);
  const f = foreignCpu(t0, procTimes(), '\0no-profile');
  const idleGpu = linux ? linux.idleGpuPercent() : await idleGpuSample();
  const telemetry = await linux?.finish();
  const limits = powerLimits();
  const reasons: string[] = [];
  if (f.cores > CLEAN.foreignCores) reasons.push(`other processes use ${f.cores} CPU cores (${f.top.slice(0, 3).map(t => `${t.command} ${t.cores}`).join(', ')})`);
  if (idleGpu !== null && idleGpu > CLEAN.idleGpu) reasons.push(`the GPU is ${idleGpu} % busy`);
  if (limits) reasons.push(`power: ${limits}`);
  if (telemetry) reasons.push(...linuxDirtyReasons(telemetry));
  return { quiet: reasons.length === 0, reasons, foreignCores: f.cores, top: f.top, idleGpu, limits };
}

/** Wait with Chrome closed so background work can finish before calibration or retry. */
async function waitForQuiet(seconds: number, sampleSeconds: number, note: (message: string) => void): Promise<Awaited<ReturnType<typeof machineNow>>> {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    const state = await machineNow(sampleSeconds);
    if (state.quiet) return state;
    const reason = state.reasons.join('; ');
    if (performance.now() >= deadline) throw new StopRun(`--strict: the machine did not become quiet within ${seconds} s: ${reason}`);
    note(`waiting for quiet: ${reason}`);
  }
}

// ---------------------------------------------------------------------------
// screenshot statistics (PNG decoding: tools/png.ts)

interface ShotStats { meanLuma: number; litFraction: number; thumb: number[] }

/** Mean luminance (0–255), fraction of pixels brighter than 12/255, and a 64×36 luminance thumbnail for comparisons. */
function shotStats(png: Buffer): ShotStats {
  const { width, height, rgb } = decodePng(png);
  let sum = 0, lit = 0;
  const TW = 64, TH = 36, thumb = new Float64Array(TW * TH), cnt = new Float64Array(TW * TH);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 3;
    const l = 0.2126 * rgb[o] + 0.7152 * rgb[o + 1] + 0.0722 * rgb[o + 2];
    sum += l; if (l > 12) lit++;
    const t = Math.min(TH - 1, Math.floor((y / height) * TH)) * TW + Math.min(TW - 1, Math.floor((x / width) * TW));
    thumb[t] += l; cnt[t]++;
  }
  const n = width * height;
  return { meanLuma: round(sum / n, 2), litFraction: round(lit / n, 4), thumb: Array.from(thumb, (v, i) => round(v / Math.max(1, cnt[i]), 1)) };
}

/** Mean absolute thumbnail difference and Pearson correlation against a reference shot. */
function compareThumbs(a: number[], b: number[]): { mad: number; corr: number } {
  const ma = mean(a), mb = mean(b);
  let mad = 0, sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < a.length; i++) {
    mad += Math.abs(a[i] - b[i]);
    sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2;
  }
  return { mad: round(mad / a.length, 2), corr: round(sab / Math.sqrt(saa * sbb || 1), 3) };
}

// ---------------------------------------------------------------------------
// build

async function vendorVersions(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const p of ['three', '@babylonjs/core', '@babylonjs/loaders', 'playcanvas', 'esbuild']) {
    out[p] = JSON.parse(await readFile(join(VENDOR, 'node_modules', p, 'package.json'), 'utf8')).version;
  }
  return out;
}

interface BundleJob { id: string; entry: string; outfile: string; tree?: BenchTree }

function renderBundle(id: string, tree?: BenchTree): BundleJob {
  return {
    id,
    entry: join(OUT, 'bench', 'adapters', `${id}.js`),
    outfile: join(tree?.output ?? OUT, 'bench', 'bundles', `${id}.js`),
    tree,
  };
}

async function buildSuite(parts: { render: boolean; physics: boolean; quality?: boolean; bundle?: boolean }): Promise<{ ms: number; warnings: string[]; bundleBytes: Record<string, number> }> {
  const t0 = performance.now();
  if (!(await stat(join(VENDOR, 'node_modules')).catch(() => null))) throw new Error('bench/.vendor is missing: run sh bench/fetch-vendors.sh');
  // build() prunes everything in outDir it did not emit, so bundles are written after it.
  const r = await build({ root: ENGINE_ROOT, outDir: OUT, dirs: ['src', 'shaders', 'bench'] });
  const warnings = [...r.warnings];
  const jobs = [
    ...(parts.bundle ? [renderBundle('zorza')] : []),
    ...(parts.render ? BUNDLES : []).map(id => renderBundle(id)),
    ...(parts.physics ? PHYSICS_BUNDLES : []).map(id => ({ id: `physics-${id}`, entry: join(OUT, 'bench', 'physics', 'entries', `${id}.js`), outfile: join(OUT, 'bench', 'bundles', `physics-${id}.js`) })),
    ...(parts.quality ? QUALITY_BUNDLES : []).map(id => ({ id: `quality-${id}`, entry: join(OUT, 'bench', 'quality', 'entries', `${id}.js`), outfile: join(OUT, 'bench', 'bundles', `quality-${id}.js`) })),
  ];
  const bundleBytes = await buildBundles(jobs, warnings);
  if (parts.physics) {
    // Havok's WebAssembly is a separate file, served next to its bundle.
    await writeFile(join(OUT, 'bench', 'bundles', 'HavokPhysics.wasm'), await readFile(join(VENDOR, 'node_modules/@babylonjs/havok/lib/esm/HavokPhysics.wasm')));
  }
  return { ms: Math.round(performance.now() - t0), warnings, bundleBytes };
}

async function buildBundles(jobs: readonly BundleJob[], warnings: string[]): Promise<Record<string, number>> {
  const esbuild = await import(pathToFileURL(join(VENDOR, 'node_modules/esbuild/lib/main.js')).href) as {
    build(o: Record<string, unknown>): Promise<{ warnings: { text: string }[] }>;
  };
  const bundleBytes: Record<string, number> = {};
  for (const { id, entry, outfile, tree } of jobs) {
    // Resolve the engines from bench/.vendor only. For three's WebGPU build, bare 'three'
    // (imported by the addons) is the WebGPU entry, as three's own WebGPU examples map it.
    const vendorResolve = {
      name: 'vendor',
      setup(b: { onResolve(o: { filter: RegExp }, cb: (args: { path: string; kind: string; importer: string; pluginData?: unknown }) => unknown): void; resolve(p: string, o: Record<string, unknown>): Promise<unknown> }) {
        if (tree) b.onResolve({ filter: /^\.{1,2}\// }, args => {
          const path = relative(OUT, resolve(dirname(args.importer), args.path));
          if (path.startsWith(`src${sep}`) || path.startsWith(`shaders${sep}`)) return { path: join(tree.output, path) };
        });
        b.onResolve({ filter: /^(three|@babylonjs\/|playcanvas|@dimforge\/|cannon-es|jolt-physics)/ }, async args => {
          if (args.pluginData === 'vendor') return undefined; // our own b.resolve below: let esbuild resolve it
          const path = id.endsWith('three-webgpu') && args.path === 'three' ? 'three/webgpu' : args.path;
          return b.resolve(path, { resolveDir: VENDOR, kind: args.kind, pluginData: 'vendor' });
        });
      },
    };
    if (!(await stat(entry).catch(() => null))) { warnings.push(`${id}: no adapter entry ${relative(ENGINE_ROOT, entry)}`); continue; }
    let res;
    try {
      res = await esbuild.build({
        entryPoints: [entry], outfile,
        bundle: true, format: 'esm', minify: true, target: 'es2022', platform: 'browser', legalComments: 'none',
        // Emscripten builds import node: modules on a Node-only branch.
        external: ['node:*'],
        logLevel: 'silent', plugins: [vendorResolve], conditions: ['production'],
      });
    } catch (e) { warnings.push(`${id}: bundle failed: ${(e as Error).message.split('\n').slice(0, 3).join(' ')}`); continue; }
    for (const w of res.warnings) warnings.push(`${id}: ${w.text}`);
    bundleBytes[id] = (await stat(outfile)).size;
  }
  return bundleBytes;
}

async function buildEngineTrees(skip: boolean, bundles: boolean): Promise<void> {
  for (const tree of engineTrees.values()) {
    const source = await stat(join(tree.root, 'src', 'engine.ts')).catch(() => null);
    if (!source?.isFile()) throw new Error(`--zorza-tree ${tree.name} does not contain src/engine.ts: ${tree.root}`);
    const engineHash = await hashTree(['src', 'shaders'], tree.root);
    const infoFile = join(tree.output, 'build-info.json');
    if (skip) {
      const info = JSON.parse(await readFile(infoFile, 'utf8').catch(() => '{}')) as Partial<BenchBuild>;
      if (info.engineHash !== engineHash || typeof info.builtAt !== 'string') {
        throw new Error(`--skip-build cannot find the current build for ${tree.name} (${engineHash})`);
      }
      tree.build = { engineHash, builtAt: info.builtAt };
    } else {
      const result = await build({ root: tree.root, outDir: tree.output, dirs: ['src', 'shaders'] });
      if (bundles) await buildBundles([renderBundle('zorza', tree)], result.warnings);
      for (const warning of result.warnings) console.warn(`bench: ${tree.name} build warning: ${warning}`);
      tree.build = { engineHash, builtAt: new Date().toISOString() };
      await writeFile(infoFile, JSON.stringify(tree.build));
    }
    console.log(`bench: ${tree.name} tree ${engineHash}`);
  }
}

async function measureBundles(engines: readonly string[]): Promise<Run[]> {
  const sizesByFile = new Map<string, Awaited<ReturnType<typeof bundleSizes>>>();
  const runs: Run[] = [];
  for (const engine of engines) {
    if (engine === 'null') continue;
    const tree = treeOf(engine);
    const id = engineBuild(engine.split(':')[0]);
    if (id !== 'zorza' && !BUNDLES.includes(id)) throw new Error(`no render bundle for ${engine}`);
    const file = renderBundle(id, tree).outfile;
    let bundle = sizesByFile.get(file);
    if (bundle === undefined) {
      bundle = await bundleSizes(file).catch((err: Error) => {
        throw new Error(`cannot measure ${engine} bundle at ${file}: ${err.message}. Build with --scenes bundle.`);
      });
      sizesByFile.set(file, bundle);
    }
    runs.push({ engine, scene: 'bundle', width: 0, height: 0, rep: 0, ok: true, bundle,
      engineTree: tree?.name, ...(tree?.build ?? currentBuild) });
  }
  return runs;
}

// ---------------------------------------------------------------------------
// server: bench/.out at /, bench/.data at /data/, bench/.models at /models/, cross-origin isolated, no caching

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png',
  '.glb': 'model/gltf-binary', '.bin': 'application/octet-stream', '.wasm': 'application/wasm', '.css': 'text/css',
};

async function startBenchServer(): Promise<{ port: number; close(): Promise<void>; bytes(): number }> {
  let bytes = 0;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { path = url.pathname; }
    const tree = path.startsWith('/trees/') ? benchTreeRequest(path, engineTrees, OUT) : undefined;
    if (tree === null) { res.writeHead(404); res.end(); return; }
    const [root, rel] = tree ? [tree.root, tree.path]
      : path.startsWith('/data/') ? [DATA, path.slice(6)] : path.startsWith('/models/') ? [MODELS, path.slice(8)] : [OUT, path.slice(1)];
    const file = resolve(root, rel);
    const info = file.startsWith(root + sep) ? await stat(file).catch(() => null) : null;
    if (!info?.isFile()) { res.writeHead(path === '/favicon.ico' ? 204 : 404); res.end(); return; }
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Length': String(info.size),
      'Cache-Control': 'no-store', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    bytes += info.size;
    createReadStream(file).pipe(res);
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', () => ok()));
  return {
    port: (server.address() as { port: number }).port,
    bytes: () => bytes,
    close: () => new Promise<void>(ok => { server.closeAllConnections(); server.close(() => ok()); }),
  };
}

// ---------------------------------------------------------------------------
// Chrome over the DevTools protocol (the approach of tools/shot.ts)

interface CdpMessage { id?: number; method?: string; params?: any; result?: any; error?: { message: string }; sessionId?: string }

class Cdp {
  ws: WebSocket;
  nextId = 0;
  pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void; method: string }>();
  listeners = new Set<(m: CdpMessage) => void>();
  /** Set when the browser went away: every later call fails at once instead of waiting forever. */
  closed = false;
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data)) as CdpMessage;
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.fail(new Error(`${p.method}: ${msg.error.message}`)); else p.ok(msg.result ?? {});
      } else for (const l of this.listeners) l(msg);
    };
    ws.onclose = () => { this.closed = true; for (const p of this.pending.values()) p.fail(new Error(`${p.method}: DevTools connection closed`)); this.pending.clear(); };
  }
  static connect(url: string): Promise<Cdp> {
    return new Promise((ok, fail) => { const ws = new WebSocket(url); ws.onopen = () => ok(new Cdp(ws)); ws.onerror = () => fail(new Error(`cannot connect to ${url}`)); });
  }
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`${method}: DevTools connection closed`));
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((ok, fail) => this.pending.set(id, { ok, fail, method }));
  }
  on(fn: (m: CdpMessage) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

interface Browser { proc: ChildProcess; cdp: Cdp; profile: string; version: string; flags: string[]; cpuList?: string }

/** Profiles of the Chrome instances this process started (a crashed instance can leave helpers behind). */
const ourProfiles = new Set<string>();

/**
 * Kills every process whose command line names one of our Chrome profiles (or only `profile`):
 * a browser that crashed or was killed can leave its GPU or renderer process running, still
 * holding the GPU while the next launch is measured. Returns how many it killed.
 */
function killStrays(profile?: string): number {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' });
  const targets = profile ? [profile] : [...ourProfiles];
  if (!targets.length) return 0;
  let n = 0;
  for (const line of (ps.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) === process.pid || !targets.some(t => m[2].includes(t))) continue;
    try { process.kill(Number(m[1]), 'SIGKILL'); n++; } catch { /* already gone */ }
  }
  return n;
}

/** Pids of the GPU processes of one Chrome instance (fault injection). */
function gpuProcesses(profile: string): number[] {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' });
  return (ps.stdout ?? '').split('\n').map(l => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m && m[2].includes(profile) && m[2].includes('--type=gpu-process')).map(m => Number(m[1]));
}

async function waitForLaunch(command: string | undefined): Promise<void> {
  if (command === undefined) return;
  for (let attempt = 0; ; attempt++) {
    const ready = await new Promise<boolean>((resolve, reject) => {
      const gate = spawn('sh', ['-c', command], { stdio: 'ignore' });
      gate.once('error', reject);
      gate.once('exit', code => resolve(code === 0));
    });
    if (ready) return;
    if (attempt % 12 === 0) console.log(`bench: waiting to launch (${command})`);
    await sleep(5000);
  }
}

async function launchChrome(width: number, height: number, uncapped: boolean, beforeSpawn?: () => Promise<void>): Promise<Browser> {
  await waitForLaunch(launchOptions.when);
  await beforeSpawn?.();
  const profile = await mkdtemp(join(tmpdir(), 'zorza-bench-'));
  ourProfiles.add(profile);
  const flags = [
    ...(CHROME_HEADLESS ? ['--headless=new'] : []), `--window-size=${width},${height}`, '--force-device-scale-factor=1', '--hide-scrollbars', '--mute-audio',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    // Unquantised WebGPU timestamps (otherwise rounded to 100 µs); no other effect on rendering.
    '--enable-webgpu-developer-features',
    ...(uncapped ? ['--disable-gpu-vsync', '--disable-frame-rate-limit'] : []),
    ...CHROME_FLAGS,
  ];
  const args = [
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--disable-component-update', '--metrics-recording-only', '--password-store=basic',
    '--use-mock-keychain', ...flags, 'about:blank',
  ];
  const cpuList = launchOptions.cpuList;
  const proc = cpuList === undefined
    ? spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    : spawn('taskset', ['--cpu-list', cpuList, CHROME, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let spawnError: Error | undefined;
  proc.once('error', error => { spawnError = error; });
  let err = '';
  // setEncoding decodes across reads, so a character split between two reads survives.
  proc.stderr?.setEncoding('utf8').on('data', (d: string) => { err = (err + d).slice(-8000); });
  try {
    for (let i = 0; i < 300; i++) {
      if (spawnError || proc.exitCode !== null || proc.signalCode !== null) break;
      const text = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      if (text.includes('\n')) {
        const [port, path] = text.trim().split('\n');
        const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
        const version = (await cdp.send('Browser.getVersion')).product as string;
        const status = cpuList === undefined ? '' : await readFile(`/proc/${proc.pid}/status`, 'utf8').catch(() => '');
        const effectiveCpuList = /^Cpus_allowed_list:[ \t]*(.+)$/m.exec(status)?.[1];
        return { proc, cdp, profile, version, flags, cpuList: effectiveCpuList ?? cpuList };
      }
      await sleep(50);
    }
    throw new Error(`Chrome did not start\n${spawnError?.message ?? err}`);
  } catch (error) {
    proc.kill('SIGKILL');
    await cleanChromeProfile(profile);
    throw error;
  }
}

async function closeChrome(b: Browser): Promise<void> {
  b.cdp.send('Browser.close').catch(() => {});
  if (b.proc.exitCode === null && b.proc.signalCode === null) await Promise.race([new Promise(ok => b.proc.once('exit', ok)), sleep(4000, undefined, { ref: false })]);
  if (b.proc.exitCode === null && b.proc.signalCode === null) b.proc.kill('SIGKILL');
  await cleanChromeProfile(b.profile);
}

async function cleanChromeProfile(profile: string): Promise<void> {
  // Helpers of a crashed or killed browser can outlive it.
  killStrays(profile);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
  ourProfiles.delete(profile);
}

interface Page {
  session: string;
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  evaluate<T = any>(expr: string, timeoutMs?: number): Promise<T>;
  errors: string[];
  close(): Promise<void>;
}

async function openPage(b: Browser, url: string, width: number, height: number): Promise<Page> {
  const { targetId } = await b.cdp.send('Target.createTarget', { url: 'about:blank' });
  const session = (await b.cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId as string;
  const errors: string[] = [];
  b.cdp.on(m => {
    if (m.sessionId !== session) return;
    if (m.method === 'Runtime.exceptionThrown') errors.push(String(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 1500));
    else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'assert')) errors.push(m.params.args.map((a: any) => a.value ?? a.description ?? '').join(' ').slice(0, 1500));
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`${m.params.entry.source}: ${m.params.entry.text}`.slice(0, 1500));
  });
  const send = (method: string, params: Record<string, unknown> = {}): Promise<any> => b.cdp.send(method, params, session);
  await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression: string, timeoutMs = 600000): Promise<any> => {
    const r = await Promise.race([
      send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }),
      // Unreferenced, so a pending timeout never keeps the process alive after the run.
      sleep(timeoutMs, undefined, { ref: false }).then(() => { throw new Error(`evaluate timed out after ${timeoutMs} ms: ${expression.slice(0, 80)}`); }),
    ]);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Page.navigate', { url });
  const close = async (): Promise<void> => { await b.cdp.send('Target.closeTarget', { targetId }); };
  return { session, send, evaluate, errors, close };
}

async function waitReady(p: Page, timeoutMs: number, onPoll?: () => Promise<void>): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const s = await p.evaluate<{ ready: boolean; error: string | null } | null>('globalThis.__bench ? { ready: __bench.ready, error: __bench.error } : null', 10000).catch(() => null);
    if (s?.error) throw new Error(`page error: ${s.error}`);
    if (s?.ready) return;
    if (p.errors.length && Date.now() - t0 > 2000 && !s) throw new Error(`page errors before ready: ${p.errors.join(' | ')}`);
    if (Date.now() - t0 > timeoutMs) throw new Error(`not ready after ${timeoutMs / 1000} s`);
    if (onPoll) await onPoll(); else await sleep(100);
  }
}

async function heapUsage(p: Page, gc: boolean): Promise<{ used: number; backing: number }> {
  if (gc) await p.send('HeapProfiler.collectGarbage');
  const h = await p.send('Runtime.getHeapUsage');
  return { used: h.usedSize, backing: h.backingStorageSize ?? 0 };
}

/** Captures the page; writes the PNG only when `file` is given (the statistics are always computed). */
async function screenshot(p: Page, width: number, height: number, file: string | null): Promise<ShotStats> {
  const shot = await p.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 }, captureBeyondViewport: false });
  const png = Buffer.from(shot.data, 'base64');
  if (file) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, png);
  }
  return shotStats(png);
}

/** Traces the renderer's GC events (devtools.timeline MinorGC / MajorGC) around `body`. */
async function traceGc(b: Browser, body: () => Promise<void>): Promise<{ minor: number; major: number; gcMs: number; reclaimed: number; events: number; types: Record<string, number> }> {
  await b.cdp.send('Tracing.start', {
    traceConfig: { includedCategories: ['devtools.timeline', 'v8', 'disabled-by-default-devtools.timeline'], recordMode: 'recordAsMuchAsPossible' },
    transferMode: 'ReturnAsStream',
  });
  await body();
  const done = new Promise<string>(ok => { const off = b.cdp.on(m => { if (m.method === 'Tracing.tracingComplete') { off(); ok(m.params.stream); } }); });
  await b.cdp.send('Tracing.end');
  const handle = await done;
  // Decoded once, whole: a base64 chunk can end inside a multi-byte character.
  const parts: Buffer[] = [];
  for (;;) {
    const r = await b.cdp.send('IO.read', { handle, size: 1 << 22 });
    parts.push(Buffer.from(r.data, r.base64Encoded ? 'base64' : 'utf8'));
    if (r.eof) break;
  }
  await b.cdp.send('IO.close', { handle });
  const trace = JSON.parse(Buffer.concat(parts).toString('utf8'));
  const events: any[] = Array.isArray(trace) ? trace : trace.traceEvents ?? [];
  const renderers = new Set<number>();
  for (const e of events) if (e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain') renderers.add(e.pid);
  let minor = 0, major = 0, gcMs = 0, reclaimed = 0, n = 0;
  const types: Record<string, number> = {};
  for (const e of events) {
    if (!renderers.has(e.pid) || (e.name !== 'MinorGC' && e.name !== 'MajorGC')) continue;
    if (e.ph !== 'X' && e.ph !== 'B') continue;
    const t = `${e.name}:${e.args?.type ?? e.args?.data?.type ?? '?'}`;
    types[t] = (types[t] ?? 0) + 1;
    n++;
    if (e.name === 'MinorGC') minor++; else major++;
    gcMs += (e.dur ?? 0) / 1000;
    const before = e.args?.usedHeapSizeBefore, after = e.args?.usedHeapSizeAfter ?? e.args?.data?.usedHeapSizeAfter;
    if (typeof before === 'number' && typeof after === 'number') reclaimed += before - after;
  }
  return { minor, major, gcMs: round(gcMs, 2), reclaimed, events: n, types };
}

// ---------------------------------------------------------------------------
// one run

interface RunSpec {
  engine: string; scene: string; width: number; height: number; mode: 'capped' | 'uncapped'; rep: number; heap: boolean; shotFile: string | null;
  censusEnabled?: boolean;
  /** 0 for the first launch of this cell, then 1, 2, … for retries. */
  attempt?: number;
}

interface PhaseResult {
  frames: number;
  update: number[];
  sync: number[];
  render: number[];
  stamps: number[];
  wallMs: number;
  gpu: { span: number[]; busy?: number[]; sum: number[]; skipped: number; skippedReasons?: unknown; passes: number; passFrame?: unknown } | null;
  gpuApi?: { getCurrentTexture: number[]; queueSubmit: number[]; getCurrentTextureCalls: number; queueSubmitCalls: number } | null;
}

function summarizeCpu(r: PhaseResult): Record<string, unknown> {
  const engine = r.sync.map((s, i) => s + r.render[i]);
  const summary = { update: dist(r.update), sync: dist(r.sync), render: dist(r.render), engine: dist(engine) };
  const api = r.gpuApi;
  if (!api) return summary;
  return {
    ...summary,
    engineWithoutGpuApi: dist(engine.map((ms, i) => Math.max(0, ms - api.getCurrentTexture[i] - api.queueSubmit[i]))),
    gpuApi: {
      getCurrentTexture: dist(api.getCurrentTexture), queueSubmit: dist(api.queueSubmit),
      getCurrentTextureCalls: api.getCurrentTextureCalls, queueSubmitCalls: api.queueSubmitCalls,
    },
  };
}

function summarizeIntervals(r: PhaseResult): Record<string, unknown> {
  const iv = r.stamps.slice(1).map((t, i) => t - r.stamps[i]);
  const dropped = iv.filter(v => v > 1.5 * (1000 / 60)).length;
  const span = r.stamps[r.stamps.length - 1] - r.stamps[0];
  return { ...dist(iv), dropped, fps: round(((r.stamps.length - 1) / span) * 1000, 2), msPerFrame: round(span / (r.stamps.length - 1), 4) };
}

function summarizeGpu(r: PhaseResult): Record<string, unknown> | null {
  if (!r.gpu || (r.gpu.span.length === 0 && r.gpu.skipped === 0)) return null;
  return {
    span: dist(r.gpu.span), busy: r.gpu.busy ? dist(r.gpu.busy) : null, passSum: dist(r.gpu.sum),
    samples: r.gpu.span.length, skipped: r.gpu.skipped, skippedReasons: r.gpu.skippedReasons,
    passesPerFrame: r.gpu.passes, passFrame: r.gpu.passFrame ?? null,
  };
}

// ---------------------------------------------------------------------------
// validity: every measured window must prove it rendered the scene

/** Same frame index, same engine: thumbnails must agree this closely (luma 0–255 on a 64×36 thumbnail). */
const AGREE = { corr: 0.98, mad: 3 };
/** Fewer lit pixels than this is a blank frame. */
const MIN_LIT = 0.02;

/** Frame at the shot index of this engine × scene × resolution from its first valid launch: later launches must match it. */
const referenceThumbs = new Map<string, number[]>();

/** Fault injection for testing the harness itself (--inject-fault kill-browser@N,kill-gpu@M): N counts launches from 1. */
const faults = new Map<number, string>();
let launchCount = 0;

/** A deliberate stop (--strict on a busy machine, bad options): printed as a message, not a stack trace. */
class StopRun extends Error {}

class InvalidRun extends Error {
  kind: string;
  constructor(kind: string, message: string) { super(message); this.kind = kind; }
}

function failureKind(message: string): string {
  if (/DevTools connection closed|Target closed|cannot connect|did not start/.test(message)) return 'browser-crash';
  if (/timed out|not ready after/.test(message)) return 'timeout';
  if (/canvas is/.test(message)) return 'canvas';
  return 'error';
}

async function checkHealth(p: Page, where: string): Promise<Record<string, unknown>> {
  const h = await p.evaluate<{ deviceLost: string | null; contextLost: number; gpuErrors: number; lastGpuError: string | null; frame: number }>('__bench.health()', 30000);
  if (h.deviceLost) throw new InvalidRun('device-lost', `GPU device lost ${where}: ${h.deviceLost}`);
  if (h.contextLost) throw new InvalidRun('context-lost', `WebGL context lost ${where}`);
  if (p.errors.length) throw new InvalidRun('page-error', `page error ${where}: ${p.errors[0].split('\n')[0].slice(0, 300)}`);
  return h;
}

function checkLit(spec: RunSpec, shot: ShotStats, what: string): void {
  if (spec.engine !== 'null' && shot.litFraction < MIN_LIT) throw new InvalidRun('blank', `blank frame: ${(shot.litFraction * 100).toFixed(2)} % of pixels lit ${what}`);
}

interface StreamProgress {
  at: number;
  tiles: { tile: number; readyAt?: number; firstFrame?: number; error?: string }[];
  resources: { bytes: number }[];
}

async function runOne(spec: RunSpec, port: number, frames: Frames, referenceSmMHz?: SmClocks): Promise<Record<string, unknown>> {
  const stream: { STREAM_SHOT: number; STREAM_TILE_COUNT: number; STREAM_TILE_FRAMES: number } | null = isStreamScene(spec.scene)
    ? await import(pathToFileURL(join(BENCH, 'shared', 'stream-scene.ts')).href) : null;
  if (stream) frames = { ...frames, shot: stream.STREAM_SHOT };
  const probe = trackMachine(referenceSmMHz);
  const bg = backgroundLoad();
  const tree = treeOf(spec.engine);
  const record: Record<string, unknown> = { ...spec, background: bg, machine: probe.data,
    engineTree: tree?.name, ...(tree?.build ?? currentBuild) };
  record.straysKilled = killStrays();
  const launch = ++launchCount;
  const key = `${spec.engine}|${spec.scene}|${spec.width}x${spec.height}`;
  let b: Browser | undefined;
  let probeFinished = false;
  try {
    b = await launchChrome(spec.width, spec.height, spec.mode === 'uncapped', async () => {
      record.startedAt = new Date().toISOString();
      await probe.start();
    });
    record.chrome = { version: b.version, flags: b.flags, cpuList: b.cpuList };
    const url = benchPageUrl(port, spec.engine, spec.scene, spec.width, spec.height);
    const p = await openPage(b, url, spec.width, spec.height);
    await waitReady(p, 300000);
    const state = await p.evaluate('({ setup: __bench.setup, info: __bench.info, canvas: __bench.canvas, coi: __bench.crossOriginIsolated, gpuTimer: __bench.gpuTimer })');
    record.setup = state.setup; record.infoAtStart = state.info; record.canvas = state.canvas;
    record.crossOriginIsolated = state.coi; record.gpuTimer = state.gpuTimer;
    if (state.canvas?.width !== spec.width || state.canvas?.height !== spec.height) throw new Error(`canvas is ${state.canvas?.width}x${state.canvas?.height}, not ${spec.width}x${spec.height}`);
    probe.mark('reference');
    record.calibrationStart = await p.evaluate('__bench.calibrate()', 60000);
    probe.mark('setup');
    // Both modes stop at the same frame index first and photograph it: the state there is a
    // function of the frame index, so the picture must match this engine's earlier launches.
    await p.evaluate(`__bench.runTo(${frames.shot})`);
    const [baseScene, sceneVariants] = spec.scene.split(':');
    const verifyChurn = baseScene === 'churn' && spec.engine !== 'null';
    const verifyS5 = baseScene === 'particles' && spec.engine !== 'null';
    const soft = new URLSearchParams(sceneVariants).get('soft') !== '0';
    if (verifyChurn) {
      record.churnAtShot = await p.evaluate(`__bench.verifyChurn(${frames.shot})`);
    }
    if (verifyS5) {
      record.particlesAtShot = await p.evaluate(`__bench.verifyS5(${frames.shot}, ${soft})`);
    }
    const start = await screenshot(p, spec.width, spec.height, spec.shotFile);
    record.shot = { file: spec.shotFile ? relative(ENGINE_ROOT, spec.shotFile) : null, frame: frames.shot, ...start };
    if (spec.mode === 'capped') record.infoAtShot = await p.evaluate('__bench.info === null ? null : __bench.info');
    await checkHealth(p, `before frame ${frames.shot}`);
    checkLit(spec, start, `at frame ${frames.shot}`);
    const ref = referenceThumbs.get(key);
    if (ref && spec.engine !== 'null') {
      const c = compareThumbs(start.thumb, ref);
      record.agreement = c;
      if (c.corr < AGREE.corr || c.mad > AGREE.mad) throw new InvalidRun('mismatch', `frame ${frames.shot} differs from this engine's frame ${frames.shot} in an earlier launch (corr ${c.corr}, MAD ${c.mad})`);
    }
    const fault = faults.get(launch);
    if (fault) {
      // Test aid: the failure the harness must survive, injected after the first frame was photographed.
      record.injectedFault = fault;
      if (fault === 'kill-browser') b.proc.kill('SIGKILL');
      else for (const pid of gpuProcesses(b.profile)) process.kill(pid, 'SIGKILL');
      await sleep(500);
    }
    probe.mark('cpu');
    const cpu = await p.evaluate<PhaseResult>(`__bench.run(${frames.cpu}, { api: true })`);
    probe.mark('setup');
    record.cpu = summarizeCpu(cpu);
    record.intervals = summarizeIntervals(cpu);
    await checkHealth(p, 'after the CPU window');
    probe.mark('gpu');
    const gpu = await p.evaluate<PhaseResult>(`__bench.run(${frames.gpu}, { gpu: true })`);
    probe.mark('setup');
    record.gpu = summarizeGpu(gpu);
    record.health = await checkHealth(p, 'after the GPU window');
    if (stream) {
      const { STREAM_TILE_COUNT, STREAM_TILE_FRAMES } = stream;
      const measured = await p.evaluate<StreamProgress>('__bench.streaming()');
      const window = {
        at: measured.at, expected: STREAM_TILE_COUNT, requested: measured.tiles.length,
        ready: measured.tiles.filter(tile => tile.readyAt !== undefined).length,
        seen: measured.tiles.filter(tile => tile.firstFrame !== undefined).length,
      };
      record.streaming = { ...measured, window };
      if (window.requested !== STREAM_TILE_COUNT) {
        throw new InvalidRun('page-error', `stream requested ${window.requested}/${STREAM_TILE_COUNT} tiles during the measured windows`);
      }
      // An uncapped window can end before asynchronous imports finish. Preserve its
      // measured coverage and verify the completed flight outside the timing windows.
      const lastFrame = STREAM_TILE_COUNT * STREAM_TILE_FRAMES - 1;
      const settled = await p.evaluate<StreamProgress>(`__bench.renderAt(${lastFrame}).then(() => __bench.streaming())`, 300000);
      const failures = settled.tiles.filter(tile => tile.error !== undefined);
      const ready = settled.tiles.filter(tile => tile.readyAt !== undefined).length;
      const seen = settled.tiles.filter(tile => tile.firstFrame !== undefined).length;
      record.streaming = { ...settled, window, ready, seen };
      if (failures.length) throw new InvalidRun('page-error', `stream tile ${failures[0].tile}: ${failures[0].error}`);
      if (ready !== STREAM_TILE_COUNT || settled.tiles.at(-1)?.firstFrame === undefined) {
        throw new InvalidRun('page-error', `stream incomplete: ${ready}/${STREAM_TILE_COUNT} prepared, ${seen} drawn`);
      }
      if (spec.engine !== 'null' && settled.resources.filter(asset => asset.bytes > 0).length !== STREAM_TILE_COUNT) {
        throw new InvalidRun('page-error', `expected ${STREAM_TILE_COUNT} streamed file requests with response bytes`);
      }
      const lastShot = await screenshot(p, spec.width, spec.height, null);
      checkLit(spec, lastShot, 'at the end of the stream');
      record.streamLast = { frame: lastFrame, meanLuma: lastShot.meanLuma, litFraction: lastShot.litFraction };
      const streamHealth = await checkHealth(p, 'after the completed stream');
      if (Number(streamHealth.gpuErrors) > 0) throw new InvalidRun('page-error', String(streamHealth.lastGpuError ?? 'GPU error in stream'));
    }
    if (spec.heap) {
      const h0 = await heapUsage(p, true);
      let h1 = h0;
      const gc = await traceGc(b, async () => {
        probe.mark('heap');
        await p.evaluate(`__bench.run(${frames.heap}, { summary: true }).then(() => 0)`);
        probe.mark('setup');
        h1 = await heapUsage(p, false);
      });
      const h2 = await heapUsage(p, true);
      const allocated = (h1.used - h0.used) + gc.reclaimed;
      record.heap = {
        frames: frames.heap, before: h0, endNoGc: h1, afterGc: h2,
        allocatedBytesPerFrame: round(allocated / frames.heap, 1),
        retainedGrowthBytes: (h2.used + h2.backing) - (h0.used + h0.backing),
        gc,
        note: 'allocated = (used at end, no GC − used at start after forced GC) + bytes reclaimed by traced GCs; retained = (JS heap + ArrayBuffer backing stores) after forced GC, end − start',
      };
      await checkHealth(p, 'after the heap window');
    }
    record.info = await p.evaluate('__bench.adapterInfo ? __bench.adapterInfo() : __bench.info');
    // After every window: render the photographed frame index again and compare. A device that
    // died, a context that was lost or an engine that stopped drawing cannot produce it.
    await p.evaluate(`__bench.renderAt(${frames.shot})`);
    if (verifyChurn) {
      record.churnReplay = await p.evaluate(`__bench.verifyChurn(${frames.shot}, true)`);
    }
    if (verifyS5) {
      record.particlesReplay = await p.evaluate(`__bench.verifyS5(${frames.shot}, ${soft})`);
    }
    const end = await screenshot(p, spec.width, spec.height, null);
    await checkHealth(p, 'at the end');
    checkLit(spec, end, `when frame ${frames.shot} was rendered again after the windows`);
    if (spec.engine !== 'null') {
      const c = compareThumbs(end.thumb, start.thumb);
      record.endCheck = { meanLuma: end.meanLuma, litFraction: end.litFraction, ...c };
      if (c.corr < AGREE.corr || c.mad > AGREE.mad) throw new InvalidRun('mismatch', `frame ${frames.shot} rendered again after the windows differs from the one before them (corr ${c.corr}, MAD ${c.mad})`);
    }
    probe.mark('reference');
    record.calibrationEnd = await p.evaluate('__bench.calibrate()', 60000);
    probe.mark('setup');
    if (spec.censusEnabled) {
      await probe.finish(b.profile);
      probeFinished = true;
      await p.close();
      const censusPage = await openPage(b, url + '&census=1', spec.width, spec.height);
      await waitReady(censusPage, 300000);
      await censusPage.evaluate(`__bench.runTo(${frames.shot})`);
      await censusPage.send('HeapProfiler.collectGarbage');
      record.census = await censusPage.evaluate('__bench.census()');
      const censusHealth = await checkHealth(censusPage, 'after the census');
      if (Number(censusHealth.gpuErrors) > 0) throw new InvalidRun('page-error', String(censusHealth.lastGpuError ?? 'GPU error in census'));
    }
    record.errors = p.errors.slice(0, 20);
    record.ok = true;
    if (!ref && spec.engine !== 'null') referenceThumbs.set(key, start.thumb);
  } catch (e) {
    record.ok = false;
    record.error = (e as Error).message.slice(0, 3000);
    record.failure = e instanceof InvalidRun ? e.kind : failureKind(record.error as string);
  } finally {
    if (!probeFinished) await probe.finish(b?.profile);
    if (b) await closeChrome(b);
  }
  if (!record.ok) {
    // A failed launch is never a figure: whatever it measured moves out of the fields the report reads.
    const discarded: Record<string, unknown> = {};
    for (const f of ['cpu', 'intervals', 'gpu', 'heap']) if (record[f] && typeof record[f] === 'object') { discarded[f] = record[f]; delete record[f]; }
    record.discarded = discarded;
  }
  return record;
}

/** Runs one cell, retrying a failed launch up to `retries` times; a cell that never succeeds is recorded as failed. */
async function runCell(spec: RunSpec, port: number, frames: Frames, retries: number, log: (m: string) => void, referenceSmMHz?: SmClocks): Promise<Record<string, unknown>> {
  const failed: Record<string, unknown>[] = [];
  for (let attempt = 0; attempt <= retries; attempt++) {
    const r = await runOne({ ...spec, attempt }, port, frames, referenceSmMHz);
    if (r.ok) {
      if (failed.length) r.failedAttempts = failed.map(f => ({ failure: f.failure, error: f.error, startedAt: f.startedAt, machine: f.machine, discarded: f.discarded }));
      return r;
    }
    failed.push(r);
    log(`launch failed (${r.failure}): ${String(r.error).split('\n')[0].slice(0, 200)}${attempt < retries ? ' — retrying' : ''}`);
    // The same failure twice in a row is deterministic (an engine limit, not a crash): stop retrying.
    const prev = failed[failed.length - 2];
    if (prev && prev.failure === r.failure && String(prev.error).slice(0, 80) === String(r.error).slice(0, 80) && r.failure !== 'browser-crash' && r.failure !== 'device-lost') break;
    // Give a crashed GPU process time to go away before the next launch.
    if (r.failure === 'browser-crash' || r.failure === 'device-lost') await sleep(3000);
  }
  const last = failed[failed.length - 1];
  return { ...last, attempts: failed.length, failedAttempts: failed.map(f => ({ failure: f.failure, error: f.error, startedAt: f.startedAt, machine: f.machine, discarded: f.discarded })), error: `failed in ${failed.length} launch(es); last: ${last.error}` };
}

/** Quiet reference for the calibration workloads (--strict): the empty page, three calibrations, the best of them. */
type QuietReference = { best: Best; smMHz?: SmClocks };
async function referenceCalibration(port: number): Promise<QuietReference | { reason: string }> {
  const probe = trackMachine();
  const best = newBest();
  let b: Browser | undefined;
  try {
    b = await launchChrome(800, 600, false, probe.start);
    const p = await openPage(b, `http://127.0.0.1:${port}/bench/pages/index.html?${specQuery('null', 'static10k')}&w=800&h=600`, 800, 600);
    await waitReady(p, 120000);
    probe.mark('reference');
    for (let i = 0; i < 3; i++) updateBest(best, { calibrationStart: await p.evaluate('__bench.calibrate()', 60000) });
  } finally {
    await probe.finish(b?.profile);
    if (b) await closeChrome(b);
  }
  const dirty = dirtyReasons({ machine: probe.data }, best);
  if (dirty.length) return { reason: `--strict: quiet reference was dirty: ${dirty.join('; ')}` };
  const smMHz = probe.data.linux ? workingSmClocks(probe.data.linux.gpu.samples) : undefined;
  return { best, smMHz };
}

/** A dirty reference never supplies a timing. Retry only before the first measured launch. */
export async function collectQuietReference(
  measure: () => Promise<QuietReference | { reason: string }>,
  deadline: number,
  waitToRetry: (reason: string, remainingSeconds: number) => Promise<void>,
): Promise<QuietReference> {
  for (;;) {
    const sample = await measure();
    if ('best' in sample) return sample;
    const remaining = (deadline - performance.now()) / 1000;
    if (remaining <= 0) throw new StopRun(sample.reason);
    await waitToRetry(sample.reason, remaining);
    if (performance.now() >= deadline) throw new StopRun(sample.reason);
  }
}

interface GpuAdapter { vendor: string; architecture: string; description: string; fallback: boolean }
/** The adapter this run measured on (set once, before the first cell). */
let runGpu: GpuAdapter | null = null;

/**
 * The adapter the empty page gets, checked once before any cell runs. A software adapter
 * (SwiftShader, what headless Chrome offers on Linux; tools/chrome.ts) renders every scene on the
 * CPU, so none of its timings is a result: the run stops here.
 */
async function gpuAdapter(port: number, beforeSpawn?: () => Promise<void>): Promise<GpuAdapter | null> {
  const b = await launchChrome(800, 600, false, beforeSpawn);
  try {
    const p = await openPage(b, `http://127.0.0.1:${port}/bench/pages/index.html?${specQuery('null', 'static10k')}&w=800&h=600`, 800, 600);
    await waitReady(p, 120000);
    return await p.evaluate<GpuAdapter | null>(ADAPTER_PROBE, 30000);
  } finally { await closeChrome(b); }
}

interface LoadSpec {
  engine: string;
  scene: LoadScene;
  rep: number;
  width: number;
  height: number;
  shotFile: string;
  file: string;
  assets: Record<string, number>;
}

async function runLoad(spec: LoadSpec, port: number, referenceSmMHz?: SmClocks): Promise<Run> {
  const { engine, scene, rep, width, height, shotFile, file, assets } = spec;
  const probe = trackMachine(referenceSmMHz);
  const tree = treeOf(engine);
  const record: Run = { engine, scene, width, height, rep, file, assets, background: backgroundLoad(),
    machine: probe.data, engineTree: tree?.name, ...(tree?.build ?? currentBuild) };
  let b: Browser | undefined;
  try {
    b = await launchChrome(width, height, false, async () => {
      record.startedAt = new Date().toISOString();
      await probe.start();
    });
    record.chrome = { version: b.version, flags: b.flags, cpuList: b.cpuList };
    const url = `${benchPageUrl(port, engine, scene, width, height)}&file=${encodeURIComponent(file)}`;
    let peak = 0, samples = 0;
    probe.mark('load');
    const p = await openPage(b, url, width, height);
    await waitReady(p, 300000, async () => {
      const h = await p.send('Runtime.getHeapUsage').catch(() => null);
      if (h) { peak = Math.max(peak, h.usedSize + (h.backingStorageSize ?? 0)); samples++; }
      await sleep(20);
    });
    probe.mark('setup');
    const load = await p.evaluate('__bench.load');
    const after = await heapUsage(p, true);
    record.load = load;
    record.firstFrameMs = round(load.firstFrame, 1);
    record.peakHeapBytes = peak; record.heapSamples = samples;
    record.heapAfterLoad = after;
    record.setup = await p.evaluate('__bench.setup');
    record.info = await p.evaluate('__bench.info');
    record.shot = { file: relative(ENGINE_ROOT, shotFile), ...(await screenshot(p, width, height, shotFile)) };
    await checkHealth(p, 'after the first frame');
    record.errors = p.errors.slice(0, 20);
    record.ok = true;
    if (engine !== 'null' && (record.shot as ShotStats).litFraction < MIN_LIT) { record.ok = false; record.error = 'blank first frame'; }
  } catch (e) {
    record.ok = false;
    record.error = (e as Error).message.slice(0, 3000);
    record.failure = e instanceof InvalidRun ? e.kind : failureKind(record.error as string);
  } finally {
    await probe.finish(b?.profile);
    if (b) await closeChrome(b);
  }
  return record;
}

/** runLoad with the same retry rule as the frame scenes: a failed load is retried, one that never succeeds stays failed. */
async function runLoadCell(spec: LoadSpec, port: number, retries: number, referenceSmMHz?: SmClocks): Promise<Run> {
  const failed: Run[] = [];
  for (let attempt = 0; attempt <= retries; attempt++) {
    const r = await runLoad(spec, port, referenceSmMHz);
    if (r.ok) { if (failed.length) r.failedAttempts = failed.map(f => ({ failure: f.failure, error: f.error, startedAt: f.startedAt, machine: f.machine })); return r; }
    failed.push(r);
    console.log(`bench:   ${spec.engine} ${spec.scene} rep ${spec.rep}: launch failed (${r.failure}): ${String(r.error).split('\n')[0].slice(0, 200)}${attempt < retries ? ' — retrying' : ''}`);
    if (r.failure === 'browser-crash' || r.failure === 'device-lost') await sleep(3000);
  }
  const last = failed[failed.length - 1];
  return { ...last, firstFrameMs: undefined, load: undefined, failedAttempts: failed.map(f => ({ failure: f.failure, error: f.error, startedAt: f.startedAt, machine: f.machine })), error: `failed in ${failed.length} launch(es); last: ${last.error}` };
}

// ---------------------------------------------------------------------------
// load scene assets

interface LoadData { glb: string; packs: string[]; bytes: Record<string, number>; ktx2?: string }

async function prepareLoadData(): Promise<LoadData> {
  const gen = await import(pathToFileURL(join(BENCH, 'gen', 'load-glb.ts')).href) as { writeLoadScene(dir: string): Promise<{ combined: string; parts: string[]; groups: string[][] }>; GENERATOR_VERSION: string };
  const stamp = join(DATA, 'version.txt');
  const have = await readFile(stamp, 'utf8').catch(() => '');
  const packDir = join(DATA, 'packs');
  if (have.trim() !== gen.GENERATOR_VERSION) {
    await rm(packDir, { recursive: true, force: true });
    const r = await gen.writeLoadScene(DATA);
    const args = [join(ENGINE_ROOT, 'tools', 'pack.ts'), '--out-dir', packDir];
    r.groups.forEach((g, i) => args.push('--group', `load-${i}`, ...g));
    const pack = spawnSync(process.execPath, args, { encoding: 'utf8' });
    if (pack.status !== 0) throw new Error(`tools/pack.ts failed:\n${pack.stdout}\n${pack.stderr}`);
    await writeFile(join(DATA, 'pack-log.txt'), pack.stdout + pack.stderr);
    await writeFile(stamp, gen.GENERATOR_VERSION);
  }
  const bytes: Record<string, number> = {};
  bytes['load.glb'] = (await stat(join(DATA, 'load.glb'))).size;
  const packs = (await readdir(packDir)).filter(f => f.endsWith('.bin')).sort();
  for (const f of packs) bytes[`packs/${f}`] = (await stat(join(packDir, f))).size;
  return { glb: '/data/load.glb', packs: packs.map(f => `/data/packs/${f}`), bytes };
}

async function prepareLoadVariant(engines: readonly string[], data: LoadData): Promise<void> {
  if (!engines.some(engine => BUNDLES.includes(engine.split(':')[0]))) return;
  const { prepareKtx2Decoders, prepareKtx2LoadAsset } = await import(pathToFileURL(join(BENCH, 'gen', 'load-ktx2.ts')).href);
  await prepareKtx2Decoders(VENDOR, OUT, engines);
  const file = await prepareKtx2LoadAsset(DATA);
  data.ktx2 = `/data/${file}`;
  data.bytes[file] = (await stat(join(DATA, file))).size;
}

function loadFile(scene: LoadScene, engine: string, data: LoadData, packs?: string): string {
  if (engineBuild(engine.split(':')[0]) === 'zorza') return packs ?? data.packs.join(',');
  if (scene !== 'load:ktx2' || engine === 'null') return data.glb;
  if (!data.ktx2) throw new Error(`missing KTX2 load data for ${engine}`);
  return data.ktx2;
}

async function loadAssetSizes(file: string): Promise<Record<string, number>> {
  return Object.fromEntries(await Promise.all(file.split(',').map(async url => {
    const path = url.slice('/data/'.length);
    return [path, (await stat(join(DATA, path))).size];
  })));
}

async function prepareTreeLoadData(tree: Pick<BenchTree, 'name' | 'root'>): Promise<string> {
  const parts = (await readdir(DATA)).filter(name => /^load-part\d+\.glb$/.test(name)).sort();
  if (!parts.length) throw new Error('no generated load-scene GLBs found');
  const packTreeHash = await hashTree(['src', 'tools'], tree.root);
  const relativeDir = `tree-packs/${packTreeHash}`;
  const packDir = join(DATA, relativeDir);
  await mkdir(packDir, { recursive: true });
  const files = parts.map((_, index) => `load-${index}.bin`);
  const assetVersion = await readFile(join(DATA, 'version.txt'), 'utf8');
  const marker = join(packDir, 'version.txt');
  const complete = await readFile(marker, 'utf8').catch(() => '');
  if (complete !== assetVersion || !(await Promise.all(files.map(name => stat(join(packDir, name)).catch(() => null)))).every(file => file?.size)) {
    const args = [join(tree.root, 'tools', 'pack.ts'), '--out-dir', packDir];
    parts.forEach((name, index) => args.push('--group', `load-${index}`, join(DATA, name)));
    const pack = spawnSync(process.execPath, args, { encoding: 'utf8' });
    if (pack.status !== 0) throw new Error(`${tree.name} packer failed:\n${pack.error?.message ?? pack.stderr}`);
    await writeFile(marker, assetVersion);
  }
  return files.map(name => `/data/${relativeDir}/${name}`).join(',');
}

// ---------------------------------------------------------------------------
// aggregation and report

type Run = Record<string, any>;
const isDirty = (r: Run): boolean => r.ok && Array.isArray(r.dirty) && r.dirty.length > 0;
const usedDirtyReasons = (runs: Run[]): string[] | null => {
  const reasons = [...new Set(runs.filter(isDirty).flatMap(r => r.dirty as string[]))];
  return reasons.length ? reasons.slice(0, 4) : null;
};

function get(o: any, path: string): number {
  let v = o;
  for (const k of path.split('.')) v = v?.[k];
  return typeof v === 'number' ? v : NaN;
}

function agg(runs: Run[], path: string): { median: number; min: number; max: number; n: number } {
  const v = runs.map(r => get(r, path)).filter(Number.isFinite);
  return { median: round(median(v), 4), min: round(Math.min(...v), 4), max: round(Math.max(...v), 4), n: v.length };
}

function aggregate(runs: Run[]): Record<string, any> {
  const out: Record<string, any> = {};
  const key = (r: Run): string => `${r.scene}|${r.width}x${r.height}|${r.engine}`;
  const groups = new Map<string, Run[]>();
  for (const r of runs) if (r.scene !== 'bundle' && !r.superseded) { const k = key(r); if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(r); }
  for (const [k, all] of groups) {
    if (isLoadScene(all[0].scene)) continue;
    // Clean launches only, per mode; a mode with no clean launch keeps its dirty ones and the cell is flagged.
    const pick = (mode: string): Run[] => { const m = all.filter(r => r.mode === mode); const clean = m.filter(r => !isDirty(r)); return clean.some(r => r.ok) ? clean : m; };
    const list = [...pick('capped'), ...pick('uncapped')];
    const dirtyUsed = list.filter(isDirty);
    // A blank frame in any run of this engine × scene × resolution voids its uncapped numbers too
    // (uncapped launches at the first resolution take no screenshot of their own).
    const blank = list.some(r => /blank frame/.test(String(r.error ?? '')));
    const capped = list.filter(r => r.mode === 'capped' && r.ok), uncapped = blank ? [] : list.filter(r => r.mode === 'uncapped' && r.ok);
    out[k] = {
      runs: list.length, failed: list.filter(r => !r.ok).length + (blank ? list.filter(r => r.mode === 'uncapped' && r.ok).length : 0),
      retriedLaunches: list.reduce((n, r) => n + (Array.isArray(r.failedAttempts) ? r.failedAttempts.length : 0), 0),
      dirtyLaunchesLeftOut: all.filter(isDirty).length - dirtyUsed.length,
      dirty: usedDirtyReasons(dirtyUsed),
      sources: [...new Set(list.map(r => r.source).filter(Boolean))],
      cappedCpu: { update: agg(capped, 'cpu.update.mean'), sync: agg(capped, 'cpu.sync.mean'), render: agg(capped, 'cpu.render.mean'), engine: agg(capped, 'cpu.engine.mean'), engineP95: agg(capped, 'cpu.engine.p95') },
      cappedIntervals: { p50: agg(capped, 'intervals.p50'), p95: agg(capped, 'intervals.p95'), p99: agg(capped, 'intervals.p99'), max: agg(capped, 'intervals.max'), dropped: agg(capped, 'intervals.dropped'), fps: agg(capped, 'intervals.fps') },
      cappedGpu: agg(capped, 'gpu.span.p50'), cappedGpuBusy: agg(capped, 'gpu.busy.p50'),
      census: list.find(r => r.ok && r.census)?.census ?? null,
      uncapped: { fps: agg(uncapped, 'intervals.fps'), msPerFrame: agg(uncapped, 'intervals.msPerFrame'), engineCpu: agg(uncapped, 'cpu.engine.mean'), engineCpuWithoutGpuApi: agg(uncapped, 'cpu.engineWithoutGpuApi.mean'), gpu: agg(uncapped, 'gpu.span.p50'), gpuBusy: agg(uncapped, 'gpu.busy.p50'), gpuPassSum: agg(uncapped, 'gpu.passSum.p50') },
      heap: { allocPerFrame: agg(capped, 'heap.allocatedBytesPerFrame'), retained: agg(capped, 'heap.retainedGrowthBytes'), minorGc: agg(capped, 'heap.gc.minor'), majorGc: agg(capped, 'heap.gc.major'), gcMs: agg(capped, 'heap.gc.gcMs'), afterBuild: agg(capped, 'heap.before.used') },
      setup: { buildMs: agg(capped, 'setup.buildMs'), firstFrameMs: agg(capped, 'setup.firstFrameMs') },
      shot: list.find(r => r.ok && r.shot)?.shot ?? list.find(r => r.shot)?.shot ?? null,
      info: capped.find(r => r.info)?.info ?? uncapped.find(r => r.info)?.info ?? null,
      errors: [...new Set(list.flatMap(r => [r.error, ...(r.errors ?? [])]).filter(Boolean))].slice(0, 5),
    };
  }
  // Near the floor: an engine whose uncapped frame takes less than twice the empty page's frame
  // (null, same scene and resolution, same run) did almost no work. None of the scenes is that
  // cheap, so such a figure is flagged for inspection.
  for (const [k, a] of Object.entries(out)) {
    const [scene, res, engine] = k.split('|');
    if (/^null(@|$)/.test(engine) || !Number.isFinite(a.uncapped.msPerFrame.median)) continue;
    const floor = Object.entries(out).find(([kk, b]) => kk.startsWith(`${scene}|${res}|null`) && (b.sources[0] ?? null) === (a.sources[0] ?? null))?.[1];
    const f = floor?.uncapped.msPerFrame.median;
    if (Number.isFinite(f)) {
      a.floorRatio = round(a.uncapped.msPerFrame.median / f, 2);
      a.nearFloor = a.floorRatio < 2;
    }
  }
  for (const [k, all] of groups) {
    if (!isLoadScene(all[0].scene)) continue;
    const ok = all.filter(r => r.ok);
    const clean = ok.filter(r => !isDirty(r));
    const list = clean.length ? clean : ok;
    const assets: Record<string, number> | undefined = list.find(r => r.assets)?.assets;
    out[k] = {
      runs: all.length, failed: all.length - ok.length,
      dirty: usedDirtyReasons(list), dirtyLaunchesLeftOut: ok.length - list.length,
      sources: [...new Set(all.map(r => r.source).filter(Boolean))],
      assetBytes: assets && Object.values(assets).reduce((sum, size) => sum + size, 0),
      firstFrameMs: agg(list, 'firstFrameMs'), fetchedMs: agg(list, 'load.fetched'), parsedMs: agg(list, 'load.parsed'), uploadedMs: agg(list, 'load.uploaded'),
      firstSubmitMs: agg(list, 'load.firstSubmit'), moduleMs: agg(list, 'setup.moduleMs'), initMs: agg(list, 'setup.initMs'),
      peakHeap: agg(list, 'peakHeapBytes'), heapAfterLoad: agg(list, 'heapAfterLoad.used'),
      shot: list.find(r => r.shot)?.shot ?? null, info: list.find(r => r.info)?.info ?? null,
      errors: [...new Set(all.flatMap(r => [r.error, ...(r.errors ?? [])]).filter(Boolean))].slice(0, 5),
    };
  }
  return out;
}

const fmt = (a: { median: number; min: number; max: number; n: number } | undefined, d = 2): string => {
  if (!a || !Number.isFinite(a.median)) return 'n/a';
  const spread = a.n > 1 ? ` (${a.min.toFixed(d)}–${a.max.toFixed(d)})` : '';
  return `${a.median.toFixed(d)}${spread}`;
};
const ratio = (v: number, ref: number, higherIsBetter = false): string => {
  if (!Number.isFinite(v) || !Number.isFinite(ref) || v === 0 || ref === 0) return '–';
  const r = higherIsBetter ? ref / v : v / ref;
  return `${r.toFixed(2)}×`;
};
/** Zorza's own rows and the null floor: no ratio of their own. */
const isOwn = (e: string): boolean => /^(zorza(?:-aa[12])?|null)(@|$)/.test(e);
/** The Zorza.js row measured in the same run as `e` (falls back to the plain zorza row). */
function refKeyFor(agg: Record<string, any>, prefix: string, e: string, referenceEngine = 'zorza'): string | null {
  const src = agg[prefix + e]?.sources?.[0];
  const own = Object.keys(agg).filter(k => k.startsWith(prefix) && k.slice(prefix.length).split('@')[0] === referenceEngine);
  return own.find(k => src !== undefined && agg[k].sources?.[0] === src) ?? (agg[prefix + referenceEngine] ? prefix + referenceEngine : null);
}
const bytesFmt = (v: number): string => !Number.isFinite(v) ? 'n/a' : Math.abs(v) >= 1 << 20 ? `${(v / (1 << 20)).toFixed(1)} MiB` : Math.abs(v) >= 1024 ? `${(v / 1024).toFixed(1)} KiB` : `${Math.round(v)} B`;

function markdown(meta: Record<string, any>, agg: Record<string, any>, runs: Run[]): string {
  const L: string[] = [];
  const referenceEngine: string = meta.referenceEngine ?? 'zorza';
  const isReference = (engine: string): boolean => engine.split('@')[0] === referenceEngine;
  L.push(`# Benchmark results ${meta.date}`, '');
  if (meta.performanceGate) {
    const gate: GateReport = meta.performanceGate;
    L.push(`## Performance gate · ${gate.mode} · ${gate.status.toUpperCase()}`, '');
    if (gate.validation) L.push(`The second A/A row tied in ${gate.validation.ties} of ${gate.validation.total} cells (${(100 * gate.validation.tieRate).toFixed(1)}%).`, '');
    if (gate.missing?.length) L.push(`Required measurements still missing include ${gate.missing.join(', ')}.`, '');
    L.push('| Scene | Size | Engine | Metric | Pairs | Margin | Median ratio | Verdict |',
      '|---|---|---|---|---:|---:|---:|---|');
    for (const cell of gate.cells) {
      const ratio = cell.medianRatio === 'Infinity' ? '∞' : cell.medianRatio === null ? '—' : cell.medianRatio.toFixed(3);
      const margin = cell.margin === null ? '—' : `${(100 * cell.margin).toFixed(2)}%`;
      const verdict = cell.verdict === 'tie' && cell.floor && gate.mode !== 'calibrate' ? 'tie at floor' : cell.verdict;
      const rerun = cell.rerun ? ` on ${cell.rerun.source} after ${cell.rerun.cause}` : '';
      const size = cell.scene === 'bundle' ? '–' : `${cell.width}×${cell.height}`;
      L.push(`| ${cell.scene} | ${size} | ${cell.engine} | ${cell.title} | ${cell.pairs} | ${margin} | ${ratio} | ${verdict}${rerun} |`);
    }
    L.push('');
  }
  const merged = (meta.sources?.length ?? 0) > 1;
  const timed = runs.some(r => r.scene !== 'bundle');
  if (timed) L.push(`Machine: ${meta.machine.cpu} (${meta.machine.cores} cores, ${bytesFmt(meta.machine.memory)}), ${meta.chrome}. Engine tree hash ${meta.engineHash} (src/ + shaders/). Mode: ${meta.quick ? 'quick' : 'full'}, ${meta.reps} repetition(s), engines interleaved${merged ? ' within each run' : ''}.`, '');
  else L.push(`The bundle sizes come from the build with engine tree hash ${meta.engineHash} (src/ and shaders/).`, '');
  if (merged) L.push(`Merged from runs ${meta.sources.join(', ')} (later runs replace earlier ones per engine and scene; the replaced rows keep an \`@run\` suffix). **Every × compares an engine with the Zorza.js row measured in the same run**, so the machine state matches; the \`ref\` mark shows which row that is. A zorza-only re-run appears as the plain \`zorza\` row next to its own \`null\` control and carries no ratios: compare its null row with \`null@run\` to see how much the machine itself changed between runs.`, '');
  L.push(`Versions: ${Object.entries(meta.versions).map(([k, v]) => `${k} ${v}`).join(', ')}.`, '');
  if (timed) L.push(`Background load (1-min load average) min ${meta.background.min} / median ${meta.background.median} / max ${meta.background.max} over ${runs.length} runs.`, '');
  if (timed && meta.perEngine) {
    L.push('| engine | measured (UTC) | engine tree hash | 1-min load avg min / median / max | runs (failed) |', '|---|---|---|---|---|');
    for (const [e, p] of Object.entries(meta.perEngine as Record<string, any>)) {
      L.push(`| ${e} | ${String(p.from ?? '?').slice(0, 16)} → ${String(p.to ?? '?').slice(11, 16)} | ${p.tree || e.startsWith('zorza') ? p.engineHash.join(', ') : '–'} | ${p.loadavg.min} / ${p.loadavg.median} / ${p.loadavg.max} | ${p.runs} (${p.failed}) |`);
    }
    L.push('');
  }
  if (meta.cleanliness?.launches) {
    const c = meta.cleanliness;
    const calibration = runs.some(r => r.source && r.strictReference)
      ? 'Each strict launch uses the quiet CPU and GPU calibration recorded in its source.'
      : `CPU reference ${meta.calibrationBest.cpuMs} ms and GPU reference ${meta.calibrationBest.gpuMs} ms.`;
    L.push(
      `${c.dirty} of ${c.launches} launches were dirty${c.dirty ? ` (${c.reasons.map(([k, v]: [string, number]) => `${v} × ${k}`).join(', ')})` : ''}. A later measurement replaced ${c.superseded}.`,
      `${calibration} Tables use clean launches where possible and mark cells **DIRTY** when only dirty measurements are available. See [Clean and dirty launches](../render.md#clean-and-dirty-launches) for the thresholds.`, '',
    );
  }
  const bundles = runs.filter(r => r.scene === 'bundle');
  if (bundles.length) {
    L.push('## Bundle sizes', '',
      'Render adapter and its imports, bundled as minified ES2022 ESM. Sizes are in bytes.', '',
      '| Engine | Minified | gzip -9 | Brotli 11 |', '|---|---:|---:|---:|');
    for (const { engine, bundle } of bundles) L.push(`| ${engine} | ${bundle.minified} | ${bundle.gzip} | ${bundle.brotli} |`);
    L.push('');
    if (!timed) return L.join('\n');
  } else if (meta.bundleBytes) {
    L.push(`Built bundles (minified): ${Object.entries(meta.bundleBytes).map(([k, v]) => `${k} ${bytesFmt(v as number)}`).join(', ')}.`, '');
  }
  L.push('Ratios are competitor ÷ Zorza.js for times and Zorza.js ÷ competitor for frame rates, so **> 1× means Zorza.js is better**. Cells are median over repetitions (min–max).', '');
  L.push('Every launch proved it rendered (a lit frame at a fixed index that matches the engine\'s other launches, no lost GPU device or WebGL context, no page error, and the same frame rendered again after the windows); failed launches were retried and a cell that never succeeded counts as failed, with no figures. **near floor** marks an uncapped frame under 2× the empty page\'s (`null`): inspect it before trusting it.', '');
  L.push('Engine CPU is sync plus render time. The uncapped CPU column excluding WebGPU API time subtracts time spent synchronously in `getCurrentTexture` and `queue.submit` per frame. GPU busy is the union of pass timestamp intervals. GPU span includes gaps between passes. The GPU columns report uncapped per-frame medians for WebGPU.', 'For capped runs, p99 is the 99th percentile of frame intervals and dropped counts intervals above 25 ms. Alloc is JS bytes allocated per frame over 900 frames. Retained is heap growth after forced GC. GCs counts minor and major collections. Draws are engine-reported draw calls in the last frame. Shot corr compares the fixed screenshot against Zorza.js (1 is identical).', '');
  const scenes = [...new Set(Object.keys(agg).map(k => k.split('|')[0]).filter(scene => !isLoadScene(scene)))];
  for (const scene of scenes) {
    const resolutions = [...new Set(Object.keys(agg).filter(k => k.startsWith(scene + '|')).map(k => k.split('|')[1]))];
    for (const res of resolutions) {
      L.push(`## ${scene} @ ${res}`, '');
      const prefix = `${scene}|${res}|`;
      const engines = Object.keys(agg).filter(k => k.startsWith(prefix)).map(k => k.split('|')[2]);
      const refs = new Set(engines.filter(e => !isOwn(e) && !isReference(e)).map(e => refKeyFor(agg, prefix, e, referenceEngine)).filter(Boolean));
      L.push('| engine | engine CPU ms | × | update ms | sync ms | render ms | uncapped CPU ms | uncapped CPU excl. API ms | uncapped fps | × | GPU busy ms | × | GPU span ms | p99 ms | dropped | alloc B/frame | retained | GCs | JS heap | draws | shot corr |');
      L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
      for (const e of engines) {
        const a = agg[prefix + e];
        const ref = agg[refKeyFor(agg, prefix, e, referenceEngine) ?? ''];
        const gcs = Number.isFinite(a.heap.minorGc.median) ? `${a.heap.minorGc.median}+${a.heap.majorGc.median}` : 'n/a';
        const x = (v: string): string => (refs.has(prefix + e) ? 'ref' : isOwn(e) ? '–' : v);
        L.push(`| ${e}${a.failed ? ` (${a.failed} failed)` : ''}${a.dirty ? ' **DIRTY**' : ''} | ${fmt(a.cappedCpu.engine, 3)} | ${x(ratio(a.cappedCpu.engine.median, ref?.cappedCpu.engine.median))} | ${fmt(a.cappedCpu.update, 3)} | ${fmt(a.cappedCpu.sync, 3)} | ${fmt(a.cappedCpu.render, 3)} | ${fmt(a.uncapped.engineCpu, 3)} | ${fmt(a.uncapped.engineCpuWithoutGpuApi, 3)} | ${fmt(a.uncapped.fps, 1)}${a.nearFloor ? ` **near floor (${a.floorRatio}× null)**` : ''} | ${x(ratio(a.uncapped.fps.median, ref?.uncapped.fps.median, true))} | ${fmt(a.uncapped.gpuBusy, 2)} | ${x(ratio(a.uncapped.gpuBusy.median, ref?.uncapped.gpuBusy.median))} | ${fmt(a.uncapped.gpu, 2)} | ${fmt(a.cappedIntervals.p99, 1)} | ${fmt(a.cappedIntervals.dropped, 0)} | ${fmt(a.heap.allocPerFrame, 0)} | ${Number.isFinite(a.heap.retained.median) ? bytesFmt(a.heap.retained.median) : 'n/a'} | ${gcs} | ${Number.isFinite(a.heap.afterBuild.median) ? bytesFmt(a.heap.afterBuild.median) : 'n/a'} | ${a.info?.drawCalls ?? '?'} | ${e === 'zorza' ? 'ref' : e.startsWith('null') ? '–' : a.similarity ? a.similarity.corr.toFixed(2) : '?'} |`);
      }
      L.push('');
      for (const k of Object.keys(agg).filter(k => k.startsWith(prefix + 'null@'))) {
        // Drift between runs: the same null and zorza code measured at two times.
        const src = k.slice((prefix + 'null@').length), n0 = agg[k], n1 = agg[prefix + 'null'], s0 = agg[prefix + 'zorza@' + src], s1 = agg[prefix + 'zorza'];
        if (!n1 || !s0 || !s1) continue;
        const r = (b: any, c: any, p: string): string => { const v = get(c, p) / get(b, p); return Number.isFinite(v) ? `${v.toFixed(2)}×` : 'n/a'; };
        L.push(`Change from run ${src} to the latest zorza-only run (latest ÷ earlier): null uncapped fps ${r(n0, n1, 'uncapped.fps.median')}, capped shared update ${r(s0, s1, 'cappedCpu.update.median')}; zorza uncapped fps ${r(s0, s1, 'uncapped.fps.median')}, engine CPU ${r(s0, s1, 'cappedCpu.engine.median')}, GPU ${r(s0, s1, 'uncapped.gpu.median')}. A null change of similar size means the machine moved, not the engine.`, '');
      }
      const cm = agg[`${scene}|${res}|zorza`]?.info?.cpuMean;
      if (cm) L.push(`Zorza's own CPU split (engine stats, mean ms, ${agg[`${scene}|${res}|zorza`].cappedCpu.engine.n ? 'capped run' : 'uncapped run, so not comparable with capped CPU'}): ${Object.entries(cm).filter(([k, v]) => k !== 'total' && k !== 'update' && (v as number) >= 0.005).map(([k, v]) => `${k} ${(v as number).toFixed(3)}`).join(', ')}.`, '');
      if (scene.startsWith('lights')) L.push(`Light paths: ${engines.map(e => `${e}: ${agg[`${scene}|${res}|${e}`].info?.lightPath ?? '?'}`).join('; ')}.`, '');
      for (const e of engines) { const a = agg[prefix + e]; if (a.dirty) L.push(`- ${e} **DIRTY** (no clean launch; these figures were measured while: ${a.dirty.join('; ')})`); }
      const notes = engines.map(e => ({ e, info: agg[`${scene}|${res}|${e}`].info, errors: agg[`${scene}|${res}|${e}`].errors })).filter(x => x.errors.length);
      for (const n of notes) L.push(`- ${n.e} errors: ${n.errors.map((s: string) => '`' + s.split('\n')[0].slice(0, 200) + '`').join('; ')}`);
      if (notes.length) L.push('');
    }
  }
  const censusKeys = Object.keys(agg).filter(k => agg[k].census);
  if (censusKeys.length) {
    L.push('## WebGPU resource census', '', '| Scene | Size | Engine | GPU bytes | Buffers | Textures | Passes | Draws | Bundles executed | Upload bytes in frame |',
      '|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const key of censusKeys) {
      const [scene, size, engine] = key.split('|');
      const { buffers, textures, gpuBytes, frame } = agg[key].census;
      const passes = frame ? frame.renderPasses + frame.computePasses : 'n/a';
      const draws = frame ? frame.directDraws + frame.bundledDraws : 'n/a';
      L.push(`| ${scene} | ${size} | ${engine} | ${bytesFmt(gpuBytes)} | ${buffers} | ${textures} | ${passes} | ${draws} | ${frame?.bundleExecutions ?? 'n/a'} | ${frame ? bytesFmt(frame.uploadBytes) : 'n/a'} |`);
    }
    L.push('');
  }
  const loadGroups = new Set(Object.keys(agg).filter(k => isLoadScene(k.split('|')[0])).map(k => k.slice(0, k.lastIndexOf('|') + 1)));
  if (loadGroups.size) L.push('Cold loads use a local server with no network shaping or HTTP cache.', '');
  for (const prefix of loadGroups) {
    const [scene, size] = prefix.split('|');
    L.push(`## ${scene} @ ${size}`, '',
      '| Engine | Assets | Samples | First frame ms | × | Module ms | Fetched ms | Parsed ms | Uploaded ms | First submit ms | Peak JS heap (sampled) | Heap after load |',
      '|---|---|---:|---|---|---|---|---|---|---|---|---|');
    const keys = Object.keys(agg).filter(k => k.startsWith(prefix));
    const loadRefs = new Set(keys.map(k => k.slice(prefix.length)).filter(e => !isOwn(e) && !isReference(e))
      .map(e => refKeyFor(agg, prefix, e, referenceEngine)).filter(Boolean));
    for (const k of keys) {
      const a = agg[k], e = k.slice(prefix.length);
      L.push(`| ${e}${a.failed ? ` (${a.failed} failed)` : ''}${a.dirty ? ' **DIRTY**' : ''} | ${bytesFmt(a.assetBytes)} | ${a.firstFrameMs.n} | ${fmt(a.firstFrameMs, 0)} | ${loadRefs.has(k) ? 'ref' : isOwn(e) ? '–' : ratio(a.firstFrameMs.median, agg[refKeyFor(agg, prefix, e, referenceEngine) ?? '']?.firstFrameMs.median)} | ${fmt(a.moduleMs, 0)} | ${fmt(a.fetchedMs, 0)} | ${fmt(a.parsedMs, 0)} | ${fmt(a.uploadedMs, 0)} | ${fmt(a.firstSubmitMs, 0)} | ${bytesFmt(a.peakHeap.median)} | ${bytesFmt(a.heapAfterLoad.median)} |`);
    }
    L.push('');
  }
  L.push('## Screenshots', '');
  for (const [k, a] of Object.entries(agg)) if (a.shot) L.push(`- ${k}: \`${a.shot.file}\` (mean luma ${a.shot.meanLuma}, lit ${(a.shot.litFraction * 100).toFixed(1)} %${a.similarity ? `, vs zorza: corr ${a.similarity.corr}, MAD ${a.similarity.mad}` : ''})`);
  L.push('');
  return L.join('\n');
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      scenes: { type: 'string' }, engines: { type: 'string' }, res: { type: 'string' }, reps: { type: 'string' },
      quick: { type: 'boolean', default: false }, 'no-load': { type: 'boolean', default: false }, 'skip-build': { type: 'boolean', default: false },
      out: { type: 'string' }, 'load-reps': { type: 'string' }, 'build-only': { type: 'boolean', default: false },
      'no-heap': { type: 'boolean', default: false }, 'capped-only': { type: 'boolean', default: false }, 'uncapped-only': { type: 'boolean', default: false },
      census: { type: 'boolean', default: false },
      retries: { type: 'string', default: '2' }, 'inject-fault': { type: 'string' },
      strict: { type: 'boolean', default: false }, requeue: { type: 'string', default: '1' }, 'quiet-wait': { type: 'string', default: '300' },
      'all-modes-every-res': { type: 'boolean', default: false }, 'macos-release': { type: 'boolean', default: false },
      probe: { type: 'string' }, eval: { type: 'string', multiple: true }, params: { type: 'string', default: '' },
      merge: { type: 'string' },
      suite: { type: 'string' }, 'physics-engines': { type: 'string' }, 'physics-scenes': { type: 'string' }, 'no-browser': { type: 'boolean', default: false }, 'physics-phases': { type: 'string' },
      seeds: { type: 'string' }, 'seed-timing': { type: 'string' }, 'physics-jobs': { type: 'string' },
      models: { type: 'string' }, 'tolerance-from': { type: 'string' }, previous: { type: 'string' }, 'launch-when': { type: 'string' },
      cpus: { type: 'string' },
      references: { type: 'string' },
      'zorza-tree': { type: 'string', multiple: true },
      'look-parity': { type: 'boolean', default: false },
      'look-engine': { type: 'string' },
      gate: { type: 'string' }, 'gate-margins': { type: 'string' }, 'gate-columns': { type: 'string' }, 'gate-platform': { type: 'string' },
      'gate-rerun': { type: 'string' },
    },
  });
  let gate: GateOptions | undefined;
  const gateMode = values.gate;
  if (gateMode !== undefined) {
    if (gateMode !== 'calibrate' && gateMode !== 'dev' && gateMode !== 'release') throw new Error('--gate expects calibrate, dev or release');
    const marginsFile = values['gate-margins'];
    if (gateMode !== 'calibrate' && !marginsFile) throw new Error('--gate-margins must point to a calibrated A/A margin file');
    const columns = values['gate-columns']?.split(',');
    const supported = new Set([...FRAME_METRICS, ...BUNDLE_METRICS, LOAD_METRIC].map(metric => metric.id));
    if (columns?.some(column => !supported.has(column))) throw new Error(`--gate-columns accepts ${[...supported].join(', ')}`);
    if (columns && gateMode === 'release') throw new Error('--gate release requires the full set of columns');
    const platform = values['gate-platform'] ?? process.platform;
    if (platform !== 'linux' && platform !== 'darwin') throw new Error('--gate-platform expects linux or darwin');
    const rerun = values['gate-rerun'];
    if (rerun && gateMode !== 'release') throw new Error('--gate-rerun requires --gate release');
    gate = { mode: gateMode, marginsFile, columns, platform, rerun, strict: values.strict };
  }
  launchOptions.when = values['launch-when'];
  launchOptions.cpuList = values.cpus;
  if (values.cpus !== undefined) {
    if (process.platform !== 'linux') throw new Error('--cpus requires Linux taskset');
    if (!/^\d+(?:-\d+(?::\d+)?)?(?:,\d+(?:-\d+(?::\d+)?)?)*$/.test(values.cpus)) throw new Error('--cpus expects a CPU list, for example 2,4-7');
    const check = spawnSync('taskset', ['--cpu-list', values.cpus, process.execPath, '--version'], { encoding: 'utf8' });
    if (check.status !== 0) throw new Error(`--cpus ${values.cpus}: ${check.error?.message ?? check.stderr.trim()}`);
  }
  const quick = values.quick;
  const frames = quick ? QUICK : FULL;
  const fullGate = gate?.mode === 'release' || gate?.mode === 'calibrate';
  const macReleasePlan = values['macos-release'] || (gate?.mode === 'release' && gate.platform === 'darwin');
  const defaultBundles = fullGate && (!gate?.columns || BUNDLE_METRICS.some(metric => gate.columns?.includes(metric.id)));
  const defaultCold = fullGate && (!gate?.columns || gate.columns.includes(LOAD_METRIC.id)) ? LOAD_SCENES : ['load'];
  const defaultScenes = macReleasePlan ? MAC_RELEASE_MANIFEST.scenes : [...STANDARD_FRAME_SCENES, ...defaultCold, ...(defaultBundles ? ['bundle'] : [])];
  const scenes: readonly string[] = values.scenes ? [...new Set(values.scenes.split(','))] : defaultScenes;
  const isGlass = (scene: string): boolean => scene.split(':')[0] === 'glass';
  const hasGlass = scenes.some(isGlass);
  const hasStream = scenes.some(isStreamScene);
  const hasPost = scenes.some(scene => scene.split(':')[0] === 'post');
  engineTrees = parseBenchTrees(values['zorza-tree'] ?? [], OUT, [...ALL_ENGINES, ...AA_ENGINES]);
  const glassEngines = ['zorza', 'three-webgpu', 'babylon-webgpu', ...engineTrees.keys()];
  const requestedEngines = values.engines ? values.engines.split(',')
    : scenes.every(isGlass) ? glassEngines
      : engineTrees.size ? ['null', 'zorza', ...engineTrees.keys()] : ALL_ENGINES;
  const requiredEngines = gate?.mode === 'calibrate' ? ['zorza', ...AA_ENGINES]
    : gate?.mode === 'release' ? ['zorza', 'zorza-aa2', 'babylon-webgpu', BABYLON_SNAPSHOT] : [];
  const engines = [...new Set([...requestedEngines, ...requiredEngines])];
  const defaultReleaseRows = macReleasePlan && !values.engines && !engineTrees.size;
  const releaseRows = (comparisons: readonly string[]): string[] => [...new Set(['null', 'zorza', ...comparisons, ...requiredEngines])];
  const defaultGlassRows = new Set(['null', ...glassEngines, ...AA_ENGINES]);
  const selectedFrames = (scene: string): string[] => {
    if (!values.engines && isGlass(scene)) return engines.filter(engine => defaultGlassRows.has(engine));
    const plannedEngines = macReleasePlan && MAC_RELEASE_MANIFEST.frameEngines.get(scene);
    if (!plannedEngines) return engines;
    if (defaultReleaseRows) return releaseRows(plannedEngines);
    // Apply the manifest's variants only on their own scenes and only for selected base engines.
    return [...new Set([...engines, ...plannedEngines.filter(engine => engines.includes(engine.split(':')[0]))])];
  };
  const fullResolutions = MAC_RELEASE_MANIFEST.resolutions.map(([width, height]) => `${width}x${height}`).join(',');
  const resolutions = (values.res ?? (quick ? '1920x1080' : fullResolutions)).split(',').map(s => { const [w, h] = s.split('x').map(Number); return { width: w, height: h }; });
  const gateReps = gate ? gate.mode === 'release' ? 9 : 5 : undefined;
  const reps = Number(values.reps ?? gateReps ?? (quick ? 1 : 3));
  const quietWait = Number(values['quiet-wait']);
  if (!Number.isFinite(quietWait) || quietWait < 0) throw new Error('--quiet-wait expects a nonnegative number of seconds');
  if (!values.merge && gateReps && reps !== gateReps) throw new Error(`--gate ${gate?.mode} uses ${gateReps} repetitions`);
  const loadReps = Number(values['load-reps'] ?? (quick && !fullGate ? reps : 9));
  const loadScenes = values['no-load'] ? [] : scenes.filter(isLoadScene);
  const doLoad = loadScenes.length > 0;
  if (doLoad && (!Number.isSafeInteger(loadReps) || loadReps < 1 || (gate?.mode === 'release' && loadReps < 9))) {
    throw new Error(gate?.mode === 'release' ? '--gate release requires at least nine cold launches' : '--load-reps expects a positive integer');
  }
  const everyResolution = values['all-modes-every-res'] || macReleasePlan || (fullGate && gate?.platform === 'darwin');
  const loadResolutions = everyResolution ? resolutions : resolutions.slice(0, 1);
  const frameResolutions = (scene: string): typeof resolutions => everyResolution || !scene.includes(':') ? resolutions : resolutions.slice(0, 1);
  const doKtx2 = loadScenes.includes('load:ktx2');
  const doBundles = scenes.includes('bundle');
  const frameScenes = scenes.filter(s => !isLoadScene(s) && s !== 'bundle');
  const gateCensus = fullGate && (!gate?.columns || gate.columns.includes('gpu-memory'));
  const date = new Date().toISOString().replace(/[:]/g, '-').replace(/\..*$/, '');
  const name = values.out ?? date;
  const retries = Number(values.retries);
  for (const f of values['inject-fault']?.split(',') ?? []) {
    const m = /^(kill-browser|kill-gpu)@(\d+)$/.exec(f);
    if (!m) throw new Error(`--inject-fault: expected kill-browser@N or kill-gpu@N, got ${f}`);
    faults.set(Number(m[2]), m[1]);
  }
  const shotsDir = join(BENCH, '.shots', name);

  if (values['look-parity'] && values.merge) throw new Error('--look-parity captures fresh frames');
  if (values.merge) {
    // One report from earlier raw runs, without building. For each (engine, scene) the last listed
    // source that has it wins; the runs it replaces stay in the report as `engine@source` rows, so
    // a zorza-only re-run shows next to the interleaved zorza numbers and both null drift
    // controls stay visible.
    const sources = values.merge.split(',');
    const chosen = new Map<string, Run[]>();
    const replaced: Run[] = [];
    for (const src of sources) {
      const list = (JSON.parse(await readFile(join(BENCH, 'results', 'raw', src, 'runs.json'), 'utf8')) as Run[]).map((r): Run => ({ ...r, source: src }));
      for (const key of new Set(list.map(r => `${r.engine}|${r.scene}`))) {
        const prev = chosen.get(key);
        if (prev) replaced.push(...prev.map(r => ({ ...r, engine: `${r.engine}@${r.source}` })));
        chosen.set(key, list.filter(r => `${r.engine}|${r.scene}` === key));
      }
    }
    const runs = [...[...chosen.values()].flat(), ...replaced];
    await writeReport(values.out ?? `merged-${sources.join('+')}`, runs, { quick: values.quick, reps: Math.max(...runs.map(r => r.rep + 1)), sources, gate, strictMerge: values.strict });
    return;
  }
  const suite = values.suite ?? (hasGlass || hasPost || hasStream || gate || macReleasePlan || values['look-parity'] || engineTrees.size || doBundles ? 'render' : 'all');
  if (suite !== 'render' && suite !== 'physics' && suite !== 'quality' && suite !== 'all') throw new Error('--suite must be render, physics, quality or all');
  if (engineTrees.size && suite !== 'render' && suite !== 'all') throw new Error('--zorza-tree requires the render suite');
  if (gate && suite !== 'render' && suite !== 'all') throw new Error('--gate requires the render suite');
  if (values['look-parity'] && (suite !== 'render' || gate)) throw new Error('--look-parity runs the render suite in a separate invocation from --gate');
  if (doBundles && (values['look-parity'] || (suite !== 'render' && suite !== 'all'))) throw new Error('the bundle scene requires render measurements');
  // Each suite prints its own plan: the physics and quality suites print theirs when they start.
  if (suite !== 'physics' && suite !== 'quality' && !values['look-parity']) {
    console.log(`bench: engines ${engines.join(', ')}; scenes ${scenes.join(', ')}; ${resolutions.map(r => `${r.width}x${r.height}`).join(', ')}; ${reps} rep(s)${quick ? ' (quick)' : ''}`);
    const variants = frameScenes.flatMap(scene => selectedFrames(scene).filter(engine => !engines.includes(engine)).map(engine => `${engine} on ${scene}`));
    if (variants.length) console.log(`bench: additional frame rows ${variants.join(', ')}`);
  }
  // The engine is built once per suite run; the hash names the src/ + shaders/ that were measured.
  let engineHash = await hashTree(['src', 'shaders']);
  let builtAt = new Date().toISOString();
  if (values['skip-build']) {
    const info = JSON.parse(await readFile(join(OUT, 'build-info.json'), 'utf8').catch(() => '{}'));
    engineHash = info.engineHash ?? `unknown (current tree ${engineHash})`;
    builtAt = info.builtAt ?? '?';
  } else {
    // Only the bundles the chosen suite needs (the type-stripped tree is always built).
    const b = await buildSuite(suite === 'quality' ? { render: false, physics: false, quality: true } : { render: suite !== 'physics', physics: suite !== 'render', bundle: doBundles });
    await writeFile(join(OUT, 'build-info.json'), JSON.stringify({ engineHash, builtAt, bundleBytes: b.bundleBytes }));
    for (const w of b.warnings) console.warn(`bench: build warning: ${w}`);
    console.log(`bench: built in ${b.ms} ms; bundles ${Object.entries(b.bundleBytes).map(([k, v]) => `${k} ${bytesFmt(v)}`).join(', ')}`);
  }
  currentBuild.engineHash = engineHash;
  currentBuild.builtAt = builtAt;
  await buildEngineTrees(!!values['skip-build'], doBundles);
  if (values['build-only']) return;
  if ((suite === 'render' || suite === 'all') && (hasGlass || values.probe?.split(',')[1]?.split(':')[0] === 'glass')) {
    const { prepareGlassData } = await import(pathToFileURL(join(BENCH, 'gen', 'glass-glb.ts')).href);
    await prepareGlassData(join(OUT, 'glass-assets'), join(ENGINE_ROOT, 'tools', 'pack.ts'), encodePng);
  }
  if ((suite === 'render' || suite === 'all') && (hasStream || isStreamScene(values.probe?.split(',')[1] ?? ''))) {
    const { prepareStreamData } = await import(pathToFileURL(join(BENCH, 'gen', 'stream-glb.ts')).href);
    const directory = join(OUT, 'stream-assets');
    const packers = [{ directory, packer: join(ENGINE_ROOT, 'tools', 'pack.ts') }];
    for (const tree of engineTrees.values()) {
      packers.push({ directory: join(directory, tree.name), packer: join(tree.root, 'tools', 'pack.ts') });
    }
    await prepareStreamData(directory, packers);
  }
  if (values['look-parity']) {
    const { runRenderParity } = await import(pathToFileURL(join(BENCH, 'quality', 'render-suite.ts')).href);
    const { width, height } = values.res ? resolutions[0] : { width: 1920, height: 1080 };
    const candidates = [...new Set((values['look-engine'] ?? 'zorza').split(','))];
    const candidateHashes: Record<string, string> = {};
    for (const candidate of candidates) {
      const base = candidate.split(':')[0];
      if (candidate === 'three-webgpu' || candidate === 'babylon-webgpu' || base === 'null' || (!ALL_ENGINES.includes(base) && !engineTrees.has(base))) {
        throw new Error('--look-engine expects render engines or variants distinct from the two reference rows');
      }
      candidateHashes[candidate] = treeOf(candidate)?.build?.engineHash ?? engineHash;
    }
    const data = doLoad ? await prepareLoadData() : null;
    if (doKtx2 && data) await prepareLoadVariant([...candidates, 'three-webgpu', 'babylon-webgpu'], data);
    const alternatePacks = new Map<string, string>();
    if (data && engineTrees.size) for (const candidate of candidates) {
      const base = candidate.split(':')[0];
      const tree = treeOf(candidate) ?? (base === 'zorza' ? { name: 'zorza', root: ENGINE_ROOT } : null);
      if (tree && !alternatePacks.has(base)) alternatePacks.set(base, await prepareTreeLoadData(tree));
    }
    const pageUrl = (engine: string, scene: string, port: number): string => {
      const path = benchPageUrl(port, engine, scene, width, height);
      if (!isLoadScene(scene) || !data) return path + '&parity=1';
      const file = loadFile(scene, engine, data, alternatePacks.get(engine.split(':')[0]));
      return `${path}&parity=1&file=${encodeURIComponent(file)}`;
    };
    const result = await runRenderParity({
      name, root: ENGINE_ROOT, benchDir: BENCH, width, height, retries, candidateHashes,
      candidates, versions: await vendorVersions(),
      scenes: [...frameScenes, ...loadScenes],
      helpers: { startServer: startBenchServer, launchChrome, closeChrome, openPage, waitReady, checkHealth, decodePng, pageUrl },
    });
    if (!result.passed) throw new StopRun(`--look-parity: at least one of ${result.cells} frames failed the comparison`);
    return;
  }
  const physics = async (): Promise<void> => {
    const { runPhysicsSuite, PHYSICS_ENGINES, PHYSICS_SCENE_LIST } = await import(pathToFileURL(join(BENCH, 'physics', 'suite.ts')).href);
    let physicsEngines: string[] = values['physics-engines'] ? values['physics-engines'].split(',') : PHYSICS_ENGINES;
    // The engine's own physics module may not be in this tree yet: then only the competitors run.
    if (physicsEngines.includes('engine') && !(await stat(join(ENGINE_ROOT, 'src', 'physics', 'index.ts')).catch(() => null))) {
      console.warn("physics: the engine's physics module (src/physics) is not present in this tree, so it is not measured; running the competitors only");
      physicsEngines = physicsEngines.filter(e => e !== 'engine');
    }
    if (physicsEngines.length === 0) { console.warn('physics: no engine left to run'); return; }
    await runPhysicsSuite({
      name: values.out ?? new Date().toISOString().replace(/[:]/g, '-').replace(/\..*$/, ''),
      reps: Number(values.reps ?? (values.quick ? 1 : 3)),
      engines: physicsEngines,
      scenes: values['physics-scenes'] ? values['physics-scenes'].split(',') : PHYSICS_SCENE_LIST,
      browser: !values['no-browser'], phases: values['physics-phases']?.split(','),
      seeds: values.seeds ? Number(values.seeds) : undefined, seedTiming: values['seed-timing'] ? Number(values['seed-timing']) : undefined, jobs: values['physics-jobs'] ? Number(values['physics-jobs']) : undefined,
      engineRoot: ENGINE_ROOT, benchDir: BENCH, outDir: OUT, vendorDir: join(VENDOR, 'node_modules'),
      helpers: { startServer: startBenchServer, launchChrome, closeChrome, openPage, backgroundLoad },
    });
  };
  if (suite === 'physics') { await physics(); return; }
  if (suite === 'quality') {
    // Pictures, not timings (bench/quality/suite.ts); not part of `all`, which is the timing suites.
    const { runQualitySuite } = await import(pathToFileURL(join(BENCH, 'quality', 'suite.ts')).href);
    // The packer is under test here too, so its sources are part of the hash; it always runs from the tree.
    const tree = await hashTree(['src', 'shaders', 'tools/pack']);
    await runQualitySuite({
      name, models: values.models?.split(','), retries,
      ...(values.res ? resolutions[0] : { width: 1280, height: 960 }),
      toleranceFrom: values['tolerance-from'], previous: values.previous,
      references: values.references?.split(','),
      engineHash: values['skip-build'] ? `unknown (browser code reused from an earlier build; current tree ${tree})` : tree,
      engineRoot: ENGINE_ROOT, benchDir: BENCH,
      helpers: { startServer: startBenchServer, launchChrome, closeChrome, openPage, decodePng, encodePng, vendorVersions, adapterProbe: ADAPTER_PROBE },
    });
    return;
  }

  if (values.probe) {
    // Development aid: open one engine × scene, render a few frames, evaluate expressions in the page.
    const [engine, scene] = values.probe.split(',');
    const { width, height } = resolutions[0];
    const server = await startBenchServer();
    let b: Browser | undefined;
    try {
      b = await launchChrome(width, height, false);
      const p = await openPage(b, `${benchPageUrl(server.port, engine, scene, width, height)}${values.params ? '&' + values.params : ''}`, width, height);
      await waitReady(p, 300000);
      await p.evaluate('__bench.run(30).then(() => 0)');
      for (const e of values.eval ?? []) console.log(`${e} =>`, JSON.stringify(await p.evaluate(e).catch((err: Error) => `ERROR ${err.message}`), null, 1)?.slice(0, 4000));
      await p.evaluate('__bench.run(5).then(() => 0)');
      await screenshot(p, width, height, join(BENCH, '.shots', 'probe', `${scene}-${engine}.png`));
      console.log('errors:', p.errors);
    } finally { if (b) await closeChrome(b); await server.close(); }
    return;
  }
  const runs: Run[] = doBundles ? await measureBundles(engines) : [];
  const rawDir = join(BENCH, 'results', 'raw', name);
  await mkdir(rawDir, { recursive: true });
  const writeRawRuns = async (): Promise<void> => {
    const tmp = join(rawDir, `runs.${process.pid}.tmp`);
    await writeFile(tmp, JSON.stringify(runs, null, 1));
    await rename(tmp, join(rawDir, 'runs.json'));
  };
  if (doBundles) await writeRawRuns();
  if (doBundles && !frameScenes.length && !doLoad) {
    await writeReport(name, runs, { quick, reps, sources: [name], gate });
    if (suite === 'all') await physics();
    return;
  }
  const loadEngines = (defaultReleaseRows ? releaseRows(MAC_RELEASE_MANIFEST.coldEngines) : engines).filter(e => !e.includes(':'));
  const loadCells = new Map<LoadScene, Map<string, Pick<LoadSpec, 'file' | 'assets'>>>();
  const alternateLoads = new Map<string, string>();
  if (doLoad) {
    const loadData = await prepareLoadData();
    if (doKtx2) await prepareLoadVariant(loadEngines, loadData);
    const currentPack = engineTrees.size && loadEngines.some(engine => engineBuild(engine) === 'zorza' && !treeOf(engine))
      ? await prepareTreeLoadData({ name: 'zorza', root: ENGINE_ROOT }) : null;
    for (const engine of loadEngines) {
      const tree = treeOf(engine);
      if (tree) alternateLoads.set(engine, await prepareTreeLoadData(tree));
      else if (currentPack && engineBuild(engine) === 'zorza') alternateLoads.set(engine, currentPack);
    }
    const sizesByFile = new Map<string, Record<string, number>>();
    for (const scene of loadScenes) {
      const cells = new Map<string, Pick<LoadSpec, 'file' | 'assets'>>();
      for (const engine of loadEngines) {
        const file = loadFile(scene, engine, loadData, alternateLoads.get(engine));
        if (engine !== 'null' && !sizesByFile.has(file)) sizesByFile.set(file, await loadAssetSizes(file));
        cells.set(engine, { file, assets: engine === 'null' ? {} : sizesByFile.get(file)! });
      }
      loadCells.set(scene, cells);
    }
    console.log(`bench: load data ${Object.entries(loadData.bytes).map(([k, v]) => `${k} ${bytesFmt(v)}`).join(', ')}`);
    console.log(`bench: ${loadReps} cold launch(es) per engine, scene and resolution`);
  }
  // Strict: refuse to start on a machine that is not quiet, and take the quiet calibration reference.
  const best: Best = newBest();
  const server = await startBenchServer();
  let referenceSmMHz: SmClocks | undefined;
  try {
    let referenceDeadline = 0;
    const note = (message: string): void => console.log(`bench: ${message}`);
    const gpu = runGpu = await gpuAdapter(server.port, values.strict ? async () => {
      referenceDeadline = performance.now() + quietWait * 1000;
      const m = await waitForQuiet(quietWait, 3, note);
      console.log(`bench: strict mode: quiet (other processes ${m.foreignCores} cores, GPU ${m.idleGpu ?? '?'} % busy)`);
    } : undefined);
    if (!gpu) console.log('bench: no WebGPU adapter: only WebGL engines can run');
    else if (gpu.fallback) throw new Error(`the WebGPU adapter is a software one (${gpu.description || gpu.architecture}): its timings say nothing about this machine. See tools/chrome.ts for the Chrome set-up this platform needs`);
    else console.log(`bench: GPU adapter: ${gpu.description || `${gpu.vendor} ${gpu.architecture}`}`);
    if (values.strict) {
      const ref = await collectQuietReference(() => referenceCalibration(server.port), referenceDeadline, async (reason, remaining) => {
        note(`${reason}. Discarded before the first measured launch.`);
        await waitForQuiet(remaining, 3, note);
      });
      best.cpu = ref.best.cpu; best.gpu = ref.best.gpu; referenceSmMHz = ref.smMHz;
      console.log(`bench: quiet reference: CPU ${round(best.cpu, 3)} ms, GPU ${round(best.gpu, 3)} ms`);
    }
  } catch (error) {
    await server.close();
    throw error;
  }
  const requeueBudget = Number(values.requeue);
  let perRep = 0;
  for (const scene of frameScenes) for (const [ri] of frameResolutions(scene).entries()) {
    perRep += selectedFrames(scene).length * (values['capped-only'] || values['uncapped-only'] ? 1 : ri > 0 && !everyResolution ? 1 : 2);
  }
  let total = reps * perRep + loadReps * loadEngines.length * loadScenes.length * loadResolutions.length;
  let done = 0;
  const log = (r: Run): void => {
    done++;
    const gpuBusy = get(r, 'gpu.busy.p50');
    const gpuLabel = Number.isFinite(gpuBusy) ? `GPU busy ${gpuBusy} ms` : 'GPU busy n/a';
    const brief = isLoadScene(r.scene) ? `first frame ${r.firstFrameMs} ms` : r.mode === 'capped'
      ? `cpu ${round(get(r, 'cpu.engine.mean'), 3)} ms, p99 ${get(r, 'intervals.p99')} ms, ${gpuLabel}${r.heap ? `, alloc ${get(r, 'heap.allocatedBytesPerFrame')} B/f` : ''}${r.shot ? `, lit ${r.shot.litFraction}` : ''}`
      : `${get(r, 'intervals.fps')} fps, ${gpuLabel}`;
    const cal = (c: any): string => c ? `${round(median(c.cpuMs), 2)}/${c.gpuMs ? round(median(c.gpuMs), 2) : '–'}` : '?';
    const env = isLoadScene(r.scene) ? '' : ` | cal cpu/gpu ms ${cal(r.calibrationStart)} → ${cal(r.calibrationEnd)}, others ${r.machine?.foreignCpu?.cores ?? '?'} cores, idle GPU ${r.machine?.idleGpuPercent ?? '?'} %`;
    const retried = Array.isArray(r.failedAttempts) && r.ok ? ` (after ${r.failedAttempts.length} failed launch(es))` : '';
    console.log(`bench: [${done}/${total}] ${r.engine} ${r.scene} ${r.width}x${r.height} ${r.mode ?? ''} rep ${r.rep}: ${r.ok ? brief + retried + env : `FAILED ${String(r.error ?? r.errors?.[0]).split('\n')[0]}`}`);
  };
  const requeue: Run[] = [];
  /** One cell: launch (with retries), judge how clean the machine was, re-queue or (strict) wait and repeat. */
  const measureLaunch = async (label: string, launch: (note: (m: string) => void) => Promise<Run>, requeueDirty?: (r: Run) => void): Promise<Run> => {
    const note = (m: string): void => console.log(`bench:   ${label}: ${m}`);
    for (let tries = 0; ; tries++) {
      const r = await launch(note);
      if (values.strict) r.strictReference = { cpu: best.cpu, gpu: Number.isFinite(best.gpu) ? best.gpu : null };
      if (r.ok) updateBest(best, r, !values.strict);
      r.dirty = r.ok ? dirtyReasons(r, best) : [];
      runs.push(r);
      log(r);
      await writeRawRuns();
      const dirty = r.dirty as string[];
      if (!dirty.length) {
        // Cold-load windows have no calibration of their own. Carry over working clocks from clean render launches.
        if (!values.strict && r.ok && r.machine?.linux) {
          const nextReference = { ...referenceSmMHz };
          for (const [index, clock] of Object.entries(workingSmClocks(r.machine.linux.gpu.samples))) {
            const gpu = Number(index);
            nextReference[gpu] = Math.max(nextReference[gpu] ?? 0, clock);
          }
          referenceSmMHz = nextReference;
        }
        return r;
      }
      note(`DIRTY: ${dirty.join('; ')}`);
      if (values.strict) {
        // Strict: never keep a dirty figure. Wait for quiet, then measure the cell again.
        if (tries >= requeueBudget + 1) throw new StopRun(`--strict: ${label} stayed dirty in ${tries + 1} launches: ${dirty.join('; ')}`);
        await waitForQuiet(quietWait, 5, note);
        r.superseded = true;
        total++;
        continue;
      }
      if (requeueDirty && requeueBudget > 0) { requeueDirty(r); total++; }
      return r;
    }
  };
  const measure = (spec: RunSpec, mayRequeue = true): Promise<Run> => measureLaunch(
    `${spec.engine} ${spec.scene} ${spec.width}x${spec.height} ${spec.mode} rep ${spec.rep}`,
    note => runCell(spec, server.port, frames, retries, note, referenceSmMHz),
    mayRequeue ? r => { requeue.push(r); } : undefined,
  );
  try {
    for (let rep = 0; rep < reps; rep++) {
      for (const scene of frameScenes) {
        const rows = selectedFrames(scene);
        // Rotate the engine order every repetition so no engine always runs first or last.
        const order = rows.map((_, i) => rows[(i + rep) % rows.length]);
        for (const [ri, res] of frameResolutions(scene).entries()) {
          // The macOS gate collects capped and uncapped launches at both resolutions, including variants.
          const modes: ('capped' | 'uncapped')[] = values['capped-only'] ? ['capped'] : values['uncapped-only'] || (ri > 0 && !everyResolution) ? ['uncapped'] : ['capped', 'uncapped'];
          for (const mode of modes) {
            for (const engine of order) {
              const shotFile = rep === 0 && (mode === 'capped' || ri > 0) ? join(shotsDir, `${scene}-${res.width}x${res.height}-${engine}.png`.replace(/[:=&]/g, '_')) : null;
              const heap = mode === 'capped' && !values['no-heap'] && (ri === 0 || everyResolution || fullGate === true);
              const censusEnabled = values.census || (mode === 'capped' && gateCensus);
              const spec: RunSpec = { engine, scene, width: res.width, height: res.height, mode, rep, heap, censusEnabled, shotFile };
              await measure(spec);
            }
          }
        }
      }
      // Dirty cells of this repetition run once more at its end (--requeue): the clean result replaces the dirty one.
      const again = requeue.splice(0);
      for (const old of again) {
        console.log(`bench:   re-running dirty ${old.engine} ${old.scene} ${old.width}x${old.height} ${old.mode} rep ${old.rep}`);
        const r = await measure({ engine: old.engine, scene: old.scene, width: old.width, height: old.height, mode: old.mode, rep: old.rep, heap: old.heap === true || typeof old.heap === 'object', censusEnabled: old.censusEnabled, shotFile: null }, false);
        if (r.ok && !(r.dirty as string[]).length) old.superseded = true;
      }
    }
    if (doLoad) {
      for (let rep = 0; rep < loadReps; rep++) {
        const order = loadEngines.map((_, i) => loadEngines[(i + rep) % loadEngines.length]);
        const again: { old: Run; label: string; launch: () => Promise<Run> }[] = [];
        for (const [scene, cells] of loadCells) for (const { width, height } of loadResolutions) {
          for (const engine of order) {
            const label = `${engine} ${scene} ${width}x${height} rep ${rep}`;
            const launch = (suffix = ''): Promise<Run> => {
              const shotFile = join(shotsDir, `${scene}-${width}x${height}-${engine}-rep${rep}${suffix}.png`.replace(/[:=&]/g, '_'));
              return runLoadCell({ ...cells.get(engine)!, scene, engine, rep, width, height, shotFile }, server.port, retries, referenceSmMHz);
            };
            await measureLaunch(label, () => launch(), old => { again.push({ old, label, launch: () => launch('-retry') }); });
          }
        }
        for (const { old, label, launch } of again) {
          console.log(`bench:   re-running dirty ${label}`);
          const r = await measureLaunch(label, launch);
          if (r.ok && !isDirty(r)) old.superseded = true;
        }
      }
    }
  } finally {
    await server.close();
    await writeRawRuns();
  }

  try {
    await writeReport(name, runs, { quick, reps, sources: [name], gate, quietCalibration: values.strict ? { cpu: best.cpu, gpu: best.gpu } : undefined });
  } finally { await writeRawRuns(); }
  if (suite === 'all') await physics();
}

function assessLaunches(runs: Run[], quietCalibration?: Pick<Best, 'cpu' | 'gpu'>, requireStrict = false): Best {
  const best: Best = { ...newBest(), ...quietCalibration };
  for (const r of runs) if (r.ok && !isLoadScene(r.scene)) updateBest(best, r, !quietCalibration);
  for (const r of runs) {
    if (r.scene === 'bundle') continue;
    const ref = r.strictReference;
    if (requireStrict && !(ref && Number.isFinite(ref.cpu) && ref.cpu > 0
      && (ref.gpu === null || (Number.isFinite(ref.gpu) && ref.gpu > 0)))) {
      throw new StopRun(`--strict: missing quiet calibration in ${r.source} for ${r.engine} ${r.scene}`);
    }
    if (r.ok && (r.calibrationStart || r.machine)) {
      r.dirty = dirtyReasons(r, ref ? { cpu: ref.cpu, gpu: ref.gpu ?? Infinity, update: best.update } : best);
    }
  }
  return best;
}

async function writeReport(name: string, runs: Run[], extra: { quick: boolean; reps: number; sources: string[]; quietCalibration?: Pick<Best, 'cpu' | 'gpu'>; strictMerge?: boolean; gate?: GateOptions }): Promise<void> {
  const best = assessLaunches(runs, extra.quietCalibration, extra.strictMerge);
  const resultsDir = join(BENCH, 'results');
  await mkdir(resultsDir, { recursive: true });
  const referenceEngine = runs.some(run => run.engine === 'zorza') ? 'zorza' : runs.find(run => run.engineTree)?.engine ?? 'zorza';
  const invalid = extra.quietCalibration || extra.strictMerge ? runs.filter(r => !r.superseded && (!r.ok || isDirty(r))) : [];
  const performanceGate = extra.gate ? await performanceReport(extra.gate, name, resultsDir, runs as GateRun[], referenceEngine, invalid.length > 0) : undefined;
  const aggregated = aggregate(runs);
  // Visual similarity to the reference tree's screenshot of the same scene and resolution.
  for (const [k, a] of Object.entries(aggregated)) {
    if (!a.shot?.thumb) continue;
    const parts = k.split('|');
    const refKey = `${parts[0]}|${parts[1]}|${referenceEngine}`;
    const ref = aggregated[refKey]?.shot?.thumb;
    if (ref && refKey !== k) a.similarity = compareThumbs(a.shot.thumb, ref);
  }
  const bgs = runs.map(r => r.background?.loadavg?.[0]).filter(Number.isFinite) as number[];
  const engines = [...new Set(runs.map(r => r.engine))];
  const perEngine: Record<string, unknown> = {};
  for (const e of engines) {
    const list = runs.filter(r => r.engine === e);
    const times = list.map(r => r.startedAt).filter(Boolean).sort();
    const l = list.map(r => r.background?.loadavg?.[0]).filter(Number.isFinite) as number[];
    perEngine[e] = {
      engineHash: [...new Set(list.map(r => r.engineHash))], builtAt: [...new Set(list.map(r => r.builtAt))], tree: list[0]?.engineTree,
      from: times[0], to: times[times.length - 1], runs: list.length, failed: list.filter(r => !r.ok).length,
      loadavg: { min: round(Math.min(...l), 2), median: round(median(l), 2), max: round(Math.max(...l), 2) },
    };
  }
  const loadBytes: Record<string, number> = Object.assign({}, ...runs.filter(r => isLoadScene(r.scene)).map(r => r.assets ?? {}));
  const date = new Date().toISOString().replace(/[:]/g, '-').replace(/\..*$/, '');
  const meta = {
    date, name, quick: extra.quick, reps: extra.reps, sources: extra.sources, engines,
    performanceGate, referenceEngine,
    scenes: [...new Set(runs.map(r => r.scene))], resolutions: [...new Set(runs.filter(r => r.scene !== 'bundle').map(r => `${r.width}x${r.height}`))],
    frames: extra.quick ? QUICK : FULL, perEngine, versions: await vendorVersions(),
    engineHash: [...new Set(runs.filter(r => r.engineTree || String(r.engine).startsWith('zorza')).map(r => r.engineHash))].join(', ') || '?',
    bundleBytes: JSON.parse(await readFile(join(OUT, 'build-info.json'), 'utf8').catch(() => '{}')).bundleBytes ?? null,
    chrome: runs.find(r => r.chrome)?.chrome?.version ?? '?',
    machine: { cpu: cpus()[0]?.model ?? '?', cores: cpus().length, memory: totalmem(), platform: process.platform, node: process.version, gpu: runGpu },
    background: { min: round(Math.min(...bgs), 2), median: round(median(bgs), 2), max: round(Math.max(...bgs), 2) },
    loadBytes: Object.keys(loadBytes).length ? loadBytes : null,
    calibrationBest: { cpuMs: round(best.cpu, 4), gpuMs: round(best.gpu, 4) },
    cleanliness: {
      launches: runs.filter(r => r.ok && r.scene !== 'bundle').length,
      dirty: runs.filter(isDirty).length,
      superseded: runs.filter(r => r.superseded).length,
      reasons: Object.entries(runs.flatMap(r => (Array.isArray(r.dirty) ? r.dirty : []).map((d: string) => d
        .replace(/[\d.]+ CPU cores \(.*\)$/, 'N CPU cores')
        .replace(/-?[\d.]+ %/, 'N %')
        .replace(/ \([\d.]+ MHz vs [\d.]+ MHz\)$/, '')
        .replace(/ \(PID [\d, ]+\)$/, ''))).reduce((m: Record<string, number>, d: string) => { m[d] = (m[d] ?? 0) + 1; return m; }, {})),
    },
  };
  const slim = runs.map(r => { const c = { ...r }; if (c.shot) c.shot = { ...c.shot, thumb: undefined }; return c; });
  for (const a of Object.values(aggregated)) if (a.shot) a.shot = { ...a.shot, thumb: undefined };
  await writeFile(join(resultsDir, `${name}.json`), JSON.stringify({ meta, aggregated, runs: slim }, null, 1));
  await writeFile(join(resultsDir, `${name}.md`), markdown(meta, aggregated, runs));
  console.log(`bench: wrote ${relative(process.cwd(), join(resultsDir, `${name}.json`))} and .md`);
  if (invalid.length) {
    const first = invalid[0];
    throw new StopRun(`--strict: ${invalid.length} failed or dirty launches in final report; first: ${first.engine} ${first.scene} rep ${first.rep}`);
  }
  if (performanceGate && performanceGate.status !== 'pass') throw new StopRun(`--gate ${performanceGate.mode}: ${performanceGate.status}`);
}

async function performanceReport(options: GateOptions, name: string, resultsDir: string, runs: GateRun[], referenceEngine: string, invalidLaunches: boolean): Promise<GateReport> {
  const profile = options.mode === 'calibrate' && !options.columns ? releaseMetrics(options.platform, 5) : metricsFor;
  const selectMetrics: typeof metricsFor = (group, engine) => profile(group, engine)
    .filter(metric => !options.columns || options.columns.includes(metric.id));
  const marginsFile = options.marginsFile ?? join(resultsDir, `${name}-gate-margins.json`);
  if (options.mode === 'calibrate') {
    const { report, margins } = calibrateGateMargins(runs, name, selectMetrics);
    if (invalidLaunches) {
      report.status = 'incomplete';
      margins.validated = false;
    }
    await writeFile(marginsFile, JSON.stringify(margins, null, 2) + '\n');
    console.log(`bench: wrote ${relative(process.cwd(), marginsFile)} (${report.status})`);
    return report;
  }
  const margins: GateMargins = JSON.parse(await readFile(marginsFile, 'utf8'));
  if (margins?.version !== 1 || typeof margins.calibrationRun !== 'string' || typeof margins.validated !== 'boolean'
    || !Array.isArray(margins.margins) || margins.margins.some(row => !row || typeof row.scene !== 'string'
      || typeof row.metric !== 'string' || !Number.isFinite(row.margin) || row.margin < 0.05)) {
    throw new Error(`invalid performance gate margins in ${marginsFile}`);
  }
  const sourceRuns = runs.map(run => ({
    ...run, source: run.source ?? name,
    // The evaluator pairs its baseline under the Zorza row. Keep the chosen tree's label in the outer report.
    engine: run.engine === referenceEngine ? 'zorza' : run.engine,
  }));
  const reruns = options.rerun
    ? (JSON.parse(await readFile(join(BENCH, 'results', 'raw', options.rerun, 'runs.json'), 'utf8')) as GateRun[])
      .map(run => ({ ...run, source: options.rerun }))
    : [];
  if (options.strict && reruns.length) {
    assessLaunches(reruns, undefined, true);
    invalidLaunches ||= reruns.some(r => !r.superseded && (!r.ok || isDirty(r)));
  }
  const report = options.mode === 'release' ? evaluateReleaseGate(sourceRuns, margins, options.platform, reruns)
    : evaluatePerformanceGate(sourceRuns, margins, 5, 'dev', selectMetrics);
  if (invalidLaunches) report.status = 'incomplete';
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (e) {
    if (!(e instanceof StopRun)) throw e;
    console.error(`bench: ${e.message}`);
    process.exitCode = 2;
  }
}
