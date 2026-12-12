import { h3BrowserConfigured, h3HardwareMatches, type H3ReleaseHost } from './release-070-host.ts';
import { timingHealthReasons } from './browser-gate-health.ts';
import type { LaunchMachine } from './machine.ts';
import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from './gate.ts';

export const STOCK_SIZES = { surface448: '448x252', surface896: '896x504', patch896: '896x504',
  atlas1000: '896x504', atlas10000: '896x504' } as const;

export const STOCK_BASELINE_REVISION = 'ec9611e1ec3318190520be7695f78928c723dbff';

export function checkStockRevisions(candidate: string, baseline: string): void {
  if (!/^[0-9a-f]{40}$/.test(candidate) || candidate === baseline || baseline !== STOCK_BASELINE_REVISION) {
    throw new Error('Stock comparison requires a distinct candidate and the pinned v0.6.0 checkout.');
  }
}

export function stockModes(scene: string, pixi: boolean, paired: boolean) {
  const modes = ['canvas2d', 'zorza-a', 'zorza-b', 'zorza-c', 'zorza-d'] as const;
  return [...modes, ...(paired ? ['tag' as const] : []), ...(pixi ? ['pixi' as const] : []),
    ...(scene === 'patch896' ? ['region' as const] : [])];
}

export function stockLaunchOrder<T>(modes: readonly T[], group: number, paired = true): T[] {
  const offset = paired ? Math.floor(group / 2) : group;
  const order = modes.map((_, slot) => modes[(slot + offset) % modes.length]);
  return paired && group % 2 !== 0 ? order.reverse() : order;
}

export interface StockSample {
  cpu: { mean: number };
  pixelHash: string;
  updates: number;
  drawCalls: number | null;
  uploadBytes: number;
  instanceBytes: number | null;
  targetBytes: number | null;
}
type Control = 'zorza-a' | 'zorza-b' | 'zorza-c' | 'zorza-d';
type StockMode = Control | 'tag';

export function compareStock(samples: ReadonlyMap<string, readonly StockSample[]>, groups: number, releaseEligible: boolean) {
  function cpuRatios(reference: StockMode, comparison: StockMode, count = groups): number[] {
    const left = samples.get(reference), right = samples.get(comparison);
    if (!left || !right) return [];
    return left.slice(0, Math.min(count, right.length)).map((sample, i) => pairedRatio(sample.cpu?.mean, right[i].cpu?.mean) ?? NaN);
  }
  const candidate = samples.get('zorza-a') ?? [];
  const controls: readonly StockMode[] = ['zorza-a', 'zorza-b', 'zorza-c', 'zorza-d', 'tag'];
  const hasGroups = groups > 0 && controls.every(mode => samples.get(mode)?.length === groups);
  const fields = ['pixelHash', 'updates', 'drawCalls', 'uploadBytes', 'instanceBytes', 'targetBytes'] as const;
  const counters = fields.filter(field => field !== 'pixelHash');
  const workMatches = hasGroups && candidate.every((sample, i) => /^[0-9a-f]{64}$/.test(sample.pixelHash)
    && counters.every(field => Number.isSafeInteger(sample[field]) && sample[field]! >= 0)
    && controls.every(mode => fields.every(field => samples.get(mode)![i][field] === sample[field])));
  const calibration = noiseMargin(cpuRatios('zorza-a', 'zorza-b', 5));
  const validation = judgePairedRatios(cpuRatios('zorza-c', 'zorza-d', 5), calibration, 5);
  const replay = judgePairedRatios(cpuRatios('zorza-c', 'zorza-d', 9), validatedControlMargin(calibration, validation), 9);
  const margin = releaseEligible && groups === 9 && workMatches ? validatedControlMargin(calibration, replay) : null;
  // A positive regression makes candidate/tag > 1, so a shared-gate 'win' is evidence for a regression here.
  const ratios = cpuRatios('tag', 'zorza-a');
  const judgment = judgePairedRatios(ratios, margin, 9);
  const status = !hasGroups ? 'incomplete' : !workMatches ? 'work-mismatch'
    : !releaseEligible ? 'diagnostic' : judgment.verdict === 'incomplete' ? 'incomplete'
      : judgment.verdict === 'win' ? 'regression' : 'no-confirmed-regression';
  return { status, workMatches, metric: 'cpu.mean', calibration, validation, replay, margin, judgment,
    candidateToTagRatios: ratios.map(value => Number.isFinite(value) ? value : value === Infinity ? 'Infinity' : null) };
}

export interface StockLaunchEvidence extends StockSample {
  name: string;
  mode: string;
  width: number;
  height: number;
  observedBackend: string;
  glRenderer: string | null;
  fallbackAdapter: boolean;
  lateCompiles: number;
  gpuErrors: number;
  frameMs: { p99: number };
  firstFrameMs: number;
  chrome: { version: string; flags: string[] };
  adapter: { vendor: string; architecture: string; description: string; fallback: boolean } | null;
  powerLimit: string | null;
  machine?: LaunchMachine;
  dirtyReasons: string[];
}

// Recheck serialized launch evidence at the release-queue boundary. The runner does
// the same health and parity checks live so it can reject or retry during collection.
export function checkStockLaunchEvidence(rows: Map<string, StockLaunchEvidence[]>, scene: keyof typeof STOCK_SIZES, backend: string,
  pixelHash: string, browserVersion: string, chromeFlags: readonly string[], headless: boolean, releaseHost?: H3ReleaseHost): boolean {
  const platform = releaseHost?.platform ?? 'darwin';
  const h3Cards = releaseHost?.cards.map(card => card.index);
  let sharedFlags: string | undefined, sharedHardware: string | undefined;
  if (!/^[0-9a-f]{64}$/.test(pixelHash) || typeof browserVersion !== 'string' || !browserVersion) return false;
  const size = STOCK_SIZES[scene];
  if (!size) return false;
  const [width, height] = size.split('x').map(Number);
  const atlas = scene.startsWith('atlas'), updates = atlas ? 72 : 48;
  const fullUpload = atlas ? 0 : width * height * 4 * updates;
  const nonnegative = (x: number) => Number.isFinite(x) && x >= 0;
  for (const [mode, runs] of rows) {
    if (!Array.isArray(runs) || runs.length !== 9) return false;
    for (const run of runs) {
      const stock = mode === 'tag' || mode.startsWith('zorza-');
      if (!run || run.name !== scene || run.mode !== (stock ? 'zorza' : mode) ||
        run.width !== width || run.height !== height || run.updates !== updates ||
        (stock && (run.drawCalls !== 1 || run.uploadBytes !== fullUpload)) ||
        run.observedBackend !== (mode === 'canvas2d' ? 'canvas2d' : backend) || run.pixelHash !== pixelHash ||
        run.gpuErrors !== 0 || run.lateCompiles !== 0 || run.chrome?.version !== browserVersion ||
        !Array.isArray(run.chrome.flags) || run.chrome.flags.length === 0 || run.chrome.flags.some(x => typeof x !== 'string') ||
        run.chrome.flags.includes('--headless=new') !== headless ||
        (chromeFlags.length && JSON.stringify(run.chrome.flags.slice(-chromeFlags.length)) !== JSON.stringify(chromeFlags)) ||
        !nonnegative(run.cpu?.mean) || !nonnegative(run.frameMs?.p99) || !nonnegative(run.firstFrameMs) ||
        run.machine?.platform !== platform || run.machine.limits !== null || run.powerLimit !== null ||
        !Array.isArray(run.dirtyReasons) || run.dirtyReasons.length !== 0 ||
        timingHealthReasons({ machine: run.machine, power: run.powerLimit }, platform, h3Cards).length !== 0) return false;
      const flags = JSON.stringify(run.chrome.flags);
      sharedFlags ??= flags;
      if (sharedFlags !== flags) return false;
      if (releaseHost && (!h3BrowserConfigured(run.chrome.flags, headless) ||
        !h3HardwareMatches(run.observedBackend, run.adapter, run.glRenderer))) return false;
      if (mode === 'canvas2d') continue;
      const adapter = run.adapter;
      const hardware = backend === 'webgpu' && adapter?.fallback === false && run.fallbackAdapter === false &&
        typeof adapter.vendor === 'string' && adapter.vendor ? JSON.stringify([adapter.vendor, adapter.architecture, adapter.description])
        : backend === 'webgl2' && typeof run.glRenderer === 'string' && run.glRenderer &&
          !/swiftshader|llvmpipe|software/i.test(run.glRenderer) ? run.glRenderer : null;
      if (!hardware) return false;
      sharedHardware ??= hardware;
      if (sharedHardware !== hardware) return false;
    }
  }
  return true;
}
