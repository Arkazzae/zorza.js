// Runs a page in headless Chrome on the real GPU, inside the strict sandbox
// of tools/serve.ts, and prints one JSON object with frame timings, the page's stats,
// heap growth and every console error. Exits 1 on any page error, and 75 when the local Chrome did not start
// (tools/cdp.ts: one retry of the start alone, then `chromeStart` in the report); `chrome.start` holds the start time.
//
//   node tools/shot.ts --page examples/viewer/index.html [--out .shots/viewer.png]
//     [--frames 300] [--mode opaque|origin|plain] [--size 1920x1080] [--dpr 1]
//     [--url-params "scene=materials&tier=high&shot=1"] [--timeout 60] [--limit <s>] [--root dist]
//     [--ranges media|all] [--headful] [--timed] [--device android[:<serial>] | --cdp <endpoint>] [--device-profile <name>]
//
// --timed is for a page whose card time is measured: Chrome without a frame limit (tools/chrome.ts), the frames paced
// so that the engine reads back a timing for each (tools/bench/pace.ts), in --mode plain. The report says
// `uncapped: true` and gives in `window` the wall clock of the frames, to read the card's clock against.
//
// Every run ends. --timeout bounds the wait for __zorza.ready. After it, each DevTools command has that long too, at
// least 5 s and at most 60 s, so a page or a browser that stops answering fails the run. --limit bounds the whole run,
// clean-up included: at it the browser is killed, the report is printed and the process exits 1. Its default is the sum
// of what the steps may take, plus two minutes. A run that ends on a deadline says in which step it was.
//
// --cdp runs the page in a Chrome that already listens for remote debugging (127.0.0.1:9222, or its
// ws://…/devtools/browser/… address); --device android runs it in the Chrome of a phone attached over adb
// (tools/device/adb.ts), which loads the page from this machine through adb reverse. Either way the tool opens and
// closes its own tabs only, never the browser, and the result gains `target` and `device` (tools/device/remote.ts):
// what the device is, what each backend offers there, and for a phone its battery and thermal state before and after.
// A remote page keeps the browser's own viewport unless --size or --dpr is given.
//
// --device-profile narrows the page to the limits and features of a weak device (tools/device-profiles.ts). The report
// gains `profile`; a call such a device would refuse, or any WebGL error, fails the run.
//
// Allocation diagnostics use --mode plain --heap-sampling 512 [--allocation-warmup 120].
// The report attributes sampled bytes to engine source stacks and checks a positive control.
//
// The page must expose (ARCHITECTURE §7):
//   globalThis.__zorza = { ready, error, frame, stats }
// and may add `gpuErrors: string[]` or `stats.gpuErrors: number | string[]`, and `backend` (copied to the report).
//
// Chrome flags: on macOS no GPU flag is needed. Plain --headless=new on Chrome 158 uses
// the Metal adapter (measured: same adapter with and without --enable-gpu,
// --use-angle=metal, --ignore-gpu-blocklist). Linux needs CHROME, CHROME_FLAGS and
// CHROME_HEADLESS=0 (tools/chrome.ts says why); the result's `adapter` names the
// adapter the page got, and `adapter.fallback` marks a software one. The device pixel ratio is set twice:
// --force-device-scale-factor (alone it gave the right ratio in a top-level page)
// and the Emulation metrics override (needed for an exact viewport); cross-origin
// frames were only measured with both. No vsync or frame-rate flags: frame
// intervals stay at the display's 60 Hz.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  BROWSER_DID_NOT_START, BrowserStartError, CHROME_START_LIMIT_MS, profileProcesses, removeProfile, startChrome, stopChrome, type Cdp, type ChromeStart,
} from './cdp.ts';
import { deviceProfile, deviceProfileScript, type ProfileRecord } from './device-profiles.ts';
import { trackMachine } from './bench/machine.ts';
import { summarizeHeapSamples } from './bench/heap-sampling.ts';
import { ADAPTER_PROBE, CHROME, CHROME_FLAGS, CHROME_HEADLESS, UNCAPPED_FLAGS } from './chrome.ts';
import { PACE_SCRIPT } from './bench/pace.ts';
import { SERVE_MODES, startServer, type ServeHandle, type ServeMode } from './serve.ts';
import { gpuErrorReport } from './shot-errors.ts';
import type { AndroidDevice } from './device/adb.ts';
import { browserFacts, connectEndpoint, deviceReport, openTarget, parseTarget, type DeviceReport, type OpenTarget } from './device/remote.ts';

const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function launchChrome(flags: string[], profile: string, headful: boolean): Promise<ChromeStart> {
  const args = [
    ...(headful ? [] : ['--headless=new']),
    '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--disable-sync', '--disable-component-update', '--metrics-recording-only', '--password-store=basic', '--use-mock-keychain',
    ...flags, 'about:blank',
  ];
  // stdout carries the JSON report only, so the retry notice goes to stderr and into the report's chrome.start.
  return startChrome(() => spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] }), profile, { log: line => process.stderr.write(`shot: ${line}\n`) });
}

// ---- measurement helpers ----

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank];
}
const round3 = (v: number): number => Math.round(v * 1000) / 1000;

function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

interface ConsoleEntry { target: string; level: string; source: string; text: string; url?: string }

// Chrome logs uncaptured WebGPU errors as "rendering" warnings such as
// "Buffer usages (…) is invalid. … - While calling [Device].CreateBuffer([BufferDescriptor])."
const GPU_ERROR = / - While [a-z]+ \[|\[Invalid [A-Za-z]+|is invalid due to a previous error|GPUValidationError|GPUOutOfMemoryError|GPUInternalError/;

// Chrome's own WebGL errors reach the log as warnings, and the draw or call they name did nothing: a run fails on them.
const GL_ERROR = /WebGL: (INVALID|OUT_OF_MEMORY)|GL_INVALID|GL_OUT_OF_MEMORY/;

function sanitize(page: string): string {
  return page.replace(/\/index\.html$/, '').replace(/\.html$/, '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'page';
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      page: { type: 'string' },
      out: { type: 'string' },
      frames: { type: 'string', default: '300' },
      mode: { type: 'string', default: 'opaque' },
      // 1920x1080 at 1 unless the target is remote (which keeps its own viewport unless either is given).
      size: { type: 'string' },
      dpr: { type: 'string' },
      device: { type: 'string' },
      cdp: { type: 'string' },
      'device-profile': { type: 'string' },
      'url-params': { type: 'string', default: '' },
      timeout: { type: 'string', default: '60' },
      limit: { type: 'string' },
      root: { type: 'string', default: join(ENGINE_ROOT, 'dist') },
      ranges: { type: 'string', default: 'media' },
      headful: { type: 'boolean', default: false },
      timed: { type: 'boolean', default: false },
      'isolated-clock': { type: 'boolean' },
      'opaque-fallback': { type: 'boolean' },
      'timing-health': { type: 'boolean', default: false },
      'heap-sampling': { type: 'string' },
      'allocation-warmup': { type: 'string', default: '120' },
    },
  });

  const timed = values.timed === true;
  const mode = (timed ? 'plain' : values.mode) as ServeMode;
  const allocationInterval = values['heap-sampling'] === undefined ? null : Number(values['heap-sampling']);
  const allocationWarmup = Number(values['allocation-warmup']);
  const frames = Number(values.frames);
  const remote = values.device !== undefined || values.cdp !== undefined;
  // A remote browser keeps its own viewport (a phone's screen and pixel ratio) unless the caller sets one.
  const overrideViewport = !remote || values.size !== undefined || values.dpr !== undefined;
  const dpr = Number(values.dpr ?? '1');
  const timeoutMs = Number(values.timeout) * 1000;
  const commandMs = Math.min(60_000, Math.max(5000, timeoutMs));
  const runBudgetMs = Math.max(15_000, (frames / 60) * 4000);
  // Two Chrome starts, readiness (twice with allocation sampling, which waits for its warm-up), the frames, the rest.
  const limitMs = values.limit !== undefined ? Number(values.limit) * 1000
    : 2 * CHROME_START_LIMIT_MS + timeoutMs * (allocationInterval === null ? 1 : 2) + runBudgetMs + 120_000;
  const size = /^(\d+)x(\d+)$/.exec(values.size ?? '1920x1080');
  const root = resolve(values.root);
  const page = (values.page ?? '').replace(/^\/+/, '');
  const out = resolve(values.out ?? join(ENGINE_ROOT, '.shots', `${sanitize(page)}-${mode}.png`));

  const result: Record<string, any> = {
    ok: false, error: null as string | null, page, mode, url: null as string | null,
    size: size ? { width: Number(size[1]), height: Number(size[2]) } : null, dpr, frames,
  };
  const consoleEntries: ConsoleEntry[] = [];
  const exceptions: ConsoleEntry[] = [];
  const pageGpuErrors: unknown[] = [];
  let checkPageErrors: (() => Promise<void>) | undefined;
  let profileRecord = null as ProfileRecord | null;
  let profileName: string | null = null;
  let server: ServeHandle | null = null;
  let chrome: { cdp: Cdp; stderr: () => string; close(): Promise<void> } | null = null;
  let profile = '';
  let device: AndroidDevice | null = null;
  const machine = values['timing-health'] ? trackMachine() : null;

  const release = async (): Promise<void> => {
    if (chrome) {
      const browser = chrome;
      chrome = null;
      await browser.close();
    }
    if (profile) { await removeProfile(profile); profile = ''; }
    if (device) {
      const phone = device;
      device = null;
      if (result.device) result.device.thermal.after = await phone.snapshot().catch(() => null);
      // Forwards, reverses and the screen setting go before the server, newest first.
      const failed = await phone.close();
      if (failed.length) {
        result.cleanupFailed = failed;
        process.stderr.write(`shot: could not undo on Android device ${phone.serial}: ${failed.join('; ')}\n`);
      }
    }
    if (server) { await server.close().catch(() => {}); server = null; }
  };
  // A second caller (a signal, the run's limit) also waits for a clean-up that is already under way.
  let cleaning: Promise<unknown> = Promise.resolve();
  const cleanup = async (): Promise<void> => { await (cleaning = Promise.all([cleaning, release()])); };
  // Clean-up itself can hang (a browser or a phone that never answers): after 15 s what is left of the local browser
  // is killed and the process ends.
  const stop = async (code: number): Promise<void> => {
    const running = profile;
    await Promise.race([cleanup().catch(() => {}), sleep(15_000)]);
    for (const pid of running ? profileProcesses(running) : []) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    process.exit(code);
  };
  const onSignal = (): void => { void stop(130); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  // What the run is doing, for the error of a deadline.
  let step = 'starting';
  let expired = false, reported = false;
  const expire = (): void => {
    expired = true;
    // After the report only a handle that keeps the process alive is left.
    if (reported) { void stop(Number(process.exitCode ?? 1)); return; }
    result.ok = false;
    const waiting = chrome?.cdp.waiting() ?? [];
    result.error = `the run did not end within ${limitMs / 1000} s (--limit), while ${step}`
      + (waiting.length ? `; no reply yet to ${waiting.join(', ')}` : '');
    process.stdout.write(JSON.stringify(result, null, 2) + '\n', () => { void stop(1); });
  };

  try {
    if (!page) throw new Error('--page <path inside --root> is required, e.g. --page examples/viewer/index.html');
    if (!SERVE_MODES.includes(mode)) throw new Error(`--mode must be one of ${SERVE_MODES.join(', ')}`);
    if (!size) throw new Error('--size must look like 1920x1080');
    if (!(frames >= 1) || !Number.isInteger(frames)) throw new Error('--frames must be a positive integer');
    if (!(timeoutMs > 0 && timeoutMs <= 0x7fffffff)) throw new Error('--timeout must be positive and fit a Node timer in milliseconds');
    if (!(limitMs > 0 && limitMs <= 0x7fffffff)) throw new Error('--limit must be positive and fit a Node timer in milliseconds');
    // Unreferenced: it fires only while something else still keeps the process running.
    setTimeout(expire, limitMs).unref();
    if (allocationInterval !== null && (!Number.isInteger(allocationInterval) || allocationInterval < 1
      || !Number.isInteger(allocationWarmup) || allocationWarmup < 1 || mode !== 'plain')) {
      throw new Error('--heap-sampling needs a positive byte interval, positive warm-up frame count and plain mode');
    }
    if (!(dpr > 0)) throw new Error('--dpr must be positive');
    if (values.ranges !== 'media' && values.ranges !== 'all') throw new Error('--ranges must be media or all');
    if (!(await stat(join(root, page)).catch(() => null))?.isFile()) throw new Error(`${join(root, page)} does not exist (run node tools/build.ts first?)`);
    const width = Number(size[1]), height = Number(size[2]);
    profileName = values['device-profile'] ?? null;
    const narrow = profileName === null ? null : deviceProfileScript(deviceProfile(profileName));
    const target = parseTarget(values.device, values.cdp);
    if (target.kind !== 'local') {
      // These change how this machine starts Chrome or measure this machine, not the remote browser.
      if (timed) throw new Error('--timed needs Chrome flags, which a running remote browser cannot take');
      if (values.headful) throw new Error('--headful starts a local Chrome; a remote target shows its own window');
      if (values['opaque-fallback']) throw new Error('--opaque-fallback needs Chrome flags, which a running remote browser cannot take');
      if (values['timing-health']) throw new Error('--timing-health measures this machine, not the remote target');
    }

    const opaqueFallback = values['opaque-fallback'] === true;
    if (opaqueFallback && (mode !== 'opaque' || page !== 'examples/2d-opaque-fallback/index.html')) {
      throw new Error('--opaque-fallback requires the 2d-opaque-fallback page in opaque mode');
    }
    let opened: OpenTarget | null = null;
    if (target.kind !== 'local') {
      result.target = { kind: target.kind, ...(target.kind === 'cdp' ? { endpoint: target.endpoint } : { serial: target.serial ?? null }) };
      opened = await openTarget(target, phone => { device = phone; });
      if (opened.device) result.target.serial = opened.device.serial;
    }
    server = await startServer({ root, mode, port: 0, ranges: values.ranges, isolatedClock: values['isolated-clock'] });
    // The phone's localhost:<port> becomes this machine's server, so the page URL is the same on both.
    await opened?.device?.reverse(server.port);
    const pageUrl = server.pageUrl(page, values['url-params']);
    const url = opaqueFallback ? pageUrl.replace('http://localhost:', 'http://opaque.test:') : pageUrl;
    result.url = url;

    // The tabs this run opens: the only ones it closes in a browser it did not start.
    const ourTargets = new Set<string>();
    if (opened) {
      const browser = await connectEndpoint(opened.endpoint);
      chrome = {
        cdp: browser.cdp, stderr: () => '',
        async close() {
          for (const targetId of ourTargets) await browser.cdp.send('Target.closeTarget', { targetId }, undefined, 2000).catch(() => {});
          browser.cdp.close();
        },
      };
      result.chrome = { version: browser.product, flags: null, endpoint: browser.endpoint };
      const before = opened.device ? await opened.device.snapshot() : null;
      // A page of the run's own origin: a secure context, as WebGPU needs.
      const facts = await browserFacts(browser.cdp, `http://localhost:${server.port}/_serve/stats`);
      result.device = deviceReport(opened.android, facts, browser.product, before);
      // The facts tab's requests are not the page's.
      server.resetStats();
    }

    const flags = [
      // Chrome's normal desktop autoplay policy, stated so headless cannot differ.
      '--autoplay-policy=document-user-activation-required',
      `--window-size=${width},${height}`,
      `--force-device-scale-factor=${dpr}`,
      '--hide-scrollbars', '--mute-audio',
      ...CHROME_FLAGS,
      ...(timed ? UNCAPPED_FLAGS : []),
      ...(opaqueFallback ? [
        '--disable-gl-extensions=GL_EXT_color_buffer_float',
        '--no-proxy-server', '--host-resolver-rules=MAP opaque.test 127.0.0.1',
      ] : []),
    ];
    step = 'starting the browser';
    if (!opened) {
      profile = await mkdtemp(join(tmpdir(), 'zorza-shot-'));
      const headful = values.headful || !CHROME_HEADLESS;
      await machine?.start();
      const local = await launchChrome(flags, profile, headful);
      chrome = {
        cdp: local.cdp, stderr: local.stderr,
        // The browser and every helper that names the profile, before the profile is removed.
        close: () => stopChrome(local.proc, local.profile, local.cdp, 3000),
      };
      result.chrome = {
        version: (await local.cdp.send('Browser.getVersion')).product, flags: [...(headful ? [] : ['--headless=new']), ...flags],
        start: { ms: local.startMs, attempts: local.attempts },
      };
    }
    const cdp = chrome!.cdp;
    cdp.replyLimitMs = commandMs;

    // Every target (page, frames, workers) is attached paused, gets its log
    // domains enabled, and only then runs, so load-time errors are never lost.
    const sessions = new Map<string, { type: string; targetId: string; url: string }>();
    const contexts = new Map<string, number>(); // frameId -> default execution context in the page session
    let pageSession = '';
    const label = (sessionId?: string): string => sessionId ? (sessions.get(sessionId)?.type ?? 'unknown') : 'browser';
    const record = (target: string, level: string, source: string, text: string, url?: string): void => {
      const entry = { target, level, source, text: text.slice(0, 2000), ...(url ? { url } : {}) };
      if (!consoleEntries.some(e => e.target === entry.target && e.text === entry.text && e.level === entry.level)) consoleEntries.push(entry);
    };
    // Commands on one session run in order, so sending them back to back enables the
    // log domains before the paused target resumes; awaiting each one can stall on a
    // target that is still waiting for the debugger.
    const attach = async (sessionId: string): Promise<void> => {
      const s = (m: string, p: Record<string, unknown> = {}): Promise<any> => cdp.send(m, p, sessionId).catch(() => null);
      // Before the paused target runs: a frame of another process takes the script like the page, a worker runs it now.
      const kind = sessions.get(sessionId)?.type;
      await Promise.all([
        ...(narrow === null ? [] : kind === 'iframe' ? [s('Page.enable'), s('Page.addScriptToEvaluateOnNewDocument', { source: narrow })]
          : [s('Runtime.evaluate', { expression: narrow })]),
        s('Runtime.enable'),
        s('Log.enable'),
        s('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
        s('Runtime.runIfWaitingForDebugger'),
      ]);
    };
    cdp.on(msg => {
      const p = msg.params ?? {};
      switch (msg.method) {
        case 'Target.attachedToTarget':
          if (process.env.SHOT_DEBUG) console.error(`shot: attached ${p.targetInfo.type} ${p.targetInfo.targetId} ${p.targetInfo.url} waiting=${p.waitingForDebugger}`);
          sessions.set(p.sessionId, { type: p.targetInfo.type, targetId: p.targetInfo.targetId, url: p.targetInfo.url });
          void attach(p.sessionId);
          break;
        case 'Target.detachedFromTarget':
          sessions.delete(p.sessionId);
          break;
        case 'Runtime.executionContextCreated':
          if (msg.sessionId === pageSession && p.context.auxData?.isDefault) contexts.set(p.context.auxData.frameId, p.context.id);
          break;
        case 'Runtime.consoleAPICalled': {
          const level = p.type === 'warning' ? 'warning' : p.type === 'error' || p.type === 'assert' ? 'error' : null;
          if (level) record(label(msg.sessionId), level, 'console', p.args.map((a: any) => a.value ?? a.description ?? '').join(' '), p.stackTrace?.callFrames?.[0]?.url);
          break;
        }
        case 'Log.entryAdded':
          if (p.entry.level === 'error' || p.entry.level === 'warning') record(label(msg.sessionId), p.entry.level, p.entry.source, p.entry.text, p.entry.url);
          break;
        case 'Runtime.exceptionThrown': {
          const d = p.exceptionDetails;
          exceptions.push({ target: label(msg.sessionId), level: 'exception', source: 'javascript', text: String(d.exception?.description ?? d.text).slice(0, 2000), url: d.url });
          break;
        }
      }
    });

    step = 'opening the tab';
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    ourTargets.add(targetId);
    pageSession = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    sessions.set(pageSession, { type: 'shell', targetId, url: 'about:blank' });
    const ps = (m: string, p: Record<string, unknown> = {}): Promise<any> => cdp.send(m, p, pageSession);
    await ps('Page.enable');
    await ps('Runtime.enable');
    await ps('Log.enable');
    await ps('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    if (narrow !== null) await ps('Page.addScriptToEvaluateOnNewDocument', { source: narrow });
    // A tab in the background gets no animation frames.
    if (opened) await ps('Page.bringToFront');
    // Headless windows keep some browser chrome, so --window-size alone gives a shorter
    // viewport; the metrics override makes the viewport exactly --size at --dpr.
    if (overrideViewport) await ps('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false });
    if (mode === 'plain') sessions.set(pageSession, { type: 'page', targetId, url });
    if (timed) {
      result.uncapped = true;
      await ps('Page.addScriptToEvaluateOnNewDocument', { source: PACE_SCRIPT });
    }
    const navigated = Date.now();
    // One deadline covers navigation, finding the frame and evaluating its state. Keep it
    // active on failure so even the final diagnostic read cannot hold up cleanup.
    const readyBy = navigated + Math.ceil(timeoutMs);
    let ready = false;
    const remaining = () => ready ? undefined : Math.max(1, readyBy - Date.now());
    const timedOut = (detail: string) => new Error(`timed out after ${values.timeout} s waiting for __zorza.ready (${detail})`);
    machine?.mark('cpu');
    step = 'waiting for __zorza.ready';
    await cdp.send('Page.navigate', { url }, pageSession, remaining());

    // The page code runs in the shell's iframe (opaque, origin) or in the page itself (plain).
    // Cross-site frames are separate targets; same-process frames are found by frame id.
    const app = async (): Promise<{ sessionId: string; contextId?: number } | null> => {
      if (mode === 'plain') return { sessionId: pageSession };
      // An out-of-process frame is its own target and no longer appears in the shell's frame tree.
      for (const [sessionId, info] of sessions) if (info.type === 'iframe') return { sessionId };
      const tree = await cdp.send('Page.getFrameTree', {}, pageSession, remaining());
      const child = tree.frameTree.childFrames?.[0]?.frame;
      if (process.env.SHOT_DEBUG) console.error(`shot: in-process frame ${child?.id} ${child?.url} contexts=${JSON.stringify([...contexts])}`);
      if (!child) return null;
      const contextId = contexts.get(child.id);
      return contextId === undefined ? null : { sessionId: pageSession, contextId };
    };
    const evaluate = async (expression: string): Promise<any> => {
      const where = await app();
      if (!where) return undefined;
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true,
        ...(where.contextId ? { contextId: where.contextId } : {}) }, where.sessionId, remaining());
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    const heap = async (): Promise<Record<string, number>> => {
      const where = await app();
      if (!where) throw new Error('page context disappeared');
      await cdp.send('HeapProfiler.collectGarbage', {}, where.sessionId);
      return cdp.send('Runtime.getHeapUsage', {}, where.sessionId);
    };
    // Error handlers can run while collecting the heap or reading back the canvas.
    // A failing page can also end the run before the normal stats snapshot.
    checkPageErrors = async () => {
      const report = await evaluate(`(() => {
        const s = globalThis.__zorza;
        return s && { error: s.error == null ? null : String(s.error), gpuErrors: s.gpuErrors, statErrors: s.stats?.gpuErrors,
          profile: globalThis.__zorzaProfile ?? null };
      })()`);
      if (!report) throw new Error('page context disappeared during readback');
      pageGpuErrors.push(report.gpuErrors, report.statErrors);
      profileRecord = report.profile;
      if (report.error) throw new Error(`page reported __zorza.error during readback: ${report.error}`);
    };
    const state = (): Promise<{ ready: boolean; error: string | null; frame: number | null } | null> =>
      evaluate('(() => { const s = globalThis.__zorza; return s ? { ready: !!s.ready, error: s.error == null ? null : String(s.error), frame: typeof s.frame === "number" ? s.frame : null } : null; })()')
        .catch(error => {
          if (!ready && Date.now() >= readyBy) throw timedOut(error.message);
          return null;
        });
    const hasErrors = (): boolean => exceptions.length > 0 || consoleEntries.some(e => e.level === 'error');

    // ---- wait for __zorza.ready ----
    let last: Awaited<ReturnType<typeof state>> = null;
    let firstErrorAt = 0;
    for (;;) {
      if (Date.now() >= readyBy) throw timedOut(`__zorza = ${JSON.stringify(last)}`);
      last = await state();
      if (last?.error) {
        // A page that failed a check still reports what it measured: keep its stats beside the error.
        result.stats = await evaluate(`JSON.stringify(globalThis.__zorza.stats ?? null,
          (k, v) => ArrayBuffer.isView(v) ? Array.from(v) : typeof v === 'bigint' ? Number(v) : v)`).then(s => JSON.parse(s)).catch(() => null);
        throw new Error(`page reported __zorza.error: ${last.error}`);
      }
      if (last?.ready) break;
      if (hasErrors() && !firstErrorAt) firstErrorAt = Date.now();
      // A load error usually means ready never comes; give the page 3 s to report it itself.
      if (firstErrorAt && Date.now() - firstErrorAt > 3000) throw new Error('page logged errors and did not become ready');
      const left = readyBy - Date.now();
      if (left > 0) await sleep(Math.min(100, left));
    }
    ready = true;
    result.readyMs = Date.now() - navigated;
    step = 'reading what the page offers';
    if (values['isolated-clock']) {
      const clock = await evaluate(`(() => {
        let previous = performance.now(), minimum = Infinity, increments = 0;
        for (let i = 0; i < 10000; i++) {
          const now = performance.now();
          if (now > previous) { minimum = Math.min(minimum, now - previous); increments++; }
          previous = now;
        }
        return { isolated: crossOriginIsolated, minimumStepMs: increments ? minimum : null, increments };
      })()`);
      result.clock = clock;
      if (clock?.isolated !== true || !(clock.minimumStepMs > 0) || !(clock.minimumStepMs < 0.1)) {
        throw new Error('Expected an isolated clock with observed increments smaller than 0.1 ms');
      }
    }
    result.devicePixelRatio = await evaluate('devicePixelRatio');
    if (!overrideViewport) {
      // The browser's own viewport: what the page ran at.
      result.size = await evaluate('({ width: innerWidth, height: innerHeight })');
      result.dpr = result.devicePixelRatio;
      result.viewport = 'device';
    }
    result.adapter = await evaluate(ADAPTER_PROBE).catch(() => null);

    if (allocationInterval !== null) {
      const first = last.frame ?? 0;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const sample = await state();
        if (sample?.error) throw new Error(sample.error);
        if ((sample?.frame ?? 0) >= first + allocationWarmup) break;
        if (Date.now() >= deadline) throw new Error('allocation workload did not finish warming up');
        await sleep(100);
      }
    }

    // ---- run N frames ----
    step = 'running the frames';
    // The recorder is allocated before the first heap reading and allocates nothing per frame.
    await evaluate(`(() => {
      const rec = globalThis.__zorzaShot = { stamps: new Float64Array(${frames + 1}), count: 0, started: false, done: false, lastFrame: -1 };
      const tick = t => {
        if (rec.started && !rec.done) {
          const f = globalThis.__zorza.frame;
          if (f !== rec.lastFrame) { rec.lastFrame = f; rec.stamps[rec.count++] = t; if (rec.count > ${frames}) rec.done = true; }
        }
        if (!rec.done) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return true;
    })()`);
    const heapBefore = await heap();
    const startFrame = (await state())?.frame ?? 0;
    const summarizeRequests = (): Record<string, unknown> => {
      const s = server!.stats();
      const repeated = Object.fromEntries(Object.entries(s.files).filter(([, f]) => f.requests > 1).map(([p, f]) => [p, f.requests]));
      return { total: s.total, bytes: s.bytes, ignoredRanges: s.ignoredRanges, byStatus: s.byStatus, repeated };
    };
    const loadRequests = summarizeRequests();
    server.resetStats();
    if (allocationInterval !== null) await ps('HeapProfiler.startSampling', {
      samplingInterval: allocationInterval, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
    });
    await evaluate('(globalThis.__zorzaShot.lastFrame = globalThis.__zorza.frame, globalThis.__zorzaShot.started = true)');
    const runDeadline = Date.now() + runBudgetMs;
    let stalledSince = Date.now(), lastFrame = startFrame;
    for (;;) {
      const s = await state();
      if (s?.error) throw new Error(`page reported __zorza.error during the run: ${s.error}`);
      if (await evaluate('globalThis.__zorzaShot.done')) break;
      if (s?.frame !== lastFrame) { lastFrame = s?.frame ?? lastFrame; stalledSince = Date.now(); }
      if (Date.now() - stalledSince > 5000) {
        if (opened) throw new Error(`__zorza.frame stopped advancing at ${lastFrame} (does the page render every frame? A phone must stay on and unlocked, with the run's tab in front)`);
        throw new Error(`__zorza.frame stopped advancing at ${lastFrame} (does the page render every frame?)`);
      }
      if (Date.now() > runDeadline) throw new Error(`run of ${frames} frames did not finish in time (at __zorza.frame ${lastFrame})`);
      await sleep(200);
    }
    if (allocationInterval !== null) {
      await evaluate(`(function zorzaAllocationSamplingControl() {
        const keep = new Array(8);
        for (let i = 0; i < 8192; i++) keep[i & 7] = new Uint8Array(64);
        globalThis.__zorzaAllocationControl = keep;
      })()`);
      await ps('HeapProfiler.collectGarbage');
      const { profile } = await ps('HeapProfiler.stopSampling');
      const sample = summarizeHeapSamples(profile.head);
      result.allocations = { samplingInterval: allocationInterval, warmupFrames: allocationWarmup, requestedFrames: frames, ...sample };
      if (sample.controlBytes < 128 * 1024) throw new Error('allocation sampling missed its positive control');
    }
    step = 'reading the frames, the stats and the heap';
    const stamps: number[] = await evaluate('Array.from(globalThis.__zorzaShot.stamps)');
    const intervals = stamps.slice(1).map((t, i) => t - stamps[i]).sort((a, b) => a - b);
    const mean = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    result.frameIntervalMs = {
      count: intervals.length,
      p50: round3(percentile(intervals, 50)), p95: round3(percentile(intervals, 95)), p99: round3(percentile(intervals, 99)),
      max: round3(intervals[intervals.length - 1]), mean: round3(mean),
      note: 'interval between requestAnimationFrame timestamps at which __zorza.frame advanced; headless Chrome runs at a 60 Hz vsync, so this shows dropped frames, not per-frame cost (CPU/GPU ms belong in __zorza.stats)',
    };

    const page_ = await evaluate(`JSON.stringify({ stats: globalThis.__zorza.stats ?? null, gpuErrors: globalThis.__zorza.gpuErrors ?? null, frame: globalThis.__zorza.frame,
        backend: globalThis.__zorza.backend ?? null, error: globalThis.__zorza.error == null ? null : String(globalThis.__zorza.error) },
      (k, v) => ArrayBuffer.isView(v) ? Array.from(v) : typeof v === 'bigint' ? Number(v) : v)`);
    const reported = JSON.parse(page_);
    if (timed) result.window = await evaluate('globalThis.__zorzaWindow ?? null');
    // The backend a page reports (__zorza.backend), e.g. { selected: 'webgl2', skipped: [...] }; the adapter above is WebGPU's.
    if (reported.backend !== null) result.backend = reported.backend;
    result.stats = reported.stats;
    result.pageFrames = reported.frame - startFrame;
    pageGpuErrors.push(reported.gpuErrors, reported.stats?.gpuErrors);

    const heapAfter = await heap();
    // ArrayBuffer and typed-array memory lives in backing stores outside usedSize,
    // so growth counts both; Blink's embedder heap is reported but too noisy to add.
    const usedGrowth = heapAfter.usedSize - heapBefore.usedSize;
    const backingGrowth = (heapAfter.backingStorageSize ?? 0) - (heapBefore.backingStorageSize ?? 0);
    result.heap = {
      before: heapBefore, after: heapAfter,
      growthBytes: usedGrowth + backingGrowth, usedGrowthBytes: usedGrowth, backingStoreGrowthBytes: backingGrowth,
      note: 'Runtime.getHeapUsage after HeapProfiler.collectGarbage, on the page\'s own target; growth = JS heap + ArrayBuffer backing stores',
    };

    // ---- screenshot of the canvas area ----
    step = 'taking the screenshot';
    const frameRect = mode === 'plain' ? { x: 0, y: 0 } : await cdp.send('Runtime.evaluate', {
      expression: '(() => { const r = document.querySelector("iframe").getBoundingClientRect(); return { x: r.x, y: r.y }; })()', returnByValue: true,
    }, pageSession).then(r => r.result.value);
    const canvas = await evaluate(`(() => {
      let best = null, area = 0;
      for (const c of document.querySelectorAll('canvas')) { const r = c.getBoundingClientRect(); if (r.width * r.height > area) { area = r.width * r.height; best = r; } }
      return best ? { x: best.x, y: best.y, width: best.width, height: best.height } : { x: 0, y: 0, width: innerWidth, height: innerHeight };
    })()`);
    const clip = { x: frameRect.x + canvas.x, y: frameRect.y + canvas.y, width: canvas.width, height: canvas.height, scale: 1 };
    const shot = await ps('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: false });
    const png = Buffer.from(shot.data, 'base64');
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, png);
    result.screenshot = { path: relative(process.cwd(), out) || out, ...pngSize(png), clipCss: { x: clip.x, y: clip.y, width: clip.width, height: clip.height } };
    // Files are served with Cache-Control: no-store, so `repeated` shows every file fetched twice.
    result.requests = { untilReady: loadRequests, duringRun: summarizeRequests() };
    if (reported.error) throw new Error(`page reported __zorza.error during readback: ${reported.error}`);
  } catch (error) {
    result.error = (error as Error).message;
    // A page or browser that stopped answering would only make the final read wait as long again.
    if (/no DevTools reply/.test(result.error!)) {
      result.error += `, while ${step}`;
      checkPageErrors = undefined;
    }
    if (error instanceof BrowserStartError) {
      result.chromeStart = { ok: false, failure: error.failure, attempts: error.attempts };
      process.stderr.write(`shot: ${error.message}\n`);
    }
  } finally {
    // At the limit the report is out and the process is ending: nothing more to measure or print.
    if (expired) await new Promise<never>(() => {});
    if (machine) {
      await machine.finish(profile);
      result.machine = machine.data;
    }
    // One final read after all measurements, preserving the first failure if the page disappeared.
    step = 'reading the page\'s errors';
    try { await checkPageErrors?.(); } catch (error) { result.error ??= (error as Error).message; }
    const gpuMessages = consoleEntries.filter(e => GPU_ERROR.test(e.text)).map(e => e.text);
    result.gpuErrors = gpuErrorReport(gpuMessages, ...pageGpuErrors);
    result.console = { errors: consoleEntries.filter(e => e.level === 'error'), warnings: consoleEntries.filter(e => e.level === 'warning') };
    result.exceptions = exceptions;
    const gl = consoleEntries.filter(e => GL_ERROR.test(e.text)).map(e => e.text);
    if (profileName !== null) {
      // Without the record the script did not run, and the run proves nothing about the profile.
      result.profile = { name: profileName, errors: [...profileRecord?.errors ?? [], ...gl], refusedLinks: profileRecord?.refusedLinks ?? [],
        lowPrecision: profileRecord?.lowPrecision ?? [] };
      if (profileRecord === null) result.error ??= `device profile ${profileName} was not installed in the page`;
      else if (result.profile.errors.length) result.error ??= `${result.profile.errors.length} call(s) refused under ${profileName}: ${result.profile.errors[0]}`;
    }
    if (!result.error && exceptions.length) result.error = `${exceptions.length} uncaught exception(s)`;
    if (!result.error && result.console.errors.length) result.error = `${result.console.errors.length} console error(s)`;
    if (!result.error && result.gpuErrors.count) result.error = `${result.gpuErrors.count} GPU validation error(s)`;
    if (!result.error && gl.length) result.error = `${gl.length} WebGL error(s): ${gl[0]}`;
    if (result.error) {
      const stderr = chrome?.stderr().trim();
      if (stderr) process.stderr.write(stderr.slice(-6000) + '\n');
    }
    result.ok = !result.error;
    step = 'closing the browser';
    await cleanup();
  }
  if (expired) await new Promise<never>(() => {});
  reported = true;
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  return result.ok ? 0 : result.chromeStart ? BROWSER_DID_NOT_START : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
