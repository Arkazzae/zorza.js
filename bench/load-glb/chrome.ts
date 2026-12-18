// loadGlb in Chrome: what the first load downloads on the worker path and on the calling thread, and where the page's
// thread stalls, split into the lazy code the worker path loads, opening the pack and reading its content, with and
// without Chrome's CPU slowdown (Emulation.setCPUThrottlingRate slows the page's thread; the worker runs at full speed).
// page.ts is bundled by the vendored esbuild as a game would be (minified, code splitting, the production form of the
// engine's modules), and the pack worker entry (src/pack/worker.ts) alone beside it under the name loadGlb asks for.
// Every load opens the page in a fresh browser context (empty cache); the local server counts each file it serves.
// The packs made on the worker and on the calling thread must have equal tables of contents.
//
//   env -u CHROME -u CHROME_FLAGS CHROME_HEADLESS=1 node bench/load-glb/chrome.ts [--reps 3] [--rates 1,4] [--trace] [--sizes-only]
// (no GPU: plain headless Chrome). --trace records one worker-path load at the last rate and prints the longest tasks of
// the page's thread with the events inside them.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { cpus } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants as Z } from 'node:zlib';
import { packCheckFiles } from '../gen/pack-in-browser-check.ts';
import { buildPack } from '../../src/pack/build.ts';
import { connectToChrome } from '../../tools/cdp.ts';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from '../../tools/chrome.ts';
import { productionPlugin } from '../../tools/production.ts';

const { values } = parseArgs({ options: {
  reps: { type: 'string', default: '3' }, rates: { type: 'string', default: '1,4' }, trace: { type: 'boolean', default: false }, 'sizes-only': { type: 'boolean', default: false },
} });
const REPS = Number(values.reps), RATES = values.rates!.split(',').map(Number);
const ROOT = resolve(import.meta.dirname, '../..');
const OUT = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'load-glb-chrome-'));

type Meta = { outputs: Record<string, { bytes: number; inputs: Record<string, { bytesInOutput: number }> }> };
const esbuild = await import(pathToFileURL(join(ROOT, 'bench/.vendor/node_modules/esbuild/lib/main.js')).href) as { build(o: Record<string, unknown>): Promise<{ metafile: Meta }> };
const common = { bundle: true, minify: true, format: 'esm', target: 'es2022', platform: 'browser', logLevel: 'error', metafile: true, plugins: [productionPlugin([ROOT])] };
const pageBuild = await esbuild.build({ ...common, entryPoints: [join(ROOT, 'bench/load-glb/page.ts')], splitting: true, outdir: OUT });
await esbuild.build({ ...common, entryPoints: [join(ROOT, 'src/pack/worker.ts')], outfile: join(OUT, 'worker.ts') });
writeFileSync(join(OUT, 'index.html'), '<!doctype html><meta charset="utf-8"><script type="module" src="page.js"></script>');
const glbs = packCheckFiles().glbs;
const cases: [string, string, string][] = [['room.glb, no options', 'room.glb', ''], ['foliage.glb with compress: [bc]', 'foliage.glb', 'bc']];
for (const [, f, c] of cases) {
  writeFileSync(join(OUT, f), glbs[f]);
  writeFileSync(join(OUT, `${f}.bin`), buildPack([{ file: f, bytes: glbs[f] }], c ? { compress: [c as 'bc'] } : {}).bytes);
}

let served: string[] = [];
const server = createServer((req, res) => {
  const path = decodeURIComponent((req.url ?? '/').replace(/[?#].*$/, '')).replace(/^\/+/, '') || 'index.html';
  let body: Buffer;
  try {
    if (path.includes('..')) throw new Error('outside');
    body = readFileSync(join(OUT, path));
  } catch {
    res.writeHead(404).end();
    return;
  }
  served.push(path);
  const type = path.endsWith('.html') ? 'text/html' : path.endsWith('.glb') || path.endsWith('.bin') ? 'application/octet-stream' : 'text/javascript';
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as { port: number }).port;

const profile = join(OUT, 'profile');
const proc = spawn(CHROME, [...(CHROME_HEADLESS ? ['--headless=new'] : []), '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
  `--user-data-dir=${profile}`, ...CHROME_FLAGS, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const { cdp } = await connectToChrome(proc, profile);
const version = (await cdp.send('Browser.getVersion')).product as string;

interface Got { total: number; phases: Record<string, { ms: number; stall: number }>; toc: string; files: string[]; trace?: TraceEvent[] }
interface TraceEvent { name: string; ph: string; ts: number; dur?: number; pid: number; tid: number; args?: Record<string, any> }

async function load(mode: string, file: string, compress: string, rate: number, trace = false): Promise<Got> {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const events: TraceEvent[] = [];
  let complete: Promise<void> | null = null;
  try {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate }, sessionId);
    if (trace) {
      complete = new Promise((done) => {
        const off = cdp.on((e) => {
          if (e.sessionId !== sessionId) return;
          if (e.method === 'Tracing.dataCollected') events.push(...(e.params.value as TraceEvent[]));
          if (e.method === 'Tracing.tracingComplete') { off(); done(); }
        });
      });
      await cdp.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: {
        includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'v8', 'v8.execute', 'blink.user_timing', '__metadata'],
      } }, sessionId);
    }
    served = [];
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?mode=${mode}&file=${file}${compress ? `&compress=${compress}` : ''}` }, sessionId);
    let r: Record<string, any> = {};
    for (let i = 0; i < 600 && r.result?.type !== 'object'; i++) {
      r = await cdp.send('Runtime.evaluate', { expression: 'window.__done', awaitPromise: true, returnByValue: true }, sessionId, 120000);
      if (r.exceptionDetails) throw new Error(`${mode} ${file}: ${JSON.stringify(r.exceptionDetails).slice(0, 800)}`);
      if (r.result?.type !== 'object') await new Promise((res) => setTimeout(res, 20));
    }
    if (trace) {
      await cdp.send('Tracing.end', {}, sessionId);
      await complete;
    }
    return { ...(r.result.value as Omit<Got, 'files'>), files: [...served], trace: trace ? events : undefined };
  } finally {
    await cdp.send('Target.closeTarget', { targetId });
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }
}

const brotli9 = (b: Buffer): number => {
  const z = Buffer.from(b.toString('utf8').replace(/\/blob\/v[0-9][^/'"`]*\//g, '/blob/v0.0.0/'));
  return brotliCompressSync(z, { params: { [Z.BROTLI_PARAM_QUALITY]: 9, [Z.BROTLI_PARAM_SIZE_HINT]: z.length } }).length;
};
const median = (a: number[]): number => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const fmt = (a: number[]): string => `${median(a).toFixed(1)} (${Math.min(...a).toFixed(1)}..${Math.max(...a).toFixed(1)})`;

/** The code a path downloads: each file's minified and Brotli 9 bytes, and the modules that fill the page-side files. */
function sizes(files: readonly string[]): Record<string, unknown> {
  const code = [...new Set(files.filter((f) => f.endsWith('.js') || f === 'worker.ts'))];
  const each = code.map((f) => { const b = readFileSync(join(OUT, f)); return { f, min: b.length, br: brotli9(b) }; });
  const modules = new Map<string, number>();
  for (const f of code) {
    if (f === 'worker.ts' || f === 'page.js') continue;
    const out = pageBuild.metafile.outputs[relative(ROOT, join(OUT, f))] ?? Object.entries(pageBuild.metafile.outputs).find(([k]) => k.endsWith(`/${f}`))?.[1];
    for (const [input, { bytesInOutput }] of Object.entries(out?.inputs ?? {})) modules.set(input, (modules.get(input) ?? 0) + bytesInOutput);
  }
  return {
    files: each.map((s) => `${s.f} ${s.min} min, ${s.br} br9`),
    total: `${each.reduce((a, s) => a + s.min, 0)} min, ${each.reduce((a, s) => a + s.br, 0)} br9`,
    'page-thread lazy modules (min bytes, page.js left out)': [...modules].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([m, n]) => `${m} ${n}`),
  };
}

/** The longest tasks of the page's thread in `events`, with the events inside each that took 1 ms or more. */
function longTasks(events: readonly TraceEvent[]): unknown[] {
  const main = events.find((e) => e.name === 'thread_name' && e.args?.name === 'CrRendererMain');
  if (main === undefined) return ['no CrRendererMain thread in the trace'];
  const own = events.filter((e) => e.pid === main.pid && e.tid === main.tid && e.ph === 'X' && e.dur !== undefined);
  const tasks = own.filter((e) => e.name === 'RunTask' || e.name === 'ThreadControllerImpl::RunTask').sort((a, b) => b.dur! - a.dur!).slice(0, 4);
  return tasks.map((t) => {
    const inside = own.filter((e) => e !== t && e.ts >= t.ts && e.ts + e.dur! <= t.ts + t.dur! && e.dur! >= 1000);
    const label = (e: TraceEvent): string => {
      const d = e.args?.data ?? e.args ?? {};
      const what = d.url ?? d.fileName ?? d.functionName ?? d.name ?? '';
      return `${e.name}${what ? ` ${String(what).replace(/^.*\//, '')}` : ''}`;
    };
    return { task: `${(t.dur! / 1000).toFixed(1)} ms`, inside: inside.sort((a, b) => a.ts - b.ts).map((e) => `${label(e)} ${(e.dur! / 1000).toFixed(1)} ms`).slice(0, 30) };
  });
}

console.log(`load-glb chrome: ${version}, node ${process.version}, ${cpus()[0]?.model}, reps ${REPS}, rates ${RATES.join(',')}`);
const MODES = ['worker', 'inline', 'chunks', 'open'];
for (const [name, file, compress] of cases) {
  // What the first load downloads, once: the server's count is the same every time.
  const w = await load('worker', file, compress, 1), i = await load('inline', file, compress, 1);
  if (!w.toc || w.toc !== i.toc) throw new Error(`${name}: the worker and the calling thread made different packs`);
  console.log(JSON.stringify({ case: name, 'downloaded, worker path': sizes(w.files), 'downloaded, calling thread': sizes(i.files) }, null, 1));
  if (values['sizes-only']) continue;
  for (const rate of RATES) {
    const rows: Record<string, Record<string, number[]>> = {};
    for (let r = 0; r < REPS; r++) {
      for (const m of r % 2 ? [...MODES].reverse() : MODES) {
        const got = await load(m, file, compress, rate);
        for (const [phase, { ms, stall }] of Object.entries(got.phases)) {
          ((rows[m] ??= {})[`${phase} ms`] ??= []).push(ms);
          (rows[m][`${phase} stall`] ??= []).push(stall);
        }
      }
    }
    const out: Record<string, unknown> = { case: name, 'cpu slowdown': `${rate}x`, units: 'ms, median (min..max); stall = longest 1 ms-timer gap overlapping the phase' };
    for (const [m, cols] of Object.entries(rows)) out[m] = Object.fromEntries(Object.entries(cols).map(([k, v]) => [k, fmt(v)]));
    console.log(JSON.stringify(out, null, 1));
  }
  if (values.trace) {
    const rate = RATES[RATES.length - 1];
    const got = await load('worker', file, compress, rate, true);
    console.log(JSON.stringify({ case: name, trace: `worker path at ${rate}x`, phases: got.phases, 'longest tasks of the page thread': longTasks(got.trace!) }, null, 1));
  }
}
cdp.close();
proc.kill();
server.close();
