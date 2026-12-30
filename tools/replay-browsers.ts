// Runs the physics replay scenes (tools/replay/scenes.ts) in Node and in browsers and compares their
// digests step by step. A report covers only the runtimes and scenes it actually checked.
//
//   node tools/replay-browsers.ts [--browsers chrome,firefox,safari] [--scenes a,b] [--timeout 110] [--json <file>]
//   node tools/replay-browsers.ts --write [--scenes joint-]
//
// Node is the reference, and its digests are first compared with the record in
// test/physics/replay-hashes.json. --write re-records the named scenes there instead (a scene name
// prefix selects several: `--scenes joint-` retakes every joint scene) and runs no browser.
//
// Each browser loads one page that runs every scene and reports the digests (every 10 steps). On a
// difference the tool reruns that scene at every step in Node and in the browser, names the first
// step that differs and the first body value that differs after it, and exits with 1.
//
// Browsers are functional here: the page draws nothing and Chrome runs with --disable-gpu.
//   chrome   through DevTools (tools/chrome.ts: CHROME, CHROME_FLAGS, CHROME_HEADLESS)
//   firefox  through GeckoDriver (GECKODRIVER, the driver binary; FIREFOX, the browser binary), headless
//   safari   through safaridriver; Safari's Develop menu needs "Allow Remote Automation", and
//            `safaridriver --enable` must have run once
// A browser named in --browsers that does not start fails the run; when that is the only failure (Chrome's start is
// tried twice, tools/cdp.ts), the exit status is 75 instead of 1. Each launch has a hard timeout (--timeout seconds,
// default 110; for Chrome it starts once the browser has) and its browser and driver are stopped on every path.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from './build.ts';
import { BROWSER_DID_NOT_START, BrowserStartError, startChrome as launchChrome, startFailureLine, stopChrome, removeProfile, type ChromeStart } from './cdp.ts';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from './chrome.ts';
import { startServer, type ServeHandle } from './serve.ts';
import { REPLAY_EVERY, REPLAY_SCENES, replayScene, replayState, replaySteps } from './replay/scenes.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
/** The committed digests that test/physics/replay.test.ts compares Node with. */
export const RECORD = join(ROOT, 'test/physics/replay-hashes.json');
const BROWSERS = ['chrome', 'firefox', 'safari'] as const;
type BrowserName = typeof BROWSERS[number];

export interface ReplayRecord {
  every: number;
  scenes: { [scene: string]: string };
}

/** One scene per line, so that a changed scene is a changed line. */
export function formatRecord(record: ReplayRecord): string {
  const lines = Object.entries(record.scenes).map(([name, hashes]) => `    ${JSON.stringify(name)}: ${JSON.stringify(hashes)}`);
  return `{\n  "about": "Digests of tools/replay/scenes.ts at step 0 and every ${record.every} steps. Retake: node tools/replay-browsers.ts --write",\n`
    + `  "every": ${record.every},\n  "scenes": {\n${lines.join(',\n')}\n  }\n}\n`;
}

export async function readRecord(file = RECORD): Promise<ReplayRecord> {
  const parsed = JSON.parse(await readFile(file, 'utf8')) as ReplayRecord;
  return { every: parsed.every, scenes: parsed.scenes };
}

/** Index of the first entry where two digest lists differ, or −1. A missing entry differs. */
export function firstDifference(a: readonly string[], b: readonly string[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return -1;
}

/** The page the browsers load: it runs every scene in turn, yielding between scenes. */
const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>Physics replay</title>
<script type="module">
import { REPLAY_SCENES, replayScene, replayState } from './tools/replay/scenes.js';
const state = globalThis.__replay = { done: false, error: null, current: '', results: {}, replayScene, replayState };
const names = new URLSearchParams(location.search).get('scenes')?.split(',') ?? REPLAY_SCENES;
(async () => {
  try {
    for (const name of names) {
      state.current = name;
      await new Promise(resolve => setTimeout(resolve, 0));
      state.results[name] = replayScene(name);
    }
    state.done = true;
  } catch (e) {
    state.error = String(e && e.stack || e);
  }
})();
</script>
`;

/** A started browser with the replay page open. */
interface Session {
  readonly version: string;
  /** Chrome only: milliseconds to a DevTools connection, and the attempts it took (tools/cdp.ts). */
  readonly start?: { ms: number; attempts: number };
  /** Evaluates a script body (`return …`) in the page and returns its JSON value. */
  run<T>(body: string, args?: unknown[]): Promise<T>;
  close(): Promise<void>;
}

async function stopProcess(proc: ChildProcess | undefined): Promise<void> {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, 'exit');
  proc.kill();
  await Promise.race([exited, sleep(5000, undefined, { ref: false })]);
  if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
}

/** Starts Chrome (bounded and retried once by tools/cdp.ts); every process it spawns goes to `track`. */
async function startChrome(dir: string, track: (p: ChildProcess) => void): Promise<ChromeStart> {
  const profile = join(dir, 'chrome');
  const chrome = await launchChrome(() => {
    const p = spawn(CHROME, [
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-background-networking', '--disable-gpu',
      ...(CHROME_HEADLESS ? ['--headless=new'] : []), ...CHROME_FLAGS, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    track(p);
    return p;
  }, profile, { log: line => console.log(`chrome: ${line}`) });
  // Chrome's crash handler can outlive the browser and hold stderr open: close our end once it exits.
  chrome.proc.once('exit', () => chrome.proc.stderr?.destroy());
  if (chrome.proc.exitCode !== null || chrome.proc.signalCode !== null) chrome.proc.stderr?.destroy();
  return chrome;
}

/** Opens the replay page in a started Chrome. */
async function openChrome({ proc, cdp, startMs, attempts, profile }: ChromeStart, url: string): Promise<Session> {
  try {
    const { product } = await cdp.send('Browser.getVersion');
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const loaded = new Promise<void>(resolve => {
      const off = cdp.on(event => {
        if (event.sessionId === sessionId && event.method === 'Page.loadEventFired') { off(); resolve(); }
      });
    });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.navigate', { url }, sessionId);
    await loaded;
    const { result: { objectId } } = await cdp.send('Runtime.evaluate', { expression: 'globalThis' }, sessionId);
    return {
      version: String(product).replace('HeadlessChrome', 'Chrome'),
      start: { ms: startMs, attempts: attempts.length },
      async run<T>(body: string, args: unknown[] = []): Promise<T> {
        const result = await cdp.send('Runtime.callFunctionOn', {
          objectId, functionDeclaration: `function () { ${body} }`, arguments: args.map(value => ({ value })), returnByValue: true,
        }, sessionId);
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        return result.result.value as T;
      },
      close: () => stopChrome(proc, profile, cdp),
    };
  } catch (error) {
    await stopChrome(proc, profile, cdp);
    throw error;
  }
}

/** A free local port (safaridriver takes no port 0). */
async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, 'close');
  return port;
}

/** A W3C WebDriver session: GeckoDriver for Firefox, safaridriver for Safari. */
async function startWebDriver(browser: 'firefox' | 'safari', url: string, track: (p: ChildProcess) => void): Promise<Session> {
  const port = await freePort();
  const driver = browser === 'firefox'
    ? spawn(process.env.GECKODRIVER ?? 'geckodriver', ['--host', '127.0.0.1', '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn('safaridriver', ['--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  track(driver);
  let log = '', failed: Error | undefined;
  driver.stdout?.on('data', chunk => { log = (log + chunk).slice(-4096); });
  driver.stderr?.on('data', chunk => { log = (log + chunk).slice(-4096); });
  driver.once('error', error => { failed = error; });
  const address = `http://127.0.0.1:${port}`;
  let session: string | undefined;
  async function request<T>(method: string, route: string, data?: object, timeoutMs = 60000): Promise<T> {
    const response = await fetch(address + route, {
      method, signal: AbortSignal.timeout(timeoutMs),
      ...(data ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}),
    });
    const envelope = await response.json() as { value: T & { message?: string; error?: string } };
    if (!response.ok) throw new Error(`${browser} WebDriver ${method} ${route}: ${envelope.value?.error ?? response.status}: ${envelope.value?.message ?? ''}`);
    return envelope.value;
  }
  try {
    // The driver listens once it has started.
    for (let attempt = 0; ; attempt++) {
      if (failed) throw new Error(`${browser}: the driver did not start: ${failed.message}`);
      if (driver.exitCode !== null) throw new Error(`${browser}: the driver exited (${driver.exitCode}): ${log}`);
      const ready = await fetch(`${address}/status`, { signal: AbortSignal.timeout(2000) }).then(r => r.ok, () => false);
      if (ready) break;
      if (attempt > 150) throw new Error(`${browser}: the driver did not listen within 30 s: ${log}`);
      await sleep(200);
    }
    const capabilities = browser === 'firefox'
      ? { browserName: 'firefox', 'moz:firefoxOptions': { args: ['-headless'], ...(process.env.FIREFOX ? { binary: process.env.FIREFOX } : {}) } }
      : { browserName: 'safari' };
    // safaridriver runs one session per machine: wait a little for another one to end.
    let created: { sessionId: string; capabilities: { browserName: string; browserVersion: string } } | undefined;
    for (let attempt = 0; !created; attempt++) {
      try {
        created = await request('POST', '/session', { capabilities: { alwaysMatch: capabilities } }, 90000);
      } catch (error) {
        if (browser !== 'safari' || attempt >= 3 || !/session not created/i.test(String(error)) || /Allow remote automation/i.test(String(error))) throw error;
        await sleep(10000);
      }
    }
    session = created.sessionId;
    await request('POST', `/session/${session}/timeouts`, { script: 600000, pageLoad: 60000 });
    await request('POST', `/session/${session}/url`, { url });
    const id = session;
    return {
      version: `${created.capabilities.browserName} ${created.capabilities.browserVersion}`.replace(/^(\w)/, c => c.toUpperCase()),
      run: <T>(body: string, args: unknown[] = []) => request<T>('POST', `/session/${id}/execute/sync`, { script: body, args }, 600000),
      async close() {
        try { await request('DELETE', `/session/${id}`, undefined, 30000); } catch { /* the driver goes next */ }
        await stopProcess(driver);
      },
    };
  } catch (error) {
    if (session) await request('DELETE', `/session/${session}`, undefined, 30000).catch(() => {});
    await stopProcess(driver);
    throw error;
  }
}

interface BrowserResult {
  browser: BrowserName;
  version: string;
  scenes: number;
  samples: number;
  /** The first difference from Node, if any. */
  difference?: { scene: string; step: number; value?: string; node?: string; other?: string };
  error?: string;
  /** The browser did not start: no scene ran, which is not a difference. */
  startFailed?: boolean;
  start?: { ms: number; attempts: number };
}

/** Rejects after `ms` and runs `onTimeout` first, so that a hung browser is stopped. */
function deadline<T>(work: Promise<T>, ms: number, what: string, onTimeout: () => Promise<void>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { void onTimeout().finally(() => reject(new Error(`${what}: no result within ${ms / 1000} s`))); }, ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function runBrowser(name: BrowserName, url: string, dir: string, scenes: readonly string[],
  node: ReadonlyMap<string, string[]>, timeoutMs: number): Promise<BrowserResult> {
  let session: Session | undefined;
  let chrome: ChromeStart | undefined;
  const started: ChildProcess[] = [];
  // Closes the session, then stops every process this launch started, also one still starting.
  const stop = async (): Promise<void> => {
    await session?.close().catch(() => {});
    session = undefined;
    if (chrome) await stopChrome(chrome.proc, chrome.profile, chrome.cdp);
    for (const p of started) await stopProcess(p);
  };
  const track = (p: ChildProcess): void => { started.push(p); };
  const work = async (): Promise<BrowserResult> => {
    session = chrome ? await openChrome(chrome, url) : await startWebDriver(name as 'firefox' | 'safari', url, track);
    const page = session;
    let state: { done: boolean; error: string | null; current: string } | null = null;
    while (!state?.done) {
      state = await page.run('const s = globalThis.__replay; return s ? { done: s.done, error: s.error, current: s.current } : null;');
      if (state?.error) throw new Error(`${name}: the page failed in ${state.current}: ${state.error}`);
      if (!state?.done) await sleep(250);
    }
    const results = await page.run<{ [scene: string]: string[] }>('return globalThis.__replay.results;');
    const result: BrowserResult = { browser: name, version: page.version, scenes: 0, samples: 0, start: page.start };
    for (const scene of scenes) {
      const mine = node.get(scene)!, theirs = results[scene] ?? [];
      const at = firstDifference(mine, theirs);
      if (at < 0) { result.scenes++; result.samples += mine.length; continue; }
      // Every step, in both, to name the first step that differs and the first value behind it.
      const [nodeSteps, otherSteps] = [replayScene(scene, 1), await page.run<string[]>('return globalThis.__replay.replayScene(arguments[0], 1);', [scene])];
      const step = firstDifference(nodeSteps, otherSteps);
      result.difference = { scene, step };
      if (step > 0) {
        const mineState = replayState(scene, step);
        const theirState = await page.run<{ labels: string[]; bits: string[] }>('return globalThis.__replay.replayState(arguments[0], arguments[1]);', [scene, step]);
        const k = firstDifference(mineState.bits, theirState.bits);
        if (k >= 0) Object.assign(result.difference, { value: mineState.labels[k] ?? theirState.labels[k], node: mineState.bits[k], other: theirState.bits[k] });
      }
      break;
    }
    return result;
  };
  try {
    // Chrome's start has its own limit and retry (tools/cdp.ts), so --timeout covers the scenes only.
    if (name === 'chrome') chrome = await startChrome(dir, track);
    return await deadline(work(), timeoutMs, name, stop);
  } finally {
    await stop();
  }
}

/** Every requested prefix must match, even if a different prefix already selected some scenes. */
export function selectReplayScenes(input?: string): readonly string[] {
  if (input === undefined) return REPLAY_SCENES;
  const prefixes = input.split(',');
  for (const prefix of prefixes) {
    if (!prefix || !REPLAY_SCENES.some(s => s.startsWith(prefix))) {
      throw new Error(`no scene matches "${prefix}" (scenes: ${REPLAY_SCENES.join(', ')})`);
    }
  }
  return REPLAY_SCENES.filter(s => prefixes.some(p => s.startsWith(p)));
}

export function selectReplayBrowsers(input: string): BrowserName[] {
  if (input === '') return [];
  const names = input.split(',');
  for (const b of names) if (!(BROWSERS as readonly string[]).includes(b)) throw new Error(`unknown browser "${b}" (${BROWSERS.join(', ')})`);
  return names as BrowserName[];
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: {
    browsers: { type: 'string', default: 'chrome' }, scenes: { type: 'string' }, timeout: { type: 'string', default: '110' },
    json: { type: 'string' }, write: { type: 'boolean', default: false },
  } });
  const scenes = selectReplayScenes(values.scenes);
  const names = selectReplayBrowsers(values.browsers);
  const partial = scenes.length < REPLAY_SCENES.length;
  const timeoutMs = Number(values.timeout) * 1000;
  if (!(timeoutMs > 0 && timeoutMs <= 2147483647)) throw new Error('--timeout takes positive seconds up to 2147483');

  const node = new Map(scenes.map(s => [s, replayScene(s)]));
  if (values.write) {
    const old = await readRecord().catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || partial) throw error;
      return { every: REPLAY_EVERY, scenes: {} } as ReplayRecord;
    });
    if (partial && old.every !== REPLAY_EVERY) throw new Error('the sample interval changed, record all scenes together');
    const record: ReplayRecord = { every: REPLAY_EVERY, scenes: {} };
    for (const s of REPLAY_SCENES) {
      const hashes = node.get(s)?.join(' ') ?? old.scenes[s];
      if (typeof hashes !== 'string' || !hashes) throw new Error(`missing record for ${s}, record all scenes together`);
      record.scenes[s] = hashes;
    }
    await writeFile(RECORD, formatRecord(record));
    const changed = scenes.filter(s => old.scenes[s] !== record.scenes[s]);
    console.log(`replay: wrote ${scenes.length} scenes to test/physics/replay-hashes.json; changed: ${changed.join(', ') || 'none'}`);
    return 0;
  }

  let failed = false, notStarted = false;
  const record = await readRecord();
  if (record.every !== REPLAY_EVERY) throw new Error('the sample interval changed, record all scenes together');
  const stale = scenes.filter(s => record.scenes[s] !== node.get(s)!.join(' '));
  console.log(stale.length === 0
    ? `Node ${process.version}: ${scenes.length} scenes match test/physics/replay-hashes.json`
    : `Node ${process.version}: differs from test/physics/replay-hashes.json in ${stale.join(', ')}`);
  if (stale.length) failed = true;

  const results: BrowserResult[] = [];
  if (names.length) {
    const dir = await mkdtemp(join(tmpdir(), 'zorza-replay-'));
    let server: ServeHandle | undefined;
    try {
      const outDir = join(dir, 'site');
      await build({ root: ROOT, outDir, dirs: ['src/core', 'src/physics', 'src/physics2d', 'tools/replay'] });
      await writeFile(join(outDir, 'replay.html'), PAGE);
      server = await startServer({ root: outDir, mode: 'plain', port: 0 });
      const url = server.pageUrl('replay.html', values.scenes ? `scenes=${scenes.join(',')}` : '');
      for (const b of names) {
        let r: BrowserResult;
        try {
          r = await runBrowser(b, url, dir, scenes, node, timeoutMs);
        } catch (error) {
          r = { browser: b, version: '', scenes: 0, samples: 0, error: (error as Error).message, startFailed: error instanceof BrowserStartError };
        }
        results.push(r);
        const total = scenes.reduce((n, s) => n + node.get(s)!.length, 0);
        const started = r.start ? ` (Chrome started in ${(r.start.ms / 1000).toFixed(1)} s${r.start.attempts > 1 ? `, attempt ${r.start.attempts}` : ''})` : '';
        if (r.startFailed) {
          notStarted = true;
          console.log(`${b}: ${r.error}`);
          console.log(startFailureLine(`${b} for the physics replay`, r.error!));
        } else if (r.error) { failed = true; console.log(`${b}: FAILED to run: ${r.error}`); }
        else if (r.difference) {
          failed = true;
          const d = r.difference;
          console.log(`${r.version}: DIFFERS from Node in ${d.scene} at step ${d.step}`
            + (d.value ? `; first value: ${d.value} = ${d.other} (Node ${d.node})` : ''));
        } else console.log(`${r.version}: ${r.scenes} scenes, ${r.samples} of ${total} digests identical to Node${started}`);
      }
    } finally {
      await server?.close();
      await removeProfile(dir);
    }
  }
  if (values.json) {
    await writeFile(values.json, JSON.stringify({
      node: process.version, every: REPLAY_EVERY,
      scenes: scenes.map(s => ({ name: s, steps: replaySteps(s), digests: node.get(s)!.length })),
      record: stale.length === 0 ? 'match' : stale, browsers: results,
    }, null, 2) + '\n');
  }
  // A difference or another failure outranks a browser that did not start.
  return failed ? 1 : notStarted ? BROWSER_DID_NOT_START : 0;
}

if (import.meta.main) process.exitCode = await main();
