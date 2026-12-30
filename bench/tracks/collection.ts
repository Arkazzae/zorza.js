// Validation is the same when importing a saved batch and when accepting it straight from Chrome.
import { recovery, summary } from '../../examples/upscale-check/cost-measures.ts';
import { median, round } from '../../tools/bench/stats.ts';
import { TRACKS } from './scenes.ts';
import { trackCase, trackSeries, type TrackCase } from './series.ts';

/** Arguments relative to the repository. Temporary output paths are assigned when the job runs. */
export interface Job {
  id: string;
  track: string;
  kind: 'depth' | 'timed' | 'cost' | 'recovery';
  series?: TrackCase[];
  msaa?: number;
  args: string[];
}

function requireThat(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what);
}

/** One checkpoint per complete round. Reversing the entire series also alternates the order of every pair. */
export function jobs(suite: string): Job[] {
  const out: Job[] = [];
  const tracks = ['bench/tracks/run.ts', '--backend', 'webgpu', '--size', '1', '--timeout', '240'];
  if (suite === 'all' || suite === 'depth') for (const msaa of [1, 4]) for (const track of TRACKS) {
    out.push({ id: `${track}-depth-${msaa}`, kind: 'depth', track, msaa, args: [
      ...tracks, '--track', track, '--mode', 'occlusion', '--msaa', String(msaa), '--width', '960', '--height', '540',
    ] });
  }
  if (suite === 'all' || suite === 'timed') for (let n = 1; n <= 5; n++) for (const track of TRACKS) {
    const series = trackSeries('all', 'webgpu');
    if (n % 2 === 0) series.reverse();
    out.push({ id: `${track}-round-${n}`, kind: 'timed', track, series, args: [
      ...tracks, '--track', track, '--mode', 'timed', '--width', '1920', '--height', '1080', '--paced', '1', '--series', series.join(','),
    ] });
  }
  if (suite === 'all' || suite === 'lights') for (const track of ['gallery', 'rotunda']) for (const kind of ['cost', 'recovery'] as const) {
    out.push({ id: `${track}-${kind}`, track, kind, args: [
      'tools/shot.ts', '--page', 'examples/upscale-check/index.html', '--url-params', `backend=webgpu&bench=${kind}&track=${track}`,
      '--size', '1920x1080', '--frames', '3', '--timeout', '240', ...(kind === 'cost' ? ['--timed'] : ['--mode', 'plain']),
    ] });
  }
  requireThat(out.length, '--suite must be all, depth, timed or lights');
  return out;
}

interface Adapter { vendor: string; architecture: string; description: string; fallback: boolean }
interface Spread { samples: number; median: number | null; p95: number | null }
interface Timing {
  width: number; height: number; msaa: number; scale: number; renderWidth: number; renderHeight: number;
  hierarchy: string; upscaler: boolean; occlusion: { active: boolean } | null; gpuAvailable: boolean;
  gpuMs: Spread; cpuMs: Spread; intervalMs: Spread; afterCutMs: Spread; cuts: number; window: number[];
}
type CostRow = Parameters<typeof summary>[0][number] & { timestampQuery: boolean; cpuMs: number; intervalMs: number };
interface Row {
  error: string | null; browser?: string; chrome?: { version: string }; adapter: Adapter;
  backend: string; track: string; mode: string; size: number; passed: boolean; checks: { pass: boolean }[];
  compare: Record<string, number>; case: TrackCase; timed: Timing; uncapped?: boolean; paced?: boolean;
  ok: boolean; stats: {
    backend: string; track: string; bench: string; width: number; height: number; msaa: number; checksDone: boolean;
    rows: CostRow[]; native: { errors: number[] }; upscaled: { errors: number[] };
  };
}

function spread(s: Spread, min: number, max: number): void {
  requireThat(Number.isSafeInteger(s.samples) && s.samples >= min && s.samples <= max, 'invalid sample count');
  requireThat(s.samples === 0 ? s.median === null && s.p95 === null :
    s.median !== null && s.p95 !== null && Number.isFinite(s.median) && Number.isFinite(s.p95) && s.median >= 0 && s.p95 >= s.median,
  'invalid distribution');
}

function timing(row: Row, name: TrackCase): Timing {
  const t = row.timed, options = trackCase(name), scale = options.scale === '1' ? 1 : 2 / 3;
  requireThat(row.mode === 'timed' && row.uncapped && row.paced && row.case === name, `expected paced ${name}`);
  requireThat(t.width === 1920 && t.height === 1080 && t.msaa === 1 && t.scale === scale &&
    t.renderWidth === 1920 * scale && t.renderHeight === 1080 * scale && t.hierarchy === options.hierarchy &&
    t.upscaler === (options.upscaler === '1') && (options.occlusion === '1' ? t.occlusion?.active : t.occlusion === null),
  `wrong settings for ${name}`);
  const count = t.cpuMs.samples;
  requireThat(count % 120 === 0 && t.window[1] - t.window[0] >= 3000 && typeof t.gpuAvailable === 'boolean', 'incomplete recording');
  spread(t.cpuMs, 360, count);
  spread(t.intervalMs, count, count);
  spread(t.gpuMs, t.gpuAvailable ? 1 : 0, t.gpuAvailable ? count : 0);
  requireThat(!t.gpuAvailable || t.gpuMs.median! > 0, 'invalid GPU timing');
  spread(t.afterCutMs, 0, Math.min(t.gpuMs.samples, t.cuts));
  return t;
}

function lighting(job: Job, row: Row) {
  const s = row.stats;
  requireThat(row.ok && s.checksDone && s.track === job.track && s.bench === job.kind && s.width === 1920 && s.height === 1080 &&
    s.msaa === 1 && s.backend === 'webgpu', 'invalid lighting run');
  if (job.kind === 'recovery') {
    const compact = (errors: number[]) => {
      const { settled, framesToRecover, msAt60Hz } = recovery(errors);
      return { settled, framesToRecover, msAt60Hz };
    };
    return { native: compact(s.native.errors), upscaled: compact(s.upscaled.errors) };
  }
  const gpu = s.rows[0].timestampQuery;
  requireThat(row.uncapped && typeof gpu === 'boolean' && s.rows.every(r => r.timestampQuery === gpu &&
    Number.isFinite(r.cpuMs) && r.cpuMs >= 0 && Number.isFinite(r.intervalMs) && r.intervalMs >= 0 &&
    Number.isSafeInteger(r.samples) && (gpu ? r.ms !== null && r.ms > 0 && r.mainMs !== null && r.mainMs > 0 :
      r.samples === 0 && r.ms === null && r.mainMs === null)), 'inconsistent lighting samples');
  const cost = summary(s.rows);
  requireThat(!gpu || cost.verdict !== 'incomplete', 'incomplete lighting GPU timings');
  const modes = new Set(s.rows.map(r => r.mode));
  return { gpu: gpu ? cost : null, modes: Object.fromEntries([...modes].map(mode => {
    const rows = s.rows.filter(r => r.mode === mode);
    return [mode, { cpuMs: median(rows.map(r => r.cpuMs)), intervalMs: median(rows.map(r => r.intervalMs)) }];
  })) };
}

type Series = Record<TrackCase, Timing>;

/** A missing timestamp feature leaves GPU metrics null. A broken or partial run fails the collection. */
export function collection(apple: boolean) {
  let device: { browser: string; adapter: Adapter } | undefined;
  const depth: Record<string, number> = {}, lights: Record<string, unknown> = {}, timed: Record<string, Series[]> = {};
  function accept(job: Job, records: unknown[]): void {
    requireThat(Array.isArray(records) && records.length === (job.series?.length ?? 1), 'missing or extra rows');
    const series = {} as Series;
    for (const [i, row] of (records as Row[]).entries()) {
      const browser = row.browser ?? row.chrome?.version, adapter = row.adapter;
      requireThat(browser && /^Chrome\/\d+\./.test(browser) && adapter?.vendor && adapter.fallback === false &&
        !/swiftshader|llvmpipe/i.test(adapter.description), 'expected Chrome and a hardware adapter');
      requireThat(!apple || adapter.vendor.toLowerCase() === 'apple', 'expected an Apple adapter');
      device ??= { browser, adapter };
      if (device.browser !== browser || device.adapter.vendor !== adapter.vendor || device.adapter.architecture !== adapter.architecture ||
        device.adapter.description !== adapter.description) {
        throw new Error(`browser or adapter changed at ${job.id}: ${JSON.stringify(device)} -> ${JSON.stringify({ browser, adapter })}`);
      }
      requireThat(row.error === null, row.error ?? 'missing page status');
      if (job.kind === 'cost' || job.kind === 'recovery') { lights[job.id] = lighting(job, row); continue; }
      requireThat(row.backend === 'webgpu' && row.track === job.track && row.size === 1 && row.passed === true &&
        row.checks.length && row.checks.every(c => c.pass === true), 'wrong track or failed page checks');
      if (job.kind === 'depth') {
        const c = row.compare;
        requireThat(row.mode === 'occlusion' && c.frames === 120 && c.msaa === job.msaa && c.samplesCompared === 120 * 960 * 540 * c.msaa &&
          ['nearer', 'farther', 'samplesNearer', 'samplesFarther', 'missing'].every(k => c[k] === 0), 'incomplete coverage or mismatched depth');
        depth[job.id] = c.samplesCompared;
      } else series[row.case] = timing(row, job.series![i]);
    }
    if (job.series) (timed[job.track] ??= []).push(series);
  }
  function report() {
    return { device, depth, lights, timed: Object.fromEntries(Object.entries(timed).map(([track, data]) => [track, trackStats(data)])) };
  }
  return { accept, report };
}

function trackStats(rounds: Series[]) {
  requireThat(rounds.length === 5, 'incomplete paired series');
  const names = trackSeries('all', 'webgpu');
  const gpu = rounds[0].native.gpuAvailable;
  requireThat(rounds.every(r => names.every(k => r[k].gpuAvailable === gpu)), 'timestamp support changed');
  function metric(key: 'gpuMs' | 'cpuMs' | 'intervalMs') {
    const value = (r: Series, k: TrackCase) => r[k][key].median!;
    const typical = (k: TrackCase) => median(rounds.map(r => value(r, k)));
    const cases = Object.fromEntries(names.map(k => [k, {
      median: typical(k), p95: median(rounds.map(r => r[k][key].p95!)), minSamples: Math.min(...rounds.map(r => r[k][key].samples)),
    }]));
    const noise = rounds.map(r => 100 * Math.abs(value(r, 'repeat') / value(r, 'native') - 1));
    const maxNoise = noise.every(Number.isFinite) ? Math.max(...noise) : null;
    const faster = typical('flat') <= typical('tree') ? 'flat' : 'tree';
    function compare(k: TrackCase, control: TrackCase) {
      const changes = rounds.map(r => 100 * (value(r, k) / value(r, control) - 1));
      if (!changes.every(Number.isFinite) || maxNoise === null) return null;
      const change = median(changes);
      const decisive = Math.abs(change) > maxNoise && changes.every(c => Math.sign(c) === Math.sign(change));
      return { medianChangePct: round(change), result: decisive ? change < 0 ? 'faster' : 'slower' : 'inconclusive' };
    }
    return { cases, maxNoisePct: maxNoise === null ? null : round(maxNoise), fasterControl: faster, visibility: compare('visible', faster),
      visibilityScaled: compare('scaled-visible', 'scaled'), upscaling: compare('upscaled', 'scaled'),
      bothVsVisibility: compare('combined', 'scaled-visible'), bothVsUpscaling: compare('combined', 'upscaled'), bothVsNative: compare('combined', 'native') };
  }
  return { gpuMs: gpu ? metric('gpuMs') : null, cpuMs: metric('cpuMs'), intervalMs: metric('intervalMs') };
}
