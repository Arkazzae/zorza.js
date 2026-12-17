// Chrome over the DevTools protocol (the approach of tools/shot.ts): launching and closing a browser with the
// benchmark's flags, opening a page and waiting until it is ready, heap usage, screenshots and traced GCs.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectToChrome, type Cdp } from '../cdp.ts';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from '../chrome.ts';
import { backendOf } from '../bench/cross-engine.ts';
import { chromeFlagsFor } from '../bench/engines.ts';
import { round } from '../bench/stats.ts';
import { resolveWebGlFlags, settledWebGlFlags } from '../bench/webgl-angle.ts';
import { shotStats, type ShotStats } from './shots.ts';
import { launchOptions, treeOf } from './suite-paths.ts';

export interface Browser { proc: ChildProcess; cdp: Cdp; profile: string; version: string; flags: string[]; cpuList?: string }

/** Profiles of the Chrome instances this process started (a crashed instance can leave helpers behind). */
const ourProfiles = new Set<string>();

/**
 * Kills every process whose command line names one of our Chrome profiles (or only `profile`):
 * a browser that crashed or was killed can leave its GPU or renderer process running, still
 * holding the GPU while the next launch is measured. Returns how many it killed.
 */
export function killStrays(profile?: string): number {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' });
  const targets = profile ? [profile] : [...ourProfiles];
  if (!targets.length) return 0;
  let n = 0;
  for (const line of (ps.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) === process.pid || !targets.some(t => m[2].includes(t))) continue;
    try { process.kill(Number(m[1]), 'SIGKILL'); n++; } catch { /* already gone */ }
  }
  return n;
}

/** Pids of the GPU processes of one Chrome instance (fault injection). */
export function gpuProcesses(profile: string): number[] {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' });
  return (ps.stdout ?? '').split('\n').map(l => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m && m[2].includes(profile) && m[2].includes('--type=gpu-process')).map(m => Number(m[1]));
}

async function waitForLaunch(command: string | undefined): Promise<void> {
  if (command === undefined) return;
  for (let attempt = 0; ; attempt++) {
    const ready = await new Promise<boolean>((resolve, reject) => {
      const gate = spawn('sh', ['-c', command], { stdio: 'ignore' });
      gate.once('error', reject);
      gate.once('exit', code => resolve(code === 0));
    });
    if (ready) return;
    if (attempt % 12 === 0) console.log(`bench: waiting to launch (${command})`);
    await sleep(5000);
  }
}

export function browserFlags(width: number, height: number, uncapped: boolean, engine?: string): string[] {
  // Named trees use the same ANGLE path as the current checkout for their forced WebGL backend.
  const flagRow = engine && treeOf(engine) && new URLSearchParams(engine.split(':')[1]).get('backend') === 'webgl2'
    ? 'zorza-webgl2' : engine;
  return [
    ...(CHROME_HEADLESS ? ['--headless=new'] : []), `--window-size=${width},${height}`, '--force-device-scale-factor=1', '--hide-scrollbars', '--mute-audio',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    // Unquantised WebGPU timestamps (otherwise rounded to 100 µs); no other effect on rendering.
    '--enable-webgpu-developer-features',
    ...(uncapped ? ['--disable-gpu-vsync', '--disable-frame-rate-limit'] : []),
    ...chromeFlagsFor(flagRow, CHROME_FLAGS, settledWebGlFlags(CHROME_FLAGS, launchOptions.webglProfile !== 'h3')),
  ];
}

/** `engine`: the row this browser runs, whose Chrome flags may differ (bench/engines.ts chromeFlagsFor). */
export async function launchChrome(width: number, height: number, uncapped: boolean, beforeSpawn?: () => Promise<void>, engine?: string): Promise<Browser> {
  await waitForLaunch(launchOptions.when);
  // Before beforeSpawn: the one probe launch of a run must not fall inside a measured start.
  if (engine !== undefined && backendOf(engine) === 'webgl2') await resolveWebGlFlags(CHROME_FLAGS, launchOptions.webglProfile !== 'h3');
  await beforeSpawn?.();
  const profile = await mkdtemp(join(tmpdir(), 'zorza-bench-'));
  ourProfiles.add(profile);
  const flags = browserFlags(width, height, uncapped, engine);
  const args = [
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--disable-component-update', '--metrics-recording-only', '--password-store=basic',
    '--use-mock-keychain', ...flags, 'about:blank',
  ];
  const cpuList = launchOptions.cpuList;
  const proc = cpuList === undefined
    ? spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    : spawn('taskset', ['--cpu-list', cpuList, CHROME, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    // Bounded, not retried: a benchmark launch that did not start fails the run (tools/cdp.ts closes stderr then).
    const { cdp } = await connectToChrome(proc, profile);
    // Chrome's crashpad handler outlives the browser and keeps its stderr open (on macOS it is the user's shared
    // handler, not ours to kill): once the browser exits, close our end, or the pipe keeps this process from exiting.
    proc.once('exit', () => proc.stderr?.destroy());
    if (proc.exitCode !== null || proc.signalCode !== null) proc.stderr?.destroy();
    const version = (await cdp.send('Browser.getVersion')).product as string;
    const status = cpuList === undefined ? '' : await readFile(`/proc/${proc.pid}/status`, 'utf8').catch(() => '');
    const effectiveCpuList = /^Cpus_allowed_list:[ \t]*(.+)$/m.exec(status)?.[1];
    return { proc, cdp, profile, version, flags, cpuList: effectiveCpuList ?? cpuList };
  } catch (error) {
    proc.kill('SIGKILL');
    await cleanChromeProfile(profile);
    throw error;
  }
}

export async function closeChrome(b: Browser): Promise<void> {
  b.cdp.send('Browser.close').catch(() => {});
  if (b.proc.exitCode === null && b.proc.signalCode === null) await Promise.race([new Promise(ok => b.proc.once('exit', ok)), sleep(4000, undefined, { ref: false })]);
  if (b.proc.exitCode === null && b.proc.signalCode === null) b.proc.kill('SIGKILL');
  await cleanChromeProfile(b.profile);
}

async function cleanChromeProfile(profile: string): Promise<void> {
  // Helpers of a crashed or killed browser can outlive it.
  killStrays(profile);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
  ourProfiles.delete(profile);
}

export interface Page {
  session: string;
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  evaluate<T = any>(expr: string, timeoutMs?: number): Promise<T>;
  errors: string[];
  close(): Promise<void>;
}

export async function openPage(b: Browser, url: string, width: number, height: number): Promise<Page> {
  const { targetId } = await b.cdp.send('Target.createTarget', { url: 'about:blank' });
  const session = (await b.cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId as string;
  const errors: string[] = [];
  b.cdp.on(m => {
    if (m.sessionId !== session) return;
    if (m.method === 'Runtime.exceptionThrown') errors.push(String(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 1500));
    else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'assert')) errors.push(m.params.args.map((a: any) => a.value ?? a.description ?? '').join(' ').slice(0, 1500));
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`${m.params.entry.source}: ${m.params.entry.text}`.slice(0, 1500));
  });
  const send = (method: string, params: Record<string, unknown> = {}): Promise<any> => b.cdp.send(method, params, session);
  await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression: string, timeoutMs = 600000): Promise<any> => {
    const r = await Promise.race([
      send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }),
      // Unreferenced, so a pending timeout never keeps the process alive after the run.
      sleep(timeoutMs, undefined, { ref: false }).then(() => { throw new Error(`evaluate timed out after ${timeoutMs} ms: ${expression.slice(0, 80)}`); }),
    ]);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Page.navigate', { url });
  const close = async (): Promise<void> => { await b.cdp.send('Target.closeTarget', { targetId }); };
  return { session, send, evaluate, errors, close };
}

export async function waitReady(p: Page, timeoutMs: number, onPoll?: () => Promise<void>): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const s = await p.evaluate<{ ready: boolean; error: string | null } | null>('globalThis.__bench ? { ready: __bench.ready, error: __bench.error } : null', 10000).catch(() => null);
    if (s?.error) throw new Error(`page error: ${s.error}`);
    if (s?.ready) return;
    if (p.errors.length && Date.now() - t0 > 2000 && !s) throw new Error(`page errors before ready: ${p.errors.join(' | ')}`);
    if (Date.now() - t0 > timeoutMs) throw new Error(`not ready after ${timeoutMs / 1000} s`);
    if (onPoll) await onPoll(); else await sleep(100);
  }
}

export async function heapUsage(p: Pick<Page, 'send'>, gc: boolean): Promise<{ used: number; backing: number }> {
  if (gc) await p.send('HeapProfiler.collectGarbage');
  const h = await p.send('Runtime.getHeapUsage');
  return { used: h.usedSize, backing: h.backingStorageSize ?? 0 };
}

/** Captures the page; writes the PNG only when `file` is given (the statistics are always computed). */
export async function screenshot(p: Page, width: number, height: number, file: string | null): Promise<ShotStats> {
  const shot = await p.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 }, captureBeyondViewport: false });
  const png = Buffer.from(shot.data, 'base64');
  if (file) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, png);
  }
  return shotStats(png);
}

/** Traces the renderer's GC events (devtools.timeline MinorGC / MajorGC) around `body`. */
export async function traceGc(b: Browser, body: () => Promise<void>): Promise<{ minor: number; major: number; gcMs: number; reclaimed: number; events: number; types: Record<string, number> }> {
  await b.cdp.send('Tracing.start', {
    traceConfig: { includedCategories: ['devtools.timeline', 'v8', 'disabled-by-default-devtools.timeline'], recordMode: 'recordAsMuchAsPossible' },
    transferMode: 'ReturnAsStream',
  });
  await body();
  const done = new Promise<string>(ok => { const off = b.cdp.on(m => { if (m.method === 'Tracing.tracingComplete') { off(); ok(m.params.stream); } }); });
  await b.cdp.send('Tracing.end');
  const handle = await done;
  // Decoded once, whole: a base64 chunk can end inside a multi-byte character.
  const parts: Buffer[] = [];
  for (;;) {
    const r = await b.cdp.send('IO.read', { handle, size: 1 << 22 });
    parts.push(Buffer.from(r.data, r.base64Encoded ? 'base64' : 'utf8'));
    if (r.eof) break;
  }
  await b.cdp.send('IO.close', { handle });
  const trace = JSON.parse(Buffer.concat(parts).toString('utf8'));
  const events: any[] = Array.isArray(trace) ? trace : trace.traceEvents ?? [];
  const renderers = new Set<number>();
  for (const e of events) if (e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain') renderers.add(e.pid);
  let minor = 0, major = 0, gcMs = 0, reclaimed = 0, n = 0;
  const types: Record<string, number> = {};
  for (const e of events) {
    if (!renderers.has(e.pid) || (e.name !== 'MinorGC' && e.name !== 'MajorGC')) continue;
    if (e.ph !== 'X' && e.ph !== 'B') continue;
    const t = `${e.name}:${e.args?.type ?? e.args?.data?.type ?? '?'}`;
    types[t] = (types[t] ?? 0) + 1;
    n++;
    if (e.name === 'MinorGC') minor++; else major++;
    gcMs += (e.dur ?? 0) / 1000;
    const before = e.args?.usedHeapSizeBefore, after = e.args?.usedHeapSizeAfter ?? e.args?.data?.usedHeapSizeAfter;
    if (typeof before === 'number' && typeof after === 'number') reclaimed += before - after;
  }
  return { minor, major, gcMs: round(gcMs, 2), reclaimed, events: n, types };
}
