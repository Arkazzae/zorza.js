// The track page (bench/tracks/index.html), driven by run.ts:
//   ?mode=check    two capture runs that must be identical (default)
//   ?mode=capture  one capture run, the arrays held for run.ts to fetch
//   ?mode=timed    frame cost, with no capture code loaded
//   ?mode=occlusion  every frame without and with occlusion, compared (compare-occlusion.ts); fault=stale|limit
// Parameters: track, backend (webgpu | webgl2), size (0, 1], width, height, loops (timed), occlusion (timed: 1 or
// counters), msaa, scale, upscaler (timed: settings.ts).

import { timer } from '../../examples/lifecycle/gpu-timer.ts';
import { parseManifest, type TrackManifest } from './manifest.ts';
import { openPlayer, settle, type PlayOptions } from './player.ts';
import { timedSettings } from './settings.ts';
import { VARIANTS } from './variants.ts';
import { TRACKS, type TrackName } from './scenes.ts';
import type { Capture } from './capture.ts';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') ?? 'check';
const name = (params.get('track') ?? 'interior') as TrackName;
const state = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown> };
const checks: { name: string; pass: boolean; detail: unknown }[] = [];
const check = (name: string, pass: boolean, detail: unknown): void => { checks.push({ name, pass, detail }); };
const kept: Capture[] = [];
Object.assign(globalThis, { __zorza: state, __captures: kept });

/** FNV-1a over the bytes. */
function hash(data: ArrayBufferView | null): string {
  if (data === null) return '-';
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}
const CHANNELS = ['final', 'preResolve', 'engineDepth', 'depth', 'id'] as const;

/** Pixels where the engine drew nothing, or something farther than the reference, by more than 2 % of the distance. */
function holes(c: Capture): number | null {
  if (c.engineDepth === null) return null;
  let n = 0;
  for (let i = 0; i < c.depth.length; i++) {
    const want = c.depth[i], got = c.engineDepth[i];
    if (want > 0 && (got === 0 || got > want * 1.02 + 0.02)) n++;
  }
  return n / c.depth.length;
}

async function captureRun(manifest: TrackManifest, options: PlayOptions, keep: boolean) {
  const { installTap } = await import('./capture.ts');
  const tap = installTap(options.backend);
  const frames: Record<string, unknown>[] = [];
  try {
    const player = await openPlayer(manifest, options);
    try {
      await settle(player);
      for (let f = 0; f < manifest.frames.length; f++) {
        await new Promise(requestAnimationFrame);
        state.frame = f;
        const wanted = manifest.capture.includes(f);
        let c: Capture | null = null;
        if (wanted) c = await tap.capture(player, f);
        else player.draw(f);
        const t = player.engine.stats.taa, want = manifest.frames[f].jitter;
        if (Math.abs(t.jitterX - want[0]) > 1e-4 || Math.abs(t.jitterY - want[1]) > 1e-4) {
          throw new Error(`frame ${f}: the engine's jitter ${t.jitterX}, ${t.jitterY} is not the manifest's ${want}`);
        }
        if (manifest.frames[f].cut && t.historyFrames !== 0) throw new Error(`frame ${f}: the cut kept ${t.historyFrames} frames of history`);
        if (!c) continue;
        const covered = c.id.reduce((n, v) => n + (v > 0 ? 1 : 0), 0) / c.id.length;
        frames.push({
          frame: f, ...Object.fromEntries(CHANNELS.map(k => [k, hash(c![k])])),
          covered, visibleIds: new Set(c.id).size, holes: holes(c),
        });
        if (keep) kept.push(c);
      }
      const s = player.engine.stats;
      check('no late compiles or GPU errors', s.lateCompiles === 0 && s.gpuErrors === 0, { late: s.lateCompiles, errors: s.gpuErrors });
      return { frames, triangles: player.track.triangles, statics: player.track.statics.count, sceneBuildMs: s.sceneBuildMs };
    } finally { player.close(); }
  } finally { tap.close(); }
}

const percentile = (values: number[], p: number): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] * 1000) / 1000;
};
/** How many card timings a timed run collects, and how long it repeats the path for them at most. */
const SAMPLES = 240, RECORD_MIN_MS = 3_000, RECORD_MS = 20_000;
const spread = (values: number[]) => ({ median: percentile(values, 0.5), p95: percentile(values, 0.95), samples: values.length });

async function timedRun(manifest: TrackManifest, options: PlayOptions, msaa: 1 | 4 | undefined) {
  const player = await openPlayer(manifest, { ...options, timestamps: true });
  try {
    await settle(player);
    const gpu = timer(player.canvas, player.engine);
    const loops = Number(params.get('loops') ?? 3), length = manifest.frames.length;
    const cpu: number[] = [], interval: number[] = [];
    // The frames that follow a cut, under the numbers the samples carry.
    const cuts = new Set<number>();
    let last = 0, serial = 0, first = Infinity;
    // WebGL 2 samples carry this loop's serial, WebGPU samples the engine's frame number.
    const from = (): number => (player.engine.backend === 'webgl2' ? length : first);
    const timed = () => gpu.result.samples.filter(x => x.frame >= from());
    let began = 0, until = 0;
    // Pass 0 warms up and is not recorded. Without a frame limit a frame is shorter than the readback of its timing, so
    // most frames go untimed: the path repeats until there are SAMPLES timings and the
    // card's clock has been sampled for a few seconds.
    for (let loop = 0; loop <= loops || Date.now() - began < (timed().length < SAMPLES ? RECORD_MS : RECORD_MIN_MS); loop++) {
      for (let f = 0; f < length; f++, serial++) {
        const now = await new Promise<number>(requestAnimationFrame);
        state.frame = serial;
        if (f === 0) player.engine.cut();
        if (loop === 1 && f === 0) { first = player.engine.stats.frame; began = Date.now(); }
        gpu.begin(serial);
        const start = performance.now();
        player.draw(f);
        const ms = performance.now() - start;
        gpu.end();
        if (f === 0 || manifest.frames[f].cut) cuts.add(player.engine.backend === 'webgl2' ? serial : player.engine.stats.frame);
        if (loop > 0) { cpu.push(ms); if (last) interval.push(now - last); }
        last = now;
      }
    }
    until = Date.now();
    for (let i = 0; i < 8; i++) { await new Promise(requestAnimationFrame); gpu.begin(serial++); player.draw(length - 1); gpu.end(); }
    gpu.close();
    const s = player.engine.stats;
    const loaded = performance.getEntriesByType('resource').map(e => e.name);
    check('no capture code in a timed run', !loaded.some(u => /\/(capture|truth|truth-webgpu)\.js/.test(u)), { modules: loaded.length });
    check('no late compiles or GPU errors', s.lateCompiles === 0 && s.gpuErrors === 0, { late: s.lateCompiles, errors: s.gpuErrors });
    const scale = options.scale ?? 1, width = player.width * scale;
    check('the sample count and render size asked for', (msaa === undefined || s.msaa === msaa) && Math.abs(s.renderWidth - width) <= 2,
      { msaa: s.msaa, renderWidth: s.renderWidth, asked: width });
    if (player.upscaler !== null) check('the upscaler drew', player.upscaler.active, player.upscaler.reason);
    return {
      // The wall clock of the recorded passes, to find the card's clock over them.
      preliminary: true, window: [began, until], gpuMs: spread(timed().map(x => x.ms)),
      // Of the frames after a cut alone; few of them have a timing unless the frames are paced (run.ts --paced 1).
      afterCutMs: spread(timed().filter(x => cuts.has(x.frame)).map(x => x.ms)),
      scale, upscaler: player.upscaler !== null,
      cpuMs: spread(cpu), intervalMs: spread(interval), drawCalls: s.drawCalls, triangles: s.triangles,
      occlusion: player.culling === null ? null : { ...player.culling.stats }, sceneBuildMs: s.sceneBuildMs, msaa: s.msaa, renderWidth: s.renderWidth, renderHeight: s.renderHeight,
      targetBytes: s.targetBytes, bufferBytes: s.bufferBytes,
    };
  } finally { player.close(); }
}

async function main(): Promise<void> {
  if (!TRACKS.includes(name)) throw new Error(`track must be one of ${TRACKS.join(', ')}`);
  const manifest = parseManifest(await (await fetch(`./manifests/${name}.json`)).text());
  const number = (key: string): number | undefined => (params.has(key) ? Number(params.get(key)) : undefined);
  const options: PlayOptions = {
    backend: params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu', size: number('size') ?? 1,
    width: number('width'), height: number('height'),
    occlusion: params.get('occlusion') === 'counters' ? { counters: true } : params.get('occlusion') === '1',
    variant: VARIANTS.find(v => v === params.get('variant')),
  };
  const asked = timedSettings({ msaa: params.get('msaa'), scale: params.get('scale'), upscaler: params.get('upscaler') }, mode, options.backend);
  // 4 is the tier's own sample count: only 1 is an engine option, and the run checks what was drawn.
  const report: Record<string, unknown> = { track: name, mode, backend: options.backend, size: options.size };
  const cuts = manifest.events.filter(e => e.name.startsWith('cut:')), turns = manifest.events.filter(e => e.name.startsWith('turn:'));
  check('the manifest names a cut and a turn', cuts.length > 0 && turns.length > 0, manifest.events.map(e => e.name));
  if (mode === 'occlusion') {
    const { compareOcclusion } = await import('./compare-occlusion.ts');
    const fault = params.get('fault');
    const result = await compareOcclusion(manifest, { ...options, occlusion: false, shadows: params.get('shadows') === '1' }, fault, f => { state.frame = f; }, params.get('control') === '1', Number(params.get('burst') ?? 1));
    report.compare = result;
    if (fault) check('the fault is caught', result.samplesFarther > 0, result.samplesFarther);
    if (result.shadows) check('no texel of the shadow maps differs', result.shadows.differing === 0 && result.shadows.covered > 0, result.shadows);
    if (!fault) check('no depth sample differs', result.samplesFarther + result.samplesNearer + result.farther + result.nearer + result.missing === 0, result.frameHoles);
  } else if (mode === 'timed') {
    report.timed = await timedRun(manifest, { ...options, scale: asked.scale, upscaler: asked.upscaler, msaa: asked.msaa === 1 ? 1 : undefined }, asked.msaa);
  } else if (mode === 'capture') report.capture = await captureRun(manifest, options, true);
  else {
    const one = await captureRun(manifest, options, false), two = await captureRun(manifest, options, false);
    const differ = one.frames.flatMap((a, i) => CHANNELS.filter(k => a[k] !== two.frames[i][k]).map(k => `${String(a.frame)}.${k}`));
    check('two runs give identical captures', differ.length === 0 && one.frames.length === manifest.capture.length, { differ });
    report.capture = one;
  }
  state.stats = { ...report, checks, passed: checks.every(c => c.pass) };
  if (!checks.every(c => c.pass)) throw new Error(`failed: ${checks.filter(c => !c.pass).map(c => c.name).join(', ')}`);
}

main().catch((error: unknown) => {
  state.error = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  console.error(state.error);
}).finally(() => {
  state.ready = true;
  document.getElementById('status')!.textContent = state.error ?? JSON.stringify(state.stats, null, 1);
});
