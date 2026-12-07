import { isLoadScene, type GateReport } from './gate.ts';
import { median, round } from './stats.ts';

export type Run = Record<string, any>;
export const isDirty = (r: Run): boolean => r.ok && Array.isArray(r.dirty) && r.dirty.length > 0;
const usedDirtyReasons = (runs: Run[]): string[] | null => {
  const reasons = [...new Set(runs.filter(isDirty).flatMap(r => r.dirty as string[]))];
  return reasons.length ? reasons.slice(0, 4) : null;
};

export function get(o: any, path: string): number {
  let v = o;
  for (const k of path.split('.')) v = v?.[k];
  return typeof v === 'number' ? v : NaN;
}

function agg(runs: Run[], path: string): { median: number; min: number; max: number; n: number } {
  const v = runs.map(r => get(r, path)).filter(Number.isFinite);
  return { median: round(median(v), 4), min: round(Math.min(...v), 4), max: round(Math.max(...v), 4), n: v.length };
}

export function aggregate(runs: Run[]): Record<string, any> {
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
export const bytesFmt = (v: number): string => !Number.isFinite(v) ? 'n/a' : Math.abs(v) >= 1 << 20 ? `${(v / (1 << 20)).toFixed(1)} MiB` : Math.abs(v) >= 1024 ? `${(v / 1024).toFixed(1)} KiB` : `${Math.round(v)} B`;

export function markdown(meta: Record<string, any>, agg: Record<string, any>, runs: Run[]): string {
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
      `${calibration} Tables use clean launches where possible and mark cells **DIRTY** when only dirty measurements are available. See [Clean and dirty launches](../../../render.md#clean-and-dirty-launches) for the thresholds.`, '',
    );
  }
  const bundles = runs.filter(r => r.scene === 'bundle');
  if (bundles.length) {
    L.push('## Bundle sizes', '',
      'Render adapter and its imports, bundled as minified ES2022 ESM. Sizes are in bytes.', '',
      '| Engine | Minified | gzip -9 | Brotli 11 |', '|---|---:|---:|---:|');
    for (const { engine, bundle } of bundles) L.push(`| ${engine} | ${bundle.minified} | ${bundle.gzip} | ${bundle.brotli} |`);
    L.push('');
    const split = bundles.filter(r => r.split);
    if (split.length) {
      // tools/bench/bundles.ts splitCensus: the table above is the no-splitting consumer case.
      const cell = (s: { minified: number; gzip: number; brotli: number } | null | undefined): string => s ? `${s.minified} / ${s.gzip} / ${s.brotli}` : '–';
      L.push('### Zorza.js with code splitting', '',
        'The table above bundles every dynamic import into one file, as a consumer who bundles without splitting gets it. Here esbuild splits the same build (ESM): the entry and its static imports load with the page, and a start fetches only its backend\'s chunk and that chunk\'s static imports, each file compressed on its own. A row with no backend chunk (an engine older than 0.6) starts on its entry alone. Bytes as minified / gzip -9 / Brotli 11.', '',
        '| Engine | Entry | WebGPU start | WebGL 2 start | Every chunk |', '|---|---:|---:|---:|---:|');
      for (const { engine, split: s } of split) L.push(`| ${engine} | ${cell(s.entry)} | ${cell(s.webgpu ?? s.entry)} | ${cell(s.webgl2)} | ${cell(s.all)} |`);
      L.push('');
    }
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
