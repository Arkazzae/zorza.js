// The GPU timestamp visible on a frame may belong to a frame submitted several pictures earlier.
// Keep the original frame numbers through the drain, including the first draw and the cut.
export const pathFrames = 96, recoveryFrames = 48;
export type Mode = 'native' | 'upscaled' | 'repeat' | 'unlitControl';

export function order(pair: number): Mode[] {
  return pair % 2 === 0 ? ['native', 'upscaled', 'repeat', 'unlitControl'] : ['unlitControl', 'upscaled', 'native', 'repeat'];
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(p * sorted.length)];
}

export const median = (values: number[]): number => percentile(values, 0.5);

interface Sample {
  readonly gpuSampleFrame?: number;
  readonly gpuMs: { total: number; main: number };
}

export class Samples {
  private readonly gpu = new Map<number, { total: number; main: number }>();

  record(s: Sample): void {
    const id = s.gpuSampleFrame;
    if (id && !this.gpu.has(id) && Number.isFinite(s.gpuMs.total) && s.gpuMs.total > 0) {
      this.gpu.set(id, { total: s.gpuMs.total, main: s.gpuMs.main });
    }
  }

  report(first: number, active: number, start: number, end: number, cut: number) {
    const times: number[] = [], main: number[] = [];
    for (const [id, sample] of this.gpu) if (id >= start && id <= end) {
      times.push(sample.total);
      main.push(sample.main);
    }
    const at = (frame: number): number | null => this.gpu.get(frame)?.total ?? null;
    return {
      samples: times.length, ms: times.length ? median(times) : null, p95Ms: times.length ? percentile(times, 0.95) : null,
      mainMs: main.length ? median(main) : null, firstGpuMs: at(first), firstTemporalGpuMs: at(active),
      afterCutGpuMs: Array.from({ length: recoveryFrames }, (_, age) => at(cut + age)),
    };
  }
}

/** At least three consecutive pictures within 10% of the settled error. Age 0 is the first draw at the new pose. */
export function recovery(errors: number[]) {
  if (errors.length !== recoveryFrames || errors.some(e => !Number.isFinite(e) || e < 0)) throw new Error('incomplete cut sequence');
  const settled = median(errors.slice(-8)), limit = 1.1 * settled;
  let age: number | null = null;
  for (let i = 0; i + 2 < errors.length; i++) {
    if (Math.max(errors[i], errors[i + 1], errors[i + 2]) <= limit) { age = i; break; }
  }
  return { errors, settled, limit, framesToRecover: age, msAt60Hz: age === null ? null : age * 1000 / 60 };
}

interface Cost {
  pair: number;
  mode: Mode;
  samples: number;
  ms: number | null;
  mainMs: number | null;
  firstFrameMs: number;
  firstTemporalMs: number;
  firstGpuMs: number | null;
  firstTemporalGpuMs: number | null;
  afterCutGpuMs: (number | null)[];
}

function measured(values: (number | null)[]) {
  const valid = values.filter((x): x is number => x !== null);
  return { ms: valid.length ? median(valid) : null, samples: valid.length };
}

/** A costly scene is shading-bound only if removing its point lights saves most of its native GPU time in the main pass. */
export function summary(rows: Cost[]) {
  if (rows.length !== 20 || rows.some((r, i) => r.pair !== Math.floor(i / 4) || r.mode !== order(r.pair)[i % 4])) throw new Error('incomplete or misordered pairs');
  const byMode = (mode: Mode) => rows.filter(r => r.mode === mode);
  const native = byMode('native'), temporal = byMode('upscaled'), again = byMode('repeat'), control = byMode('unlitControl');
  const startup = (group: Cost[]) => ({
    firstFrameMs: median(group.map(r => r.firstFrameMs)), firstTemporalMs: median(group.map(r => r.firstTemporalMs)),
    firstGpu: measured(group.map(r => r.firstGpuMs)), firstTemporalGpu: measured(group.map(r => r.firstTemporalGpuMs)),
    cutGpu: measured(group.map(r => r.afterCutGpuMs[0])),
  });
  const samples = Math.min(...rows.map(r => r.samples));
  const common = { samples, native: startup(native), temporal: startup(temporal) };
  if (samples < 60 || rows.some(r => !r.ms || !r.mainMs)) return { ...common, verdict: 'incomplete' };
  const saving = native.map((r, i) => 100 * (1 - temporal[i].ms! / r.ms!));
  const noise = native.map((r, i) => 100 * Math.abs(1 - again[i].ms! / r.ms!));
  const shading = native.map((r, i) => 100 * (r.mainMs! - control[i].mainMs!) / r.ms!);
  const savingPercent = median(saving), noiseMax = Math.max(...noise), shadingPercent = median(shading);
  const verdict = shadingPercent <= 50 ? 'not shading-bound' : Math.abs(savingPercent - 15) <= noiseMax ? 'inconclusive' : savingPercent >= 15 ? 'met' : 'missed';
  return {
    ...common, verdict, shadingPercent, savingPercent, noiseMax, noisePercent: median(noise), savingMin: Math.min(...saving), savingMax: Math.max(...saving),
    taaMs: median(native.map(r => r.ms!)), taaAgainMs: median(again.map(r => r.ms!)), temporalMs: median(temporal.map(r => r.ms!)),
    withoutPointLightsMs: median(control.map(r => r.ms!)),
  };
}
