// Bundle census: the bytes of a render adapter with its imports, minified, as gzip -9 and as Brotli 11.
//
// Two ways to count Zorza's (bench/render.md, "Measuring bundle sizes"):
//   - one file, esbuild without splitting: every dynamic import is inlined, so it is both backends and every lazy
//     module together, what a consumer gets who bundles without code splitting;
//   - split, esbuild with splitting (ESM): the entry chunk and the chunks it imports statically load with the page,
//     and a dynamic import loads its chunk (and that chunk's static imports) only when it runs. splitFetches follows
//     the metafile's import graph from the entry with the starting backend's dynamic import resolved, which is what a
//     page that starts that backend downloads: each file compressed on its own, as a server sends it.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const compressGzip = promisify(gzip);
const compressBrotli = promisify(brotliCompress);

export interface BundleSizes { minified: number; gzip: number; brotli: number }

/** The sizes of one file's bytes: as they are (minified), gzip -9 and Brotli 11. */
export async function compressedSizes(bytes: Uint8Array): Promise<BundleSizes> {
  const [gz, br] = await Promise.all([
    compressGzip(bytes, { level: 9 }),
    compressBrotli(bytes, { params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    } }),
  ]);
  return { minified: bytes.length, gzip: gz.length, brotli: br.length };
}

export async function bundleSizes(file: string): Promise<BundleSizes> {
  const bytes = await readFile(file);
  if (!bytes.length) throw new Error(`empty benchmark bundle: ${file}`);
  return compressedSizes(bytes);
}

/** The part of an esbuild metafile the split census reads. */
export interface SplitMeta {
  readonly outputs: Readonly<Record<string, {
    readonly bytes: number;
    /** The source the output is the entry of: the build's entry point, or a dynamically imported module. */
    readonly entryPoint?: string;
    readonly imports: readonly { readonly path: string; readonly kind: string; readonly external?: boolean }[];
    readonly inputs?: Readonly<Record<string, { readonly bytesInOutput: number }>>;
  }>>;
}

/** The output whose entryPoint ends with `source` (a path relative to the build's root, '/' separated), or null. */
export function outputOf(meta: SplitMeta, source: string): string | null {
  const want = source.replace(/\\/g, '/');
  for (const [file, out] of Object.entries(meta.outputs)) {
    const entry = out.entryPoint?.replace(/\\/g, '/');
    if (entry !== undefined && (entry === want || entry.endsWith(`/${want}`))) return file;
  }
  return null;
}

/**
 * The outputs a page fetches: the entry output with everything it imports statically, then each of `dynamic` (sources
 * a start imports dynamically, e.g. the selected backend's renderer) with its static imports, each file once, in
 * fetch order. A dynamic import this list does not name is not followed. Throws for an entry or dynamic source the
 * build does not have.
 */
export function splitFetches(meta: SplitMeta, entrySource: string, dynamic: readonly string[]): string[] {
  const out: string[] = [], seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    const o = meta.outputs[file];
    if (o === undefined) throw new Error(`split bundle: no output ${file}`);
    seen.add(file);
    out.push(file);
    for (const imp of o.imports) if (!imp.external && imp.kind === 'import-statement') visit(imp.path);
  };
  const entry = outputOf(meta, entrySource);
  if (entry === null) throw new Error(`split bundle: no output for the entry ${entrySource}`);
  visit(entry);
  for (const source of dynamic) {
    const file = outputOf(meta, source);
    if (file === null) throw new Error(`split bundle: no chunk for the dynamic import ${source}`);
    visit(file);
  }
  return out;
}

/** Sums each file's sizes; `root` is the directory the metafile's output paths are relative to. */
export async function filesSizes(root: string, files: readonly string[]): Promise<BundleSizes> {
  const total = { minified: 0, gzip: 0, brotli: 0 };
  for (const file of files) {
    const s = await compressedSizes(await readFile(join(root, file)));
    total.minified += s.minified; total.gzip += s.gzip; total.brotli += s.brotli;
  }
  return total;
}

/** The `count` source modules with the most bytes in `files`, summed over those files. */
export function largestInputs(meta: SplitMeta, files: readonly string[], count = 10): { input: string; bytes: number }[] {
  const sum = new Map<string, number>();
  for (const file of files) {
    for (const [input, v] of Object.entries(meta.outputs[file]?.inputs ?? {})) sum.set(input, (sum.get(input) ?? 0) + v.bytesInOutput);
  }
  return [...sum].sort((a, b) => b[1] - a[1]).slice(0, count).map(([input, bytes]) => ({ input, bytes }));
}

/** The engine's backend modules a forced start imports dynamically (src/engine.ts createEngine). */
export const BACKEND_MODULES: Readonly<Record<'webgpu' | 'webgl2', string>> = {
  webgpu: 'src/render/webgpu-backend.js',
  webgl2: 'src/render/gl/renderer.js',
};

/** What a page that starts each backend downloads of a split build, and the entry alone (`null`: no such backend module). */
export interface SplitCensus {
  readonly entry: BundleSizes;
  readonly webgpu: (BundleSizes & { files: string[] }) | null;
  readonly webgl2: (BundleSizes & { files: string[] }) | null;
  /** Every output of the build, the chunks no start fetches included. */
  readonly all: BundleSizes;
}

/** The split census of a build in `root` with metafile `meta` and entry source `entrySource`. */
export async function splitCensus(root: string, meta: SplitMeta, entrySource: string): Promise<SplitCensus> {
  const start = async (backend: 'webgpu' | 'webgl2'): Promise<SplitCensus['webgpu']> => {
    if (outputOf(meta, BACKEND_MODULES[backend]) === null) return null;
    const files = splitFetches(meta, entrySource, [BACKEND_MODULES[backend]]);
    return { ...(await filesSizes(root, files)), files };
  };
  return {
    entry: await filesSizes(root, splitFetches(meta, entrySource, [])),
    webgpu: await start('webgpu'),
    webgl2: await start('webgl2'),
    all: await filesSizes(root, Object.keys(meta.outputs)),
  };
}
