// Runs functional fixtures through GeckoDriver. No screenshots or performance measurements.
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { planGpuPass } from './gpu-pass-cases.ts';
import { startServer } from './serve.ts';

function driverAddress(driver: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let log = '';
    const timeout = setTimeout(() => reject(new Error(`GeckoDriver did not start: ${log}`)), 15000);
    const receive = (chunk: Buffer): void => {
      log = (log + chunk).slice(-4096);
      const address = /Listening on (127\.0\.0\.1:\d+)/.exec(log)?.[1];
      if (address) { clearTimeout(timeout); resolve(`http://${address}`); }
    };
    driver.stdout?.on('data', receive);
    driver.stderr?.on('data', receive);
    driver.once('error', error => { clearTimeout(timeout); reject(error); });
    driver.once('exit', status => { clearTimeout(timeout); reject(new Error(`GeckoDriver exited (${status}): ${log}`)); });
  });
}

interface FirefoxState {
  ready?: boolean;
  error?: string | null;
  frame?: number;
  backend?: string;
  stats?: Record<string, unknown>;
}

export function checkedFirefoxFrame(state: FirefoxState | null, backend: string): number | undefined {
  if (!state) return undefined;
  if (state.error) throw new Error(state.error);
  if (!state.ready) return undefined;
  if (state.backend !== backend) throw new Error(`requested ${backend}, started ${state.backend ?? 'unknown'}`);
  if (!Number.isSafeInteger(state.frame)) throw new Error('fixture did not report a frame');
  return state.frame;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    'require-webgpu': { type: 'boolean' }, page: { type: 'string' }, root: { type: 'string' }, backend: { type: 'string' },
    params: { type: 'string' }, timeout: { type: 'string' }, frames: { type: 'string' },
  } });
  if (values.page && values.backend !== 'webgpu' && values.backend !== 'webgl2') throw new Error('Provide --backend webgpu or webgl2 with --page');
  const root = values.root ?? fileURLToPath(new URL('../dist', import.meta.url));
  const timeout = Number(values.timeout ?? 60), frames = Number(values.frames ?? 1);
  if (!(timeout > 0) || !Number.isSafeInteger(frames) || frames < 1) throw new Error('Invalid timeout or frame count');
  const driver = spawn(process.env.GECKODRIVER ?? 'geckodriver', ['--host', '127.0.0.1', '--port', '0'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const address = await driverAddress(driver).catch(error => { driver.kill(); throw error; });
  let session: string | undefined, socket: WebSocket | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  const errors: string[] = [];
  async function request<T>(method: string, route: string, data?: object): Promise<T> {
    const response = await fetch(address + route, {
      method, signal: AbortSignal.timeout(30000),
      ...(data ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}),
    });
    const envelope = await response.json() as { value: T & { message?: string } };
    if (!response.ok) throw new Error(envelope.value?.message ?? `WebDriver ${method} ${route} returned ${response.status}`);
    return envelope.value;
  }
  try {
    server = await startServer({ root, mode: 'plain', port: 0 });
    const browser = await request<{ sessionId: string; capabilities: { webSocketUrl: string; browserVersion: string } }>('POST', '/session', {
      capabilities: { alwaysMatch: { browserName: 'firefox', webSocketUrl: true, 'moz:firefoxOptions': {
        ...(process.env.FIREFOX ? { binary: process.env.FIREFOX } : {}),
        prefs: { 'dom.webgpu.enabled': true, 'gfx.webgpu.ignore-blocklist': true, 'webgl.force-enabled': true },
      } } },
    });
    session = browser.sessionId;
    const command = <T>(route: string, data: object) => request<T>('POST', `/session/${session}${route}`, data);
    // Subscribe before navigation so script exceptions and console errors during fixture startup count.
    const logs = socket = new WebSocket(browser.capabilities.webSocketUrl);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Firefox BiDi log subscription timed out')), 15000);
      logs.addEventListener('open', () => logs.send(JSON.stringify({ id: 1, method: 'session.subscribe', params: { events: ['log.entryAdded'] } })));
      logs.addEventListener('message', event => {
        const message = JSON.parse(String(event.data)) as { id?: number; type?: string; message?: string; method?: string; params?: { level?: string; text?: string } };
        if (message.id === 1) {
          clearTimeout(timeout);
          if (message.type === 'success') resolve();
          else reject(new Error(message.message ?? 'BiDi log subscription failed'));
        } else if (message.method === 'log.entryAdded' && message.params?.level === 'error') errors.push(message.params.text ?? 'Firefox console error');
      });
      logs.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Firefox BiDi connection failed')); });
    });

    let webgpu = Boolean(values.page); // Individual fixtures initialize and report the requested backend themselves.
    const runs = values.page ? [{ page: values.page, backend: values.backend!, params: values.params }] : planGpuPass(['2d-check']).reverse(); // WebGL 2 first, then probe WebGPU on the same localhost origin.
    for (const run of runs) {
      if (run.backend === 'webgpu' && !webgpu) {
        if (values['require-webgpu']) throw new Error('Firefox WebGPU probe did not provide an adapter and device');
        console.log('SKIP Firefox WebGPU: no adapter and device exposed on this runner');
        continue;
      }
      errors.length = 0;
      await command('/url', { url: server.pageUrl(run.page, run.params) });
      const until = performance.now() + timeout * 1000;
      let firstFrame: number | undefined, finished = false, stats: Record<string, unknown> | undefined;
      while (performance.now() < until) {
        const state = await command<FirefoxState | null>('/execute/sync', {
          script: `const s = globalThis.__zorza;
            const backend = s?.backend ?? s?.stats?.backend ?? s?.stats?.gi?.backend;
            return s && { ready: s.ready, error: s.error, frame: s.frame,
              backend: typeof backend === 'string' ? backend : backend?.selected, stats: s.stats };`,
          args: [],
        });
        if (errors.length) throw new Error(errors.join('\n'));
        const frame = checkedFirefoxFrame(state, run.backend);
        if (frame !== undefined) {
          firstFrame ??= frame;
          if (frame - firstFrame >= frames) { stats = state?.stats; finished = true; break; }
        }
        await sleep(100);
      }
      if (!finished) throw new Error(`Firefox ${run.backend} fixture did not advance after readiness`);
      if (values.page) console.log(JSON.stringify({ ok: true, backend: run.backend, stats,
        browser: `Firefox/${browser.capabilities.browserVersion}` }));
      else console.log(`PASS Firefox ${browser.capabilities.browserVersion} ${run.backend} 2d-check`);
      if (run.backend === 'webgl2' && !values.page) {
        webgpu = await command<boolean>('/execute/async', {
          script: `const done = arguments[arguments.length - 1];
            (async () => {
              const adapter = await navigator.gpu?.requestAdapter();
              const device = await adapter?.requestDevice();
              device?.destroy();
              done(Boolean(device));
            })().catch(() => done(false));`,
          args: [],
        });
      }
    }
  } finally {
    socket?.close();
    try { if (session) await request('DELETE', `/session/${session}`); }
    finally { driver.kill(); await server?.close(); }
  }
}

if (import.meta.main) await main();
