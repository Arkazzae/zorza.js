// Named reconstruction tracks. Keep reference generation and readback out of the cost run.
import type { Options, Run } from './main.ts';
import { check, harness } from '../lifecycle/harness.ts';
import { ROW_MS, span, type Span } from '../lifecycle/row-window.ts';
import { boxDownsample, meanAbsError } from '../shared/temporal-measures.ts';
import { median, type Mode, order, pathFrames, recovery, recoveryFrames, Samples, summary } from './cost-measures.ts';
import { lamps, path, type Track } from './cost-tracks.ts';

type Start = (options: Options) => Promise<Run>;

function options(track: Track, mode: Mode, width: number, height: number): Options {
  const upscaler = mode === 'upscaled';
  return { width, height, scale: upscaler ? 2 / 3 : 1, upscaler, set: { taa: !upscaler, dynamicResolution: false },
    track, lights: mode === 'unlitControl' ? 0 : lamps };
}

function validate(r: Run, options: Options, age?: number): void {
  const s = r.engine.stats;
  if (r.engine.backend !== 'webgpu') throw new Error('cost tracks require WebGPU');
  if (s.gpuErrors || s.lateCompiles || r.reports.length) throw new Error(`GPU errors ${s.gpuErrors}, late compiles ${s.lateCompiles}: ${r.reports.join()}`);
  const w = options.width!, h = options.height!, scale = options.scale ?? 1;
  if (s.width !== w || s.height !== h || s.msaa !== (options.msaa ?? 1) || s.renderWidth !== Math.round(w * scale) || s.renderHeight !== Math.round(h * scale)) {
    throw new Error(`unexpected output ${s.width}×${s.height}, raster ${s.renderWidth}×${s.renderHeight}, MSAA ${s.msaa}`);
  }
  if (options.upscaler && !r.upscaler?.active) throw new Error(`upscaler inactive: ${r.upscaler?.reason}`);
  if (age !== undefined && s.taa.historyFrames !== age) throw new Error(`expected history age ${age}, got ${s.taa.historyFrames}`);
}

async function timed(start: Start, track: Track, pair: number, mode: Mode) {
  const o = options(track, mode, 1920, 1080), began = performance.now(), r = await start(o);
  try {
    const pose = path(track, r.camera, r.scene), samples = new Samples(), s = r.engine.stats;
    const windows: Span[] = [], count = span(windows), cpu: number[] = [], intervals: number[] = [];
    // The first submitted frame can be a spatial fallback while temporal targets are being made.
    pose(0);
    await r.step();
    const first = s.frame, firstFrameMs = performance.now() - began, firstCpuMs = s.cpuMs.total;
    samples.record(s);
    while (!s.taa.jitterX && !s.taa.jitterY && !s.taa.historyFrames) {
      if (s.frame >= first + 120) throw new Error('temporal resolve did not start');
      await r.step();
      samples.record(s);
    }
    const active = s.frame, firstTemporalMs = performance.now() - began;
    validate(r, o);
    for (let i = 0; i < 40; i++) { await r.step(); samples.record(s); }
    // Complete loops only. The sliding and orbiting cameras reach the same last pose before every cut.
    let firstMoving = 0, elapsed = 0, last = performance.now();
    do {
      for (let i = 0; i < pathFrames; i++) {
        pose(i);
        await r.step();
        const now = performance.now();
        elapsed = count();
        if (!firstMoving) firstMoving = s.frame;
        intervals.push(now - last); last = now;
        cpu.push(s.cpuMs.total);
        samples.record(s);
        validate(r, o);
        if (!s.taa.historyFrames) throw new Error('lost history on the moving camera');
      }
    } while (elapsed < ROW_MS);
    const end = s.frame;
    r.engine.cut();
    pose(-1);
    let cut = 0;
    for (let age = 0; age < recoveryFrames + 8; age++) {
      await r.step();
      if (!age) cut = s.frame;
      validate(r, o, age);
      samples.record(s);
    }
    return {
      name: `${track} ${pair + 1} ${mode}`, pair, mode, windows, frames: end - firstMoving + 1, first, active, firstMoving, end, cut,
      ...samples.report(first, active, firstMoving, end, cut), firstFrameMs, firstTemporalMs, firstCpuMs, timestampQuery: s.timestampQuery,
      cpuMs: median(cpu), intervalMs: median(intervals), targetBytes: s.targetBytes, msaa: s.msaa, renderWidth: s.renderWidth, renderHeight: s.renderHeight,
    };
  } finally { r.close(); }
}

async function measure(start: Start, track: Track): Promise<void> {
  const rows: Awaited<ReturnType<typeof timed>>[] = [];
  harness.stats.rows = rows;
  for (let pair = 0; pair < 5; pair++) for (const mode of order(pair)) rows.push(await timed(start, track, pair, mode));
  const cost = summary(rows);
  harness.stats.table = { cost };
  check('five paired runs with a repeat and a control', !rows.some(r => r.timestampQuery) || cost.verdict !== 'incomplete', { samples: cost.samples, verdict: cost.verdict });
}

/** Independent 2×2 supersampled reference in linear light with four samples per reference pixel. */
async function recover(start: Start, track: Track, width: number, height: number): Promise<void> {
  const ref: Options = { width: width * 2, height: height * 2, track, lights: lamps, msaa: 4, set: { taa: false, dynamicResolution: false } };
  const still = await start(ref);
  let reference: Uint8ClampedArray;
  try {
    path(track, still.camera, still.scene)(-1);
    await still.step(); await still.step();
    validate(still, ref);
    reference = boxDownsample(still.read(), width, height, 2);
  } finally { still.close(); }
  for (const mode of ['native', 'upscaled'] as const) {
    const o = options(track, mode, width, height), r = await start(o);
    try {
      const pose = path(track, r.camera, r.scene), errors: number[] = [];
      for (let f = 0; f < pathFrames; f++) { pose(f); await r.step(); }
      validate(r, o);
      const before = r.engine.stats.taa.historyFrames, distance = meanAbsError(r.read(), reference);
      if (before < 16 || !(distance > 1)) throw new Error('a cut needs a warm history and a different destination');
      r.engine.cut();
      pose(-1);
      for (let age = 0; age < recoveryFrames; age++) {
        await r.step();
        validate(r, o, age);
        errors.push(meanAbsError(r.read(), reference));
      }
      const result = recovery(errors);
      harness.stats[mode] = { preCutAge: before, preCutError: distance, ...result };
      check(`${mode} cut has a warm source and a distinct, converging destination`, result.settled < distance, { preCutAge: before, preCutError: distance, settled: result.settled });
    } finally { r.close(); }
  }
}

export async function runTrack(start: Start, backend: string, track: string, bench: string | null): Promise<void> {
  if (backend !== 'webgpu' || (track !== 'gallery' && track !== 'rotunda')) throw new Error('use WebGPU with track=gallery or track=rotunda');
  const [width, height] = bench === 'verify' ? [384, 216] : [1920, 1080];
  Object.assign(harness.stats, { backend, tier: 'medium', track, bench, width, height, msaa: 1, lamps, pathFrames, recoveryFrames });
  if (bench === 'cost') await measure(start, track);
  else if (bench === 'recovery' || bench === 'verify') await recover(start, track, width, height);
  else throw new Error('use bench=cost, bench=recovery or bench=verify with a named track');
}
