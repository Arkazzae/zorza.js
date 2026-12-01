// Type-strips src/, shaders/ and examples/ into dist/ for the browser.
//
//   node tools/build.ts [--watch] [--root <dir>] [--out <dir>]
//
// TypeScript must be erasable (ARCHITECTURE §1): Node's stripTypeScriptTypes
// in strip mode only replaces types with whitespace, so line and column
// numbers in dist/ match the sources and no source maps are needed. Anything
// it cannot erase (enum, namespace, parameter properties, decorators) fails the
// build and names the file. Relative `.ts` specifiers become `.js`; every other
// file is copied unchanged.
import { stripTypeScriptTypes } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const SOURCE_DIRS: readonly string[] = ['src', 'shaders', 'examples'];
const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// stripTypeScriptTypes still emits an ExperimentalWarning on every process;
// it is noise for a build tool, so drop exactly that warning.
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  if (String(typeof warning === 'string' ? warning : warning.message).includes('stripTypeScriptTypes')) return;
  (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;

/** One file the build could not produce. `file` is relative to the build root. */
export class BuildError extends Error {
  file: string;
  line: number | null;
  constructor(file: string, message: string, line: number | null = null) {
    super(`${file}${line === null ? '' : `:${line}`}: ${message}`);
    this.name = 'BuildError';
    this.file = file;
    this.line = line;
  }
}

/** Thrown by `build` when one or more files failed; carries every failure. */
export class BuildFailure extends Error {
  errors: BuildError[];
  constructor(errors: BuildError[]) {
    super(errors.map(e => e.message).join('\n'));
    this.name = 'BuildFailure';
    this.errors = errors;
  }
}

const RELATIVE_TS = String.raw`(\.{1,2}\/[^'"\r\n]*?)\.ts`;
// The four positions where a module specifier or module URL can appear.
const PATTERNS: RegExp[] = [
  // import … from './x.ts'   export … from './x.ts'   export * from './x.ts'
  new RegExp(String.raw`(\bfrom\s*)(['"])${RELATIVE_TS}\2`, 'g'),
  // import './x.ts'   (side-effect import)
  new RegExp(String.raw`(\bimport\s*)(['"])${RELATIVE_TS}\2`, 'g'),
  // import('./x.ts')   import('./x.ts', { with: … })
  new RegExp(String.raw`(\bimport\s*\(\s*)(['"])${RELATIVE_TS}\2(?=\s*[,)])`, 'g'),
  // new URL('./x.ts', import.meta.url)
  new RegExp(String.raw`(\bnew\s+URL\s*\(\s*)(['"])${RELATIVE_TS}\2(?=\s*,\s*import\.meta\.url\s*\))`, 'g'),
];

/**
 * Rewrites relative `.ts` specifiers to `.js` in static imports and re-exports,
 * string-literal dynamic `import()`, and `new URL('./x.ts', import.meta.url)`.
 * Bare, absolute and non-`.ts` specifiers are left alone. Each rewritten
 * specifier (in its original `.ts` form) is pushed to `found` when given.
 */
export function rewriteSpecifiers(code: string, found?: string[]): string {
  let out = code;
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, (match: string, lead: string, quote: string, stem: string) => {
      if (stem.endsWith('.d')) return match;
      found?.push(stem + '.ts');
      return `${lead}${quote}${stem}.js${quote}`;
    });
  }
  return out;
}

/** Strips types from one file; non-erasable syntax becomes a BuildError naming the file. */
export function stripFile(code: string, file: string): string {
  try {
    return stripTypeScriptTypes(code, { mode: 'strip' });
  } catch (error) {
    const e = error as { code?: string; message?: string; stack?: string };
    const reason = e.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'
      ? 'non-erasable TypeScript syntax (only erasable TypeScript is allowed, see ARCHITECTURE.md §1)'
      : 'invalid TypeScript syntax';
    // Node puts the location in the stack as ":<line>\n<source lines>\n<carets>\n\n".
    const frame = /^:(\d+)\n([\s\S]*?)\n\n/.exec(e.stack ?? '');
    throw new BuildError(file, `${reason}: ${e.message ?? String(error)}${frame ? `\n${frame[2]}` : ''}`, frame ? Number(frame[1]) : null);
  }
}

// Parses every stripped module in one child process (vm.SourceTextModule needs
// --experimental-vm-modules). It catches what strip mode lets through but no
// browser can run, chiefly decorators, which ARCHITECTURE §1 bans. The JSON is
// decoded once, whole: a pipe read can end inside a multi-byte character, and
// strip mode writes such characters in code (U+00A0, U+2002 where it erases a
// type holding ±, → and the like), so decoding each read on its own would put
// U+FFFD in an innocent module and fail it.
const SYNTAX_CHECKER = `
import vm from 'node:vm';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const failed = [];
for (const { file, code } of JSON.parse(Buffer.concat(chunks).toString('utf8'))) {
  try { new vm.SourceTextModule(code, { identifier: file }); } catch (e) { failed.push({ file, message: String(e.message) }); }
}
process.stdout.write(JSON.stringify(failed));`;

/** Returns a BuildError for each module that is not valid JavaScript after stripping. */
export function checkModuleSyntax(modules: readonly { file: string; code: string }[]): BuildError[] {
  if (modules.length === 0) return [];
  const run = spawnSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '-e', SYNTAX_CHECKER],
    { input: JSON.stringify(modules), encoding: 'utf8', maxBuffer: 1 << 28 });
  if (run.status !== 0) throw new Error(`syntax check failed to run: ${run.stderr}`);
  const failed = JSON.parse(run.stdout) as { file: string; message: string }[];
  return failed.map(({ file, message }) => {
    // SourceTextModule reports no position; `node --check` on the failing file does.
    const code = modules.find(m => m.file === file)?.code ?? '';
    const check = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: code, encoding: 'utf8' });
    const lines = check.stderr.split('\n');
    const line = /^\[stdin\]:(\d+)/.exec(lines[0] ?? '');
    const decorator = (lines[1] ?? '').trimStart().startsWith('@');
    const reason = decorator
      ? 'decorators are not allowed (ARCHITECTURE.md §1) and no browser runs them'
      : `not valid JavaScript after type stripping: ${message}`;
    return new BuildError(file, `${reason}${line ? `\n${lines[1]}\n${lines[2]}` : ''}`, line ? Number(line[1]) : null);
  });
}

export interface BuildOptions {
  /** Project root that holds src/, shaders/, examples/. */
  root: string;
  /** Output directory; defaults to <root>/dist. */
  outDir?: string;
  /** Source directories relative to root; missing ones are skipped. */
  dirs?: readonly string[];
}

export interface BuildResult {
  stripped: number;
  copied: number;
  removed: number;
  warnings: string[];
  ms: number;
}

async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
}

const isTs = (path: string): boolean => path.endsWith('.ts') && !path.endsWith('.d.ts');
const outputPath = (root: string, outDir: string, file: string): string =>
  join(outDir, relative(root, isTs(file) ? file.slice(0, -3) + '.js' : file));

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

// Writes through a temporary name so a server reading dist/ never sees half a file.
async function writeAtomic(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

interface FileOutput {
  warnings: string[];
  /** Set for TypeScript sources: the emitted module, for the syntax check. */
  module?: { file: string; code: string; target: string };
}

/** Produces the dist/ output of one source file. */
async function buildFile(root: string, outDir: string, dirs: readonly string[], file: string): Promise<FileOutput> {
  const rel = relative(root, file);
  const target = outputPath(root, outDir, file);
  if (file.endsWith('.d.ts')) return { warnings: [] };
  if (!isTs(file)) {
    await writeAtomic(target, await readFile(file));
    return { warnings: [] };
  }
  const found: string[] = [];
  const code = rewriteSpecifiers(stripFile(await readFile(file, 'utf8'), rel), found);
  const warnings: string[] = [];
  for (const spec of found) {
    const resolved = resolve(dirname(file), spec);
    const inside = dirs.some(d => resolved.startsWith(join(root, d) + sep));
    if (!(await exists(resolved))) warnings.push(`${rel}: '${spec}' does not exist`);
    else if (!inside) warnings.push(`${rel}: '${spec}' is outside ${dirs.join('/, ')}/ and will be missing from dist/`);
  }
  await writeAtomic(target, code);
  return { warnings, module: { file: rel, code, target } };
}

async function prune(dir: string, keep: Set<string>): Promise<number> {
  let removed = 0;
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += await prune(path, keep);
      try { await rmdir(path); } catch { /* not empty */ }
    } else if (!keep.has(path) && !entry.name.endsWith('.tmp')) { // another build's write in flight
      await rm(path, { force: true });
      removed++;
    }
  }
  return removed;
}

/**
 * Full build. Writes in place and prunes files no source produces, instead of
 * deleting dist/, so a running server keeps serving while it rebuilds.
 * Throws BuildFailure listing every file that failed.
 */
export async function build(options: BuildOptions): Promise<BuildResult> {
  const started = performance.now();
  const root = resolve(options.root);
  const outDir = resolve(options.outDir ?? join(root, 'dist'));
  const dirs = options.dirs ?? SOURCE_DIRS;
  const files: string[] = [];
  for (const d of dirs) await walk(join(root, d), files);
  const keep = new Set<string>();
  const errors: BuildError[] = [];
  const warnings: string[] = [];
  const modules: { file: string; code: string; target: string }[] = [];
  let stripped = 0, copied = 0;
  for (const file of files) {
    if (file.endsWith('.d.ts')) continue;
    const target = outputPath(root, outDir, file);
    if (keep.has(target)) warnings.push(`${relative(root, file)}: another source already produced ${relative(root, target)}`);
    try {
      const out = await buildFile(root, outDir, dirs, file);
      warnings.push(...out.warnings);
      if (out.module) modules.push(out.module);
      keep.add(target);
      if (isTs(file)) stripped++; else copied++;
    } catch (error) {
      if (!(error instanceof BuildError)) throw error;
      errors.push(error);
      await rm(target, { force: true }); // never leave a stale module behind a failed one
    }
  }
  for (const error of checkModuleSyntax(modules)) {
    const target = modules.find(m => m.file === error.file)!.target;
    errors.push(error);
    keep.delete(target);
    stripped--;
    await rm(target, { force: true });
  }
  const removed = await prune(outDir, keep);
  if (errors.length) throw new BuildFailure(errors);
  return { stripped, copied, removed, warnings, ms: Math.round(performance.now() - started) };
}

async function watchBuild(root: string, outDir: string, dirs: readonly string[]): Promise<void> {
  const report = (r: BuildResult): void => {
    for (const w of r.warnings) console.warn(`build: warning: ${w}`);
    console.log(`build: ${r.stripped} stripped, ${r.copied} copied, ${r.removed} removed -> ${relative(process.cwd(), outDir) || '.'} (${r.ms} ms)`);
  };
  const full = async (): Promise<void> => {
    try { report(await build({ root, outDir, dirs })); } catch (error) { console.error(`build: FAILED\n${(error as Error).message}`); }
  };
  await full();
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = async (): Promise<void> => {
    const paths = [...pending];
    pending.clear();
    for (const file of paths) {
      const rel = relative(root, file);
      try {
        const info = await stat(file).catch(() => null);
        if (info?.isDirectory()) { await full(); return; }
        if (!info) { await rm(outputPath(root, outDir, file), { force: true }); console.log(`build: removed ${rel}`); continue; }
        const out = await buildFile(root, outDir, dirs, file);
        for (const w of out.warnings) console.warn(`build: warning: ${w}`);
        const syntax = out.module ? checkModuleSyntax([out.module]) : [];
        if (syntax.length) throw syntax[0];
        console.log(`build: ${rel}`);
      } catch (error) {
        await rm(outputPath(root, outDir, file), { force: true });
        console.error(`build: FAILED\n${(error as Error).message}`);
      }
    }
  };
  // One recursive watcher on the root sees source directories created later;
  // events from dist/ and everything else outside the source dirs are ignored.
  const watcher: FSWatcher = watch(root, { recursive: true }, (_event, name) => {
    if (!name) return;
    const file = join(root, name.toString());
    const top = relative(root, file).split(sep)[0];
    if (!dirs.includes(top) || file.startsWith(outDir + sep)) return;
    if (file.split(sep).some(part => part.startsWith('.') || part.endsWith('.tmp'))) return;
    pending.add(file);
    clearTimeout(timer);
    timer = setTimeout(() => { void flush(); }, 60);
  });
  console.log(`build: watching ${dirs.join(', ')} in ${root}`);
  process.on('SIGINT', () => { watcher.close(); process.exit(0); });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      watch: { type: 'boolean', default: false },
      root: { type: 'string', default: ENGINE_ROOT },
      out: { type: 'string' },
    },
  });
  const root = resolve(values.root);
  const outDir = resolve(values.out ?? join(root, 'dist'));
  if (values.watch) return watchBuild(root, outDir, SOURCE_DIRS);
  try {
    const r = await build({ root, outDir });
    for (const w of r.warnings) console.warn(`build: warning: ${w}`);
    console.log(`build: ${r.stripped} stripped, ${r.copied} copied, ${r.removed} removed -> ${relative(process.cwd(), outDir) || '.'} (${r.ms} ms)`);
  } catch (error) {
    if (!(error instanceof BuildFailure)) throw error;
    console.error(`build: FAILED (${error.errors.length} file${error.errors.length === 1 ? '' : 's'})\n${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
