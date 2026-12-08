// Accounting of tools/size.ts, the minimal-app size comparison: what a page downloads at start, from the requests a
// browser made, each file counted once and compressed on its own as a server would send it (gzip -9, brotli 11).
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

export interface SizeBytes {
  /** As built (minified). */
  min: number;
  gzip: number;
  brotli: number;
}

export interface StartCount extends SizeBytes {
  /** The same-origin files fetched, as paths below the app's folder, sorted. */
  files: string[];
  /** Requests to other origins (a fair minimal app makes none: they are reported, not counted). */
  external: string[];
}

/** A file's bytes as built, gzip -9 and brotli 11. */
export function fileSizes(bytes: Uint8Array): SizeBytes {
  return {
    min: bytes.byteLength,
    gzip: gzipSync(bytes, { level: 9 }).byteLength,
    brotli: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength } }).byteLength,
  };
}

/**
 * What a page downloaded: every request of `urls` under `base` (the app's folder URL), each once, except the page
 * itself (`page`, relative to base) and the favicon; `read` gives a file's bytes by its path below base (null: missing,
 * which throws, as a page cannot have fetched a file the build did not write).
 */
export function countStart(urls: readonly string[], base: string, page: string, read: (path: string) => Uint8Array | null): StartCount {
  const files = new Set<string>(), external = new Set<string>();
  const origin = new URL(base).origin;
  for (const raw of urls) {
    if (raw.startsWith('data:') || raw.startsWith('blob:')) continue;
    const url = new URL(raw);
    if (url.origin !== origin) { external.add(raw); continue; }
    if (!url.pathname.startsWith(new URL(base).pathname)) { external.add(raw); continue; }
    const path = decodeURIComponent(url.pathname.slice(new URL(base).pathname.length));
    if (path === page || path === '' || path === 'favicon.ico') continue;
    files.add(path);
  }
  const total: StartCount = { min: 0, gzip: 0, brotli: 0, files: [...files].sort(), external: [...external].sort() };
  for (const f of total.files) {
    const bytes = read(f);
    if (bytes === null) throw new Error(`the page fetched ${f}, which the build did not write`);
    const s = fileSizes(bytes);
    total.min += s.min; total.gzip += s.gzip; total.brotli += s.brotli;
  }
  return total;
}

/** What built an app's chunks (tools/size.ts --bundler). */
export type Bundler = 'esbuild' | 'rollup' | 'vite';

export interface SizeRow {
  readonly engine: string;
  readonly backend: 'webgpu' | 'webgl2';
  /** Absent in a report from before --bundler: esbuild. */
  readonly bundler?: Bundler;
  readonly start: StartCount;
  /** JS heap used after the first frames and a forced garbage collection, bytes. */
  readonly heap: number;
  readonly frames: number;
}

const kb = (n: number): string => (n / 1000).toFixed(1);

const BUNDLER_NAMES: Readonly<Record<Bundler, string>> = { esbuild: 'esbuild', rollup: 'Rollup', vite: 'Vite' };

/**
 * The report table: per backend, engines sorted by brotli start bytes, with each one's ratio to the smallest. Rows of
 * more than one bundler give a table per bundler, in the order the rows name them.
 */
export function sizeTable(rows: readonly SizeRow[]): string {
  const bundlers = [...new Set(rows.map((r) => r.bundler ?? 'esbuild'))];
  const out: string[] = [];
  for (const bundler of bundlers) {
    if (bundlers.length > 1) out.push(`## Chunks by ${BUNDLER_NAMES[bundler]}`, '');
    for (const backend of ['webgpu', 'webgl2'] as const) {
      const these = rows.filter((r) => r.backend === backend && (r.bundler ?? 'esbuild') === bundler).sort((a, b) => a.start.brotli - b.start.brotli);
      if (these.length === 0) continue;
      const best = these[0].start.brotli;
      out.push(`### ${backend === 'webgpu' ? 'WebGPU' : 'WebGL 2'}`, '', '| Engine | Files | Min kB | Gzip kB | Brotli kB | × smallest | Heap MB |', '|---|---:|---:|---:|---:|---:|---:|');
      for (const r of these) {
        out.push(`| ${r.engine} | ${r.start.files.length} | ${kb(r.start.min)} | ${kb(r.start.gzip)} | ${kb(r.start.brotli)} | ${(r.start.brotli / best).toFixed(2)} | ${(r.heap / 1e6).toFixed(2)} |`);
      }
      out.push('');
    }
  }
  return out.join('\n');
}
