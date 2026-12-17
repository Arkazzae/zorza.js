// Minimal-app size comparison: the same scene (a metallic ball over a floor, a shadowing sun, sky/ground ambient,
// tone mapping, a camera, resize) written for Zorza.js and for three.js, Babylon.js and PlayCanvas the way each
// recommends (bench/size/apps), bundled alike (ESM, code splitting, tree-shaken, minified by the vendored esbuild),
// opened in Chrome on each backend, and measured as what the page downloads until it has drawn FRAMES frames (from the
// browser's own requests: tools/bench/size.ts) and its JS heap after a forced garbage collection.
//
// The package ships one module per file, so an application's bundler decides its chunks, and bundlers differ: esbuild
// makes a chunk for every distinct set of entries that reach a module; Rollup and Rolldown also know what a dynamic
// import's page has loaded already, and make far fewer. `--bundler` picks which to build with, and every engine is
// built by the same one:
//
//   vite      a `vite build` of the page with Vite's defaults (the pinned Vite and Rolldown of tools/check-package.ts,
//             whose start ceiling this agrees with): what an application built with Vite downloads today;
//   rollup    Rollup's chunks, each minified by esbuild: Vite 7's pipeline;
//   esbuild   esbuild alone: its chunks, its minifier.
//
//   node tools/size.ts [--frames 30] [--out bench/.runs/size] [--only zorza,three-webgpu,...] [--bundler esbuild|rollup|vite, or several with commas] [--package <dir>] [--build-only]
//
// --package <dir> builds Zorza's apps against a package that tools/build-package.ts built, the files users install,
// in place of the sources: each import of src/ or shaders/ takes the package's production file, with the package's
// sideEffects, as a bundler resolving `zorzajs` would.
// --build-only builds the apps and stops: no browser, no table.
//
// Needs bench/.vendor (sh bench/fetch-vendors.sh). Linux needs the CHROME settings of docs/development/gpu-testing.md.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, relative, resolve, sep } from 'node:path';
import timers from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from './chrome.ts';
import { connectToChrome, type Cdp } from './cdp.ts';
import { countStart, sizeTable, type Bundler, type SizeRow } from './bench/size.ts';
import { resolveWebGlFlags } from './bench/webgl-angle.ts';
import { stripFile } from './build.ts';
import { ROLLDOWN_VERSION, VITE_VERSION } from './check-package.ts';
import { commentIndex, productionModule, productionPlugin } from './production.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = join(ROOT, 'bench', '.vendor');
/** Where the vendored packages really are (a worktree's bench/.vendor may be a link). */
const VENDOR_REAL = existsSync(VENDOR) ? realpathSync(VENDOR) : VENDOR;
const APPS = join(ROOT, 'bench', 'size', 'apps');

/** The apps: an id, its entry, the backends it runs, and build-time constants. */
const APP_LIST: readonly { id: string; engine: string; entry: string; backends: readonly ('webgpu' | 'webgl2')[] }[] = [
  { id: 'zorza', engine: 'Zorza.js', entry: 'zorza.ts', backends: ['webgpu', 'webgl2'] },
  { id: 'zorza-2d', engine: 'Zorza.js 2D', entry: 'zorza-2d.ts', backends: ['webgpu', 'webgl2'] },
  { id: 'zorza-volume', engine: 'Zorza.js volume and edit', entry: 'zorza-volume.ts', backends: ['webgpu', 'webgl2'] },
  { id: 'three-webgpu', engine: 'three.js', entry: 'three-webgpu.ts', backends: ['webgpu'] },
  { id: 'three-webgl', engine: 'three.js', entry: 'three-webgl.ts', backends: ['webgl2'] },
  { id: 'babylon-webgpu', engine: 'Babylon.js', entry: 'babylon-webgpu.ts', backends: ['webgpu'] },
  { id: 'babylon-webgl', engine: 'Babylon.js', entry: 'babylon-webgl.ts', backends: ['webgl2'] },
  { id: 'playcanvas-webgpu', engine: 'PlayCanvas', entry: 'playcanvas-webgpu.ts', backends: ['webgpu'] },
  { id: 'playcanvas-webgl', engine: 'PlayCanvas', entry: 'playcanvas-webgl.ts', backends: ['webgl2'] },
];

const page = (script: string): string => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<link rel="icon" href="data:,">
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #000 } canvas { display: block; width: 100%; height: 100% }</style>
<canvas></canvas>
<script type="module" src="${script}"></script>
</html>
`;
const PAGE = page('./app.js');
/** The built package the apps import (--package), or null for the sources. */
let PACKAGE: string | null = null;
/** The package's production file for a source of src/ or shaders/, or null when the apps build from the sources. */
const inPackage = (abs: string): string | null => {
  if (PACKAGE === null) return null;
  const rel = relative(ROOT, abs).split(sep).join('/');
  return /^(src|shaders)\/.*\.ts$/.test(rel) ? join(PACKAGE, 'dist', `${rel.slice(0, -3)}.js`) : null;
};
/** Whether the package's sideEffects list names a file of it. */
const packageSideEffects = (path: string): boolean => {
  const listed = (JSON.parse(readFileSync(join(PACKAGE!, 'package.json'), 'utf8')) as { sideEffects?: string[] | false }).sideEffects;
  return Array.isArray(listed) && listed.includes(`./${relative(PACKAGE!, path).split(sep).join('/')}`);
};

interface Esbuild {
  build(o: Record<string, unknown>): Promise<{ warnings: { text: string }[] }>;
  transform(code: string, o: Record<string, unknown>): Promise<{ code: string }>;
}
const loadEsbuild = async (): Promise<Esbuild> => await import(pathToFileURL(join(VENDOR, 'node_modules/esbuild/lib/main.js')).href) as Esbuild;
/** What both bundlers ask of the minifier and the output. */
const TARGET = { format: 'esm', target: 'es2022', legalComments: 'none' } as const;

interface RollupChunk {
  type: 'chunk' | 'asset'; fileName: string; code: string; imports: string[]; dynamicImports: string[];
  modules: Record<string, { renderedLength: number }>;
}
interface RollupResolved { id: string }
interface RollupContext { resolve(source: string, importer: string | undefined, o: { skipSelf: boolean }): Promise<RollupResolved | null> }
interface Rollup {
  rollup(o: Record<string, unknown>): Promise<{ generate(o: Record<string, unknown>): Promise<{ output: RollupChunk[] }>; close(): Promise<void> }>;
}

/** The version of a vendored package, or null when bench/.vendor has none. */
function vendored(name: string): string | null {
  try { return (JSON.parse(readFileSync(join(VENDOR, 'node_modules', name, 'package.json'), 'utf8')) as { version: string }).version; } catch { return null; }
}

/**
 * A Rollup (and Rolldown, Vite) plugin that gives a build its sources: the engines from bench/.vendor only, by their
 * packages' own browser and production entries, and Zorza's modules as the package ships them, in their production
 * form (tools/production.ts), type-stripped (tools/build.ts).
 */
function sourcesPlugin(): Record<string, unknown> {
  const index = commentIndex(ROOT);
  return {
    name: 'sources',
    enforce: 'pre',
    async resolveId(this: RollupContext, source: string, importer: string | undefined): Promise<RollupResolved | string | null> {
      if (/^(three|@babylonjs\/|playcanvas)/.test(source) && !importer?.startsWith(VENDOR_REAL)) return this.resolve(source, join(VENDOR_REAL, 'package.json'), { skipSelf: true });
      if (!(source.startsWith('.') && source.endsWith('.ts') && importer)) return null;
      const abs = resolve(dirname(importer), source);
      const path = inPackage(abs);
      if (path === null) return abs;
      // As node-resolve would: the package's own sideEffects list.
      return { id: path, moduleSideEffects: packageSideEffects(path) } as unknown as RollupResolved;
    },
    load(id: string): string | null {
      if (!id.endsWith('.ts')) return null;
      const rel = relative(ROOT, id).split(sep).join('/');
      const code = readFileSync(id, 'utf8');
      return stripFile(/^(src|shaders)\//.test(rel) ? productionModule(code, rel, index) : code, rel);
    },
  };
}

/** A metafile of esbuild's shape from a Rollup or Rolldown bundle, for the tools that read which module is in which file. */
function metaOf(dir: string, chunks: readonly RollupChunk[], bytes: (c: RollupChunk) => number): string {
  const outKey = (file: string): string => relative(ROOT, join(dir, file)).split(sep).join('/');
  const outputs: Record<string, { bytes: number; inputs: Record<string, { bytesInOutput: number }>; imports: { path: string; kind: string }[] }> = {};
  for (const chunk of chunks) {
    if (chunk.type !== 'chunk') continue;
    outputs[outKey(chunk.fileName)] = {
      bytes: bytes(chunk),
      inputs: Object.fromEntries(Object.entries(chunk.modules).map(([id, m]) => [relative(ROOT, id).split(sep).join('/'), { bytesInOutput: m.renderedLength }])),
      imports: [...chunk.imports.map((f) => ({ path: outKey(f), kind: 'import-statement' })), ...chunk.dynamicImports.map((f) => ({ path: outKey(f), kind: 'dynamic-import' }))],
    };
  }
  return JSON.stringify({ outputs });
}

/** The apps with Rollup's chunks, each minified by esbuild (Vite 7's pipeline). */
async function buildRollup(out: string, ids: readonly string[]): Promise<void> {
  const rollupMain = join(VENDOR, 'node_modules/rollup/dist/es/rollup.js');
  const resolveMain = join(VENDOR, 'node_modules/@rollup/plugin-node-resolve/dist/es/index.js');
  if (!existsSync(rollupMain) || !existsSync(resolveMain)) throw new Error('bench/.vendor has no rollup: run sh bench/fetch-vendors.sh');
  const { rollup } = await import(pathToFileURL(rollupMain).href) as Rollup;
  const nodeResolve = (await import(pathToFileURL(resolveMain).href) as { default(o: Record<string, unknown>): unknown }).default;
  const esbuild = await loadEsbuild();
  const sources = {
    ...sourcesPlugin(),
    transform(code: string): string | null {
      return code.includes('process.env.NODE_ENV') ? code.replaceAll('process.env.NODE_ENV', '"production"') : null;
    },
  };
  for (const app of APP_LIST.filter((a) => ids.includes(a.id))) {
    const dir = join(out, app.id);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const warnings: string[] = [];
    const bundle = await rollup({
      input: { app: join(APPS, app.entry) }, treeshake: true,
      plugins: [sources, nodeResolve({ browser: true, exportConditions: ['production'] })],
      onwarn(w: { code?: string; message: string }) { if (w.code !== 'CIRCULAR_DEPENDENCY' && w.code !== 'THIS_IS_UNDEFINED') warnings.push(w.message); },
    });
    const { output } = await bundle.generate({ format: 'es', entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' });
    await bundle.close();
    for (const w of new Set(warnings)) console.warn(`size: ${app.id}: ${w}`);
    const minified = new Map<string, string>();
    for (const chunk of output) {
      if (chunk.type !== 'chunk') continue;
      const code = (await esbuild.transform(chunk.code, { ...TARGET, minify: true })).code;
      minified.set(chunk.fileName, code);
      await mkdir(dirname(join(dir, chunk.fileName)), { recursive: true });
      await writeFile(join(dir, chunk.fileName), code);
    }
    await writeFile(join(dir, 'index.html'), PAGE);
    await writeFile(join(dir, 'meta.json'), metaOf(dir, output, (c) => Buffer.byteLength(minified.get(c.fileName)!)));
  }
}

interface Vite { build(o: Record<string, unknown>): Promise<unknown> }

/**
 * The apps as `vite build` makes them with its defaults (its chunks, its minifier, its target and its module preload),
 * as tools/check-package.ts builds the page whose start has a ceiling: the same Vite and Rolldown, or this throws.
 */
async function buildVite(out: string, ids: readonly string[]): Promise<void> {
  const vite = vendored('vite'), rolldown = vendored('rolldown');
  if (vite !== VITE_VERSION || rolldown !== ROLLDOWN_VERSION) {
    throw new Error(`bench/.vendor has vite ${vite ?? 'missing'} and rolldown ${rolldown ?? 'missing'}, not the ${VITE_VERSION} and ${ROLLDOWN_VERSION} of tools/check-package.ts: run sh bench/fetch-vendors.sh`);
  }
  const { build } = await import(pathToFileURL(join(VENDOR, 'node_modules/vite/dist/node/index.js')).href) as Vite;
  for (const app of APP_LIST.filter((a) => ids.includes(a.id))) {
    const dir = join(out, app.id);
    await rm(dir, { recursive: true, force: true });
    // The page's root holds the page alone (Vite takes its entry from the page): its script is the app itself, by
    // name, as a module that only imported the app would be dropped as free of side effects (package.json).
    const root = await mkdtemp(join(tmpdir(), 'zorza-size-vite-'));
    try {
      await writeFile(join(root, 'index.html'), page('./app.js'));
      let chunks: RollupChunk[] = [];
      const entry = {
        name: 'entry', enforce: 'pre',
        resolveId: (source: string, importer: string | undefined): string | null => (importer?.endsWith('index.html') && source.endsWith('app.js') ? join(APPS, app.entry) : null),
        generateBundle(_: unknown, bundle: Record<string, RollupChunk>) { chunks = Object.values(bundle); },
      };
      await build({
        root, configFile: false, envDir: false, logLevel: 'warn', base: './', publicDir: false,
        // The size warning's limit is the one option that is not Vite's default: it only silences the reporter.
        build: { outDir: dir, emptyOutDir: true, manifest: true, reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
        plugins: [entry, sourcesPlugin()],
      });
      await writeFile(join(dir, 'meta.json'), metaOf(dir, chunks, (c) => Buffer.byteLength(c.code)));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

/** The apps built by esbuild alone: its chunks, its minifier. */
async function buildEsbuild(out: string, ids: readonly string[]): Promise<void> {
  const esbuild = await loadEsbuild();
  const vendor = {
    name: 'vendor',
    setup(b: { onResolve(o: { filter: RegExp }, cb: (a: { path: string; kind: string; resolveDir: string; pluginData?: unknown }) => unknown): void; resolve(p: string, o: Record<string, unknown>): Promise<unknown> }) {
      b.onResolve({ filter: /^(three|@babylonjs\/|playcanvas)/ }, (a) => (a.pluginData === 'vendor' ? undefined : b.resolve(a.path, { resolveDir: VENDOR, kind: a.kind, pluginData: 'vendor' })));
      b.onResolve({ filter: /^\..*\.ts$/ }, (a) => {
        const path = inPackage(resolve(a.resolveDir, a.path));
        return path === null ? undefined : { path, sideEffects: packageSideEffects(path) };
      });
    },
  };
  for (const app of APP_LIST.filter((a) => ids.includes(a.id))) {
    const dir = join(out, app.id);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const res = await esbuild.build({
      entryPoints: { app: join(APPS, app.entry) }, outdir: dir, entryNames: '[name]', chunkNames: 'chunks/[name]-[hash]', absWorkingDir: ROOT,
      bundle: true, splitting: true, minify: true, treeShaking: true, platform: 'browser', ...TARGET,
      conditions: ['production'], define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent', metafile: true,
      // Zorza's modules as the package ships them (tools/production.ts).
      plugins: [vendor, productionPlugin([ROOT])],
    }) as { warnings: { text: string }[]; metafile: unknown };
    for (const w of res.warnings) console.warn(`size: ${app.id}: ${w.text}`);
    await writeFile(join(dir, 'index.html'), PAGE);
    await writeFile(join(dir, 'meta.json'), JSON.stringify(res.metafile));
  }
}

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };

/** A size row owns one browser and its temporary profile. Chrome can still write after kill() returns. */
export async function closeSizeBrowser(proc: ChildProcess, profile: string, cdp?: Pick<Cdp, 'send' | 'close'>, remove = rm): Promise<void> {
  try {
    if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit').then(() => true);
      const wait = () => Promise.race([exited, timers.setTimeout(3000, false, { ref: false })]);
      // The DevTools socket can close before the reply.
      if (cdp) cdp.send('Browser.close').catch(() => {});
      if (!cdp || !await wait()) {
        proc.kill('SIGKILL');
        if (!await wait()) throw new Error(`Chrome did not exit after SIGKILL, kept profile ${profile}`);
      }
    }
  } finally {
    cdp?.close();
    proc.stderr?.destroy(); // Chrome's crash handler can outlive it and keep our pipe open.
  }
  // A helper can briefly repopulate Default while rm is walking the tree.
  await remove(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/**
 * Stop at the requested frame, even when the next animation callback is already queued. Signal the end of the
 * download window on the same DevTools session as the requests, before the next timer, heap sample or screenshot.
 * Injecting this in Chrome keeps the instrument out of the measured app and every bundler's byte counts.
 */
export async function watchSizeStart(cdp: Pick<Cdp, 'on' | 'send'>, sessionId: string, frames: number) {
  if (!Number.isSafeInteger(frames) || frames < 1) throw new Error('--frames expects a positive integer');
  const start = { urls: [] as string[], complete: false };
  const name = '__sizeReached';
  cdp.on(e => {
    if (e.sessionId !== sessionId || start.complete) return;
    if (e.method === 'Network.requestWillBeSent' && e.params.request) start.urls.push(e.params.request.url);
    if (e.method === 'Runtime.bindingCalled' && e.params.name === name) start.complete = true;
  });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Runtime.addBinding', { name }, sessionId);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const next = requestAnimationFrame.bind(globalThis);
    let stopped = false;
    globalThis.requestAnimationFrame = callback => next(time => {
      if (stopped) return;
      if ((globalThis.__size?.frames ?? 0) < ${frames}) callback.call(globalThis, time);
      if (globalThis.__size?.frames === ${frames}) {
        stopped = true;
        globalThis.${name}('');
      }
    });
  })()` }, sessionId);
  return start;
}

async function measure(out: string, ids: readonly string[], frames: number, bundler: Bundler): Promise<SizeRow[]> {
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
        // A fresh browser per run: nothing cached. A WebGL 2 row keeps the caller's ANGLE flags while they make a context
        // and takes GL-backed ANGLE only when they make none (tools/bench/webgl-angle.ts).
        const flags = backend === 'webgl2' ? (await resolveWebGlFlags(CHROME_FLAGS)).flags : [...CHROME_FLAGS];
        const profile = await mkdtemp(join(tmpdir(), 'zorza-size-'));
        const proc = spawn(CHROME, [...(CHROME_HEADLESS ? ['--headless=new'] : []), '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
          '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--window-size=1280,720', ...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
        let browser: Cdp | undefined;
        try {
          const { cdp } = await connectToChrome(proc, profile);
          browser = cdp;
          const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
          const sessionId = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
          await cdp.send('Network.enable', {}, sessionId);
          await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, sessionId);
          await cdp.send('Page.enable', {}, sessionId);
          const capture = await watchSizeStart(cdp, sessionId, frames);
          const base = `http://127.0.0.1:${port}/${app.id}/`;
          await cdp.send('Page.navigate', { url: `${base}index.html?backend=${backend}` }, sessionId);
          const evaluate = async (expression: string): Promise<unknown> => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result?.value;
          interface PageState { frames: number; backend: string; error: string | null }
          let state = null as PageState | null;
          for (let i = 0; i < 600; i++) {
            state = await evaluate('globalThis.__size ?? null') as PageState | null;
            if (state?.error) throw new Error(`${app.id} ${backend}: ${state.error}`);
            if (state && capture.complete && state.frames >= frames) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!state || !capture.complete) throw new Error(`${app.id} ${backend}: no frame boundary after 60 s (drew ${state?.frames ?? 0})`);
          if (state.frames !== frames) throw new Error(`${app.id} ${backend}: expected ${frames} frames, recorded ${state.frames}`);
          if (state.backend !== backend) throw new Error(`${app.id}: asked for ${backend}, ran ${state.backend}`);
          await cdp.send('HeapProfiler.enable', {}, sessionId);
          await cdp.send('HeapProfiler.collectGarbage', {}, sessionId);
          const heap = (await cdp.send('Runtime.getHeapUsage', {}, sessionId)) as { usedSize: number };
          // A picture of what it drew, for a reader to check the apps draw the same scene.
          const shot = (await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)) as { data: string };
          await mkdir(join(out, '..', 'shots'), { recursive: true });
          await writeFile(join(out, '..', 'shots', `${app.id}-${backend}${bundler === 'esbuild' ? '' : `-${bundler}`}.png`), Buffer.from(shot.data, 'base64'));
          const start = countStart(capture.urls, base, 'index.html', (p) => {
            try { return readFileSync(join(out, app.id, p)); } catch { return null; }
          });
          rows.push({ engine: app.engine, backend, bundler, start, heap: heap.usedSize, frames: state.frames });
          console.log(`size: ${bundler} ${app.id} ${backend}: ${start.files.length} files, ${start.min} min, ${start.gzip} gzip, ${start.brotli} brotli, heap ${heap.usedSize}${start.external.length ? `, external ${start.external.join(' ')}` : ''}`);
        } finally {
          await closeSizeBrowser(proc, profile, browser);
        }
      }
    }
  } finally {
    server.close();
  }
  return rows;
}

const BUILDERS: Readonly<Record<Bundler, (out: string, ids: readonly string[]) => Promise<void>>> = { esbuild: buildEsbuild, rollup: buildRollup, vite: buildVite };

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    frames: { type: 'string', default: '30' }, out: { type: 'string', default: join(ROOT, 'bench', '.runs', 'size') }, only: { type: 'string' },
    bundler: { type: 'string', default: 'esbuild' }, package: { type: 'string' }, 'build-only': { type: 'boolean', default: false },
  } });
  if (values.package !== undefined) {
    PACKAGE = resolve(values.package);
    if (!existsSync(join(PACKAGE, 'dist', 'src', 'index.js'))) throw new Error(`--package ${values.package} holds no package built by tools/build-package.ts`);
  }
  const frames = Number(values.frames);
  if (!Number.isSafeInteger(frames) || frames < 1) throw new Error('--frames expects a positive integer');
  const ids = values.only ? values.only.split(',') : APP_LIST.map((a) => a.id);
  const bundlers = values.bundler!.split(',') as Bundler[];
  for (const b of bundlers) if (!(b in BUILDERS)) throw new Error(`--bundler takes ${Object.keys(BUILDERS).join(', ')}, or several with commas, not ${b}`);
  const out = resolve(values.out!);
  const rows: SizeRow[] = [];
  for (const bundler of bundlers) {
    // esbuild's apps stay where a run without --bundler has always put them.
    const apps = join(out, bundler === 'esbuild' ? 'apps' : `apps-${bundler}`);
    await BUILDERS[bundler](apps, ids);
    if (!values['build-only']) rows.push(...await measure(apps, ids, frames, bundler));
  }
  if (values['build-only']) return;
  const chrome = await new Promise<string>((r) => { const p = spawn(CHROME, ['--version']); let s = ''; p.stdout.on('data', (d) => { s += d; }); p.on('close', () => r(s.trim())); p.on('error', () => r('unknown')); });
  // The bundlers that built the tables, as bench/.vendor has them.
  const tools: Record<string, string> = {};
  for (const name of [...new Set(bundlers.flatMap((b) => (b === 'vite' ? ['vite', 'rolldown'] : b === 'rollup' ? ['rollup', 'esbuild'] : ['esbuild'])))]) tools[name] = vendored(name) ?? '?';
  const built = Object.entries(tools).map(([name, version]) => `${name} ${version}`).join(', ');
  await writeFile(join(out, 'report.json'), JSON.stringify({ chrome, frames, tools, rows }, null, 2));
  await writeFile(join(out, 'report.md'), `# Minimal-app downloads\n\n${chrome}; ${built}. Zorza.js ${PACKAGE === null ? 'from the sources' : `from the package in ${relative(process.cwd(), PACKAGE) || '.'}`}. Bytes a page downloads until it has drawn ${values.frames} frames (each file once; gzip -9, brotli 11), and the JS heap after a forced collection.\n\n${sizeTable(rows)}`);
  console.log(sizeTable(rows));
}

if (import.meta.main) main().catch((e: unknown) => { console.error(e); process.exit(1); });
