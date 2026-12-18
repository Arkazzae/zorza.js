// One run: a Chrome launch of one engine, scene and resolution that must prove it rendered the scene (lit, the same
// picture as this engine's earlier launches, healthy after every window), the retries of a cell, the quiet
// calibration reference (--strict), the adapter check before the first cell, and the cold-load launches.
import { relative, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ADAPTER_PROBE } from '../chrome.ts';
import {
  closeChrome, gpuProcesses, heapUsage, killStrays, launchChrome, openPage, screenshot, traceGc, waitReady,
  type Browser, type Page,
} from './chrome.ts';
import { dirtyReasons, newBest, StopRun, updateBest, type Best } from './clean-runs.ts';
import { backendOf, glRendererProblem, type WebGlProfile } from '../bench/cross-engine.ts';
import { softwareGlRenderer, WEBGL_RENDERER_PROBE } from '../bench/engines.ts';
import type { LoadScene } from '../bench/gate.ts';
import { backgroundLoad } from './hash-and-load.ts';
import { trackMachine, workingSmClocks, type LaunchMachine, type SmClocks } from '../bench/machine.ts';
import { summarizeCpu, summarizeGpu, summarizeIntervals, type PhaseResult } from './phase-summary.ts';
import type { Run } from '../bench/report.ts';
import { compareThumbs, type ShotStats } from './shots.ts';
import { round } from '../bench/stats.ts';
import {
  benchPageUrl, BENCH, currentBuild, ENGINE_ROOT, isStreamScene, launchOptions, specQuery, treeOf, type Frames,
} from './suite-paths.ts';

export interface RunSpec {
  engine: string; scene: string; width: number; height: number; mode: 'capped' | 'uncapped'; rep: number; heap: boolean; shotFile: string | null;
  censusEnabled?: boolean;
  /** 0 for the first launch of this cell, then 1, 2, … for retries. */
  attempt?: number;
}

/** Same frame index, same engine: thumbnails must agree this closely (luma 0–255 on a 64×36 thumbnail). */
const AGREE = { corr: 0.98, mad: 3 };
/** Fewer lit pixels than this is a blank frame. */
const MIN_LIT = 0.02;

/** Frame at the shot index of this engine × scene × resolution from its first valid launch: later launches must match it. */
export const referenceThumbs = new Map<string, number[]>();

/** Fault injection for testing the harness itself (--inject-fault kill-browser@N,kill-gpu@M): N counts launches from 1. */
export const faults = new Map<number, string>();
let launchCount = 0;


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

export async function checkHealth(p: Page, where: string): Promise<Record<string, unknown>> {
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
    }, spec.engine);
    record.chrome = { version: b.version, flags: b.flags, cpuList: b.cpuList };
    const url = benchPageUrl(port, spec.engine, spec.scene, spec.width, spec.height);
    const p = await openPage(b, url, spec.width, spec.height);
    await waitReady(p, 300000);
    const state = await p.evaluate('({ setup: __bench.setup, info: __bench.info, canvas: __bench.canvas, coi: __bench.crossOriginIsolated, gpuTimer: __bench.gpuTimer })');
    record.setup = state.setup; record.infoAtStart = state.info; record.canvas = state.canvas;
    const softwareGl = softwareGlRenderer(state.info);
    if (softwareGl) throw new InvalidRun('software', `WebGL draws on a software renderer (${softwareGl}): its timings say nothing about this machine`);
    if (launchOptions.webglProfile && backendOf(spec.engine) === 'webgl2') {
      await verifyRenderer(p, record, launchOptions.webglProfile);
    }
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
export async function runCell(spec: RunSpec, port: number, frames: Frames, retries: number, log: (m: string) => void, referenceSmMHz?: SmClocks): Promise<Record<string, unknown>> {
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
type QuietReference = { best: Best; smMHz?: SmClocks;
  chrome?: { version: string; flags: string[]; cpuList?: string }; machine?: LaunchMachine };
export async function referenceCalibration(port: number): Promise<QuietReference | { reason: string }> {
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
  const dirty = dirtyReasons({ machine: probe.data }, best, true);
  if (dirty.length) return { reason: `--strict: quiet reference was dirty: ${dirty.join('; ')}` };
  const smMHz = probe.data.linux ? workingSmClocks(probe.data.linux.gpu.samples) : undefined;
  return { best, smMHz, chrome: b && { version: b.version, flags: b.flags, cpuList: b.cpuList }, machine: probe.data };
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
export let runGpu: GpuAdapter | null = null;
export function setRunGpu(gpu: GpuAdapter | null): GpuAdapter | null { runGpu = gpu; return gpu; }

/**
 * The adapter the empty page gets, checked once before any cell runs. A software adapter
 * (SwiftShader, what headless Chrome offers on Linux; tools/chrome.ts) renders every scene on the
 * CPU, so none of its timings is a result: the run stops here.
 */
export async function gpuAdapter(port: number, beforeSpawn?: () => Promise<void>): Promise<GpuAdapter | null> {
  const b = await launchChrome(800, 600, false, beforeSpawn);
  try {
    const p = await openPage(b, `http://127.0.0.1:${port}/bench/pages/index.html?${specQuery('null', 'static10k')}&w=800&h=600`, 800, 600);
    await waitReady(p, 120000);
    return await p.evaluate<GpuAdapter | null>(ADAPTER_PROBE, 30000);
  } finally { await closeChrome(b); }
}

export interface LoadSpec {
  engine: string;
  scene: LoadScene;
  rep: number;
  width: number;
  height: number;
  shotFile: string;
  file: string;
  assets: Record<string, number>;
}

/** Use the active canvas, even when the adapter has already supplied a renderer label. */
async function verifyRenderer(p: Pick<Page, 'evaluate'>, record: Run, profile: WebGlProfile): Promise<void> {
  record.webglProfile = profile;
  const glRenderer = await p.evaluate(WEBGL_RENDERER_PROBE);
  record.infoAtStart = { ...record.infoAtStart, glRenderer };
  const problem = glRendererProblem(glRenderer, profile);
  if (problem) throw new InvalidRun('webgl-renderer', problem);
}

/** The page has flushed its first frame. Read both cold measurements before probing the renderer. */
export async function readColdMetrics(p: Pick<Page, 'evaluate' | 'send'>, record: Run, profile?: WebGlProfile): Promise<void> {
  const load = await p.evaluate('__bench.load');
  record.heapAfterLoad = await heapUsage(p, true);
  record.load = load;
  record.firstFrameMs = round(load.firstFrame, 1);
  record.setup = await p.evaluate('__bench.setup');
  record.info = await p.evaluate('__bench.info');
  if (profile && backendOf(record.engine) === 'webgl2') {
    record.infoAtStart = record.info;
    await verifyRenderer(p, record, profile);
    record.info = record.infoAtStart;
  }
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
    }, engine);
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
    record.peakHeapBytes = peak; record.heapSamples = samples;
    await readColdMetrics(p, record, launchOptions.webglProfile);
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
export async function runLoadCell(spec: LoadSpec, port: number, retries: number, referenceSmMHz?: SmClocks): Promise<Run> {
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
