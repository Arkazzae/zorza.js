// Minimal-app size comparison: the same scene (a metallic ball over a floor, a shadowing sun, sky/ground ambient,
// tone mapping, a camera, resize) written for Zorza.js and for three.js, Babylon.js and PlayCanvas the way each
// recommends (bench/size/apps), bundled alike with the vendored esbuild (ESM, code splitting, minified, tree-shaken),
// opened in Chrome on each backend, and measured as what the page downloads until it has drawn FRAMES frames (from the
// browser's own requests: tools/bench/size.ts) and its JS heap after a forced garbage collection.
//
//   node tools/size.ts [--frames 30] [--out bench/.runs/size] [--only zorza,three-webgpu,...]
//
// Needs bench/.vendor (sh bench/fetch-vendors.sh). Linux needs the CHROME settings of docs/development/gpu-testing.md.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from './chrome.ts';
import { connectToChrome } from './cdp.ts';
import { countStart, sizeTable, type SizeRow } from './bench/size.ts';
import { errorCodesPlugin } from './error-codes.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = join(ROOT, 'bench', '.vendor');
const APPS = join(ROOT, 'bench', 'size', 'apps');

/** The apps: an id, its entry, the backends it runs, and build-time constants. */
const APP_LIST: readonly { id: string; engine: string; entry: string; backends: readonly ('webgpu' | 'webgl2')[] }[] = [
  { id: 'zorza', engine: 'Zorza.js', entry: 'zorza.ts', backends: ['webgpu', 'webgl2'] },
  { id: 'three-webgpu', engine: 'three.js', entry: 'three-webgpu.ts', backends: ['webgpu'] },
  { id: 'three-webgl', engine: 'three.js', entry: 'three-webgl.ts', backends: ['webgl2'] },
  { id: 'babylon-webgpu', engine: 'Babylon.js', entry: 'babylon-webgpu.ts', backends: ['webgpu'] },
  { id: 'babylon-webgl', engine: 'Babylon.js', entry: 'babylon-webgl.ts', backends: ['webgl2'] },
  { id: 'playcanvas-webgpu', engine: 'PlayCanvas', entry: 'playcanvas-webgpu.ts', backends: ['webgpu'] },
  { id: 'playcanvas-webgl', engine: 'PlayCanvas', entry: 'playcanvas-webgl.ts', backends: ['webgl2'] },
];

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<link rel="icon" href="data:,">
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #000 } canvas { display: block; width: 100%; height: 100% }</style>
<canvas></canvas>
<script type="module" src="./app.js"></script>
</html>
`;

async function build(out: string, ids: readonly string[]): Promise<void> {
  const esbuild = await import(pathToFileURL(join(VENDOR, 'node_modules/esbuild/lib/main.js')).href) as {
    build(o: Record<string, unknown>): Promise<{ warnings: { text: string }[] }>;
  };
  const vendor = {
    name: 'vendor',
    setup(b: { onResolve(o: { filter: RegExp }, cb: (a: { path: string; kind: string; pluginData?: unknown }) => unknown): void; resolve(p: string, o: Record<string, unknown>): Promise<unknown> }) {
      b.onResolve({ filter: /^(three|@babylonjs\/|playcanvas)/ }, (a) => (a.pluginData === 'vendor' ? undefined : b.resolve(a.path, { resolveDir: VENDOR, kind: a.kind, pluginData: 'vendor' })));
    },
  };
  for (const app of APP_LIST.filter((a) => ids.includes(a.id))) {
    const dir = join(out, app.id);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const res = await esbuild.build({
      entryPoints: { app: join(APPS, app.entry) }, outdir: dir, entryNames: '[name]', chunkNames: 'chunks/[name]-[hash]', absWorkingDir: ROOT,
      bundle: true, splitting: true, format: 'esm', minify: true, treeShaking: true, target: 'es2022', platform: 'browser', legalComments: 'none',
      conditions: ['production'], define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent', metafile: true,
      // Zorza's modules as the package ships them: error messages coded (tools/error-codes.ts).
      plugins: [vendor, errorCodesPlugin([ROOT])],
    }) as { warnings: { text: string }[]; metafile: unknown };
    for (const w of res.warnings) console.warn(`size: ${app.id}: ${w.text}`);
    await writeFile(join(dir, 'index.html'), PAGE);
    await writeFile(join(dir, 'meta.json'), JSON.stringify(res.metafile));
  }
}

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };

async function measure(out: string, ids: readonly string[], frames: number): Promise<SizeRow[]> {
  const server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    try {
      const body = await readFile(join(out, path));
      res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const rows: SizeRow[] = [];
  try {
    for (const app of APP_LIST.filter((a) => ids.includes(a.id))) {
      for (const backend of app.backends) {
        // A fresh browser per run: nothing cached, and a WebGL 2 row on Linux takes ANGLE's GL path (tools/chrome.ts).
        const flags = backend === 'webgl2' ? CHROME_FLAGS.map((f) => (f === '--use-angle=vulkan' ? '--use-angle=gl' : f)) : [...CHROME_FLAGS];
        const profile = await mkdtemp(join(tmpdir(), 'zorza-size-'));
        const proc = spawn(CHROME, [...(CHROME_HEADLESS ? ['--headless=new'] : []), '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
          '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--window-size=1280,720', ...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
        try {
          const { cdp } = await connectToChrome(proc, profile);
          const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
          const sessionId = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
          const urls: string[] = [];
          cdp.on((e: { method: string; sessionId?: string; params: { request?: { url: string } } }) => {
            if (e.sessionId === sessionId && e.method === 'Network.requestWillBeSent' && e.params.request) urls.push(e.params.request.url);
          });
          await cdp.send('Network.enable', {}, sessionId);
          await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, sessionId);
          await cdp.send('Page.enable', {}, sessionId);
          const base = `http://127.0.0.1:${port}/${app.id}/`;
          await cdp.send('Page.navigate', { url: `${base}index.html?backend=${backend}` }, sessionId);
          const evaluate = async (expression: string): Promise<unknown> => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result?.value;
          interface PageState { frames: number; backend: string; error: string | null }
          let state = null as PageState | null;
          for (let i = 0; i < 600; i++) {
            state = await evaluate('globalThis.__size ?? null') as PageState | null;
            if (state?.error) throw new Error(`${app.id} ${backend}: ${state.error}`);
            if (state && state.frames >= frames) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!state || state.frames < frames) throw new Error(`${app.id} ${backend}: drew ${state?.frames ?? 0} frames in 60 s`);
          if (state.backend !== backend) throw new Error(`${app.id}: asked for ${backend}, ran ${state.backend}`);
          await cdp.send('HeapProfiler.enable', {}, sessionId);
          await cdp.send('HeapProfiler.collectGarbage', {}, sessionId);
          const heap = (await cdp.send('Runtime.getHeapUsage', {}, sessionId)) as { usedSize: number };
          // A picture of what it drew, for a reader to check the apps draw the same scene.
          const shot = (await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)) as { data: string };
          await mkdir(join(out, '..', 'shots'), { recursive: true });
          await writeFile(join(out, '..', 'shots', `${app.id}-${backend}.png`), Buffer.from(shot.data, 'base64'));
          const start = countStart(urls, base, 'index.html', (p) => {
            try { return readFileSync(join(out, app.id, p)); } catch { return null; }
          });
          rows.push({ engine: app.engine, backend, start, heap: heap.usedSize, frames: state.frames });
          console.log(`size: ${app.id} ${backend}: ${start.files.length} files, ${start.min} min, ${start.gzip} gzip, ${start.brotli} brotli, heap ${heap.usedSize}${start.external.length ? `, external ${start.external.join(' ')}` : ''}`);
        } finally {
          proc.kill('SIGKILL');
          await rm(profile, { recursive: true, force: true });
        }
      }
    }
  } finally {
    server.close();
  }
  return rows;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { frames: { type: 'string', default: '30' }, out: { type: 'string', default: join(ROOT, 'bench', '.runs', 'size') }, only: { type: 'string' } } });
  const ids = values.only ? values.only.split(',') : APP_LIST.map((a) => a.id);
  const out = resolve(values.out!);
  const apps = join(out, 'apps');
  await build(apps, ids);
  const rows = await measure(apps, ids, Number(values.frames));
  const chrome = await new Promise<string>((r) => { const p = spawn(CHROME, ['--version']); let s = ''; p.stdout.on('data', (d) => { s += d; }); p.on('close', () => r(s.trim())); p.on('error', () => r('unknown')); });
  await writeFile(join(out, 'report.json'), JSON.stringify({ chrome, frames: Number(values.frames), rows }, null, 2));
  await writeFile(join(out, 'report.md'), `# Minimal-app downloads\n\n${chrome}. Bytes a page downloads until it has drawn ${values.frames} frames (each file once; gzip -9, brotli 11), and the JS heap after a forced collection.\n\n${sizeTable(rows)}`);
  console.log(sizeTable(rows));
}

main().catch((e: unknown) => { console.error(e); process.exit(1); });
