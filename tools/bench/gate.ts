const MIN_MARGIN = 0.05;
const FLOOR_RATIO = 1.25;
const FRAME_BUDGET_MS = 1000 / 60 + 0.1;

export type GateRepetitions = 5 | 9;
export type GateVerdict = 'win' | 'tie' | 'loss' | 'incomplete';

export interface PairedVerdict {
  verdict: GateVerdict;
  pairs: number;
  higher: number;
  lower: number;
  medianRatio: number | 'Infinity' | null;
  winP: number | null;
  lossP: number | null;
}

export interface GateRun {
  engine: string;
  scene: string;
  width: number;
  height: number;
  rep: number;
  mode?: 'capped' | 'uncapped';
  source?: string;
  ok: boolean;
  dirty?: readonly string[];
  superseded?: boolean;
  engineHash?: string;
  chrome?: { version?: string; flags?: readonly string[]; cpuList?: string };
  [key: string]: unknown;
}

export interface GateGroup {
  scene: string;
  width: number;
  height: number;
  source: string;
  rows: Map<string, GateRun[]>;
}

export function groupGateRuns(runs: readonly GateRun[]): GateGroup[] {
  const groups = new Map<string, GateGroup>();
  for (const run of runs) {
    const source = run.source ?? '';
    const { scene, width, height } = run;
    const key = JSON.stringify([source, scene, width, height]);
    let group = groups.get(key);
    if (!group) {
      group = { source, scene, width, height, rows: new Map() };
      groups.set(key, group);
    }
    const engine = run.engine.split('@')[0];
    const row = group.rows.get(engine);
    if (row) row.push(run);
    else group.rows.set(engine, [run]);
  }
  return [...groups.values()];
}

type GatePhase = NonNullable<GateRun['mode']> | 'load' | 'bundle';
type ReadMeasurement = (run: GateRun) => number;
const phaseOf = (run: GateRun): string => run.mode ?? (run.scene.startsWith('load:') ? 'load' : run.scene);

/** Once a retry is accepted, a repetition contributes exactly one clean launch. */
function cleanLaunches(runs: readonly GateRun[], phase: GatePhase): Map<number, GateRun | null> {
  const byRep = new Map<number, GateRun | null>();
  for (const run of runs) {
    if (!run.ok || run.superseded || run.dirty?.length || phaseOf(run) !== phase) continue;
    byRep.set(run.rep, byRep.has(run.rep) ? null : run);
  }
  return byRep;
}

export function collectPairedRatios(
  group: GateGroup, comparison: string, phase: GatePhase, read: ReadMeasurement, repetitions: GateRepetitions | 1, baseline = 'zorza',
): number[] {
  const zorza = cleanLaunches(group.rows.get(baseline) ?? [], phase);
  const other = cleanLaunches(group.rows.get(comparison) ?? [], phase);
  const ratios: number[] = [];
  for (let rep = 0; rep < repetitions; rep++) {
    const first = zorza.get(rep), second = other.get(rep);
    if (!first || !second) continue;
    const base = read(first), candidate = read(second);
    if (phase === 'bundle' && (!(base > 0) || !(candidate > 0))) continue;
    const ratio = pairedRatio(base, candidate);
    if (ratio !== null) ratios.push(ratio);
  }
  return ratios;
}

function measurement(run: GateRun, path: string): number {
  let value: unknown = run;
  for (const key of path.split('.')) {
    value = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  }
  return typeof value === 'number' ? value : NaN;
}

const gcCount = (run: GateRun): number => measurement(run, 'heap.gc.minor') + measurement(run, 'heap.gc.major');

export interface GateMetric {
  id: string;
  title: string;
  phase: GatePhase;
  read: ReadMeasurement;
}

function metric(id: string, title: string, phase: GatePhase, path: string): GateMetric {
  return { id, title, phase, read: run => measurement(run, path) };
}

export const FRAME_METRICS: readonly GateMetric[] = [
  metric('engine-cpu', 'Engine CPU', 'capped', 'cpu.engine.mean'),
  metric('gpu-busy', 'GPU busy', 'uncapped', 'gpu.busy.p50'),
  metric('frame-time', 'Uncapped frame time', 'uncapped', 'intervals.msPerFrame'),
  metric('hitches', 'Capped engine CPU p99', 'capped', 'cpu.engine.p99'),
  metric('allocations', 'Allocation per frame', 'capped', 'heap.allocatedBytesPerFrame'),
  { id: 'gc-count', title: 'GC count', phase: 'capped', read: gcCount },
  metric('gc-time', 'GC time', 'capped', 'heap.gc.gcMs'),
  {
    id: 'retained-heap', title: 'Retained heap', phase: 'capped',
    read: run => Math.max(0, measurement(run, 'heap.retainedGrowthBytes')),
  },
  metric('js-heap', 'JS heap after build', 'capped', 'heap.before.used'),
  metric('gpu-memory', 'GPU memory', 'capped', 'census.gpuBytes'),
];

export const LOAD_METRIC = metric('cold-load', 'Cold load', 'load', 'firstFrameMs');
export const BUNDLE_METRICS: readonly GateMetric[] = [
  metric('bundle-minified', 'Minified bundle', 'bundle', 'bundle.minified'),
  metric('bundle-gzip', 'Bundle gzip', 'bundle', 'bundle.gzip'),
  metric('bundle-brotli', 'Bundle brotli', 'bundle', 'bundle.brotli'),
];

export const STANDARD_FRAME_SCENES = ['static10k', 'instances100k', 'skinned200', 'lights500', 'static10k:merge=0'] as const;
export const LOAD_SCENES = ['load', 'load:ktx2'] as const;
export type LoadScene = typeof LOAD_SCENES[number];
export const isLoadScene = (value: string): value is LoadScene => value === 'load' || value === 'load:ktx2';
export const BABYLON_SNAPSHOT = 'babylon-webgpu:snapshot=fast';
export const RENDER_COMPARISONS = ['three-webgpu', 'three-webgl', 'babylon-webgpu', BABYLON_SNAPSHOT, 'babylon-webgl', 'playcanvas-webgpu', 'playcanvas-webgl'] as const;
const MAC_RELEASE_FRAME_SCENES = [
  ...STANDARD_FRAME_SCENES, 'animblend', 'materials', 'blend', 'particles', 'static10k:fog=1',
  'churn', 'stream', 'physics-render', 'anchors', 'ambient', 'ambient:hemi=0', 'ambient:ibl=0',
];

export const MAC_RELEASE_MANIFEST = {
  resolutions: [[1920, 1080], [2560, 1664]],
  frameEngines: new Map<string, readonly string[]>(MAC_RELEASE_FRAME_SCENES.map(scene => [scene,
    scene === 'static10k' || scene === 'static10k:merge=0' ? [...RENDER_COMPARISONS, 'three-webgpu:batch=1'] : RENDER_COMPARISONS,
  ])),
  coldEngines: RENDER_COMPARISONS.filter(engine => !engine.includes(':')),
  bundleEngines: RENDER_COMPARISONS.filter(engine => engine.endsWith('-webgpu')),
  scenes: [...MAC_RELEASE_FRAME_SCENES, ...LOAD_SCENES, 'bundle'],
} as const;

export interface GateCell extends PairedVerdict {
  engine: string;
  scene: string;
  width: number;
  height: number;
  source: string;
  metric: string;
  title: string;
  margin: number | null;
  floor: boolean;
  passed: boolean;
  aaReplay?: { verdict: PairedVerdict; valid: boolean; original: GateVerdict };
  rerun?: { cause: 'dirty launch' | 'A/A failure'; source: string; original: GateVerdict };
}

export interface GateMargins {
  version: 1;
  calibrationRun: string;
  aaProtocol?: 'independent-cd' | 'shared-a';
  validated: boolean;
  margins: { scene: string; metric: string; margin: number }[];
}

export interface GateReport {
  mode: 'calibrate' | 'dev' | 'release';
  status: 'pass' | 'fail' | 'incomplete';
  cells: GateCell[];
  validation?: { ties: number; total: number; tieRate: number };
  missing?: string[];
}

export type SelectMetrics = (group: GateGroup, comparison: string) => readonly GateMetric[];
// zorza-webgl2 is Zorza on forced WebGL 2, not a competitor: the WebGPU gate leaves it out (its own comparison is
// against the parity-passing WebGL rows, plan-0.6.0's release checks).
const CONTROL_ENGINES = new Set(['null', 'zorza', 'zorza-aa1', 'zorza-aa2', 'zorza-aa3', 'zorza-webgl2']);

export function metricsFor(group: GateGroup, comparison: string): readonly GateMetric[] {
  if (group.scene === 'load' || group.scene.startsWith('load:')) return [LOAD_METRIC];
  if (group.scene === 'bundle') return BUNDLE_METRICS;
  return comparison.includes('webgl') ? FRAME_METRICS.filter(metric => metric.id !== 'gpu-busy' && metric.id !== 'gpu-memory') : FRAME_METRICS;
}

function gpuBound(group: GateGroup, engine: string, repetitions: GateRepetitions): boolean | null {
  const launches = cleanLaunches(group.rows.get(engine) ?? [], 'uncapped');
  const utilization: number[] = [];
  for (let rep = 0; rep < repetitions; rep++) {
    const run = launches.get(rep);
    if (!run) return null;
    const busy = measurement(run, 'gpu.busy.p50');
    const elapsed = measurement(run, 'intervals.msPerFrame');
    if (!Number.isFinite(busy) || !Number.isFinite(elapsed) || elapsed <= 0) return null;
    utilization.push(busy / elapsed);
  }
  return median(utilization) >= 0.85;
}

export function releaseMetrics(platform: 'linux' | 'darwin', repetitions: GateRepetitions): SelectMetrics {
  return (group, engine) => {
    const metrics = metricsFor(group, engine);
    const macWebGL = platform === 'darwin' && engine.includes('webgl');
    if (group.scene === 'bundle') return macWebGL ? [] : metrics;
    if (group.scene === 'load' || group.scene.startsWith('load:')) return metrics;
    const { width, height } = group;
    const primary = width === 1920 && height === 1080;
    if (platform === 'linux') {
      if (width === 3840 && height === 2160) return metrics.filter(metric => metric.id === 'gpu-busy' || metric.id === 'frame-time');
      return primary || (width === 1280 && height === 720) ? metrics : [];
    }
    if (!MAC_RELEASE_MANIFEST.resolutions.some(([w, h]) => width === w && height === h)) return [];
    if (macWebGL) return metrics.filter(metric => metric.id === 'engine-cpu' || metric.id === 'frame-time');
    // Calibrate GPU busy even if this build is CPU-bound. A later competitor can be GPU-bound.
    if (engine === 'zorza-aa2') return metrics;
    const zorza = gpuBound(group, 'zorza', repetitions), candidate = gpuBound(group, engine, repetitions);
    return zorza === false && candidate === false ? metrics.filter(metric => metric.id !== 'gpu-busy') : metrics;
  };
}

export function releaseCoverage(runs: readonly GateRun[], platform: 'linux' | 'darwin'): string[] {
  const groups = groupGateRuns(runs).filter(group => group.rows.has('zorza') && [...group.rows.keys()].some(engine => !CONTROL_ENGINES.has(engine)));
  const groupsWithFrames = groups.filter(group => group.scene !== 'bundle' && group.scene !== 'load' && !group.scene.startsWith('load:'));
  if (platform === 'darwin') return macReleaseCoverage(groups, groupsWithFrames);
  const dimensions = new Set(groupsWithFrames.map(group => [group.width, group.height].join('×')));
  const required = ['1920×1080', '3840×2160', '1280×720'];
  const missing = required.filter(size => !dimensions.has(size));
  for (const scene of ['load', 'load:ktx2']) {
    if (!groups.some(group => group.scene === scene && group.width === 1920 && group.height === 1080)) missing.push(scene === 'load' ? 'cold load' : 'cold load (KTX2)');
  }
  if (!groups.some(group => group.scene === 'bundle')) missing.push('bundle sizes');
  return missing;
}

function macReleaseCoverage(groups: readonly GateGroup[], frames: readonly GateGroup[]): string[] {
  const missing: string[] = [];
  const requireComparisons = (scene: string, engines: readonly string[], size?: readonly [number, number]): void => {
    const sameScene = groups.filter(group => group.scene === scene && (!size || (group.width === size[0] && group.height === size[1])));
    const absent = engines.filter(engine => !sameScene.some(group => group.rows.has(engine)));
    if (absent.length) missing.push(`${scene}${size ? ` at ${size.join('×')}` : ''} needs ${absent.join(', ')}`);
  };
  const expectedFrames = new Map([...MAC_RELEASE_MANIFEST.frameEngines].map(([scene, engines]) => [scene, new Set(engines)]));
  for (const group of frames) {
    const expected = expectedFrames.get(group.scene) ?? new Set<string>();
    for (const engine of group.rows.keys()) if (!CONTROL_ENGINES.has(engine)) expected.add(engine);
    expectedFrames.set(group.scene, expected);
  }
  for (const size of MAC_RELEASE_MANIFEST.resolutions) {
    for (const [scene, engines] of expectedFrames) requireComparisons(scene, [...engines], size);
    for (const scene of LOAD_SCENES) requireComparisons(scene, MAC_RELEASE_MANIFEST.coldEngines, size);
  }
  requireComparisons('bundle', MAC_RELEASE_MANIFEST.bundleEngines);
  return missing;
}

const marginKey = (scene: string, metric: string): string => JSON.stringify([scene, metric]);

function judgeCell(
  group: GateGroup, engine: string, metric: GateMetric, margin: number | null, repetitions: GateRepetitions, floor = false,
): GateCell {
  const { scene, width, height, source } = group;
  const isBundle = metric.phase === 'bundle';
  const ratios = collectPairedRatios(group, engine, metric.phase, metric.read, isBundle ? 1 : repetitions);
  const judgment = isBundle ? judgeBundle(ratios, margin) : judgePairedRatios(ratios, margin, repetitions);
  return {
    scene, width, height, source, engine, metric: metric.id, title: metric.title, margin, ...judgment, floor,
    passed: judgment.verdict === 'win' || (judgment.verdict === 'tie' && floor),
  };
}

export function calibrateGateMargins(runs: readonly GateRun[], calibrationRun: string, selectMetrics: SelectMetrics = metricsFor): {
  report: GateReport; margins: GateMargins;
} {
  const groups = groupGateRuns(runs);
  const usesIndependentControls = groups.some(group => group.rows.has('zorza-aa3'));
  const required = new Map<string, { scene: string; metric: string; ratios: number[] }>();
  const fixed = new Map<string, GateMargins['margins'][number]>();
  const controls: { group: GateGroup; metric: GateMetric }[] = [];
  let incomplete = false;
  for (const group of groups) {
    for (const metric of selectMetrics(group, 'zorza-aa2')) {
      controls.push({ group, metric });
      const key = marginKey(group.scene, metric.id);
      if (metric.phase === 'bundle') {
        const [ratio] = collectPairedRatios(group, 'zorza-aa1', 'bundle', metric.read, 1);
        if (ratio === 1) fixed.set(key, { scene: group.scene, metric: metric.id, margin: MIN_MARGIN });
        else incomplete = true;
        continue;
      }
      const ratios = collectPairedRatios(group, 'zorza-aa1', metric.phase, metric.read, 5);
      if (ratios.length !== 5) { incomplete = true; continue; }
      const previous = required.get(key);
      if (previous) previous.ratios.push(...ratios);
      else required.set(key, { scene: group.scene, metric: metric.id, ratios });
    }
  }
  for (const [key, { scene, metric, ratios }] of required) {
    const margin = noiseMargin(ratios);
    if (margin === null) { incomplete = true; continue; }
    fixed.set(key, { scene, metric, margin });
  }
  const cells = controls.map(({ group, metric }) => {
    const margin = fixed.get(marginKey(group.scene, metric.id))?.margin ?? null;
    const cell = judgeCell(group, 'zorza-aa2', metric, margin, 5);
    if (!usesIndependentControls) {
      return { ...cell, passed: metric.phase === 'bundle' ? cell.medianRatio === 1 : cell.verdict === 'tie' };
    }
    const ratios = collectPairedRatios(group, 'zorza-aa3', metric.phase, metric.read, metric.phase === 'bundle' ? 1 : 5, 'zorza-aa2');
    const verdict = metric.phase === 'bundle' ? judgeBundle(ratios, margin) : judgePairedRatios(ratios, margin, 5);
    return { ...cell, ...verdict, engine: 'zorza-aa3',
      passed: metric.phase === 'bundle' ? verdict.medianRatio === 1 : validatedControlMargin(margin, verdict) !== null };
  });
  const total = cells.length, ties = cells.filter(cell => cell.passed).length;
  const validation = { ties, total, tieRate: total === 0 ? 0 : ties / total };
  incomplete ||= total === 0 || cells.some(cell => cell.verdict === 'incomplete');
  const validated = !incomplete && validation.tieRate >= 0.95 && cells.every(cell => cell.scene !== 'bundle' || cell.passed);
  const margins: GateMargins = { version: 1, calibrationRun, aaProtocol: usesIndependentControls ? 'independent-cd' : 'shared-a', validated, margins: [...fixed.values()] };
  return { margins, report: { mode: 'calibrate', status: incomplete ? 'incomplete' : margins.validated ? 'pass' : 'fail', cells, validation } };
}

function causeForRerun(group: GateGroup, engine: string, metric: GateMetric, first: GateCell): NonNullable<GateCell['rerun']>['cause'] | null {
  const dirty = (id: string, phase: GatePhase): boolean => {
    const launches = group.rows.get(id) ?? [];
    const clean = cleanLaunches(launches, phase);
    return launches.some(run => !run.superseded && run.dirty?.length && phaseOf(run) === phase && !clean.get(run.rep));
  };
  if (['zorza', engine].some(id => dirty(id, metric.phase))) return 'dirty launch';
  if (first.verdict === 'tie' && ['zorza', engine, 'null'].some(id => dirty(id, 'capped') || dirty(id, 'uncapped'))) return 'dirty launch';
  const control = judgeCell(group, 'zorza-aa2', metric, first.margin, 9);
  return control.verdict === 'win' || control.verdict === 'loss' ? 'A/A failure' : null;
}

function launchConfiguration(run: GateRun, phase: GatePhase): string | null {
  const { engineHash: hash, chrome } = run;
  if (!hash || hash === '?' || hash.startsWith('unknown')) return null;
  if (phase === 'bundle') return hash;
  if (!chrome?.version || !chrome.flags) return null;
  return JSON.stringify([hash, chrome.version, chrome.flags, chrome.cpuList ?? null]);
}

function withReplay(group: GateGroup, metric: GateMetric, cell: GateCell): GateCell {
  const phase = metric.phase;
  const baseline = [...cleanLaunches(group.rows.get('zorza') ?? [], phase).values()];
  const control = [...cleanLaunches(group.rows.get('zorza-aa2') ?? [], phase).values()];
  const configurations = [...baseline, ...control].map(run => run === null ? null : launchConfiguration(run, phase));
  const identical = configurations.length > 0 && configurations[0] !== null &&
    configurations.every(config => config === configurations[0]);
  const ratios = collectPairedRatios(group, 'zorza-aa2', phase, metric.read, phase === 'bundle' ? 1 : 9);
  const replay = phase === 'bundle' ? judgeBundle(ratios, cell.margin) : judgePairedRatios(ratios, cell.margin, 9);
  const valid = identical && (phase === 'bundle' ? replay.medianRatio === 1 : validatedControlMargin(cell.margin, replay) !== null);
  const aaReplay = { verdict: replay, valid, original: cell.verdict };
  return valid ? { ...cell, aaReplay } : { ...cell, verdict: 'incomplete', passed: false, aaReplay };
}

function sameConfiguration(original: GateGroup, rerun: GateGroup, engine: string, phase: GatePhase): boolean {
  const configurationIds = (group: GateGroup, id: string): Set<string> => {
    const configurations = new Set<string>();
    for (const run of group.rows.get(id) ?? []) {
      if (!run.ok || phaseOf(run) !== phase) continue;
      const config = launchConfiguration(run, phase);
      if (config !== null) configurations.add(config);
    }
    return configurations;
  };
  return ['zorza', engine].every(id => {
    const a = configurationIds(original, id), b = configurationIds(rerun, id);
    const repIds = new Set((rerun.rows.get(id) ?? []).filter(run => phaseOf(run) === phase).map(run => run.rep));
    return repIds.size === 9 && a.size === 1 && b.size === 1 && [...a].every(configuration => b.has(configuration));
  });
}

export function evaluatePerformanceGate(
  runs: readonly GateRun[], margins: GateMargins, repetitions: GateRepetitions, mode: 'dev' | 'release', selectMetrics: SelectMetrics = metricsFor,
  reruns: readonly GateRun[] = [], requireReplay = false,
): GateReport {
  const byKey = new Map(margins.validated ? margins.margins.map(row => [marginKey(row.scene, row.metric), row.margin]) : []);
  const rerunGroups = mode === 'release' && repetitions === 9 ? groupGateRuns(reruns) : [];
  const cells: GateCell[] = [];
  for (const group of groupGateRuns(runs)) {
    const control = readFloorSamples(group, 'null', repetitions);
    const base = readFloorSamples(group, 'zorza', repetitions);
    const matches = rerunGroups.filter(other => other.scene === group.scene && other.width === group.width && other.height === group.height);
    const repeat = matches.length === 1 && matches[0].source !== group.source ? matches[0] : null;
    for (const engine of group.rows.keys()) {
      if (CONTROL_ENGINES.has(engine)) continue;
      const comparison = readFloorSamples(group, engine, repetitions);
      const floor = tiesAtFloor(control, base, comparison, repetitions);
      const repeatFloor = repeat && tiesAtFloor(readFloorSamples(repeat, 'null', 9), readFloorSamples(repeat, 'zorza', 9), readFloorSamples(repeat, engine, 9), 9);
      for (const metric of selectMetrics(group, engine)) {
        const margin = byKey.get(marginKey(group.scene, metric.id)) ?? null;
        const judged = judgeCell(group, engine, metric, margin, repetitions, floor);
        const first = requireReplay ? withReplay(group, metric, judged) : judged;
        const cause = metric.phase !== 'bundle' && !first.passed && repeat &&
          (causeForRerun(group, engine, metric, judged) ?? (first.aaReplay && !first.aaReplay.valid ? 'A/A failure' : null));
        if (cause && repeat && sameConfiguration(group, repeat, engine, metric.phase)) {
          const replacement = judgeCell(repeat, engine, metric, margin, 9, repeatFloor === true);
          const second = requireReplay ? withReplay(repeat, metric, replacement) : replacement;
          if (second.verdict !== 'incomplete') {
            cells.push({ ...second, rerun: { cause, source: repeat.source, original: first.verdict } });
            continue;
          }
        }
        cells.push(first);
      }
    }
  }
  const incomplete = cells.length === 0 || cells.some(cell => cell.verdict === 'incomplete');
  return { mode, status: incomplete ? 'incomplete' : cells.every(cell => cell.passed) ? 'pass' : 'fail', cells };
}

export function evaluateReleaseGate(runs: readonly GateRun[], margins: GateMargins, platform: 'linux' | 'darwin', reruns: readonly GateRun[] = []): GateReport {
  const report = evaluatePerformanceGate(runs, margins, 9, 'release', releaseMetrics(platform, 9), reruns, platform === 'darwin');
  report.missing = releaseCoverage(runs, platform);
  if (report.missing.length) report.status = 'incomplete';
  return report;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

/** Lower values are better. Equal zero costs tie, and a positive cost above zero stays distinguishable. */
export function pairedRatio(zorza: number, comparison: number): number | null {
  if (!Number.isFinite(zorza) || !Number.isFinite(comparison) || zorza < 0 || comparison < 0) return null;
  if (zorza === 0 && comparison === 0) return 1;
  return comparison / zorza;
}

/** Nearest-rank p90 from the A/A control, with the five-percent minimum fixed by the plan. */
export function noiseMargin(ratios: readonly number[]): number | null {
  if (ratios.length < 5 || ratios.some(ratio => !(ratio >= 0))) return null;
  const deviations = ratios.map(ratio => Math.abs(ratio - 1)).sort((a, b) => a - b);
  const p90 = deviations[Math.ceil(0.9 * deviations.length) - 1];
  return Number.isFinite(p90) ? Math.max(MIN_MARGIN, p90) : null;
}

/** One-sided probability of at least this many signs in the same direction. */
function signProbability(signs: number, repetitions: GateRepetitions): number {
  let term = 2 ** -repetitions, probability = 0;
  for (let count = 0; count <= repetitions; count++) {
    if (count >= signs) probability += term;
    term *= (repetitions - count) / (count + 1);
  }
  return probability;
}

export function judgePairedRatios(ratios: readonly number[], margin: number | null, repetitions: GateRepetitions): PairedVerdict {
  const pairs = ratios.length;
  const higher = ratios.filter(ratio => ratio > 1).length;
  const lower = ratios.filter(ratio => ratio < 1).length;
  if (pairs !== repetitions || ratios.some(ratio => !(ratio >= 0)) || margin === null || !Number.isFinite(margin) || margin < MIN_MARGIN) {
    return { verdict: 'incomplete', pairs, higher, lower, medianRatio: null, winP: null, lossP: null };
  }

  const middle = median(ratios);
  const signsRequired = repetitions === 5 ? 5 : 8;
  let verdict: GateVerdict = 'tie';
  if (middle >= 1 + margin && higher >= signsRequired) verdict = 'win';
  else if (middle <= 1 / (1 + margin) && lower >= signsRequired) verdict = 'loss';
  return {
    verdict, pairs, higher, lower, medianRatio: Number.isFinite(middle) ? middle : 'Infinity',
    winP: signProbability(higher, repetitions), lossP: signProbability(lower, repetitions),
  };
}

/** A validation control must tie and its median must lie within the calibrated band. */
export function validatedControlMargin(calibrated: number | null, replay: PairedVerdict): number | null {
  const centre = Number(replay.medianRatio);
  return calibrated !== null && replay.verdict === 'tie'
    && centre >= 1 / (1 + calibrated) && centre <= 1 + calibrated ? calibrated : null;
}

/** A build artifact has one exact size per compressor and no sampling noise. */
function judgeBundle(ratios: readonly number[], margin: number | null): PairedVerdict {
  const [ratio] = ratios;
  const valid = Number.isFinite(ratio) && ratio > 0 && margin === MIN_MARGIN;
  let verdict: GateVerdict = 'incomplete';
  if (valid) {
    verdict = ratio >= 1 + margin ? 'win' : ratio <= 1 / (1 + margin) ? 'loss' : 'tie';
  }
  return {
    verdict, pairs: ratios.length, higher: Number(ratio > 1), lower: Number(ratio < 1),
    medianRatio: valid ? ratio : null, winP: null, lossP: null,
  };
}

interface CappedFloorSample {
  p99FrameMs: number;
  droppedFrames: number;
  allocatedBytesPerFrame: number;
  gcCount: number;
  gcTimeMs: number;
}

export interface FloorSamples {
  uncappedFrameMs: readonly number[];
  capped: readonly CappedFloorSample[];
}

export function readFloorSamples(group: GateGroup, engine: string, repetitions: GateRepetitions): FloorSamples {
  const runs = group.rows.get(engine) ?? [];
  const cap = cleanLaunches(runs, 'capped');
  const uncap = cleanLaunches(runs, 'uncapped');
  const capped: CappedFloorSample[] = [], uncappedFrameMs: number[] = [];
  for (let rep = 0; rep < repetitions; rep++) {
    const a = cap.get(rep), b = uncap.get(rep);
    if (a) {
      capped.push({
        p99FrameMs: measurement(a, 'intervals.p99'),
        droppedFrames: measurement(a, 'intervals.dropped'),
        allocatedBytesPerFrame: measurement(a, 'heap.allocatedBytesPerFrame'),
        gcCount: gcCount(a),
        gcTimeMs: measurement(a, 'heap.gc.gcMs'),
      });
    }
    if (b) uncappedFrameMs.push(measurement(b, 'intervals.msPerFrame'));
  }
  return { capped, uncappedFrameMs };
}

function completeFloor(samples: FloorSamples, repetitions: GateRepetitions): boolean {
  return samples.uncappedFrameMs.length === repetitions && samples.capped.length === repetitions
    && samples.uncappedFrameMs.every(ms => Number.isFinite(ms) && ms > 0)
    && samples.capped.every(s => [s.p99FrameMs, s.droppedFrames, s.allocatedBytesPerFrame, s.gcCount, s.gcTimeMs]
      .every(value => Number.isFinite(value) && value >= 0));
}

/** A floor tie requires both rows to fit the same clean null control. */
export function tiesAtFloor(control: FloorSamples, zorza: FloorSamples, comparison: FloorSamples, repetitions: GateRepetitions): boolean {
  if (![control, zorza, comparison].every(samples => completeFloor(samples, repetitions))) return false;
  const limit = FLOOR_RATIO * median(control.uncappedFrameMs);
  const allocation = Math.max(...control.capped.map(sample => sample.allocatedBytesPerFrame));
  const gcCount = Math.max(...control.capped.map(sample => sample.gcCount));
  const gcTime = Math.max(...control.capped.map(sample => sample.gcTimeMs));
  return [zorza, comparison].every(samples => median(samples.uncappedFrameMs) <= limit && samples.capped.every(sample =>
    sample.p99FrameMs > 0 && sample.p99FrameMs <= FRAME_BUDGET_MS && sample.droppedFrames === 0
    && sample.allocatedBytesPerFrame <= allocation && sample.gcCount <= gcCount && sample.gcTimeMs <= gcTime));
}
