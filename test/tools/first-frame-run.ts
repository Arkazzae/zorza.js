// Runs one first-frame page (tools/check-package.ts FIRST_FRAME_KINDS) in Node on a fake WebGPU or WebGL 2 device and
// prints the engine modules it imports dynamically, round by round, as the last line of its output (JSON):
//
//   node test/tools/first-frame-run.ts <page.mjs> <webgpu|webgl2> <directory of the files the page fetches>
//
// The page exports the promise of its main() as `done`, which this waits for before it prints.
//
// Every dynamic import in src/ and shaders/ is rewritten as its module loads, so that it goes through
// __firstFrameImport, which holds the import, as a network would, until the requests of its round are all made: a
// round is released once every import of the round before has loaded and nothing has happened for QUIET_MS. A request
// therefore lands in the round after the last import it waited for, which is the round a browser makes it in. An
// import of a module the page already has (in the static imports of the page or of an import released before) is not a
// request and is not held: in the Vite build its chunk is loaded too. test/tools/first-frame-loading.test.ts compares
// what this prints with each kind's list.
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { findImports, parseSource, walkSource } from '../../tools/typescript-source.ts';

const [pageFile, backend, dataDir] = process.argv.slice(2);
if (pageFile === undefined || (backend !== 'webgpu' && backend !== 'webgl2') || dataDir === undefined) {
  throw new Error('usage: node test/tools/first-frame-run.ts <page.js> <webgpu|webgl2> <dir>');
}
const ROOT = new URL('../../', import.meta.url).href;
/** How long nothing may happen before the held requests of a round go out. The fakes answer in microtasks. */
const QUIET_MS = 100;
const engineModule = (url: string): boolean => url.startsWith(`${ROOT}src/`) || url.startsWith(`${ROOT}shaders/`);
/** `zorzajs` and its subpaths resolve as the package's own exports map gives them (self-reference by name). */
const packageEntry = (specifier: string): boolean => specifier === 'zorzajs' || specifier.startsWith('zorzajs/');

const sources = new Map<string, ts.SourceFile>();
function parsed(url: string, text?: string): ts.SourceFile {
  let source = sources.get(url);
  if (source === undefined) sources.set(url, source = parseSource(text ?? readFileSync(fileURLToPath(url), 'utf8')));
  return source;
}

/** The engine modules a module imports statically (type-only imports left out), resolved. */
function staticImports(url: string): string[] {
  return findImports(parsed(url)).filter((r) => (r.form === 'import' || r.form === 'export') && !r.typeOnly)
    .map((r) => (packageEntry(r.specifier) ? import.meta.resolve(r.specifier) : new URL(r.specifier, url).href))
    .filter(engineModule);
}

/** The engine modules the page has: the static imports of the page and of every import released, transitively. */
const fetched = new Set<string>();
function have(url: string): void {
  const todo = [url];
  for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
    if (fetched.has(next)) continue;
    fetched.add(next);
    todo.push(...staticImports(next));
  }
}

/** `import(x)` → `globalThis.__firstFrameImport(import.meta.url, x, (s) => import(s))`, in place. */
function instrument(url: string, text: string): string {
  const source = parsed(url, text);
  const calls: ts.CallExpression[] = [];
  walkSource(source, (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) calls.push(node);
  });
  let out = text;
  for (const call of calls.sort((a, b) => b.getStart(source) - a.getStart(source))) {
    const argument = call.arguments[0]!.getText(source);
    out = `${out.slice(0, call.getStart(source))}globalThis.__firstFrameImport(import.meta.url, ${argument}, (s) => import(s))${out.slice(call.end)}`;
  }
  return out;
}

registerHooks({
  resolve(specifier, context, next) {
    return packageEntry(specifier) ? next(specifier, { ...context, parentURL: import.meta.url }) : next(specifier, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    if (!engineModule(url) || result.source === undefined || result.source === null) return result;
    const text = typeof result.source === 'string' ? result.source : Buffer.from(result.source as Uint8Array).toString('utf8');
    return { ...result, source: instrument(url, text) };
  },
});

/** The round of each engine module the page requested, by the first request. */
const requested = new Map<string, number>();
let round = 1, loading = 0;
let held: { url: string; go: () => void }[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
function settle(): void {
  if (timer !== null) clearTimeout(timer);
  timer = loading === 0 && held.length > 0 ? setTimeout(release, QUIET_MS) : null;
}
function release(): void {
  timer = null;
  const batch = held;
  held = [];
  for (const { url } of batch) have(url);
  round++;
  for (const { go } of batch) go();
}
function track<T>(load: () => Promise<T>): Promise<T> {
  loading++;
  return load().finally(() => { loading--; settle(); });
}
Object.assign(globalThis, {
  __firstFrameImport(parent: string, specifier: string, load: (s: string) => Promise<unknown>): Promise<unknown> {
    const url = new URL(specifier, parent).href;
    if (!engineModule(url) || fetched.has(url)) return track(() => load(specifier));
    if (!requested.has(url)) requested.set(url, round);
    return new Promise((resolve, reject) => {
      held.push({ url, go: () => { track(() => load(specifier)).then(resolve, reject); } });
      settle();
    });
  },
});

// The browser the page runs in: one canvas, the fetches it makes and image decoding.
const { installFakeWebGpu } = await import('../render/fakes.ts');
const { createFakeGl, FakeCanvas } = await import('../gpu/fake-gl.ts');
let canvas: unknown;
if (backend === 'webgpu') canvas = installFakeWebGpu({ features: ['texture-compression-bc'] }).canvas;
else {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'] });
  canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
}
const bitmap = (width: number, height: number) => ({ width, height, close() {} });
Object.assign(globalThis, {
  document: { baseURI: 'http://localhost/', querySelector: (selector: string) => (selector === 'canvas' ? canvas : null) },
  // A response without a body stream, whose reads resolve in microtasks: nothing of the page then waits on a timer or
  // on I/O, so a quiet event loop means every request of the round was made. The pack reader takes the bytes whole.
  fetch: async (input: string | URL) => {
    const file = join(dataDir, new URL(String(input)).pathname.slice(1));
    const bytes = existsSync(file) ? new Uint8Array(readFileSync(file)) : null;
    return {
      ok: bytes !== null, status: bytes === null ? 404 : 200, body: null,
      arrayBuffer: async () => bytes!.slice().buffer, blob: async () => new Blob([bytes!]),
    };
  },
  createImageBitmap: async () => bitmap(4, 4),
  // What a page reads an image's pixels with.
  OffscreenCanvas: class {
    readonly width: number;
    readonly height: number;
    constructor(width: number, height: number) { this.width = width; this.height = height; }
    getContext(type: string): unknown {
      return type !== '2d' ? null : {
        drawImage() {},
        getImageData: (_x: number, _y: number, w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      };
    }
  },
});
if (typeof requestAnimationFrame === 'undefined') {
  Object.assign(globalThis, { requestAnimationFrame: (fn: (now: number) => void) => setTimeout(() => fn(performance.now()), 0), cancelAnimationFrame: clearTimeout });
}

const page = pathToFileURL(pageFile).href;
have(page);
// The page calls its main() last; the test exports that promise as `done` (first-frame-loading.test.ts).
await (await import(page) as { done: Promise<void> }).done;
const rounds: string[][] = [];
for (const [url, r] of requested) (rounds[r - 1] ??= []).push(url.slice(ROOT.length));
console.log(JSON.stringify({ backend, rounds: rounds.filter((r) => r !== undefined).map((r) => r.sort()) }));
process.exit(0);
