// Measures the time to the first picture of the pages bench/first-picture/prepare.ts built, in real Chrome, from
// outside the engine: the probe (probe.ts) stamps the WebGPU and WebGL 2 calls in the page, and DevTools' screencast
// gives the time of each frame the compositor swapped, which is read for the first one that shows the canvas drawn.
//
//   node bench/first-picture/run.ts --site <dir>/site [--out samples.jsonl] [--samples 1] [--warm]
//     [--backends webgpu,webgl2] [--only <regex>] [--modes observe,dcl,submit] [--size 1280x720]
//     [--latency <ms>] [--delay <regex>=<ms>] [--delay-pipeline <ms>] [--timeout 20]
//     [--chrome-flags '<flags added to CHROME_FLAGS>'] [--check] [--base <dir>/site]
//
// --base pairs every load with the same load of another build's site (same pages, same workloads.json): each pair
// runs both, the base first in even samples and last in odd ones, and a table of the pairs follows the medians: wins
// of the site over the base, the medians of both and of the saving, for the first frame's GPU work done and for the
// first presented frame. A run with the same site as both is the A/A noise.
//
// --check is the readiness check: every page on every backend is loaded once with a screenshot taken when the rule of
// --modes (default for the check: submit) says the picture is ready, and the run fails (exit 1) on any screenshot that
// does not show the settled picture, on a page whose engine started another backend, and on any page error.
// `--check --modes dcl` is its failing control: the readiness of the 0.7.2 playground check, which shot too early.
//
// Each sample starts Chrome with a fresh profile and a fresh Mesa shader cache (MESA_SHADER_CACHE_DIR in the profile),
// so the GPU shader caches are cold; --warm loads the page once more in a new tab of the same browser (warm caches,
// the HTTP cache still disabled). Modes:
//   observe  nothing but the probe and the screencast;
//   dcl      a screenshot taken when the document's module scripts have run (DOMContentLoaded): the readiness of the
//            0.7.2 playground check, whose "Running" came when the example's module had been evaluated;
//   submit   a screenshot taken as soon as the engine has submitted its first canvas frame: a readiness flag set
//            when the first engine.frame() returns.
// --latency adds that many milliseconds to every request (Network.emulateNetworkConditions); --delay holds back the
// files whose path matches <regex> in the server, and --delay-pipeline each asynchronous pipeline compilation in the
// page: both make a late first frame on purpose.
//
// Prints a table of medians per page, backend and cache, and writes every sample as one JSON line to --out.
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, stat, appendFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { removeProfile, startChrome, stopChrome, type Cdp } from '../../tools/cdp.ts';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from '../../tools/chrome.ts';
import { decodePng } from '../../tools/png.ts';
import { classify, median, probeScript, scriptRounds, type Picture, type ProbeOptions, type Region, type Resource } from './probe.ts';
import type { Workload } from './prepare.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.json': 'application/json', '.wasm': 'application/wasm',
};

/** A static server of `root` that sends nothing from cache and holds back the paths `delay` matches. */
async function serve(root: string, delay: { pattern: RegExp; ms: number } | null): Promise<{ server: Server; port: number }> {
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname)).replace(/^([/\\])+/, '');
    const file = join(root, path);
    if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
    try {
      const bytes = await readFile(file);
      if (delay?.pattern.test(path)) await sleep(delay.ms);
      response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store', 'content-length': bytes.length });
      response.end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>(go => server.listen(0, '127.0.0.1', go));
  return { server, port: (server.address() as { port: number }).port };
}

/** A screenshot or screencast frame: page time (ms from navigation start) and what the canvas showed (classify). */
interface Seen { at: number; shows: 'picture' | 'blank' | 'other' }

/** `picture` resampled to width × height, nearest pixel. */
function resample(picture: Picture, width: number, height: number): Picture {
  if (picture.width === width && picture.height === height) return picture;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = Math.min(picture.width - 1, Math.floor((x + 0.5) * picture.width / width)), sy = Math.min(picture.height - 1, Math.floor((y + 0.5) * picture.height / height));
      rgb.set(picture.rgb.subarray((sy * picture.width + sx) * 3, (sy * picture.width + sx) * 3 + 3), (y * width + x) * 3);
    }
  }
  return { width, height, rgb };
}

/** One load of one page. Times are page milliseconds from navigation start; null where it did not happen. */
export interface Sample {
  workload: string; backend: string; mode: string; cache: 'cold' | 'warm'; latency: number;
  /** 'site' or, with --base, 'base'; the sample number pairs them. */
  tree?: 'site' | 'base'; sample?: number;
  engine: 'webgpu' | 'webgl2' | null;
  t: Record<string, number>;
  /** The first screencast frame that shows the settled picture, and the first that shows anything but the background. */
  presented: number | null;
  changed: number | null;
  shot: { rule: string; requested: number; taken: number; shows: Seen['shows'] } | null;
  rounds: { count: number; files: number[]; ends: number[] };
  resources: { name: string; start: number; end: number; bytes: number }[];
  sync: Record<string, { ms: number; count: number }>;
  async: Record<string, { first: number; last: number; ms: number; count: number }>;
  frames: { submit: number; gpuDone: number | null }[];
  pipelines: { label: string; start: number; end: number }[];
  longTasks: { start: number; duration: number }[];
  screencast: Seen[];
  /** What drew the page, read after the measurement on a canvas of its own: WebGL 2's unmasked renderer, and the WebGPU adapter when the page has one. */
  renderer: { webgl2: string | null; webgpu: string | null };
  errors: string[];
}

/** Read in the page after the measurement, so the engine's own context and timing are untouched. */
const RENDERER_PROBE = `(async () => {
  const gl = document.createElement('canvas').getContext('webgl2');
  const webgl2 = gl ? String(gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)) : null;
  gl?.getExtension('WEBGL_lose_context')?.loseContext();
  let webgpu = null;
  const adapter = navigator.gpu ? await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }) : null;
  if (adapter) {
    const i = adapter.info ?? {};
    webgpu = [i.vendor, i.architecture, i.description].filter(Boolean).join(' ') + ((i.isFallbackAdapter ?? adapter.isFallbackAdapter) ? ' (fallback adapter)' : '');
  }
  return JSON.stringify({ webgl2, webgpu });
})()`;

/**
 * The renderer named if it draws on the CPU (llvmpipe, softpipe, SwiftShader or a WebGPU fallback adapter), else null.
 * Times taken on one say nothing about the GPU: `--use-angle=gl` under Xvfb gives llvmpipe on the bench host.
 */
export function softwareRenderer(renderer: Sample['renderer']): string | null {
  for (const name of [renderer.webgl2, renderer.webgpu]) {
    if (name !== null && /llvmpipe|softpipe|swiftshader|fallback adapter/i.test(name)) return name;
  }
  return null;
}

interface Load { cdp: Cdp; workload: Workload; url: string; options: ProbeOptions; mode: string; width: number; height: number; latency: number; timeoutMs: number }

/** Opens a tab, loads the page under the probe and the screencast, and reads what happened. */
async function load({ cdp, workload, url, options, mode, width, height, latency, timeoutMs }: Load): Promise<Omit<Sample, 'workload' | 'backend' | 'mode' | 'cache' | 'latency'>> {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const session = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId as string;
  const send = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> => cdp.send(method, params, session, 15000);
  const errors: string[] = [];
  const frames: { wall: number; png: Buffer; meta: any }[] = [];
  const shots: { rule: string; requestedWall: number; takenWall: number; png: Buffer }[] = [];
  let shooting: Promise<void> | null = null;
  const off = cdp.on(message => {
    if (message.sessionId !== session) return;
    const p = message.params ?? {};
    if (message.method === 'Page.screencastFrame') {
      frames.push({ wall: p.metadata.timestamp * 1000, png: Buffer.from(p.data, 'base64'), meta: p.metadata });
      void cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }, session).catch(() => {});
    } else if (message.method === 'Runtime.bindingCalled' && p.name === '__fpShoot') {
      const requestedWall = Date.now();
      shooting = cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 0.25 } }, session, 15000)
        .then(r => { shots.push({ rule: p.payload, requestedWall, takenWall: Date.now(), png: Buffer.from(r.data, 'base64') }); }, e => { errors.push(`screenshot: ${e.message}`); });
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(String(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text).slice(0, 500));
    } else if (message.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
      errors.push(p.args.map((a: any) => a.value ?? a.description ?? '').join(' ').slice(0, 500));
    }
  });
  try {
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Network.setCacheDisabled', { cacheDisabled: true });
    if (latency > 0) await send('Network.emulateNetworkConditions', { offline: false, latency, downloadThroughput: -1, uploadThroughput: -1 });
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await send('Runtime.addBinding', { name: '__fpShoot' });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: probeScript(options) });
    await send('Page.startScreencast', { format: 'png', maxWidth: Math.round(width / 4), maxHeight: Math.round(height / 4), everyNthFrame: 1 });
    await send('Page.navigate', { url });
    const evaluate = async (expression: string): Promise<any> => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true });
      return r.exceptionDetails ? undefined : r.result.value;
    };
    // Done once the first canvas frame's GPU work has finished and a second has passed (longer than Chrome holds the
    // previous page's paint after a navigation, 500 ms), or after the timeout; then a little longer.
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await sleep(50);
      const gpuDone = await evaluate('globalThis.__fp?.t.frameGpuDone ?? null').catch(() => null);
      if (gpuDone !== null && gpuDone !== undefined && Date.now() > deadline - timeoutMs + 1000) {
        await sleep(400);
        break;
      }
      if (Date.now() > deadline) { errors.push(`no canvas frame finished within ${timeoutMs / 1000} s`); break; }
    }
    await shooting;
    await send('Page.stopScreencast').catch(() => {});
    // The settled picture, which every frame before it is compared with.
    const reference = decodePng(Buffer.from((await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 0.25 } })).data, 'base64'));
    const read = await evaluate(`JSON.stringify({
      fp: globalThis.__fp ?? null, origin: performance.timeOrigin,
      resources: performance.getEntriesByType('resource').map(r => ({ name: r.name, initiatorType: r.initiatorType, startTime: r.startTime, responseEnd: r.responseEnd, transferSize: r.transferSize })),
      canvas: (() => { let best = null, area = 0; for (const c of document.querySelectorAll('canvas')) { const r = c.getBoundingClientRect(); if (r.width * r.height > area) { area = r.width * r.height; best = { x: r.x, y: r.y, width: r.width, height: r.height }; } } return best; })(),
    })`);
    if (typeof read !== 'string') throw new Error('the page could not be read after loading');
    const { fp, origin, resources, canvas } = JSON.parse(read) as { fp: any; origin: number; resources: Resource[]; canvas: Region | null };
    if (!fp) throw new Error('the probe did not run in the page');
    const region = canvas ?? { x: 0, y: 0, width, height };
    const scale = reference.width / width;
    const where = { x: region.x * scale, y: region.y * scale, width: region.width * scale, height: region.height * scale };
    const look = (png: Buffer): Seen['shows'] => classify(resample(decodePng(png), reference.width, reference.height), reference, where, workload.background);
    const screencast: Seen[] = frames.map(f => ({ at: round(f.wall - origin), shows: look(f.png) })).filter(s => s.at >= 0);
    // Nothing of the scene exists before the engine's first canvas frame: an opaque canvas still black can match a
    // dark picture, so the first presented frame is the first picture from that submit on.
    const presented = screencast.find(s => s.shows === 'picture' && s.at >= (fp.t.frameSubmit ?? Infinity))?.at ?? null;
    const changed = screencast.find(s => s.shows !== 'blank')?.at ?? null;
    // A screenshot finished before the first canvas frame was submitted cannot hold it, whatever an opaque canvas looks like.
    const shotShows = (taken: number, png: Buffer): Seen['shows'] => { const shows = look(png); return shows === 'picture' && !(taken >= (fp.t.frameSubmit ?? Infinity)) ? 'other' : shows; };
    const shot = shots[0] ? { rule: shots[0].rule, requested: round(shots[0].requestedWall - origin), taken: round(shots[0].takenWall - origin), shows: shotShows(shots[0].takenWall - origin, shots[0].png) } : null;
    const rounds = scriptRounds(resources);
    const rendererRead = await send('Runtime.evaluate', { expression: RENDERER_PROBE, awaitPromise: true, returnByValue: true });
    if (rendererRead.exceptionDetails || typeof rendererRead.result.value !== 'string') throw new Error('the renderer could not be read');
    const renderer = JSON.parse(rendererRead.result.value) as Sample['renderer'];
    return {
      engine: fp.t.canvasTexture !== undefined ? 'webgpu' : fp.t.webgl2Context !== undefined ? 'webgl2' : null,
      t: Object.fromEntries(Object.entries(fp.t as Record<string, number>).map(([k, v]) => [k, round(v)])),
      presented, changed, shot,
      rounds: { count: rounds.length, files: rounds.map(r => r.length), ends: rounds.map(r => round(Math.max(...r.map(x => x.responseEnd)))) },
      resources: resources.map(r => ({ name: r.name.replace(/^https?:\/\/[^/]+\//, ''), start: round(r.startTime), end: round(r.responseEnd), bytes: r.transferSize })),
      sync: fp.sync, async: fp.async, frames: fp.frames, pipelines: fp.pipelines, longTasks: fp.longTasks, screencast, renderer, errors,
    };
  } finally {
    off();
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

const round = (v: number): number => Math.round(v * 10) / 10;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      site: { type: 'string' }, out: { type: 'string' }, samples: { type: 'string', default: '1' }, warm: { type: 'boolean', default: false },
      backends: { type: 'string', default: 'webgpu,webgl2' }, only: { type: 'string' }, modes: { type: 'string', default: 'observe' },
      size: { type: 'string', default: '1280x720' }, latency: { type: 'string', default: '0' }, delay: { type: 'string' },
      'delay-pipeline': { type: 'string', default: '0' }, timeout: { type: 'string', default: '20' }, 'chrome-flags': { type: 'string', default: '' },
      check: { type: 'boolean', default: false }, base: { type: 'string' },
    },
  });
  if (!values.site) throw new Error('--site <dir> is required (the site/ that prepare.ts wrote)');
  const site = resolve(values.site);
  const { workloads } = JSON.parse(await readFile(join(site, 'workloads.json'), 'utf8')) as { workloads: Workload[] };
  const only = values.only ? new RegExp(values.only) : null;
  const chosen = workloads.filter(w => !only || only.test(w.name));
  const backends = values.backends!.split(',');
  const modes = values.check && values.modes === 'observe' ? ['submit'] : values.modes!.split(',');
  if (values.check && (modes.length !== 1 || modes[0] === 'observe')) throw new Error('--check takes one capture rule in --modes: submit or dcl');
  const samples = Number(values.samples);
  if (!Number.isSafeInteger(samples) || samples < 1) throw new Error('--samples must be a positive integer');
  if (!chosen.length) throw new Error('No first-picture workload matched the selection');
  const latency = Number(values.latency);
  const [width, height] = values.size!.split('x').map(Number);
  const delayMatch = values.delay ? /^(.*)=(\d+)$/.exec(values.delay) : null;
  if (values.delay && !delayMatch) throw new Error('--delay must be <regex>=<ms>');
  const delay = delayMatch ? { pattern: new RegExp(delayMatch[1]), ms: Number(delayMatch[2]) } : null;
  if (!(await stat(site).catch(() => null))?.isDirectory()) throw new Error(`${site} does not exist`);
  const { server, port } = await serve(site, delay);
  const base = values.base ? await serve(resolve(values.base), delay) : null;
  const out = values.out ? resolve(values.out) : null;
  if (out) await writeFile(out, '');
  const all: Sample[] = [];
  try {
    for (let sample = 0; sample < samples; sample++) {
      for (const workload of chosen) {
        for (const backend of backends) {
          for (const mode of modes) for (const tree of base === null ? ['site'] as const : sample % 2 === 0 ? ['base', 'site'] as const : ['site', 'base'] as const) {
            const options: ProbeOptions = { noWebGpu: backend === 'webgl2', shootAt: mode === 'observe' ? 'none' : mode as ProbeOptions['shootAt'], delayPipelineMs: Number(values['delay-pipeline']) };
            const profile = await mkdtemp(join(tmpdir(), 'zorza-first-picture-'));
            const args = [
              ...(CHROME_HEADLESS ? ['--headless=new'] : []), '--remote-debugging-port=0', `--user-data-dir=${profile}`,
              '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-sync',
              '--disable-component-update', '--password-store=basic', '--use-mock-keychain', '--hide-scrollbars', '--mute-audio',
              `--window-size=${width},${height}`, '--force-device-scale-factor=1', ...CHROME_FLAGS, ...values['chrome-flags']!.split(' ').filter(f => f !== ''), 'about:blank',
            ];
            const env = { ...process.env, MESA_SHADER_CACHE_DIR: join(profile, 'mesa-shader-cache') };
            let chrome: Awaited<ReturnType<typeof startChrome>> | null = null;
            try {
              chrome = await startChrome(() => spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'], env }), profile);
              for (const cache of values.warm ? ['cold', 'warm'] as const : ['cold'] as const) {
                const url = `http://127.0.0.1:${tree === 'base' ? base!.port : port}/${workload.page}`;
                let result: Sample;
                try {
                  result = { workload: workload.name, backend, mode, cache, latency, tree, sample, ...await load({ cdp: chrome.cdp, workload, url, options, mode, width, height, latency, timeoutMs: Number(values.timeout) * 1000 }) };
                } catch (error) {
                  result = { workload: workload.name, backend, mode, cache, latency, tree, sample, engine: null, t: {}, presented: null, changed: null, shot: null, rounds: { count: 0, files: [], ends: [] }, resources: [], sync: {}, async: {}, frames: [], pipelines: [], longTasks: [], screencast: [], renderer: { webgl2: null, webgpu: null }, errors: [(error as Error).message] };
                }
                all.push(result);
                if (out) await appendFile(out, `${JSON.stringify(result)}\n`);
                process.stderr.write(`${line(result)}\n`);
                const software = softwareRenderer(result.renderer);
                if (software !== null) throw new Error(`${workload.name} on ${backend} drew on ${software}, a software renderer; its times are void. Draw with the runner's CHROME_FLAGS (--use-angle=vulkan), not --use-angle=gl.`);
              }
            } finally {
              if (chrome) await stopChrome(chrome.proc, profile, chrome.cdp, 3000);
              await removeProfile(profile);
            }
          }
        }
      }
    }
  } finally {
    server.close();
    base?.server.close();
  }
  const renderers = [...new Set(all.map(s => `${s.backend}: WebGL 2 ${s.renderer.webgl2 ?? '-'}; WebGPU ${s.renderer.webgpu ?? '-'}`))];
  process.stdout.write(`renderers: ${renderers.join(' | ')}\n${table(all)}\n`);
  if (base !== null) process.stdout.write(`${pairTable(all)}\n`);
  if (values.check) {
    const problems = checkProblems(all);
    process.stdout.write(problems.length === 0 ? `first-picture check: ${all.length} loads, every screenshot shows the picture\n`
      : `first-picture check FAILED, ${problems.length} of ${all.length} loads:\n${problems.map(p => `  ${p}`).join('\n')}\n`);
    return problems.length === 0 ? 0 : 1;
  }
  return all.some(s => s.errors.length > 0 || s.engine !== s.backend) ? 1 : 0;
}

/**
 * What the readiness check fails on, one line per load: an error, an engine on another backend than asked, no
 * screenshot, or a screenshot that does not show the settled picture (blank, or a canvas not drawn yet).
 */
export function checkProblems(samples: readonly Pick<Sample, 'workload' | 'backend' | 'cache' | 'engine' | 'shot' | 'errors'>[]): string[] {
  if (!samples.length) return ['No first-picture loads were measured'];
  const out: string[] = [];
  for (const s of samples) {
    const where = `${s.workload} on ${s.backend} (${s.cache})`;
    if (s.errors.length > 0) out.push(`${where}: ${s.errors[0]}`);
    else if (s.engine !== s.backend) out.push(`${where}: the engine started ${s.engine ?? 'no backend'}`);
    else if (s.shot === null) out.push(`${where}: no screenshot was taken`);
    else if (s.shot.shows !== 'picture') out.push(`${where}: the screenshot asked for at ${s.shot.requested} ms (rule ${s.shot.rule}) shows ${s.shot.shows === 'blank' ? 'only the page' : 'no finished frame'}`);
  }
  return out;
}

/** One sample in a line, for the log. */
function line(s: Sample): string {
  const f = (v: number | null | undefined): string => v === null || v === undefined ? '-' : v.toFixed(0);
  const shot = s.shot ? ` shot(${s.shot.rule}) asked ${f(s.shot.requested)} taken ${f(s.shot.taken)} ${s.shot.shows}` : '';
  return `${s.workload} ${s.backend}/${s.engine ?? '?'} ${s.mode} ${s.cache}: dcl ${f(s.t.domContentLoaded)} submit ${f(s.t.frameSubmit)} gpu ${f(s.t.frameGpuDone)} fcp ${f(s.t['first-contentful-paint'])} changed ${f(s.changed)} presented ${f(s.presented)} rounds ${s.rounds.count}${shot}${s.errors.length ? ` errors: ${s.errors.join(' | ').slice(0, 300)}` : ''}`;
}

/**
 * The pairs of a --base run, per page, backend, mode and cache: how many the site won (a lower time), and the medians
 * of the base, the site and the saving (base − site), for the first frame's GPU work done and the first presented frame.
 */
export function pairTable(samples: readonly Sample[]): string {
  const groups = new Map<string, { base: Map<number, Sample>; site: Map<number, Sample> }>();
  for (const s of samples) {
    const key = `${s.workload}|${s.backend}|${s.mode}|${s.cache}`;
    if (s.errors.length || s.engine !== s.backend) continue;
    const g = groups.get(key) ?? { base: new Map(), site: new Map() };
    groups.set(key, g);
    (s.tree === 'base' ? g.base : g.site).set(s.sample ?? 0, s);
  }
  const f = (v: number | null): string => v === null ? '-' : v.toFixed(0);
  const rows = ['| Page | Backend | Mode | Cache | Pairs | GPU done: wins | base | site | saving | Presented: wins | base | site | saving |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  for (const [key, g] of groups) {
    const pairs = [...g.site].flatMap(([n, s]) => { const b = g.base.get(n); return b ? [[b, s] as const] : []; });
    const cells = (pick: (s: Sample) => number | null | undefined): string => {
      const both = pairs.flatMap(([b, s]) => { const x = pick(b), y = pick(s); return typeof x === 'number' && typeof y === 'number' ? [[x, y] as const] : []; });
      const wins = both.filter(([x, y]) => y < x).length;
      return `${wins}/${both.length} | ${f(median(both.map(([x]) => x)))} | ${f(median(both.map(([, y]) => y)))} | ${f(median(both.map(([x, y]) => x - y)))}`;
    };
    rows.push(`| ${key.split('|').join(' | ')} | ${pairs.length} | ${cells(s => s.t.frameGpuDone)} | ${cells(s => s.presented)} |`);
  }
  return rows.join('\n');
}

/** Medians per page, backend, mode and cache (and build, with --base). */
export function table(samples: readonly Sample[]): string {
  const groups = new Map<string, Sample[]>();
  for (const s of samples) {
    const key = `${s.workload}|${s.backend}|${s.mode}|${s.cache}${s.tree === 'base' ? ' (base)' : ''}`;
    groups.set(key, [...groups.get(key) ?? [], s]);
  }
  const f = (v: number | null): string => v === null ? '-' : v.toFixed(0);
  const rows = ['| Page | Backend | Mode | Cache | n | Rounds | Scripts end | DCL | Adapter+device end | Pipelines end | First submit | GPU done | FCP | Presented | Shot asked | Shot taken | Blank shots |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  for (const [key, list] of groups) {
    const [workload, backend, mode, cache] = key.split('|');
    const m = (pick: (s: Sample) => number | null | undefined): string => f(median(list.map(pick)));
    const blank = list.filter(s => s.shot && s.shot.shows !== 'picture').length;
    const shots = list.filter(s => s.shot).length;
    rows.push(`| ${workload} | ${backend}${list.some(s => s.engine !== backend) ? ' (engine differs)' : ''} | ${mode} | ${cache} | ${list.length} | ${m(s => s.rounds.count)} | ${m(s => s.rounds.ends.at(-1))} | ${m(s => s.t.domContentLoaded)} | ${m(s => s.async.requestDevice?.last ?? s.t.webgl2Context)} | ${m(s => Math.max(s.async.createRenderPipelineAsync?.last ?? 0, s.async.createComputePipelineAsync?.last ?? 0) || null)} | ${m(s => s.t.frameSubmit)} | ${m(s => s.t.frameGpuDone)} | ${m(s => s.t['first-contentful-paint'])} | ${m(s => s.presented)} | ${shots ? m(s => s.shot?.requested) : '-'} | ${shots ? m(s => s.shot?.taken) : '-'} | ${shots ? `${blank}/${shots}` : '-'} |`);
  }
  return rows.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
