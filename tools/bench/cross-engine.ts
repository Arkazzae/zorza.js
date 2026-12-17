// Cross-engine comparison of the 3D renderer, collected as one-repetition strict batches by an unattended runner
// (tools/bench/cross-engine.sh) and judged here by the paired rules of tools/bench/gate.ts.
//
// The runner calls `missing` before each batch, `status` for progress and the DONE marker. `analyse` reads every
// batch back, keys each launch by the repetition its batch belongs to (a one-repetition batch records rep 0) and
// judges each scene, backend and metric with the independent A/B and C/D controls of browser-pair-gate.ts:
//
//   node tools/bench/cross-engine.ts missing --state <run dir> --runs <bench/.runs> --rep 3 --scene static10k --backend webgpu
//   node tools/bench/cross-engine.ts status --state <run dir> --runs <bench/.runs>
//   node tools/bench/cross-engine.ts analyse --state <run dir> --runs <bench/.runs> [--json out.json] [--markdown out.md]
//     [--max-load N] [--flag-load N]
//
// The run directory holds params.json (written by the runner) and renderers.json, the WebGL renderer the runner's
// latest preflight found for each WebGL row.
//
// It reads records and never launches anything.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { BABYLON_SNAPSHOT, isLoadScene, judgePairedRatios, noiseMargin, pairedRatio, STANDARD_FRAME_SCENES, validatedControlMargin,
  type PairedVerdict } from './gate.ts';

export type CrossBackend = 'webgpu' | 'webgl2';
export type WebGlProfile = 'hardware' | 'h3';
export const CROSS_BACKENDS: readonly CrossBackend[] = ['webgpu', 'webgl2'];
type Mode = 'capped' | 'uncapped' | 'cold';
const FRAME_MODES: readonly Mode[] = ['capped', 'uncapped'];
/** A cold-load scene has one launch per row (bench.ts records it without a mode); a frame scene has two. */
export const modesOf = (scene: string, frameModes: readonly Mode[] = FRAME_MODES): readonly Mode[] => (isLoadScene(scene) ? ['cold'] : frameModes);
const launchMode = (r: LaunchRecord): Mode | undefined => (isLoadScene(String(r.scene)) ? 'cold' : r.mode);

/** The five render workloads of the release evidence and S5 `particles`. `instances100k` is one of the five. */
export const CROSS_SCENES: readonly string[] = [...STANDARD_FRAME_SCENES, 'particles'];

/**
 * A is the Zorza row every competitor pairs with. B sets the noise margin against A over the first five
 * repetitions; C and D are an independent pair that validates it over five and replays it over nine
 * (bench/render2d/README.md, `independent-cd`).
 */
export interface BackendRows {
  controls: { a: string; b: string; c: string; d: string };
  competitors: readonly string[];
  floor: readonly string[];
}
export const CROSS_ROWS: Readonly<Record<CrossBackend, BackendRows>> = {
  webgpu: {
    controls: { a: 'zorza', b: 'zorza-aa1', c: 'zorza-aa2', d: 'zorza-aa3' },
    competitors: ['three-webgpu', 'babylon-webgpu', BABYLON_SNAPSHOT, 'playcanvas-webgpu'],
    floor: ['null'],
  },
  webgl2: {
    controls: { a: 'zorza-webgl2', b: 'zorza-aa1:backend=webgl2', c: 'zorza-aa2:backend=webgl2', d: 'zorza-aa3:backend=webgl2' },
    competitors: ['three-webgl', 'babylon-webgl', 'playcanvas-webgl'],
    floor: [],
  },
};

/** The backend an engine row draws with: a WebGL row of any engine, or a Zorza row forced to WebGL 2. */
export function backendOf(engine: string): CrossBackend {
  const [base, params = ''] = engine.split(':');
  return base.includes('webgl') || new URLSearchParams(params).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
}

export type RowLayout = Readonly<Record<CrossBackend, BackendRows>>;

/** Every row of one backend's batch, extra competitor variants last, rotated by the repetition like tools/bench.ts. */
export function batchRows(backend: CrossBackend, rep: number, extra: readonly string[] = [], layout: RowLayout = CROSS_ROWS): string[] {
  const { controls, competitors, floor } = layout[backend];
  const rows = [...new Set([...floor, controls.a, controls.b, controls.c, controls.d, ...competitors,
    ...extra.filter(engine => backendOf(engine) === backend)])];
  return rows.map((_, i) => rows[(i + rep) % rows.length]);
}

export function sceneSlug(scene: string): string {
  return scene.replace(/[^A-Za-z0-9]/g, '_');
}

/** One bench.ts invocation of a run: `<run>--r<rep>--<backend>--<scene slug>--p<part>`, a single directory name. */
export function batchName(run: string, rep: number, backend: CrossBackend, scene: string, part: number): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._]*(?:-[A-Za-z0-9._]+)*$/.test(run)) throw new Error(`Run names use letters, digits, dots, underscores and single dashes: ${run}`);
  return `${run}--r${rep}--${backend}--${sceneSlug(scene)}--p${part}`;
}

export interface BatchId { name: string; run: string; rep: number; backend: CrossBackend; slug: string; part: number }
export function parseBatchName(name: string): BatchId | null {
  const m = /^(.+)--r(\d+)--(webgpu|webgl2)--([A-Za-z0-9_]+)--p(\d+)$/.exec(name);
  return m ? { name, run: m[1], rep: Number(m[2]), backend: m[3] as CrossBackend, slug: m[4], part: Number(m[5]) } : null;
}

export interface CrossParams {
  run: string;
  commit: string;
  scenes: string[];
  reps: number;
  backends: CrossBackend[];
  extra: string[];
  /** New campaigns require a renderer captured by every launch. Older runs used a probe per competitor. */
  webglProfile?: WebGlProfile;
  /** Rows in place of CROSS_ROWS, e.g. Zorza against an older checkout named by `trees`. */
  rows?: RowLayout;
  /** `name=path` checkouts passed to tools/bench.ts as --zorza-tree. */
  trees?: string[];
  /** The one launch resolution of the run, `1920x1080` when absent. */
  res?: string;
  /** Frame modes of the run, both when absent; e.g. uncapped alone at a second resolution. */
  modes?: ('capped' | 'uncapped')[];
}

/** The launch size of a run. */
export function runSize(params: Pick<CrossParams, 'res'>): { width: number; height: number } {
  const m = /^(\d+)x(\d+)$/.exec(params.res ?? '1920x1080');
  if (!m) throw new Error(`cross-engine: resolution expects WIDTHxHEIGHT, got ${params.res}`);
  return { width: Number(m[1]), height: Number(m[2]) };
}

export type LaunchRecord = Record<string, any>;
export interface BatchRecords { id: BatchId; records: LaunchRecord[] }

/** Every named batch, accepting launches only from the commit pinned before its first browser starts. */
export function readBatches(runsDir: string, run: string, commit: string): BatchRecords[] {
  if (!existsSync(runsDir)) return [];
  const batches: BatchRecords[] = [];
  for (const name of readdirSync(runsDir).sort()) {
    const id = parseBatchName(name);
    if (!id || id.run !== run) continue;
    const dir = join(runsDir, name);
    let records: LaunchRecord[] = [];
    // Older runs have no pin. Their part numbers still reserve their output paths.
    try {
      if (readFileSync(join(dir, 'commit'), 'utf8').trim() === commit) {
        const raw = JSON.parse(readFileSync(join(dir, 'render', 'raw', 'runs.json'), 'utf8'));
        if (Array.isArray(raw)) records = raw.filter(row => row && typeof row === 'object');
      }
    } catch { /* an interrupted launch can leave a truncated result */ }
    batches.push({ id, records });
  }
  return batches;
}

/** A launch the harness kept: it finished, was not replaced by a retry, and the machine was clean during it. */
const kept = (r: LaunchRecord): boolean => r.ok === true && !r.superseded && Array.isArray(r.dirty) && r.dirty.length === 0;

export interface MissingPlan {
  both: string[];
  capped: string[];
  uncapped: string[];
  cold: string[];
  /** Launches no longer retried, with the reason. */
  given: { engine: string; mode: Mode; reason: string }[];
  /** Batches of this cell that recorded a launch, and the number the next batch takes. */
  parts: number;
  next: number;
}

/** A failed launch is retried once more, a dirty one three more times; then the pair stays incomplete. */
export const MAX_FAILED = 2, MAX_LAUNCHES = 4;

/** What a cell (repetition, scene, backend) still lacks, in its rotated row order. */
export function missingLaunches(batches: readonly BatchRecords[], rep: number, scene: string, backend: CrossBackend,
  extra: readonly string[] = [], webglProfile?: WebGlProfile, layout: RowLayout = CROSS_ROWS, frameModes: readonly Mode[] = FRAME_MODES): MissingPlan {
  const cell = batches.filter(b => b.id.rep === rep && b.id.backend === backend && b.id.slug === sceneSlug(scene));
  const records = cell.flatMap(b => b.records).filter(r => r.scene === scene);
  const plan: MissingPlan = {
    both: [], capped: [], uncapped: [], cold: [], given: [],
    parts: cell.filter(b => b.records.length).length, next: cell.reduce((n, b) => Math.max(n, b.id.part), 0) + 1,
  };
  const modes = modesOf(scene, frameModes);
  for (const engine of batchRows(backend, rep, extra, layout)) {
    const lacking: Mode[] = [];
    for (const mode of modes) {
      const launches = records.filter(r => r.engine === engine && launchMode(r) === mode);
      if (launches.some(r => kept(r) && (backend !== 'webgl2' || (!webglProfile && !r.infoAtStart?.glRenderer)
        || !glRendererProblem(r.infoAtStart?.glRenderer, webglProfile)))) continue;
      const failed = launches.filter(r => r.ok !== true).length;
      if (failed >= MAX_FAILED) plan.given.push({ engine, mode, reason: `${failed} failed launches: ${String(launches.find(r => r.ok !== true)?.error ?? '').split('\n')[0]}` });
      else if (launches.length >= MAX_LAUNCHES) plan.given.push({ engine, mode, reason: `${launches.length} launches, none clean` });
      else lacking.push(mode);
    }
    if (lacking.length === 2 && modes.length === 2) plan.both.push(engine);
    else if (lacking.length === 1) plan[lacking[0]].push(engine);
  }
  return plan;
}

export interface RunStatus { required: number; kept: number; given: number; missing: string[] }
export function runStatus(params: CrossParams, batches: readonly BatchRecords[]): RunStatus {
  const status: RunStatus = { required: 0, kept: 0, given: 0, missing: [] };
  for (let rep = 0; rep < params.reps; rep++) {
    for (const scene of params.scenes) {
      for (const backend of params.backends) {
        const rows = batchRows(backend, rep, params.extra, params.rows);
        const plan = missingLaunches(batches, rep, scene, backend, params.extra, params.webglProfile, params.rows, params.modes);
        const lacking = plan.both.length * 2 + plan.capped.length + plan.uncapped.length + plan.cold.length;
        const launches = rows.length * modesOf(scene, params.modes).length;
        status.required += launches;
        status.given += plan.given.length;
        status.kept += launches - lacking - plan.given.length;
        for (const engine of plan.both) status.missing.push(`r${rep} ${scene} ${engine} capped+uncapped`);
        for (const mode of [...FRAME_MODES, 'cold' as const]) for (const engine of plan[mode]) status.missing.push(`r${rep} ${scene} ${engine} ${mode}`);
        for (const g of plan.given) status.missing.push(`r${rep} ${scene} ${g.engine} ${g.mode} (given up: ${g.reason})`);
      }
    }
  }
  return status;
}

// ---------------------------------------------------------------------------
// Analysis

export interface CrossMetric { id: string; title: string; mode: Mode; path: string; backends: readonly CrossBackend[]; unit: string }
/** Lower is better for every metric, so a paired ratio is competitor ÷ Zorza and above 1 favours Zorza. */
export const CROSS_METRICS: readonly CrossMetric[] = [
  { id: 'engine-cpu', title: 'Engine CPU, capped', mode: 'capped', path: 'cpu.engine.mean', backends: CROSS_BACKENDS, unit: 'ms' },
  { id: 'gpu-busy', title: 'GPU busy, uncapped', mode: 'uncapped', path: 'gpu.busy.p50', backends: ['webgpu'], unit: 'ms' },
  { id: 'frame-time', title: 'Frame time, uncapped', mode: 'uncapped', path: 'intervals.msPerFrame', backends: CROSS_BACKENDS, unit: 'ms' },
  { id: 'frame-p99', title: 'Frame interval p99, capped', mode: 'capped', path: 'intervals.p99', backends: CROSS_BACKENDS, unit: 'ms' },
  { id: 'dropped', title: 'Dropped frames, capped', mode: 'capped', path: 'intervals.dropped', backends: CROSS_BACKENDS, unit: 'frames' },
  { id: 'first-frame', title: 'First frame, cold load', mode: 'cold', path: 'firstFrameMs', backends: CROSS_BACKENDS, unit: 'ms' },
];
/** The metrics a scene has: the cold first frame for a load scene, the frame metrics otherwise. */
export const metricsOfScene = (scene: string, frameModes: readonly Mode[] = FRAME_MODES): readonly CrossMetric[] =>
  CROSS_METRICS.filter(m => modesOf(scene, frameModes).includes(m.mode));

function read(record: LaunchRecord, path: string): number {
  let value: unknown = record;
  for (const key of path.split('.')) value = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return typeof value === 'number' ? value : NaN;
}
const middle = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2 : NaN;
};
const calibration = (record: LaunchRecord, key: 'cpuMs' | 'gpuMs'): number => {
  const values = [record.calibrationStart, record.calibrationEnd].map(c => Array.isArray(c?.[key]) ? middle(c[key]) : NaN);
  return values.some(v => !Number.isFinite(v)) ? NaN : Math.max(...values);
};

/** Limits of tools/bench.ts (CLEAN): calibration within 10 % (CPU) and 15 % (GPU) of the quiet reference. */
export const REFERENCE_LIMITS = { cpu: 0.10, gpu: 0.15, update: 0.30, updateMinMs: 0.2 };

export interface LaunchNote {
  batch: string;
  engine: string;
  scene: string;
  mode: Mode;
  rep: number;
  backend: CrossBackend;
  startedAt: string | null;
  load1: number | null;
  foreignCores: number | null;
  idleGpuPercent: number | null;
  calibrationCpuMs: number | null;
  calibrationGpuMs: number | null;
  refused: string[];
  highLoad: boolean;
}

export interface AnalyseOptions {
  maxLoad?: number;
  flagLoad?: number;
  /** WebGL renderer strings the runner probed per engine row, for rows whose adapter does not report its own. */
  renderers?: Readonly<Record<string, string>>;
  quality?: readonly QualityCheck[];
}

interface QualityCheck {
  scene: string;
  backend: CrossBackend;
  engine: string;
  matches: boolean;
  evidence: string;
}

export function readQuality(state: string, commit: string): QualityCheck[] {
  const path = join(state, 'quality.json');
  if (!existsSync(path)) return [];
  const quality = JSON.parse(readFileSync(path, 'utf8'));
  if (quality.commit !== commit || !Array.isArray(quality.rows)) {
    throw new Error('cross-engine: quality.json must name the measured commit and contain a rows array');
  }
  for (const row of quality.rows) {
    if (!row || typeof row.scene !== 'string' || typeof row.engine !== 'string' ||
      !CROSS_BACKENDS.includes(row.backend) || typeof row.matches !== 'boolean' || typeof row.evidence !== 'string' || !row.evidence.trim()) {
      throw new Error('cross-engine: invalid quality row');
    }
  }
  return quality.rows;
}

const SOFTWARE_GL = /llvmpipe|softpipe|swiftshader|software|basic render driver|gdi generic|lavapipe|mesa offscreen/i;
const MASKED_GL = /^(?:webgl(?: 2)?|webkit webgl|angle|unknown)$/i;

export function glRendererProblem(gl: unknown, profile?: WebGlProfile): string | null {
  if (typeof gl !== 'string' || !gl.trim() || MASKED_GL.test(gl.trim())) return 'WebGL renderer not on record';
  if (SOFTWARE_GL.test(gl)) return `software WebGL (${gl})`;
  if (profile === 'h3' && (!/Vulkan/i.test(gl) || !/RADV/i.test(gl) || !/R9700|GFX1201|0x0*7551/i.test(gl))) {
    return `expected h3 Vulkan RADV on the R9700, saw ${gl}`;
  }
  return null;
}
/** The WebGL renderer a launch drew with: its own report (Zorza rows) or the runner's probe of that row. */
export function glRendererOf(record: LaunchRecord, renderers: Readonly<Record<string, string>> = {}): string | null {
  const own = record.infoAtStart?.glRenderer;
  return typeof own === 'string' && own ? own : renderers[record.engine] ?? null;
}

/**
 * Every launch with the reasons the protocol refuses it. Beyond the harness's own verdict (failed, superseded,
 * dirty), a batch's strict reference is its own, so each launch is also held to the quietest reference of the
 * whole run, and the uncapped shared update to its fastest launch for the same engine and scene, as one
 * long run of tools/bench.ts would. Launches must also share the run's build, browser and flags.
 */
export function judgeLaunches(batches: readonly BatchRecords[], options: AnalyseOptions = {}): LaunchNote[] {
  return judged(batches, options).map(({ note }) => note);
}

function judged(batches: readonly BatchRecords[], options: AnalyseOptions, webglProfile?: WebGlProfile,
  size = { width: 1920, height: 1080 }): { note: LaunchNote; r: LaunchRecord }[] {
  const all = batches.flatMap(b => b.records.filter(r => launchMode(r) !== undefined).map(r => ({ batch: b.id, r })));
  const strictRefs = all.map(({ r }) => r.strictReference).filter(Boolean);
  const refCpu = Math.min(...strictRefs.map((s: { cpu: number }) => s.cpu).filter(Number.isFinite));
  const refGpu = Math.min(...strictRefs.map((s: { gpu: number | null }) => s.gpu ?? NaN).filter(Number.isFinite));
  const bestUpdate = new Map<string, number>();
  for (const { r } of all) {
    const u = read(r, 'cpu.update.mean');
    if (r.mode === 'uncapped' && kept(r) && Number.isFinite(u)) bestUpdate.set(`${r.engine}|${r.scene}`, Math.min(bestUpdate.get(`${r.engine}|${r.scene}`) ?? Infinity, u));
  }
  const commonest = (values: string[]): string | undefined => {
    const counts = new Map<string, number>();
    for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  };
  // One build across the run, except that the rows of another checkout (tools/bench.ts --zorza-tree) keep that tree's.
  const treeKey = (r: LaunchRecord): string => String(r.engineTree ?? '');
  const builds = new Map([...new Set(all.map(({ r }) => treeKey(r)))].map(tree =>
    [tree, commonest(all.filter(({ r }) => r.ok && treeKey(r) === tree).map(({ r }) => String(r.engineHash)))]));
  const chrome = commonest(all.filter(({ r }) => r.ok).map(({ r }) => String(r.chrome?.version)));
  const flags = new Map<string, string | undefined>(CROSS_BACKENDS.flatMap(backend => [...FRAME_MODES, 'cold' as const].map(mode => [`${backend}/${mode}`,
    commonest(all.filter(({ batch, r }) => batch.backend === backend && launchMode(r) === mode && kept(r))
      .map(({ r }) => JSON.stringify(stripWindow(r.chrome?.flags))))] as const)));
  const notes = all.map(({ batch, r }): { note: LaunchNote; r: LaunchRecord } => {
    const refused: string[] = [];
    const mode = launchMode(r)!;
    if (r.ok !== true) refused.push(`failed: ${String(r.error ?? r.errors?.[0] ?? 'no result').split('\n')[0]}`);
    if (r.superseded) refused.push('superseded by a retry');
    for (const reason of Array.isArray(r.dirty) ? r.dirty : []) refused.push(`dirty: ${reason}`);
    if (r.ok === true) {
      if (!r.strictReference) refused.push('not a strict launch');
      // A cold launch measures from navigation and runs no calibration (tools/bench.ts runLoad).
      const cpu = mode === 'cold' ? refCpu : calibration(r, 'cpuMs'), gpu = mode === 'cold' ? NaN : calibration(r, 'gpuMs');
      if (!Number.isFinite(cpu)) refused.push('no calibration');
      else if (cpu > refCpu * (1 + REFERENCE_LIMITS.cpu)) refused.push(`CPU reference ${Math.round((cpu / refCpu - 1) * 100)} % slower than the run's quiet reference`);
      if (Number.isFinite(gpu) && Number.isFinite(refGpu) && gpu > refGpu * (1 + REFERENCE_LIMITS.gpu)) {
        refused.push(`GPU reference ${Math.round((gpu / refGpu - 1) * 100)} % slower than the run's quiet reference`);
      }
      const u = read(r, 'cpu.update.mean'), best = bestUpdate.get(`${r.engine}|${r.scene}`) ?? NaN;
      if (r.mode === 'uncapped' && best >= REFERENCE_LIMITS.updateMinMs && u > best * (1 + REFERENCE_LIMITS.update)) {
        refused.push(`shared scene update ${Math.round((u / best - 1) * 100)} % slower than this engine's fastest launch`);
      }
      const build = builds.get(treeKey(r));
      if (String(r.engineHash) !== build) refused.push(`build ${r.engineHash} is not the run's ${build}`);
      if (String(r.chrome?.version) !== chrome) refused.push(`browser ${r.chrome?.version} is not the run's ${chrome}`);
      if (JSON.stringify(stripWindow(r.chrome?.flags)) !== flags.get(`${batch.backend}/${mode}`)) refused.push('browser flags differ from the backend\'s other launches in this mode');
      if (r.width !== size.width || r.height !== size.height) refused.push(`launch resolution differs from ${size.width}×${size.height}`);
      if (batch.backend === 'webgpu' && (r.gpuAdapter?.fallback || r.adapter?.fallback ||
          SOFTWARE_GL.test(String(r.gpuAdapter?.description ?? r.adapter?.description ?? '')))) refused.push('software WebGPU');
      if (batch.backend === 'webgl2') {
        // A preflight probe can only stand in for a launch in historical reports.
        const problem = glRendererProblem(glRendererOf(r, webglProfile ? undefined : options.renderers), webglProfile);
        if (problem) refused.push(problem);
      }
      if (r.infoAtStart?.backend && r.infoAtStart.backend !== batch.backend) refused.push(`drew with ${r.infoAtStart.backend}, not ${batch.backend}`);
    }
    const load1 = Array.isArray(r.background?.loadavg) ? Number(r.background.loadavg[0]) : null;
    if (options.maxLoad !== undefined && load1 !== null && load1 > options.maxLoad) refused.push(`host load ${load1} above ${options.maxLoad}`);
    return { r, note: {
      batch: batch.name, engine: r.engine, scene: r.scene, mode, rep: batch.rep, backend: batch.backend,
      startedAt: r.startedAt ?? null, load1, foreignCores: r.machine?.foreignCpu?.cores ?? null, idleGpuPercent: r.machine?.idleGpuPercent ?? null,
      calibrationCpuMs: finite(calibration(r, 'cpuMs')), calibrationGpuMs: finite(calibration(r, 'gpuMs')), refused,
      highLoad: options.flagLoad !== undefined && load1 !== null && load1 > options.flagLoad,
    } };
  });
  // A repetition contributes exactly one kept launch per row and mode (tools/bench/gate.ts cleanLaunches).
  const clean = new Map<string, LaunchNote[]>();
  for (const { note } of notes) {
    if (note.refused.length) continue;
    const key = JSON.stringify([note.backend, note.scene, note.engine, note.mode, note.rep]);
    clean.set(key, [...(clean.get(key) ?? []), note]);
  }
  for (const list of clean.values()) if (list.length > 1) for (const note of list) note.refused.push('more than one kept launch for this repetition');
  return notes;
}

const finite = (v: number): number | null => (Number.isFinite(v) ? v : null);
/** The window size is the launch's resolution, the same in every launch of a run; the rest must match. */
const stripWindow = (flags: unknown): unknown => (Array.isArray(flags) ? flags.filter(f => !String(f).startsWith('--window-size=')) : flags);

export type CrossVerdict = 'ahead' | 'tie within margin' | 'behind' | 'undecided';

export interface ControlCheck {
  scene: string;
  backend: CrossBackend;
  metric: string;
  abRatios: (number | null)[];
  cdRatios: (number | null)[];
  calibrated: number | null;
  validation: PairedVerdict;
  replay: PairedVerdict;
  /** The validated margin, or null when the A/A controls did not validate it. */
  margin: number | null;
}

export interface Comparison {
  scene: string;
  backend: CrossBackend;
  metric: string;
  competitor: string;
  zorzaMedian: number | null;
  competitorMedian: number | null;
  ratios: (number | null)[];
  pairs: number;
  favourZorza: number;
  favourCompetitor: number;
  equal: number;
  medianRatio: number | 'Infinity' | null;
  margin: number | null;
  protocol: PairedVerdict['verdict'];
  verdict: CrossVerdict;
  note: string | null;
}

export interface CrossAnalysis {
  params: CrossParams;
  launches: { total: number; kept: number; refused: number; highLoadKept: number };
  reference: { cpuMs: number | null; gpuMs: number | null };
  controls: ControlCheck[];
  comparisons: Comparison[];
  notes: LaunchNote[];
}

export function analyse(params: CrossParams, batches: readonly BatchRecords[], options: AnalyseOptions = {}): CrossAnalysis {
  const launches = judged(batches, options, params.webglProfile, runSize(params));
  const notes = launches.map(({ note }) => note);
  const values = new Map<string, number>();
  for (const { note, r } of launches) {
    if (note.refused.length) continue;
    for (const metric of metricsOfScene(note.scene, params.modes)) {
      if (metric.mode === note.mode) values.set(JSON.stringify([note.backend, note.scene, note.engine, metric.id, note.rep]), read(r, metric.path));
    }
  }
  const series = (backend: CrossBackend, scene: string, engine: string, metric: string): (number | null)[] =>
    Array.from({ length: params.reps }, (_, rep) => finite(values.get(JSON.stringify([backend, scene, engine, metric, rep])) ?? NaN));
  const paired = (base: (number | null)[], other: (number | null)[]): (number | null)[] =>
    base.map((b, i) => (b === null || other[i] === null ? null : pairedRatio(b, other[i]!)));
  const present = (ratios: (number | null)[]): number[] => ratios.filter((r): r is number => r !== null);

  const controls: ControlCheck[] = [];
  const comparisons: Comparison[] = [];
  for (const backend of params.backends) {
    const rows = (params.rows ?? CROSS_ROWS)[backend];
    const competitors = [...rows.competitors, ...params.extra.filter(engine => backendOf(engine) === backend)];
    for (const scene of params.scenes) {
      for (const metric of metricsOfScene(scene, params.modes)) {
        if (!metric.backends.includes(backend)) continue;
        const a = series(backend, scene, rows.controls.a, metric.id);
        const abRatios = paired(a, series(backend, scene, rows.controls.b, metric.id));
        const cdRatios = paired(series(backend, scene, rows.controls.c, metric.id), series(backend, scene, rows.controls.d, metric.id));
        // The first five A/B pairs set the margin; C/D validates it over five pairs and replays it over all nine.
        const firstFive = abRatios.slice(0, 5);
        const calibrated = firstFive.every(r => r !== null) ? noiseMargin(present(firstFive)) : null;
        const cdFive = cdRatios.slice(0, 5);
        const validation = judgePairedRatios(cdFive.every(r => r !== null) ? present(cdFive) : [], calibrated, 5);
        const replay = judgePairedRatios(present(cdRatios), validatedControlMargin(calibrated, validation), 9);
        const margin = params.reps === 9 ? validatedControlMargin(calibrated, replay) : null;
        controls.push({ scene, backend, metric: metric.id, abRatios, cdRatios, calibrated, validation, replay, margin });
        for (const competitor of competitors) {
          const other = series(backend, scene, competitor, metric.id);
          const ratios = paired(a, other);
          const pairs = present(ratios);
          const judged = judgePairedRatios(pairs, margin, 9);
          const quality = options.quality?.filter(row => row.scene === scene && row.backend === backend && row.engine === competitor) ?? [];
          const mismatch = quality.find(row => !row.matches);
          const diagnostic = mismatch ? `image quality differs (${mismatch.evidence})`
            : judged.verdict !== 'incomplete' && !quality.some(row => row.matches && row.evidence.trim())
              ? 'matching image quality is unverified for this scene or engine variant' : null;
          const both = a.map((v, i) => (v !== null && other[i] !== null ? [v, other[i]!] : null)).filter((p): p is number[] => p !== null);
          comparisons.push({
            scene, backend, metric: metric.id, competitor,
            zorzaMedian: finite(middle(both.map(p => p[0]))), competitorMedian: finite(middle(both.map(p => p[1]))),
            ratios, pairs: pairs.length, favourZorza: judged.higher, favourCompetitor: judged.lower,
            equal: pairs.length - judged.higher - judged.lower, medianRatio: judged.medianRatio ?? (pairs.length ? finiteOrInfinity(middle(pairs)) : null),
            margin, protocol: judged.verdict,
            ...(diagnostic ? { verdict: 'undecided' as const, note: diagnostic } : verdictOf(judged, margin, pairs.length)),
          });
        }
      }
    }
  }
  const kept = notes.filter(n => !n.refused.length);
  const refs = batches.flatMap(b => b.records).map(r => r.strictReference).filter(Boolean);
  return {
    params, controls, comparisons, notes,
    launches: { total: notes.length, kept: kept.length, refused: notes.length - kept.length, highLoadKept: kept.filter(n => n.highLoad).length },
    reference: {
      cpuMs: finite(Math.min(...refs.map((s: { cpu: number }) => s.cpu).filter(Number.isFinite))),
      gpuMs: finite(Math.min(...refs.map((s: { gpu: number | null }) => s.gpu ?? NaN).filter(Number.isFinite))),
    },
  };
}

const finiteOrInfinity = (v: number): number | 'Infinity' | null => (v === Infinity ? 'Infinity' : finite(v));

/** gate.ts's win, tie and loss, named for a reader; a tie whose median lies outside the margin says so. */
export function verdictOf(judged: PairedVerdict, margin: number | null, pairs: number): { verdict: CrossVerdict; note: string | null } {
  if (judged.verdict === 'incomplete') {
    return { verdict: 'undecided', note: margin === null ? 'the A/A controls did not validate a margin' : `${pairs} of 9 clean pairs` };
  }
  if (judged.verdict === 'win') return { verdict: 'ahead', note: null };
  if (judged.verdict === 'loss') return { verdict: 'behind', note: null };
  const median = Number(judged.medianRatio);
  if (margin !== null && median >= 1 + margin) return { verdict: 'tie within margin', note: `median favours Zorza beyond the margin, in ${judged.higher} of 9 pairs` };
  if (margin !== null && median <= 1 / (1 + margin)) return { verdict: 'tie within margin', note: `median favours the competitor beyond the margin, in ${judged.lower} of 9 pairs` };
  return { verdict: 'tie within margin', note: null };
}

// ---------------------------------------------------------------------------
// Report

const ENGINE_NAMES: Record<string, string> = {
  'three-webgpu': 'three.js', 'three-webgl': 'three.js', 'babylon-webgpu': 'Babylon.js', [BABYLON_SNAPSHOT]: 'Babylon.js FAST',
  'babylon-webgl': 'Babylon.js', 'playcanvas-webgpu': 'PlayCanvas', 'playcanvas-webgl': 'PlayCanvas',
};
const engineName = (engine: string): string => ENGINE_NAMES[engine] ?? `\`${engine}\``;
const num = (v: number | 'Infinity' | null, digits = 3): string => (v === null ? '–' : v === 'Infinity' ? '∞' : Number(v.toFixed(digits)).toString());
const ratio = (v: number | 'Infinity' | null): string => (v === null ? '–' : `${num(v, 2)}×`);
const percent = (v: number | null): string => (v === null ? '–' : `${(v * 100).toFixed(1)} %`);

export function renderMarkdown(result: CrossAnalysis): string {
  const { params } = result;
  const lines: string[] = [];
  lines.push(`Run \`${params.run}\` at \`${params.commit.slice(0, 8)}\`: ${params.reps} repetitions, ${params.scenes.length} scenes, ${params.backends.join(' and ')}.`);
  lines.push('', `Launches: ${result.launches.kept} kept, ${result.launches.refused} refused, of ${result.launches.total}. ` +
    `Quiet reference: CPU ${num(result.reference.cpuMs)} ms, GPU ${num(result.reference.gpuMs)} ms. ` +
    `Kept launches above the flagged host load: ${result.launches.highLoadKept}.`);
  for (const backend of params.backends) {
    lines.push('', `## ${backend === 'webgpu' ? 'WebGPU' : 'WebGL 2'}`);
    lines.push('', '### A/A controls', '', '| Scene | Metric | A/B margin | C/D, 5 pairs (median) | C/D, 9 pairs (median) | Validated margin |', '|---|---|---:|---|---|---:|');
    for (const c of result.controls.filter(c => c.backend === backend)) {
      lines.push(`| ${c.scene} | ${c.metric} | ${percent(c.calibrated)} | ${c.validation.verdict} (${ratio(c.validation.medianRatio)}) | ${c.replay.verdict} (${ratio(c.replay.medianRatio)}) | ${percent(c.margin)} |`);
    }
    for (const metric of CROSS_METRICS.filter(m => m.backends.includes(backend))) {
      lines.push('', `### ${metric.title} (${metric.unit})`, '',
        '| Scene | Competitor | Zorza median | Competitor median | Median ratio | Pairs for Zorza / competitor / equal | Margin | Verdict |',
        '|---|---|---:|---:|---:|---|---:|---|');
      for (const c of result.comparisons.filter(c => c.backend === backend && c.metric === metric.id)) {
        lines.push(`| ${c.scene} | ${engineName(c.competitor)} | ${num(c.zorzaMedian, 4)} | ${num(c.competitorMedian, 4)} | ${ratio(c.medianRatio)} | ` +
          `${c.favourZorza} / ${c.favourCompetitor} / ${c.equal} of ${c.pairs} | ${percent(c.margin)} | ${c.verdict}${c.note ? ` (${c.note})` : ''} |`);
      }
    }
  }
  const notAhead = result.comparisons.filter(c => c.verdict !== 'ahead');
  lines.push('', '## Comparisons behind, tied or undecided', '');
  if (!notAhead.length) lines.push('Nowhere: every comparison is ahead.');
  for (const c of notAhead) {
    const metric = CROSS_METRICS.find(m => m.id === c.metric)!;
    lines.push(`- ${c.backend === 'webgpu' ? 'WebGPU' : 'WebGL 2'} ${c.scene}, ${metric.title.toLowerCase()} against ${engineName(c.competitor)}: ` +
      `**${c.verdict}**${c.note ? `, ${c.note}` : ''}; Zorza ${num(c.zorzaMedian, 4)} against ${num(c.competitorMedian, 4)} ${metric.unit}, ` +
      `median ratio ${ratio(c.medianRatio)}, ${c.favourZorza} of ${c.pairs} pairs favour Zorza.`);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Command line

export function readParams(state: string): CrossParams {
  return JSON.parse(readFileSync(join(state, 'params.json'), 'utf8')) as CrossParams;
}

export async function runCrossEngineCli(argv = process.argv.slice(2)): Promise<void> {
  const [command, ...rest] = argv;
  if (command === 'webgl-rows') {
    // With a run directory, its own rows; otherwise the standard rows and the extra variants given.
    const params = rest[0] === '--state' ? readParams(rest[1]) : null;
    console.log(batchRows('webgl2', 0, params ? params.extra : rest[0] ? rest[0].split(',') : [], params?.rows).join('\n'));
    return;
  }
  if (command === 'webgl-renderer') {
    const problem = glRendererProblem(rest[0], rest[1] === 'h3' ? 'h3' : 'hardware');
    if (problem) { console.error(problem); process.exitCode = 1; }
    return;
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      state: { type: 'string' }, runs: { type: 'string' }, rep: { type: 'string' }, scene: { type: 'string' }, backend: { type: 'string' },
      json: { type: 'string' }, markdown: { type: 'string' }, 'max-load': { type: 'string' }, 'flag-load': { type: 'string', default: '12' },
    },
  });
  if (!values.state || !values.runs) throw new Error('cross-engine: --state <run dir> and --runs <bench/.runs> are required');
  const params = readParams(values.state);
  const batches = readBatches(values.runs, params.run, params.commit);
  if (command === 'missing') {
    const backend = values.backend as CrossBackend;
    if (!CROSS_BACKENDS.includes(backend) || values.rep === undefined || !values.scene) throw new Error('cross-engine missing: --rep, --scene and --backend are required');
    const plan = missingLaunches(batches, Number(values.rep), values.scene, backend, params.extra, params.webglProfile, params.rows, params.modes);
    // One line per batch the runner should start, then what it no longer retries.
    console.log(`parts ${plan.parts} ${plan.next}`);
    if (plan.both.length) console.log(`both ${plan.both.join(',')}`);
    if (plan.capped.length) console.log(`capped ${plan.capped.join(',')}`);
    if (plan.uncapped.length) console.log(`uncapped ${plan.uncapped.join(',')}`);
    if (plan.cold.length) console.log(`cold ${plan.cold.join(',')}`);
    for (const g of plan.given) console.log(`given ${g.engine} ${g.mode} ${g.reason}`);
  } else if (command === 'status') {
    const status = runStatus(params, batches);
    console.log(`${status.kept}/${status.required} launches kept, ${status.given} given up, ${status.missing.length} missing`);
    for (const line of status.missing.slice(0, 40)) console.log(`  ${line}`);
    if (status.missing.length > 40) console.log(`  … ${status.missing.length - 40} more`);
  } else if (command === 'analyse') {
    const renderers = join(values.state, 'renderers.json');
    const options: AnalyseOptions = {
      maxLoad: values['max-load'] === undefined ? undefined : Number(values['max-load']),
      flagLoad: Number(values['flag-load']),
      quality: readQuality(values.state, params.commit),
      renderers: existsSync(renderers) ? JSON.parse(readFileSync(renderers, 'utf8')) as Record<string, string> : {},
    };
    const result = analyse(params, batches, options);
    const markdown = renderMarkdown(result);
    if (values.json) { await mkdir(dirname(values.json), { recursive: true }); await writeFile(values.json, JSON.stringify(result, null, 2) + '\n'); }
    if (values.markdown) { await mkdir(dirname(values.markdown), { recursive: true }); await writeFile(values.markdown, markdown); }
    if (!values.markdown) process.stdout.write(markdown);
  } else {
    throw new Error('cross-engine: expected missing, status or analyse');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void runCrossEngineCli().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
