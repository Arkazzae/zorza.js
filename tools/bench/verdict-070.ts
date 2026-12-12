import { allocationRunsFor, evidenceMatches, readAllocationEvidence } from './allocation-evidence-070.ts';
import type { MeasuredInputs } from './measured-inputs.ts';
import { isolatedClockSample } from './isolated-clock.ts';
// Judges the reports of a 0.7.0 qualification queue against the plan's performance gates, as amended on 12 December
// 2026, and prints pass, hold or undecided for each row and each milestoned feature with the numbers that decide it.
//
//   node test/tools/verdict-070.ts bench/.runs/<name>/qualification [--json out.json] [--markdown out.md]
//   node test/tools/verdict-070.ts --report path/to/report.json [--report ...]
//
// The tool lives outside the measured trees (tools/bench/measured-inputs.ts), so a fix here voids no collected row. It
// reads reports and never launches anything. Each rule names its source line in SOURCES, and a test checks the quotes.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { timingHealthReasons, type TimingHealth } from './browser-gate-health.ts';
import { h3BrowserConfigured, h3HardwareMatches, isH3ReleaseHost, releaseHostMatches, type BrowserAdapter, type H3ReleaseHost } from './release-070-host.ts';
import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from './gate.ts';
import { qualificationRows, SHIP_SET, type QualificationRow } from './release-070-plan.ts';
import { checkStockLaunchEvidence, compareStock, STOCK_BASELINE_REVISION, STOCK_SIZES, stockModes, type StockLaunchEvidence } from './stock-2d.ts';
import { pairedBrowserGate, type FrameTimings } from './browser-pair-gate.ts';

/** A loss is material when it is more than this share of the reference's time... (plan-0.7.0.md:140) */
export const MATERIAL_FRACTION = 0.05;
/** ...and more than this many milliseconds a frame (plan-0.7.0.md:140). */
export const MATERIAL_MS = 0.05;
/** A noisier comparison stays undecided (audit-0.7.0.md, M2). */
export const MAX_CONTROL_NOISE = 0.10;
/** Pairs a comparison needs, and the favourable signs a win or a hold needs among them (plan-0.7.0.md:139-140). */
const PAIRS = 9;

const PLAN = 'docs/development/plan-0.7.0.md', AUDIT = 'bench/qualification-070-audit.md';
export interface Source { file: string; line: number; quote: string }
/** Every rule below cites one of these excerpts. */
const quotes = {
  amendedWin: { file: PLAN, quote: '**Win:** nine clean pairs, a win in at least eight, and a median beyond the validated A/A margin' },
  amendedHold: { file: PLAN, quote: 'A loss is material when it is more than 5% of the reference\'s time and more than 0.05 ms a frame.' },
  amendedTie: { file: PLAN, quote: '**Tie:** everything else with nine valid pairs and a validated margin.' },
  amendedRow: { file: PLAN, quote: 'Its other conditions still hold it when broken: target bytes, zero allocations, no late compile' },
  amendedUndecided: { file: PLAN, quote: 'Missing pairs or an unvalidated margin leave a row undecided.' },
  heldChain: { file: PLAN, quote: 'Features built on a held one are held with it, as before.' },
  shipSet: { file: PLAN, quote: 'The ship set decides 0.7.0:' },
  after3d: { file: PLAN, quote: 'runs after the release and gates nothing in it' },
  volumesHeld: { file: PLAN, quote: 'Volumetric media and their four extensions are held' },
  chains: { file: PLAN, quote: 'Capture, 2D bloom and the minimap fixtures build on render targets. Colour maps, chunked surfaces and the data fixtures of sprite hooks build on data textures.' },
  emissionChain: { file: PLAN, quote: 'Emission palettes build on colour maps.' },
  volumeChain: { file: PLAN, quote: 'The four volume extensions build on the base volume row and on nothing else.' },
  reported: { file: PLAN, quote: 'Each row also reports the capped p99 frame interval and the cost of the first frame' },
  data: { file: PLAN, quote: 'Win over each on CPU time for colouring, upload and paint together.' },
  chunks: { file: PLAN, quote: 'Win over each on CPU time. A small moving patch is reported and not gated' },
  blend: { file: PLAN, quote: 'No regression: alpha-only scenes against 0.6.0, and three blend modes against three alpha layers.' },
  blendDraws: { file: PLAN, quote: 'A scene with only alpha items keeps its draw count.' },
  shapes: { file: PLAN, quote: 'Win over each on CPU time, with zero allocations.' },
  bloom: { file: PLAN, quote: 'Win on GPU pass time, with added target bytes no higher.' },
  targets: { file: PLAN, quote: 'Win on frame CPU over the comparator\'s render textures.' },
  capture: { file: PLAN, quote: 'Win on capture time over each alternative, with no regression in the p99 of the frames around it.' },
  hooks: { file: PLAN, quote: 'Win on GPU time over the comparator and on CPU time over Canvas2D.' },
  hookFirstFrame: { file: PLAN, quote: 'The first frame that shows the hook stays within the warmed p99, with no late compile.' },
  stepperCameras: { file: PLAN, quote: 'No regression against the hand-written version, with zero allocations.' },
  volumes: { file: PLAN, quote: 'Win on GPU busy time at matched error against the reference' },
  shadows: { file: PLAN, quote: 'Win on GPU busy time over the godrays pass. The cost added over the unshadowed volume is reported per tier.' },
  lights: { file: PLAN, quote: 'Win for the clustered path at 16 and 64 lights, and no regression at 4.' },
  glass: { file: PLAN, quote: 'No regression: the combined frame costs no more than the two halves together.' },
  packs: { file: PLAN, quote: 'Win on time from fetch to the first frame that shows the volume, with transferred bytes no higher.' },
  safeArea: { file: PLAN, quote: 'No regression, with no added pass, draw or allocation.' },
  stock: { file: PLAN, quote: 'Re-run the 0.5.0 renderer fixtures and block a confirmed regression beyond the A/A margin.' },
  auditStock: { file: AUDIT, quote: 'Judge confirmed stock CPU regressions from the same-work candidate/tag pairs.' },
  auditStockReadings: { file: AUDIT, quote: 'Prepared RGBA and moving-patch costs against alternative painters, region uploads and separate profiles remain report-only.' },
  auditFeatures: { file: AUDIT, quote: 'Apply the specified metric per comparator, the touched-pixel or luma checks, and any target-byte, draw-count, first-use or surrounding-frame constraint. Attach allocation results separately.' },
  auditVolumes: { file: AUDIT, quote: 'An unmatched WebGPU Godrays comparison is a quality hold. WebGL 2 shadow cost stays under review.' },
  auditGates: { file: AUDIT, quote: 'The gate\'s CPU verdict is timing evidence. Verify the separate zero-allocation requirement and, for safe area, the pass and draw invariants.' },
  auditCapture: { file: AUDIT, quote: 'capture latency against both references with the surrounding-frame guard' },
  auditLegacyCapture: { file: AUDIT, quote: 'Published legacy Canvas2D capture figures are historical context, while the timed lane uses the current fixture.' },
  runnerFirstFrame: { file: 'bench/render2d/features.ts', quote: 'a.every(sample => sample.firstDrawMs <= sample.cpuP99Ms)' },
  hookLateGuard: { file: 'bench/render2d/sprite-hook/page.ts', quote: 'if (nativeValidation.gpuErrors || nativeValidation.lateCompiles) throw new Error' },
  capturedFrames: { file: 'examples/2d-target-check/timing.ts', quote: 'const captureFrameIntervals = captureTicks.map' },
  safeAreaInvariants: { file: 'test/tools/gate-safe-area.ts', quote: 'assert.equal(stats.drawCalls, reference.drawCalls);' },
} as const satisfies Record<string, Omit<Source, 'line'>>;
export type SourceKey = keyof typeof quotes;
const sourceLines = new Map<string, string[]>();
export const SOURCES = Object.fromEntries(Object.entries(quotes).map(([key, { file, quote }]) => {
  let lines = sourceLines.get(file);
  if (!lines) {
    lines = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').split('\n');
    sourceLines.set(file, lines);
  }
  return [key, { file, quote, line: lines.findIndex(line => line.includes(quote)) + 1 }];
})) as Record<SourceKey, Source>;
const cite = (...keys: SourceKey[]): string => keys.map(key => `${SOURCES[key].file}:${SOURCES[key].line}`).join(', ');

export type Verdict = 'pass' | 'hold' | 'undecided';
/** A comparator's result under the amended rules. Only a win may be called faster. */
export type Outcome = 'win' | 'tie' | 'hold' | 'undecided';
export type FeatureId = 'data-textures' | 'chunked-surfaces' | 'blend' | 'shapes' | 'render-targets' | 'capture' | 'bloom' | 'hooks' |
  'stepper' | 'cameras' | 'safe-area' | 'stock-2d' | 'volumes' | 'volume-shadows' | 'volume-lights' | 'volume-glass' | 'volume-packs' | '3d';
export type Group = 'ship set' | 'for the record' | 'after the release';

export interface ComparatorReading {
  feature: FeatureId;
  metric: string;
  reference: string;
  /** `gate` decides, `check` can only make a passing row undecided, `reading` is reported and decides nothing. */
  role: 'gate' | 'check' | 'reading';
  outcome: Outcome;
  reason?: string;
  pairs: number;
  /** Pairs in which the candidate was faster, and slower. */
  won: number;
  lost: number;
  /** Reference ÷ candidate at the median pair: above 1 the candidate is faster. Null without pairs. */
  medianRatio: number | 'Infinity' | null;
  margin: number | null;
  candidateMs: number | null;
  referenceMs: number | null;
  /** Median over pairs of candidate − reference: positive is slower. */
  medianDeltaMs: number | null;
  /** Candidate ÷ reference − 1 at the median pair: positive is slower. */
  relativeLoss: number | null;
  /** The runner's own pre-amendment reading, kept beside ours. */
  runner?: unknown;
  source: string;
}
export interface Condition {
  feature: FeatureId;
  name: string;
  status: 'met' | 'broken' | 'unknown';
  reason?: string;
  detail?: unknown;
  source: string;
}
export interface Part { verdict: Verdict; reasons: string[] }
export interface RowJudgement {
  id: string;
  kind: QualificationRow['kind'];
  group: Group;
  report?: { path: string; sha256: string };
  allocationEvidence?: { path: string; sha256: string; runtime: string };
  queue: { status: 'completed' | 'blocked' | 'errored' | 'not recorded' | 'no progress'; verdict?: string; detail?: string };
  /** The verdict the report's timings and conditions give. */
  timing: Verdict | 'after the release';
  /** The release verdict: a passing timing stays undecided while a requirement outside the queue is open. */
  verdict: Verdict | 'after the release';
  reasons: string[];
  /** The row's verdict for each feature it measures. */
  features: Partial<Record<FeatureId, Part>>;
  comparators: ComparatorReading[];
  conditions: Condition[];
  /** Requirements of the row that no queue report carries. They never pass silently: the feature waits for them. */
  outside: string[];
  provenance?: Record<string, unknown>;
}
export interface FeatureJudgement {
  id: FeatureId;
  title: string;
  group: Group;
  rows: string[];
  /** The verdict from the queue reports alone. */
  evidence: Verdict | 'after the release';
  /** The release verdict: the evidence, the requirements outside the queue, prerequisites and owner decisions. */
  verdict: Verdict | 'after the release';
  reasons: string[];
  outcomes: string[];
  outside: string[];
  dependsOn: FeatureId[];
  sources: string;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
const verdictsOf = (parts: readonly Part[]): Verdict =>
  parts.some(part => part.verdict === 'hold') ? 'hold' : !parts.length || parts.some(part => part.verdict === 'undecided') ? 'undecided' : 'pass';
/** A hold decides, whatever else is open. Otherwise anything open leaves the result undecided. */
function combine(parts: readonly Part[]): Part {
  const verdict = verdictsOf(parts);
  return { verdict, reasons: [...new Set(parts.filter(part => part.verdict === verdict).flatMap(part => part.reasons))] };
}

/**
 * The amended three-outcome rule for one comparator (plan-0.7.0.md:139-141). `candidate` and `reference` are paired
 * by group. Ratios are reference ÷ candidate, as `pairedRatio(candidate, reference)` returns them, so a `win` from
 * the shared paired gate is a win for the candidate and a `loss` a confirmed loss. Materiality takes the median of the
 * per-pair differences in milliseconds and the median ratio, so both describe the same paired runs.
 */
export function judgeComparator(candidate: readonly number[], reference: readonly number[], margin: number | null,
  options: { perFrame?: boolean; stepsPerFrame?: number; controlNoise?: number | null } = {}): Omit<ComparatorReading, 'feature' | 'metric' | 'reference' | 'role' | 'source'> {
  const count = Math.min(candidate.length, reference.length);
  const ratios = Array.from({ length: count }, (_, i) => pairedRatio(candidate[i], reference[i]) ?? NaN);
  const valid = ratios.filter(ratio => ratio >= 0);
  const deltas = Array.from({ length: count }, (_, i) => candidate[i] - reference[i]).filter(Number.isFinite);
  const ratio = valid.length ? median(valid) : null;
  const reading = {
    pairs: count, won: ratios.filter(value => value > 1).length, lost: ratios.filter(value => value < 1).length,
    medianRatio: ratio === null ? null : Number.isFinite(ratio) ? ratio : 'Infinity' as const, margin,
    candidateMs: candidate.length && candidate.every(finite) ? median(candidate) : null,
    referenceMs: reference.length && reference.every(finite) ? median(reference) : null,
    medianDeltaMs: deltas.length ? median(deltas) : null,
    relativeLoss: ratio === null || ratio === 0 || !Number.isFinite(ratio) ? null : 1 / ratio - 1,
  };
  if (candidate.length !== PAIRS || reference.length !== PAIRS || valid.length !== PAIRS || deltas.length !== PAIRS) {
    return { ...reading, outcome: 'undecided', reason: `needs ${PAIRS} valid pairs, has ${valid.length} (${cite('amendedUndecided')})` };
  }
  if (margin === null) return { ...reading, outcome: 'undecided', reason: `no validated A/A margin (${cite('amendedUndecided')})` };
  const controlNoise = options.controlNoise;
  if (controlNoise === null) return { ...reading, outcome: 'undecided', reason: 'needs nine valid pairs in each A/A control' };
  const largestNoise = Math.max(margin, controlNoise ?? 0);
  if (largestNoise > MAX_CONTROL_NOISE + 1e-12) {
    return { ...reading, outcome: 'undecided', reason: `A/A noise ${percent(largestNoise)} exceeds the ${percent(MAX_CONTROL_NOISE)} ceiling` };
  }
  const paired = judgePairedRatios(ratios, margin, PAIRS);
  if (paired.verdict === 'incomplete') return { ...reading, outcome: 'undecided', reason: 'the paired gate could not judge these pairs' };
  if (paired.verdict === 'win' && ratio! > 1 + margin) return { ...reading, outcome: 'win' };
  if (paired.verdict !== 'loss' || ratio! >= 1 / (1 + margin)) return { ...reading, outcome: 'tie', reason: 'inside the margin or pairs disagree in sign' };
  // A confirmed loss: at least eight slower pairs and a median beyond the margin. It holds only when it is material.
  // A reference that measured 0 ms makes the share unbounded, so the milliseconds decide.
  const relative = reading.relativeLoss ?? Infinity, delta = reading.medianDeltaMs!;
  if (relative <= MATERIAL_FRACTION) return { ...reading, outcome: 'tie', reason: `loss of ${percent(relative)} is at most ${percent(MATERIAL_FRACTION)}` };
  // A fixture frame that runs many steps (the stepper's batch) is not a game frame: a loss holds outright only when
  // even one step loses more than the floor, and ties when the whole fixture frame loses no more than it.
  const steps = options.stepsPerFrame ?? 1;
  if (delta / steps > MATERIAL_MS) return { ...reading, outcome: 'hold', reason: `material loss: ${percent(relative)} and ${ms(delta)} slower` };
  if (delta > MATERIAL_MS) {
    return { ...reading, outcome: 'undecided', reason: `loss of ${percent(relative)} and ${ms(delta)} per fixture frame, which runs ` +
      `${Number.isFinite(steps) ? steps : 'an unrecorded number of'} steps: the plan's ${MATERIAL_MS} ms floor is per frame and names no steps per frame` };
  }
  if (options.perFrame === false) {
    return { ...reading, outcome: 'undecided',
      reason: `loss of ${percent(relative)} but ${ms(delta)}: the ${MATERIAL_MS} ms floor is stated per frame, and this metric is not per frame` };
  }
  return { ...reading, outcome: 'tie', reason: `loss of ${ms(delta)} is at most ${MATERIAL_MS} ms a frame` };
}

const percent = (value: number): string => Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : 'an unbounded share';
const ms = (value: number): string => `${value.toFixed(value !== 0 && Math.abs(value) < 0.01 ? 5 : 3)} ms`;

function outcomePart(reading: ComparatorReading): Part {
  const label = `${reading.reference} ${reading.metric}`;
  if (reading.outcome === 'hold') return { verdict: 'hold', reasons: [`${label}: ${reading.reason}`] };
  if (reading.outcome === 'undecided') return { verdict: 'undecided', reasons: [`${label}: ${reading.reason}`] };
  return { verdict: 'pass', reasons: [] };
}
function conditionPart(condition: Condition): Part {
  if (condition.status === 'broken') return { verdict: 'hold', reasons: [`${condition.name}: ${condition.reason ?? 'broken'} (${condition.source})`] };
  if (condition.status === 'unknown') return { verdict: 'undecided', reasons: [`${condition.name}: ${condition.reason ?? 'not shown'} (${condition.source})`] };
  return { verdict: 'pass', reasons: [] };
}

// ---------------------------------------------------------------------------------------------------------------
// The 28 feature rows (bench/render2d/features.ts).

type Metric = 'cpuMeanMs' | 'cpuP99Ms' | 'gpuMs' | 'captureMs' | 'captureSurroundingP99Ms' | 'frameP99Ms' | 'firstFrameMs';
interface Rule { feature: FeatureId; metric: Metric; reference: string; role: ComparatorReading['role']; source: SourceKey }
interface FeatureCase { rules: Rule[]; outside?: string[] }
const ZERO_ALLOCATIONS = 'zero allocations: no queue report carries allocation evidence; attach it separately';
const each = (feature: FeatureId, metric: Metric, references: string[], source: SourceKey, role: Rule['role'] = 'gate'): Rule[] =>
  references.map(reference => ({ feature, metric, reference, role, source }));

/** The comparators and roles of each feature case, from the plan's gate table. */
export function featureCase(name: string): FeatureCase | undefined {
  switch (name) {
    case 'data448':
    case 'data896':
      return { rules: each('data-textures', 'cpuMeanMs', ['canvas2d', 'pixi', 'rgba060'], 'data') };
    case 'chunks':
      return { rules: each('chunked-surfaces', 'cpuMeanMs', ['full', 'canvas2d'], 'chunks') };
    case 'blend-alpha1000':
    case 'blend-alpha10000':
    case 'blend-mixed1000':
    case 'blend-mixed10000': {
      const reference = name.startsWith('blend-alpha') ? 'alpha060' : 'alphalayers';
      // The blend row names no metric. CPU mean decides, as for every other 2D row; a CPU p99 hold makes it undecided.
      return { rules: [...each('blend', 'cpuMeanMs', [reference], 'blend'), ...each('blend', 'cpuP99Ms', [reference], 'blend', 'check')] };
    }
    case 'shapes-debug':
    case 'shapes-flow':
      return { rules: each('shapes', 'cpuMeanMs', ['canvas2d', 'pixi', 'retained060'], 'shapes'), outside: [ZERO_ALLOCATIONS] };
    case 'bloom448':
    case 'bloom896':
      return { rules: each('bloom', 'gpuMs', ['pixi'], 'bloom') };
    case 'targets':
      return { rules: [...each('render-targets', 'cpuMeanMs', ['pixi'], 'targets'), ...each('capture', 'captureMs', ['pixi', 'canvas2d'], 'capture'),
        ...each('capture', 'captureSurroundingP99Ms', ['pixi', 'canvas2d'], 'capturedFrames'),
        ...each('capture', 'frameP99Ms', ['pixi', 'canvas2d'], 'capture', 'reading')] };
    case 'hooks':
      return { rules: [...each('hooks', 'gpuMs', ['pixi'], 'hooks'), ...each('hooks', 'cpuMeanMs', ['canvas2d'], 'hooks')] };
    case 'cameras':
      return { rules: each('cameras', 'cpuMeanMs', ['canvas2d'], 'stepperCameras'), outside: [ZERO_ALLOCATIONS] };
  }
  return undefined;
}

type Sample = Record<string, unknown> & { captures?: unknown; gpuSamples?: unknown; health?: TimingHealth; browserAdapter?: BrowserAdapter | null };
interface FeatureReport {
  clockProtocol?: string;
  case?: string; backend?: string; strict?: boolean; stopped?: string | null; aaProtocol?: string; releaseMachine?: boolean;
  platform?: string; cpu?: string; releaseHost?: H3ReleaseHost; reps?: number; harnessDirty?: boolean; powerLimit?: string | null; revision?: string;
  harnessRevision?: string; baselineRevision?: string; pixi?: string | null; chrome?: { version?: string; flags?: string[] };
  samples?: Record<string, Sample[]>; comparison?: { metric: string; margin?: number | null; variants?: { variant: string; verdict?: unknown; nonRegression?: unknown }[] }[];
}

function metricValue(sample: Sample, metric: Metric): number {
  if (metric === 'gpuMs') return sample.gpuSamples === 24 && finite(sample.gpuMs) && sample.gpuMs > 0 ? sample.gpuMs : NaN;
  if (metric === 'captureMs') {
    if (finite(sample.captureMs)) return sample.captureMs;
    return Array.isArray(sample.captures) && sample.captures.length === 4 && sample.captures.every(finite) ? median(sample.captures) : NaN;
  }
  if (metric === 'captureSurroundingP99Ms') {
    const windows = sample.captureFrameIntervals;
    if (!Array.isArray(windows) || windows.length !== 4 ||
      !windows.every(intervals => Array.isArray(intervals) && intervals.length === 3 && intervals.every(value => finite(value) && value >= 0))) return NaN;
    // The nearest-rank p99 of twelve intervals is their maximum.
    return Math.max(...windows.flat());
  }
  return finite(sample[metric]) ? sample[metric] : NaN;
}
const lane = (report: FeatureReport, name: string): Sample[] => Array.isArray(report.samples?.[name]) ? report.samples![name] : [];

/** Check the complete A/B and C/D groups for noise without widening the runner's calibrated margin. */
function fullControlNoise(a: number[], b: number[], c: number[], d: number[]): number | null {
  const noise = (left: number[], right: number[]): number | null => left.length === PAIRS && right.length === PAIRS
    ? noiseMargin(left.map((value, i) => pairedRatio(value, right[i]) ?? NaN)) : null;
  const ab = noise(a, b), cd = noise(c, d);
  return ab === null || cd === null ? null : Math.max(ab, cd);
}

/** The runner's margin computation (bench/render2d/features.ts:307-311), from the A/B noise and the C/D validation. */
function featureMargin(report: FeatureReport, metric: Metric): number | null {
  const values = (name: string) => lane(report, name).map(sample => metricValue(sample, metric));
  const ratios = (base: number[], other: number[], count: number) => base.slice(0, count).map((value, i) => pairedRatio(value, other[i] ?? NaN) ?? NaN);
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(values);
  const noise = noiseMargin(ratios(a, b, 5));
  const validated = validatedControlMargin(noise, judgePairedRatios(ratios(c, d, 5), noise, 5));
  return validatedControlMargin(validated, judgePairedRatios(ratios(c, d, PAIRS), validated, PAIRS));
}

function featureValidity(report: FeatureReport, name: string, backend: string): string[] {
  const out: string[] = [];
  if (report.case !== name || report.backend !== backend) out.push(`the report is for ${report.case}/${report.backend}`);
  if (report.stopped) out.push(`the runner stopped: ${report.stopped}`);
  if (report.strict !== true) out.push('not a strict report');
  if (report.releaseMachine !== true || !releaseHostMatches(report.platform, report.cpu, report.releaseHost)) out.push('not from a recognized release host');
  else if (report.releaseHost) {
    const cards = report.releaseHost.cards.map(card => card.index);
    const flags = report.chrome?.flags;
    if (!Array.isArray(flags) || !h3BrowserConfigured(flags, flags.includes('--headless=new'))) out.push('not using the h3 Vulkan Chrome configuration');
    if (Object.values(report.samples ?? {}).some(lanes => lanes.some(sample =>
      !sample.health || timingHealthReasons(sample.health, 'linux', cards).length > 0 ||
      !h3HardwareMatches(sample.backend === 'canvas2d' ? 'canvas2d' : backend, sample.browserAdapter,
        typeof sample.glRenderer === 'string' ? sample.glRenderer : null)))) out.push('a launch missed the h3 hardware or timing checks');
  }
  if (report.clockProtocol !== undefined && (report.clockProtocol !== 'isolated-v1' || !name.startsWith('blend-') ||
    Object.values(report.samples ?? {}).some(lanes => lanes.some(sample => !isolatedClockSample(sample))))) {
    out.push('isolated clock evidence is incomplete or inconsistent');
  }
  if (report.aaProtocol !== 'independent-cd') out.push('no independent C/D A/A controls');
  if (report.reps !== PAIRS) out.push(`${report.reps ?? 'no'} groups instead of ${PAIRS}`);
  if (report.harnessDirty !== false) out.push('the harness was dirty or unrecorded');
  if (report.powerLimit !== null) out.push(`power limit: ${report.powerLimit ?? 'unrecorded'}`);
  for (const control of ['a', 'b', 'c', 'd']) if (lane(report, control).length !== PAIRS) out.push(`control ${control} has ${lane(report, control).length} launches`);
  return out;
}

function featureComparator(report: FeatureReport, rule: Rule): ComparatorReading {
  const candidate = lane(report, 'a').map(sample => metricValue(sample, rule.metric));
  const reference = lane(report, rule.reference).map(sample => metricValue(sample, rule.metric));
  const recomputed = featureMargin(report, rule.metric);
  const recorded = report.comparison?.find(item => item.metric === rule.metric);
  const runner = recorded?.variants?.find(item => item.variant === rule.reference);
  // The runner withholds its margin from a non-strict, dirty or power-limited run. Use it only when both agree.
  const margin = recorded?.margin === undefined ? recomputed
    : recorded.margin === null || recomputed === null || Math.abs(recorded.margin - recomputed) > 1e-12 ? null : recomputed;
  const base = { feature: rule.feature, metric: rule.metric, reference: rule.reference, role: rule.role, source: cite(rule.source),
    ...(runner ? { runner: { verdict: runner.verdict, nonRegression: runner.nonRegression } } : {}) };
  const missing = !report.samples?.[rule.reference];
  const control = (name: string) => lane(report, name).map(sample => metricValue(sample, rule.metric));
  const controlNoise = fullControlNoise(candidate, control('b'), control('c'), control('d'));
  const judged = judgeComparator(candidate, reference, margin, { perFrame: rule.metric !== 'captureMs', controlNoise });
  if (missing) return { ...base, ...judged, outcome: 'undecided', reason: `no ${rule.reference} lane in the report` };
  if (rule.metric === 'captureSurroundingP99Ms' && [...candidate, ...reference].some(value => !finite(value))) {
    return { ...base, ...judged, outcome: 'undecided', reason: 'missing one or more measured windows around each capture' };
  }
  if (recorded?.margin != null && recomputed !== null && Math.abs(recorded.margin - recomputed) > 1e-12) {
    return { ...base, ...judged, outcome: 'undecided', reason: 'the recorded and recomputed margins differ' };
  }
  return { ...base, ...judged };
}

function featureConditions(report: FeatureReport, name: string): Condition[] {
  const a = lane(report, 'a');
  const out: Condition[] = [];
  const nine = (runs: Sample[]) => runs.length === PAIRS;
  const seen = (runs: Sample[], field: string) => [...new Set(runs.map(run => run[field]))].join('/') || 'none';
  /** Why a paired count cannot be judged yet, with the values recorded so far. */
  const short = (left: Sample[], right: Sample[], field: string, what: string, names: [string, string]) =>
    !nine(left) || !nine(right) ? `${left.length} ${names[0]} and ${right.length} ${names[1]} launches of ${PAIRS}; so far ${seen(left, field)} against ${seen(right, field)}`
      : `missing ${what}`;
  if (name.startsWith('blend-alpha')) {
    // plan-0.7.0.md:37: an alpha-only scene keeps its 0.6.0 draw count, the draw-count constraint of audit line 9.
    const tag = lane(report, 'alpha060');
    const counts = nine(a) && nine(tag) && [...a, ...tag].every(run => Number.isSafeInteger(run.drawCalls));
    out.push({ feature: 'blend', name: 'alpha-only draw count equals 0.6.0', source: cite('blendDraws', 'auditFeatures'),
      status: !counts ? 'unknown' : a.every((run, i) => run.drawCalls === tag[i].drawCalls) ? 'met' : 'broken',
      reason: !counts ? short(a, tag, 'drawCalls', 'draw counts', ['candidate', '0.6.0']) : 'the candidate drew a different number of batches',
      detail: { candidate: a.map(run => run.drawCalls), tag: tag.map(run => run.drawCalls) } });
  }
  if (name.startsWith('bloom')) {
    const pixi = lane(report, 'pixi');
    const bytes = nine(a) && nine(pixi) && [...a, ...pixi].every(run => Number.isSafeInteger(run.targetBytes) && (run.targetBytes as number) > 0);
    out.push({ feature: 'bloom', name: 'added target bytes no higher than PixiJS', source: cite('bloom'),
      status: !bytes ? 'unknown' : a.every((run, i) => (run.targetBytes as number) <= (pixi[i].targetBytes as number)) ? 'met' : 'broken',
      reason: !bytes ? short(a, pixi, 'targetBytes', 'target bytes', ['candidate', 'PixiJS']) : 'the candidate added more target bytes',
      detail: { candidate: a.map(run => run.targetBytes), pixi: pixi.map(run => run.targetBytes) } });
  }
  if (name === 'hooks') {
    // The runner's reading of the first-frame guard: the first draw's CPU time within each launch's warmed CPU p99.
    const timed = nine(a) && a.every(run => finite(run.firstDrawMs) && finite(run.cpuP99Ms));
    out.push({ feature: 'hooks', name: 'first hook draw within the warmed CPU p99', source: cite('hookFirstFrame', 'runnerFirstFrame'),
      status: !timed ? 'unknown' : a.every(run => (run.firstDrawMs as number) <= (run.cpuP99Ms as number)) ? 'met' : 'broken',
      reason: !timed ? (nine(a) ? 'missing first-draw timings' : `${a.length} candidate launches of ${PAIRS}`) : 'a first draw took longer than its warmed CPU p99',
      detail: a.map(run => ({ firstDrawMs: run.firstDrawMs, warmedCpuP99Ms: run.cpuP99Ms })) });
    const counted = a.length > 0 && a.every(run => finite(run.lateCompiles));
    out.push({ feature: 'hooks', name: 'no late compile', source: cite('hookFirstFrame', 'hookLateGuard'),
      status: counted ? (a.every(run => run.lateCompiles === 0) ? 'met' : 'broken') : nine(a) && !report.stopped ? 'met' : 'unknown',
      reason: counted ? 'a launch counted late compiles' : 'the page throws on a late compile, so only complete runs count',
      detail: counted ? a.map(run => run.lateCompiles) : 'enforced by the hook page, which stops the row on a late compile' });
  }

  return out;
}

export function judgeFeatureReport(id: string, report: FeatureReport): Omit<RowJudgement, 'queue' | 'group' | 'report'> {
  const [, backend, ...rest] = id.split('-');
  const name = rest.join('-');
  const spec = featureCase(name);
  if (!spec) throw new Error(`No feature case for ${id}`);
  const invalid = featureValidity(report, name, backend);
  const comparators = spec.rules.map(rule => featureComparator(report, rule));
  const conditions = featureConditions(report, name);
  const features: Partial<Record<FeatureId, Part>> = {};
  for (const feature of new Set(spec.rules.map(rule => rule.feature))) {
    if (invalid.length) { features[feature] = { verdict: 'undecided', reasons: invalid }; continue; }
    const gates = comparators.filter(item => item.feature === feature && item.role === 'gate');
    const part = combine([...gates.map(outcomePart), ...conditions.filter(item => item.feature === feature).map(conditionPart)]);
    // A check metric that holds while the gate metric passes shows the plan's metric choice matters here.
    const disputed = comparators.filter(item => item.feature === feature && item.role === 'check' && item.outcome === 'hold');
    features[feature] = part.verdict === 'pass' && disputed.length
      ? { verdict: 'undecided', reasons: disputed.map(item => `${item.reference} ${item.metric} holds while CPU mean passes; the plan names no metric for this row (${cite('blend')})`) }
      : part;
  }
  return { id, kind: 'feature', ...rowVerdict(features, spec.outside), features, comparators, conditions, outside: spec.outside ?? [],
    provenance: { strict: report.strict, releaseMachine: report.releaseMachine, releaseHost: report.releaseHost, platform: report.platform, cpu: report.cpu,
      aaProtocol: report.aaProtocol, reps: report.reps, revision: report.revision, harnessRevision: report.harnessRevision,
      baselineRevision: report.baselineRevision, pixi: report.pixi, chrome: report.chrome?.version, stopped: report.stopped ?? null } };
}

/**
 * A row's verdict. `timing` is what its report shows. A row whose timing passes stays undecided while a condition no
 * queue report carries, zero allocations, is still open (plan-0.7.0.md:142).
 */
function rowVerdict(features: Partial<Record<FeatureId, Part>>, outside: readonly string[] = []): { timing: Verdict; verdict: Verdict; reasons: string[] } {
  const part = combine(Object.values(features));
  return part.verdict === 'pass' && outside.length
    ? { timing: 'pass', verdict: 'undecided', reasons: outside.map(item => `timing passes; awaits ${item} (${cite('amendedRow')})`) }
    : { timing: part.verdict, ...part };
}

// ---------------------------------------------------------------------------------------------------------------
// The 10 paired stock rows (bench/render2d/run.ts --baseline-root).

interface StockReport {
  strict?: boolean; releaseMachine?: boolean; aaProtocol?: string; reps?: number; dirty?: boolean; harnessDirty?: boolean;
  platform?: string; cpu?: string; releaseHost?: H3ReleaseHost; revision?: string; harnessRevision?: string; chrome?: string; pixi?: string | null;
  pairedBuild?: { revision?: string; baselineRevision?: string };
  scenes?: { scene: string; backend: string; pixelHash?: string; rows?: { mode: string; runs: StockLaunchEvidence[] }[];
    stockComparison?: { status?: string } }[];
}

export function judgeStockReport(id: string, report: StockReport, pins?: { chromeFlags?: unknown; chromeHeadless?: unknown; pixi?: boolean }):
  Omit<RowJudgement, 'queue' | 'group' | 'report'> {
  const [, , backend, scene] = id.split('-');
  const invalid: string[] = [];
  const found = report.scenes?.[0];
  if (report.strict !== true) invalid.push('not a strict report');
  if (report.releaseMachine !== true || !releaseHostMatches(report.platform, report.cpu, report.releaseHost)) invalid.push('not from a recognized release host');
  if (report.aaProtocol !== 'independent-cd') invalid.push('no independent C/D A/A controls');
  if (report.reps !== PAIRS) invalid.push(`${report.reps ?? 'no'} groups instead of ${PAIRS}`);
  if (report.dirty !== false || report.harnessDirty !== false) invalid.push('a dirty or unrecorded checkout');
  const pinned = report.pairedBuild;
  if (!pinned || !/^[0-9a-f]{40}$/.test(pinned.revision ?? '') || pinned.revision !== report.revision || report.harnessRevision !== report.revision ||
    pinned.baselineRevision !== STOCK_BASELINE_REVISION || pinned.revision === pinned.baselineRevision) {
    invalid.push('the candidate, harness and v0.6.0 revisions are not one paired build');
  }
  if (report.scenes?.length !== 1 || found?.scene !== scene || found?.backend !== backend) invalid.push(`the report is not ${scene}/${backend} alone`);
  const samples = new Map<string, StockLaunchEvidence[]>((found?.rows ?? []).map(row => [row.mode, row.runs]));
  const cpu = (mode: string) => (samples.get(mode) ?? []).map(run => run?.cpu?.mean ?? NaN);
  let margin: number | null = null;
  if (found && !invalid.length) {
    // The queue's stock rows never pass --no-pixi (tools/bench/release-070-plan.ts), so the PixiJS lane is expected.
    const modes = stockModes(scene, pins?.pixi !== false, true);
    const flags = Array.isArray(pins?.chromeFlags) ? pins.chromeFlags as string[] : [];
    const first = samples.get('zorza-a')?.[0]?.chrome?.flags;
    const headless = typeof pins?.chromeHeadless === 'boolean' ? pins.chromeHeadless : Array.isArray(first) && first.includes('--headless=new');
    if (JSON.stringify([...samples.keys()]) !== JSON.stringify(modes)) invalid.push(`lanes ${[...samples.keys()].join(', ')} instead of ${modes.join(', ')}`);
    else if (!(scene in STOCK_SIZES) || !checkStockLaunchEvidence(samples, scene as keyof typeof STOCK_SIZES, backend, found.pixelHash ?? '',
      report.chrome ?? '', flags, headless, report.releaseHost)) invalid.push('the launches fail the queue\'s evidence checks (tools/bench/stock-2d.ts)');
    else {
      const comparison = compareStock(samples, PAIRS, true);
      if (!comparison.workMatches) invalid.push('the candidate and tag did different work');
      margin = comparison.margin;
    }
  }
  const comparators: ComparatorReading[] = [{
    feature: 'stock-2d', metric: 'cpu.mean', reference: 'tag', role: 'gate', source: cite('stock', 'auditStock', 'amendedHold'),
    ...judgeComparator(cpu('zorza-a'), cpu('tag'), margin, { controlNoise: fullControlNoise(cpu('zorza-a'), cpu('zorza-b'), cpu('zorza-c'), cpu('zorza-d')) }), runner: found?.stockComparison?.status,
  }, ...['canvas2d', 'pixi'].filter(mode => samples.has(mode)).map(mode => ({
    feature: 'stock-2d' as const, metric: 'cpu.mean', reference: mode, role: 'reading' as const, source: cite('auditStockReadings'),
    ...judgeComparator(cpu('zorza-a'), cpu(mode), margin),
  }))];
  const part = invalid.length ? { verdict: 'undecided' as const, reasons: invalid } : outcomePart(comparators[0]);
  return { id, kind: 'stock', ...rowVerdict({ 'stock-2d': part }), features: { 'stock-2d': part }, comparators, conditions: [], outside: [],
    provenance: { strict: report.strict, releaseMachine: report.releaseMachine, releaseHost: report.releaseHost, platform: report.platform, cpu: report.cpu,
      aaProtocol: report.aaProtocol, reps: report.reps, revision: report.revision, baselineRevision: pinned?.baselineRevision, chrome: report.chrome } };
}

// ---------------------------------------------------------------------------------------------------------------
// The safe-area and stepper browser gates (test/tools/gate-safe-area.ts, test/tools/gate-stepper.ts).

type GateRun = FrameTimings & { batch?: unknown; drawCalls?: unknown; direct?: unknown; targets?: unknown; workDigest?: unknown;
  adapter?: string; health?: TimingHealth; browserAdapter?: BrowserAdapter | null };
interface GateReport {
  smoke?: boolean; machineQuiet?: boolean; aaProtocol?: string; revision?: string; host?: { platform?: string; cpu?: string };
  chrome?: { version?: string; flags?: string[] }; releaseHost?: H3ReleaseHost; calibrated?: unknown; gate?: unknown; margin?: number | null; passed?: boolean; rows?: Record<string, GateRun[]>;
  result?: { backend: string; margin?: number | null; passed?: boolean; rows?: Record<string, GateRun[]> }[];
}

export function judgeGateReport(id: string, report: GateReport): Omit<RowJudgement, 'queue' | 'group' | 'report'> {
  const safeArea = id.startsWith('safe-area-');
  const mode = safeArea ? 'safe-area' : 'stepper', feature: FeatureId = safeArea ? 'safe-area' : 'stepper';
  const entry = safeArea ? report.result?.find(item => item.backend === id.slice('safe-area-'.length)) : report;
  const rows = entry?.rows ?? {};
  const invalid: string[] = [];
  if (!entry) invalid.push(`no ${id.slice('safe-area-'.length)} result in the report`);
  if (report.smoke !== false) invalid.push('a smoke run');
  if (report.machineQuiet !== true) invalid.push('not a strict, quiet-machine run');
  if (report.aaProtocol !== 'independent-cd') invalid.push('no independent C/D A/A controls');
  if (!releaseHostMatches(report.host?.platform, report.host?.cpu, report.releaseHost)) invalid.push('not from a recognized release host');
  else if (report.releaseHost) {
    const cards = report.releaseHost.cards.map(card => card.index);
    const flags = report.chrome?.flags;
    if (!Array.isArray(flags) || !h3BrowserConfigured(flags, flags.includes('--headless=new'))) invalid.push('not using the h3 Vulkan Chrome configuration');
    const backend = safeArea ? id.slice('safe-area-'.length) : 'webgpu';
    if (Object.values(rows).some(lanes => lanes.some(run => !run.health || timingHealthReasons(run.health, 'linux', cards).length > 0 ||
      !h3HardwareMatches(backend, run.browserAdapter, run.adapter)))) invalid.push('a launch missed the h3 hardware or timing checks');
  }
  for (const name of ['a', 'b', 'c', 'd', mode]) if ((rows[name]?.length ?? 0) !== PAIRS) invalid.push(`${name} has ${rows[name]?.length ?? 0} launches`);
  let margin: number | null = null;
  if (!invalid.length) {
    margin = pairedBrowserGate(rows, mode).margin;
    if (entry!.margin !== undefined && entry!.margin !== margin) invalid.push('the recorded and recomputed margins differ');
  }
  const cpu = (name: string) => (rows[name] ?? []).map(run => finite(run.meanCpuMs) ? run.meanCpuMs : NaN);
  // The stepper page times one animation frame that runs `batch` (2048) fixed steps (test/support/stepper-bench-page.ts).
  // The safe-area page times one engine frame.
  const batches = new Set([...(rows.a ?? []), ...(rows[mode] ?? [])].map(run => run.batch));
  const [batch] = batches;
  const stepsPerFrame = safeArea ? 1 : batches.size === 1 && Number.isSafeInteger(batch) && (batch as number) > 0 ? batch as number : Infinity;
  const comparators: ComparatorReading[] = [{
    feature, metric: 'meanCpuMs', reference: safeArea ? 'centred projection' : 'hand-written loop', role: 'gate',
    source: cite(safeArea ? 'safeArea' : 'stepperCameras', 'auditGates'), ...judgeComparator(cpu(mode), cpu('a'), margin, { stepsPerFrame, controlNoise: fullControlNoise(cpu('a'), cpu('b'), cpu('c'), cpu('d')) }),
    ...(entry && entry.passed !== undefined ? { runner: { passed: entry.passed } } : {}),
  }];
  const conditions: Condition[] = [];
  if (safeArea) {
    // The runner asserts these while it collects; a complete report should repeat them in every launch.
    const runs = ['a', 'b', 'c', 'd', mode].flatMap(name => rows[name] ?? []);
    const keys = runs.map(run => JSON.stringify([run.drawCalls, run.direct, run.targets, run.workDigest]));
    const recorded = runs.length > 0 && runs.every(run => Number.isSafeInteger(run.drawCalls) && typeof run.direct === 'boolean' && finite(run.targets));
    conditions.push({ feature, name: 'no added pass or draw', source: cite('safeArea', 'safeAreaInvariants', 'auditGates'),
      status: !recorded ? 'unknown' : new Set(keys).size === 1 ? 'met' : 'broken',
      reason: !recorded ? 'missing draw, route or target counts' : 'the safe area changed draws, the forward route or target bytes',
      detail: [...new Set(keys)] });
  }
  const part = invalid.length ? { verdict: 'undecided' as const, reasons: invalid }
    : combine([...comparators.map(outcomePart), ...conditions.map(conditionPart)]);
  return { id, kind: safeArea ? 'safe-area' : 'stepper', ...rowVerdict({ [feature]: part }, [ZERO_ALLOCATIONS]), features: { [feature]: part }, comparators, conditions,
    outside: [ZERO_ALLOCATIONS], provenance: { smoke: report.smoke, machineQuiet: report.machineQuiet, aaProtocol: report.aaProtocol,
      host: report.host, releaseHost: report.releaseHost, revision: report.revision, chrome: report.chrome?.version } };
}

// ---------------------------------------------------------------------------------------------------------------
// The volume rows (bench/volume/run.ts). The owner holds volumes and their extensions; the rows are read for the record.

interface VolumeReport {
  case?: string; backend?: string; tier?: string; strict?: boolean; releaseMachine?: boolean; stopped?: string; qualificationScope?: string;
  qualified?: boolean; releaseGate?: boolean; payloadNoHigher?: boolean; margin?: number | null; verdict?: unknown; metric?: string;
  shots?: Record<string, { stats?: { volume?: Record<string, unknown> } }[]>;
}
const volumeFeature = (name: string): FeatureId => name.startsWith('shadows') ? 'volume-shadows' : name.startsWith('lights') ? 'volume-lights'
  : name.startsWith('glass') ? 'volume-glass' : name === 'pack' ? 'volume-packs' : 'volumes';

export function judgeVolumeReport(id: string, report: VolumeReport | undefined): Omit<RowJudgement, 'queue' | 'group' | 'report'> {
  const name = id.split('-')[2];
  const feature = volumeFeature(name);
  const held: Part = { verdict: 'hold', reasons: [`held by the owner's decision (${cite('volumesHeld')})`] };
  const comparators: ComparatorReading[] = [];
  if (report?.shots && report.qualificationScope === 'gate') {
    const metric = report.metric ?? (name === 'pack' ? 'loadMs' : 'gpuMs');
    const read = (lane: string) => (report.shots![lane] ?? []).map(shot => { const value = shot.stats?.volume?.[metric]; return finite(value) ? value : NaN; });
    // bench/volume/run.ts:227-231: glass compares with the fog and panes halves together, shadows with matched Godrays.
    const reference = name.startsWith('glass') ? read('fog').map((value, i) => value + (read('panes')[i] ?? NaN))
      : read(report.shots.godrays ? 'godrays' : name === 'pack' ? 'png' : name.startsWith('lights') ? 'flat' : 'slices');
    comparators.push({ feature, metric, reference: name.startsWith('glass') ? 'fog + panes' : report.shots.godrays ? 'godrays'
      : name === 'pack' ? 'png' : name.startsWith('lights') ? 'flat' : 'slices', role: 'reading', source: cite(volumeSource(name)),
    ...judgeComparator(read('a'), reference, report.qualified ? report.margin ?? null : null, { perFrame: name !== 'pack' }),
    runner: { verdict: report.verdict, releaseGate: report.releaseGate } });
  }
  const scope = report?.qualificationScope;
  const reading = !report ? 'not collected' : scope === 'quality-blocked' ? `quality-blocked: no matched Godrays reference (${cite('auditVolumes')})`
    : scope === 'cost-only' ? `cost only: the added cost is reported per tier (${cite('shadows', 'auditVolumes')})`
      : `runner: strict ${report.strict}, qualified ${report.qualified}, releaseGate ${report.releaseGate}, payloadNoHigher ${report.payloadNoHigher}`;
  return { id, kind: 'volume', timing: 'hold', verdict: 'hold', reasons: [...held.reasons, reading], features: { [feature]: held }, comparators, conditions: [],
    outside: [], provenance: report && { strict: report.strict, releaseMachine: report.releaseMachine, qualificationScope: scope,
      qualified: report.qualified, releaseGate: report.releaseGate, payloadNoHigher: report.payloadNoHigher, stopped: report.stopped ?? null } };
}
const volumeSource = (name: string): SourceKey => name.startsWith('shadows') ? 'shadows' : name.startsWith('lights') ? 'lights'
  : name.startsWith('glass') ? 'glass' : name === 'pack' ? 'packs' : 'volumes';

// ---------------------------------------------------------------------------------------------------------------
// Features and the queue.

interface FeatureSpec {
  id: FeatureId; title: string; group: Group; rows: string[]; dependsOn?: FeatureId[]; outside?: string[]; sources: SourceKey[]; owner?: SourceKey;
  /** A part of the feature, untimed by its rows, that builds on another feature. */
  partOn?: { feature: FeatureId; part: string; source: SourceKey };
}
const BACKENDS = ['webgpu', 'webgl2'];
const featureRows = (...cases: string[]) => BACKENDS.flatMap(backend => cases.map(name => `2d-${backend}-${name}`));
const volumeRows = (...cases: string[]) => BACKENDS.flatMap(backend => cases.map(name => `volume-${backend}-${name}`));
/** The milestoned features in release order: the ship set first, the held volumes, then the 3D comparison. */
export const FEATURES: readonly FeatureSpec[] = [
  { id: 'data-textures', title: 'Data textures and colour maps', group: 'ship set', rows: featureRows('data448', 'data896'), sources: ['data'] },
  { id: 'chunked-surfaces', title: 'Chunked surfaces', group: 'ship set', rows: featureRows('chunks'), dependsOn: ['data-textures'], sources: ['chunks', 'chains'] },
  // The blend rows time alpha, add and multiply sprites (bench/render2d/workloads/blend.ts); emission palettes are untimed.
  { id: 'blend', title: 'Blend modes and emission', group: 'ship set', rows: featureRows('blend-alpha1000', 'blend-alpha10000', 'blend-mixed1000', 'blend-mixed10000'),
    partOn: { feature: 'data-textures', part: 'emission palettes', source: 'emissionChain' }, sources: ['blend', 'blendDraws', 'emissionChain'] },
  { id: 'shapes', title: 'Shape batches', group: 'ship set', rows: featureRows('shapes-debug', 'shapes-flow'), outside: [ZERO_ALLOCATIONS], sources: ['shapes'] },
  { id: 'render-targets', title: '2D render targets', group: 'ship set', rows: featureRows('targets'), sources: ['targets'] },
  { id: 'capture', title: 'Frame capture', group: 'ship set', rows: featureRows('targets'), dependsOn: ['render-targets'], sources: ['capture', 'auditCapture', 'chains'] },
  { id: 'bloom', title: '2D bloom', group: 'ship set', rows: featureRows('bloom448', 'bloom896'), dependsOn: ['render-targets'], sources: ['bloom', 'chains'] },
  { id: 'hooks', title: '2D sprite hooks', group: 'ship set', rows: featureRows('hooks'), dependsOn: ['data-textures'], sources: ['hooks', 'hookFirstFrame', 'chains'] },
  { id: 'stepper', title: 'Fixed-rate stepping', group: 'ship set', rows: ['stepper'], outside: [ZERO_ALLOCATIONS], sources: ['stepperCameras', 'auditGates'] },
  { id: 'cameras', title: 'Camera fitting and 2D anchors', group: 'ship set', rows: featureRows('cameras'), outside: [ZERO_ALLOCATIONS], sources: ['stepperCameras'] },
  { id: 'safe-area', title: 'Safe-area framing', group: 'ship set', rows: ['safe-area-webgpu', 'safe-area-webgl2'], outside: [ZERO_ALLOCATIONS], sources: ['safeArea', 'auditGates'] },
  { id: 'stock-2d', title: 'Stock 2D against 0.6.0 (release check)', group: 'ship set',
    rows: BACKENDS.flatMap(backend => ['surface448', 'surface896', 'patch896', 'atlas1000', 'atlas10000'].map(scene => `stock-paired-${backend}-${scene}`)), sources: ['stock', 'auditStock'] },
  { id: 'volumes', title: 'Volumetric media', group: 'for the record', rows: volumeRows('cloud1080', 'cloud1664', 'smoke'), owner: 'volumesHeld', sources: ['volumes', 'volumesHeld'] },
  { id: 'volume-shadows', title: 'Shadows in volumes', group: 'for the record', rows: volumeRows('shadows-medium', 'shadows-high', 'shadows-ultra'), dependsOn: ['volumes'], owner: 'volumesHeld', sources: ['shadows', 'volumeChain'] },
  { id: 'volume-lights', title: 'Local lights in volumes', group: 'for the record', rows: ['lights4', 'lights16', 'lights64'].map(name => `volume-webgpu-${name}`), dependsOn: ['volumes'], owner: 'volumesHeld', sources: ['lights', 'volumeChain'] },
  { id: 'volume-glass', title: 'Volumes and glass', group: 'for the record', rows: volumeRows('glass', 'glasshouse'), dependsOn: ['volumes'], owner: 'volumesHeld', sources: ['glass', 'volumeChain'] },
  { id: 'volume-packs', title: 'Volumes in packs', group: 'for the record', rows: volumeRows('pack'), dependsOn: ['volumes'], owner: 'volumesHeld', sources: ['packs', 'volumeChain'] },
  { id: '3d', title: 'Milestone 1: 3D against three.js, Babylon.js and PlayCanvas', group: 'after the release', rows: [], sources: ['after3d'] },
];

function judgeFeatures(rows: readonly RowJudgement[]): FeatureJudgement[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  const done = new Map<FeatureId, FeatureJudgement>();
  for (const spec of FEATURES) {
    const sources = cite(...spec.sources);
    if (spec.id === '3d') {
      const ids = rows.filter(row => row.group === 'after the release').map(row => row.id);
      done.set(spec.id, { id: spec.id, title: spec.title, group: spec.group, rows: ids, evidence: 'after the release', verdict: 'after the release',
        reasons: [`gates nothing in 0.7.0 (${sources})`], outcomes: [], outside: [], dependsOn: [], sources });
      continue;
    }
    const parts = spec.rows.map(id => {
      const part = byId.get(id)?.features[spec.id];
      return part ? { verdict: part.verdict, reasons: part.reasons.length ? [`${id}: ${part.reasons.join('; ')}`] : [] }
        : { verdict: 'undecided' as const, reasons: [`${id}: not judged`] };
    });
    const evidence = combine(parts);
    let result: Part = evidence;
    const outside = (spec.outside ?? []).filter(item => spec.rows.some(id => byId.get(id)?.outside.includes(item) !== false));
    if (result.verdict === 'pass' && outside.length) result = { verdict: 'undecided', reasons: outside.map(item => `awaits ${item}`) };
    for (const prerequisite of spec.dependsOn ?? []) {
      const before = done.get(prerequisite)!;
      if (before.verdict === 'hold') result = combine([result, { verdict: 'hold', reasons: [`built on ${before.title}, which is held (${cite('heldChain', 'chains')})`] }]);
      else if (before.verdict === 'undecided' && result.verdict === 'pass') result = { verdict: 'undecided', reasons: [`waits for ${before.title} (${cite('chains')})`] };
    }
    if (spec.partOn) {
      // Only part of the feature builds on the other one, and the plan gates the whole feature as one row. A held
      // prerequisite holds that part, and whether the rest ships alone is the owner's call.
      const before = done.get(spec.partOn.feature)!, part = spec.partOn.part;
      if (before.verdict === 'hold' && result.verdict !== 'hold') {
        result = { verdict: 'undecided', reasons: [...(result.verdict === 'undecided' ? result.reasons : []),
          `${part} build on ${before.title}, which is held; the plan gates this feature as one row (${cite(spec.partOn.source, 'heldChain')})`] };
      } else if (before.verdict === 'undecided' && result.verdict === 'pass') {
        result = { verdict: 'undecided', reasons: [`${part} wait for ${before.title} (${cite(spec.partOn.source)})`] };
      }
    }
    if (spec.owner) result = { verdict: 'hold', reasons: [`held by the owner's decision (${cite(spec.owner)})`] };
    const outcomes = spec.rows.flatMap(id => (byId.get(id)?.comparators ?? []).filter(item => item.feature === spec.id && item.role !== 'reading')
      .map(item => `${id.replace(/^2d-|^stock-paired-/, '')} ${item.reference} ${item.metric}: ${item.outcome}`));
    done.set(spec.id, { id: spec.id, title: spec.title, group: spec.group, rows: spec.rows, evidence: evidence.verdict, verdict: result.verdict,
      reasons: result.reasons, outcomes, outside, dependsOn: spec.dependsOn ?? [], sources });
  }
  return [...done.values()];
}

/** Row ids a standalone report answers for, from its content. */
export function reportRowIds(report: any): string[] {
  if (!report || typeof report !== 'object') return [];
  if (typeof report.case === 'string' && report.samples && Array.isArray(report.comparison)) return [`2d-${report.backend}-${report.case}`];
  if (report.pairedBuild && Array.isArray(report.scenes)) return report.scenes.map((scene: any) => `stock-paired-${scene.backend}-${scene.scene}`);
  if (Array.isArray(report.result) && 'machineQuiet' in report) return report.result.map((item: any) => `safe-area-${item.backend}`);
  if (report.gate && report.rows && 'calibrated' in report) return ['stepper'];
  if (typeof report.case === 'string' && report.shots) return [`volume-${report.backend}-${report.case}${report.case === 'shadows' ? `-${report.tier}` : ''}`];
  return [];
}

interface Progress {
  pins?: { chromeFlags?: unknown; chromeHeadless?: unknown; inputs?: Partial<MeasuredInputs> };
  completed?: Record<string, { verdict?: string; collection?: string; files?: Record<string, string> }>;
  blocked?: Record<string, { reason?: string }>;
  errored?: Record<string, { code?: number | null; message?: string }>;
}
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/**
 * Judges a queue directory (its progress and `<row>.json` reports) and any standalone reports. Every queue row is
 * listed: the ship set in SHIP_SET order, then the volume rows, then the 3D rows marked after the release.
 */
export function judgeQueue(options: { directory?: string; reports?: string[]; allocations?: string }): { rows: RowJudgement[]; features: FeatureJudgement[] } {
  const allocationPath = options.allocations && resolve(options.allocations);
  const bytes = allocationPath ? readFileSync(allocationPath) : undefined;
  const allocationEvidence = bytes && readAllocationEvidence(JSON.parse(bytes.toString('utf8')));
  const allocationSource = allocationPath && bytes && allocationEvidence
    ? { path: allocationPath, sha256: sha256(bytes), runtime: allocationEvidence.runtime }
    : undefined;
  const directory = options.directory && resolve(options.directory);
  const progressFile = directory && resolve(directory, 'progress.json');
  const progress: Progress | undefined = progressFile && existsSync(progressFile) ? JSON.parse(readFileSync(progressFile, 'utf8')) : undefined;
  const inputs = new Map<string, { path: string; sha256: string; report: any; pinned: boolean }>();
  const problems = new Map<string, string>();
  const plan = qualificationRows('/', 'verdict', '/baseline');
  if (directory) {
    for (const row of plan) {
      if (row.kind === 'capture' || row.kind === 'calibration' || row.kind === 'release') continue;
      const filename = `${row.id}.json`, path = resolve(directory, filename);
      const completed = progress?.completed?.[row.id];
      const recorded = Object.entries(completed?.files ?? {}).filter(([file]) => basename(file) === filename);
      if (progress && !completed) {
        if (existsSync(path) && !progress.errored?.[row.id] && !progress.blocked?.[row.id]) {
          problems.set(row.id, 'the queue did not record this row as evidence (not recorded)');
        }
        continue;
      }
      if (!existsSync(path)) {
        if (completed) problems.set(row.id, 'the report recorded by the queue is missing');
        continue;
      }
      if (completed && (recorded.length !== 1 || !/^[0-9a-f]{64}$/.test(recorded[0][1]))) {
        problems.set(row.id, 'the queue did not record a unique hash for this report');
        continue;
      }
      try {
        const bytes = readFileSync(path), hash = sha256(bytes);
        if (completed && recorded[0][1] !== hash) {
          problems.set(row.id, 'the report changed after the queue recorded it');
          continue;
        }
        const report = JSON.parse(bytes.toString('utf8'));
        if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('expected a JSON object');
        inputs.set(row.id, { path, sha256: hash, report, pinned: completed !== undefined });
      } catch {
        problems.set(row.id, 'the queue report is unreadable or is not a JSON object');
      }
    }
  }
  for (const file of options.reports ?? []) {
    const path = resolve(file), bytes = readFileSync(path), report = JSON.parse(bytes.toString('utf8'));
    const ids = reportRowIds(report);
    if (!ids.length || ids.some(id => !plan.some(row => row.id === id))) {
      throw new Error(`${file} is not a report of a 0.7.0 queue row${ids.length ? ` (${ids.join(', ')})` : ''}`);
    }
    for (const id of ids) {
      const earlier = inputs.get(id);
      if (earlier) throw new Error(`Two reports for ${id}: ${earlier.path} and ${path}. Judge them separately.`);
      if (progress?.completed?.[id]) throw new Error(`The standalone report cannot replace the queue's completed row ${id}.`);
      inputs.set(id, { path, sha256: sha256(bytes), report, pinned: false });
    }
  }
  // Keep the new ship-set aggregates tied to one release profile even when replaying standalone reports.
  const h3Cohorts = new Set<string>();
  let historicalM5 = false;
  for (const [id, input] of inputs) {
    if (!SHIP_SET.includes(id)) continue;
    const { report } = input;
    if (isH3ReleaseHost(report.releaseHost)) {
      const version = typeof report.chrome === 'string' ? report.chrome : report.chrome?.version;
      h3Cohorts.add(JSON.stringify([report.releaseHost, version]));
    } else if (releaseHostMatches(report.platform ?? report.host?.platform, report.cpu ?? report.host?.cpu)) historicalM5 = true;
  }
  if (h3Cohorts.size > 1 || (h3Cohorts.size && historicalM5)) {
    throw new Error('These ship-set reports name different release hosts, devices or browser versions. Judge them separately.');
  }
  const order = (row: QualificationRow): number => SHIP_SET.includes(row.id) ? SHIP_SET.indexOf(row.id)
    : row.kind === 'volume' ? SHIP_SET.length + plan.indexOf(row) : 2 * plan.length + plan.indexOf(row);
  const rows = [...plan].sort((a, b) => order(a) - order(b)).map((row): RowJudgement => {
    const group: Group = SHIP_SET.includes(row.id) ? 'ship set' : row.kind === 'volume' ? 'for the record' : 'after the release';
    const completed = progress?.completed?.[row.id];
    const queue: RowJudgement['queue'] = !progress ? { status: 'no progress' }
      : completed ? { status: 'completed', verdict: completed.verdict }
        : progress.errored?.[row.id] ? { status: 'errored', detail: `exit ${progress.errored[row.id].code ?? 'none'}: ${progress.errored[row.id].message}` }
          : progress.blocked?.[row.id] ? { status: 'blocked', detail: progress.blocked[row.id].reason } : { status: 'not recorded' };
    if (group === 'after the release') {
      return { id: row.id, kind: row.kind, group, queue, timing: 'after the release', verdict: 'after the release', reasons: [`gates nothing in 0.7.0 (${cite('after3d')})`],
        features: {}, comparators: [], conditions: [], outside: [] };
    }
    const input = inputs.get(row.id);
    const report = input?.report;
    const source = input && { path: input.path, sha256: input.sha256 };
    const problem = problems.get(row.id);
    if (row.kind === 'volume') {
      const judged = judgeVolumeReport(row.id, report);
      if (problem && !report) judged.reasons.push(problem);
      return { ...judged, group, queue, ...(source ? { report: source } : {}) };
    }
    if (!report) {
      const reasons = [problem ?? (queue.status === 'errored' || queue.status === 'blocked' ? `${queue.status}: ${queue.detail}` : 'not collected')];
      const features = Object.fromEntries(FEATURES.filter(spec => spec.rows.includes(row.id)).map(spec => [spec.id, { verdict: 'undecided', reasons }]));
      return { id: row.id, kind: row.kind, group, queue, timing: 'undecided', verdict: 'undecided', reasons, features, comparators: [], conditions: [],
        outside: FEATURES.find(spec => spec.rows.includes(row.id))?.outside ?? [] };
    }
    const judged = row.kind === 'feature' ? judgeFeatureReport(row.id, report) : row.kind === 'stock' ? judgeStockReport(row.id, report, { ...progress?.pins, pixi: !row.args.includes('--no-pixi') })
      : judgeGateReport(row.id, report);
    const rowJudgement: RowJudgement = { ...judged, group, queue, report: source };
    if (!allocationEvidence || !rowJudgement.outside.includes(ZERO_ALLOCATIONS)) return rowJudgement;
    const pinned = input?.pinned ? progress?.pins?.inputs : undefined;
    const evidence = evidenceMatches(allocationEvidence, report.revision, pinned) ? allocationRunsFor(row.id, allocationEvidence) : undefined;
    if (!evidence?.runs.length) {
      if (rowJudgement.timing === 'pass') rowJudgement.reasons.push('attached allocation evidence is incomplete or from a different revision');
      return rowJudgement;
    }
    const [feature] = Object.keys(rowJudgement.features) as FeatureId[];
    const { runs, missing } = evidence;
    const broken = runs.some(run => run.sampledBytes > 0);
    const complete = missing.length === 0;
    if (complete) rowJudgement.outside = rowJudgement.outside.filter(item => item !== ZERO_ALLOCATIONS);
    rowJudgement.allocationEvidence = allocationSource;
    const reason = broken ? 'steady-state CPU allocation sampled'
      : complete ? 'zero bytes sampled in the named warmed CPU workloads' : 'one or more required allocation workloads have no evidence';
    rowJudgement.conditions = [...rowJudgement.conditions, { feature, name: 'zero allocations', status: broken ? 'broken' : complete ? 'met' : 'unknown',
      source: cite('amendedRow', 'auditFeatures'), reason, detail: complete ? runs : { runs, missing } }];
    const part = rowJudgement.features[feature]!;
    if (broken) rowJudgement.features[feature] = combine([part, { verdict: 'hold', reasons: [reason] }]);
    const verdict = rowVerdict(rowJudgement.features, rowJudgement.outside);
    return { ...rowJudgement, ...verdict, timing: judged.timing };
  });
  return { rows, features: judgeFeatures(rows) };
}

// ---------------------------------------------------------------------------------------------------------------
// Output.

const ratioText = (value: ComparatorReading['medianRatio']): string => value === null ? '–' : value === 'Infinity' ? '∞' : `×${value.toFixed(3)}`;
export function describeComparator(item: ComparatorReading): string {
  const margin = item.margin === null ? 'no margin' : `margin ${percent(item.margin)}`;
  const delta = item.medianDeltaMs === null ? '' : `, Δ ${item.medianDeltaMs >= 0 ? '+' : ''}${ms(item.medianDeltaMs)}`;
  const role = item.role === 'gate' ? '' : ` [${item.role}]`;
  return `${item.reference} ${item.metric}${role}: ${item.outcome}, faster in ${item.won}/${item.pairs}, slower in ${item.lost}, ` +
    `median ${ratioText(item.medianRatio)}${delta}, ${margin}${item.reason ? ` (${item.reason})` : ''}`;
}

export function formatText(result: { rows: RowJudgement[]; features: FeatureJudgement[] }, title: string): string {
  const lines = [`0.7.0 gate verdicts for ${title}`, `Rules: ${PLAN} "Rules as amended on 12 December 2026" (${cite('amendedWin', 'amendedHold', 'amendedTie', 'amendedRow')}).`,
    `A loss holds only when material: more than ${percent(MATERIAL_FRACTION)} of the reference and more than ${MATERIAL_MS} ms. A tie passes and is never called faster.`, ''];
  for (const group of ['ship set', 'for the record', 'after the release'] as const) {
    lines.push(`Features: ${group}`);
    for (const feature of result.features.filter(item => item.group === group)) {
      lines.push(`  ${feature.verdict.toUpperCase().padEnd(17)} ${feature.title}${feature.evidence !== feature.verdict ? ` (queue evidence: ${feature.evidence})` : ''}`);
      for (const reason of feature.reasons) lines.push(`      ${reason}`);
    }
    lines.push('');
  }
  for (const group of ['ship set', 'for the record', 'after the release'] as const) {
    lines.push(`Rows: ${group}`);
    for (const row of result.rows.filter(item => item.group === group)) {
      lines.push(`  ${row.verdict.toUpperCase().padEnd(17)} ${row.id}${row.timing !== row.verdict ? ` (timing ${row.timing})` : ''}  ` +
        `[queue: ${row.queue.status}${row.queue.verdict ? ` ${row.queue.verdict}` : ''}]`);
      if (group === 'after the release') continue;
      for (const reason of row.reasons) lines.push(`      ${reason}`);
      for (const item of row.comparators) lines.push(`      ${describeComparator(item)}`);
      for (const item of row.conditions) lines.push(`      ${item.name}: ${item.status}${item.status === 'met' ? '' : ` (${item.reason})`}`);
      for (const item of row.outside) lines.push(`      outside the queue: ${item}`);
      if (row.allocationEvidence) lines.push(`      ${row.allocationEvidence.path} sha256 ${row.allocationEvidence.sha256.slice(0, 12)} (${row.allocationEvidence.runtime})`);
      if (row.report) lines.push(`      ${row.report.path} sha256 ${row.report.sha256.slice(0, 12)}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

const cell = (text: string): string => text.replaceAll('|', '\\|').replaceAll('\n', ' ');
export function formatMarkdown(result: { rows: RowJudgement[]; features: FeatureJudgement[] }): string {
  const out = [
    `Verdicts under the [amended gate rules](../../${PLAN}#rules-as-amended-on-12-december-2026): a comparator wins, ties or holds; a tie passes and is not called faster.`,
    '', '| Feature | Verdict | Queue evidence | Comparators | Why |', '| --- | --- | --- | --- | --- |',
    ...result.features.map(feature => `| ${cell(feature.title)} | ${feature.verdict} | ${feature.evidence} | ${cell(summarise(feature.outcomes))} | ${cell(feature.reasons.join('; '))} |`),
    '', '| Row | Group | Queue | Verdict | Comparators | Conditions | Why |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...result.rows.map(row => `| ${row.id} | ${row.group} | ${row.queue.status}${row.queue.verdict ? ` (${row.queue.verdict})` : ''} | ` +
      `${row.verdict}${row.timing !== row.verdict ? ` (timing ${row.timing})` : ''} | ` +
      `${cell(row.comparators.map(item => `${item.reference} ${item.metric}${item.role === 'gate' ? '' : ` (${item.role})`}: ${item.outcome}, ${item.won}/${item.pairs}, ${ratioText(item.medianRatio)}, ${item.margin === null ? 'no margin' : `±${percent(item.margin)}`}`).join('<br>'))} | ` +
      `${cell([...row.conditions.map(item => `${item.name}: ${item.status}`), ...row.outside.map(item => `${item.split(':')[0]}: outside the queue`)].join('<br>'))} | ` +
      `${cell(row.verdict === 'pass' ? '' : row.reasons.join('; '))} |`),
    '',
  ];
  return out.join('\n');
}
function summarise(outcomes: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const outcome of outcomes) {
    const key = outcome.slice(outcome.lastIndexOf(': ') + 2);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([outcome, count]) => `${count} ${outcome}`).join(', ');
}

export function verdictJson(result: { rows: RowJudgement[]; features: FeatureJudgement[] }, input: Record<string, unknown>): string {
  return JSON.stringify({ schema: 1, input, rules: { materialFraction: MATERIAL_FRACTION, materialMs: MATERIAL_MS, maxControlNoise: MAX_CONTROL_NOISE, pairs: PAIRS, sources: SOURCES },
    features: result.features, rows: result.rows }, null, 2) + '\n';
}

export async function runVerdictCli(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    report: { type: 'string', multiple: true }, allocations: { type: 'string' }, json: { type: 'string' }, markdown: { type: 'string' },
  } });
  if (positionals.length > 1 || (!positionals.length && !values.report?.length)) {
    throw new Error('Usage: node test/tools/verdict-070.ts [bench/.runs/<name>/qualification] [--report <file> ...] [--allocations <file>] [--json <file>] [--markdown <file>]');
  }
  let directory = positionals[0];
  if (directory && !existsSync(directory)) {
    const named = fileURLToPath(new URL(`../../bench/.runs/${directory}/qualification`, import.meta.url));
    if (!/^[\w-]+$/.test(directory) || !existsSync(named)) throw new Error(`No queue directory ${directory}`);
    directory = named;
  }
  const result = judgeQueue({ directory, reports: values.report, allocations: values.allocations });
  const input = { directory: directory ?? null, reports: values.report ?? [], allocations: values.allocations ?? null };
  process.stdout.write(formatText(result, directory ?? (values.report ?? []).join(', ')) + '\n');
  for (const [path, text] of [[values.json, verdictJson(result, input)], [values.markdown, formatMarkdown(result)]] as const) {
    if (!path) continue;
    await mkdir(dirname(resolve(path)), { recursive: true });
    await writeFile(path, text);
  }
}
