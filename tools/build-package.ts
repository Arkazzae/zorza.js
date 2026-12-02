// Builds the npm package of the engine into package/: JavaScript and .d.ts
// declarations for the library, a JavaScript CLI, a package.json for
// publication, README.md, LICENSE and THIRD_PARTY_NOTICES.md. The publish
// workflow runs it, then tools/check-package.ts, then `npm publish ./package`.
//
//   TSC=/path/to/tsc node tools/build-package.ts [--out <dir>]
//
// The repository's own package.json keeps "exports" on the TypeScript sources,
// so a git install and the repository's pages work without a build (ARCHITECTURE
// §10). This script is the only place that produces JavaScript for npm.
//
// JavaScript: the type stripping of tools/build.ts (Node's stripTypeScriptTypes
// in strip mode), so line and column in each .js equal the .ts source and no
// source maps are needed; relative `.ts` specifiers become `.js`, which has
// the same length. Declarations: `tsc --declaration --emitDeclarationOnly`
// with the options tools/typecheck.ts checks the browser code with, then the
// same specifier rewrite (tsc keeps `.ts` in declaration output) and the
// `/// <reference path>` directives of the sources (tsc drops those).
//
// The compiler comes from TSC (a tsc binary, or a tsc.js run with this Node),
// as for tools/typecheck.ts; the repository takes no dependency on it
// (ARCHITECTURE §1). Without TSC the script stops and says so.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BuildError, BuildFailure, checkModuleSyntax, rewriteSpecifiers, stripFile } from './build.ts';
import { findImports, lex } from './check-architecture.ts';
import { atLeast, BROWSER_OPTIONS, baseCompilerOptions, probe, type Compiler } from './typecheck.ts';

const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Where the package is built, relative to the repository root (git-ignored). */
export const PACKAGE_DIR = 'package';
/** The directory inside the package that holds the built files, mirroring the repository (dist/src, dist/shaders). */
export const DIST = 'dist';
const CLI_ENTRY = 'tools/cli.ts';
/**
 * The notices and licence texts of the code ported from other projects. npm puts README.md and LICENSE in every
 * tarball by itself but not this, so the published "files" names it, as the repository's does for a git install.
 */
export const NOTICES = 'THIRD_PARTY_NOTICES.md';
/** Files copied unchanged from the repository root into the package. */
export const ROOT_FILES: readonly string[] = ['README.md', 'LICENSE', NOTICES];

/** The fields of the repository's package.json this script reads. */
export interface RepoManifest {
  name: string;
  version: string;
  exports: Record<string, string>;
  [field: string]: unknown;
}

/** Fields copied unchanged from the repository's package.json into the published one, in this order. */
export const COPIED_FIELDS: readonly string[] = [
  'name', 'version', 'description', 'keywords', 'homepage', 'bugs', 'license', 'repository', 'type',
];

const toPosix = (path: string): string => path.split(sep).join('/');

/** Subpath → source file (relative, POSIX), from the repository's "exports"; ./package.json is not an entry. */
export function entriesOf(manifest: RepoManifest): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [subpath, target] of Object.entries(manifest.exports)) {
    if (subpath === './package.json') continue;
    if (typeof target !== 'string' || !/^\.\/(src|shaders)\/.+\.ts$/.test(target) || target.endsWith('.d.ts')) {
      throw new Error(`package.json exports["${subpath}"] must name a .ts file under src/ or shaders/, got ${JSON.stringify(target)}`);
    }
    entries[subpath] = target.slice(2);
  }
  if (!entries['.']) throw new Error('package.json exports has no "." entry');
  return entries;
}

/** The built JavaScript of one source: `src/a/b.ts` → `dist/src/a/b.js`. */
export function jsPathOf(source: string): string {
  if (!source.endsWith('.ts') || source.endsWith('.d.ts')) throw new Error(`not a TypeScript module: ${source}`);
  return `${DIST}/${source.slice(0, -3)}.js`;
}

/** The declarations of one source: `src/a/b.ts` → `dist/src/a/b.d.ts`; a `.d.ts` source keeps its name. */
export function declarationPathOf(source: string): string {
  return source.endsWith('.d.ts') ? `${DIST}/${source}` : `${DIST}/${source.slice(0, -3)}.d.ts`;
}

/**
 * The package.json npm receives: the identity fields of the repository's, the exports map on the built
 * files with "types" before "default" (TypeScript takes the first condition that matches), the CLI bin, no scripts,
 * no dependencies, and no "engines" (the repository's `node >=24` is for its tools; the package is
 * JavaScript that needs no particular Node).
 */
export function publishedManifest(repo: RepoManifest): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of COPIED_FIELDS) if (repo[field] !== undefined) out[field] = repo[field];
  out.type = 'module';
  const entries = entriesOf(repo);
  out.types = `./${declarationPathOf(entries['.'])}`;
  const exports: Record<string, unknown> = {};
  for (const [subpath, source] of Object.entries(entries)) {
    exports[subpath] = { types: `./${declarationPathOf(source)}`, default: `./${jsPathOf(source)}` };
  }
  exports['./package.json'] = './package.json';
  out.exports = exports;
  out.bin = { zorzajs: `./${jsPathOf(CLI_ENTRY)}` };
  out.files = [DIST, NOTICES];
  out.sideEffects = false;
  return out;
}

const REFERENCE = /^\/\/\/\s*<reference\s+path="([^"]+)"\s*\/>/gm;

/** The `/// <reference path>` directives at the top of a source, as written. */
export function referenceDirectives(code: string): string[] {
  return [...code.matchAll(REFERENCE)].map(m => m[0]);
}

/**
 * Every file (relative, POSIX, sorted) a program that imports the entries loads: relative imports of
 * every form, type-only ones included, and `/// <reference path>`. A relative specifier that names
 * no file is an error.
 */
export function reachedFiles(root: string, entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const queue: string[] = [];
  const add = (abs: string, from: string, spec: string): void => {
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`${from}: '${spec}' names no file`);
    const rel = toPosix(relative(root, abs));
    if (rel.startsWith('../')) throw new Error(`${from}: '${spec}' is outside the repository`);
    if (!seen.has(rel)) { seen.add(rel); queue.push(rel); }
  };
  for (const entry of entries) add(join(root, entry), 'package.json exports', entry);
  while (queue.length > 0) {
    const file = queue.shift()!;
    const code = readFileSync(join(root, file), 'utf8');
    const specs = findImports(lex(code)).map(r => r.specifier);
    for (const m of code.matchAll(REFERENCE)) specs.push(m[1]);
    for (const spec of specs) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      add(resolve(join(root, dirname(file)), spec), file, spec);
    }
  }
  return [...seen].sort();
}

// A string literal type that spans lines: what the compiler infers for an exported template literal
// without substitutions, such as a WGSL module. It would repeat the text in the declarations.
const MULTILINE_LITERAL = /"(?:[^"\\\n]|\\.)*?\\n(?:[^"\\\n]|\\.)*"/;

/** Exports whose declared type repeats multi-line text (`declare const X = "…\n…"`): name or line, one per hit. */
export function multilineLiteralTypes(dts: string): string[] {
  const found: string[] = [];
  dts.split('\n').forEach((line, i) => {
    if (MULTILINE_LITERAL.test(line)) found.push(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line)?.[1] ?? `line ${i + 1}`);
  });
  return found;
}

/** Relative specifiers in built code that still end in `.ts` (a `.d.ts` reference is fine). */
export function leftoverTsSpecifiers(code: string): string[] {
  const found: string[] = [];
  for (const r of findImports(lex(code))) {
    if ((r.specifier.startsWith('./') || r.specifier.startsWith('../')) && r.specifier.endsWith('.ts') && !r.specifier.endsWith('.d.ts')) {
      found.push(r.specifier);
    }
  }
  return found;
}

export interface PackageOptions {
  /** Repository root, which holds package.json, src/ and shaders/. */
  root: string;
  /** Output directory; it is emptied first. Defaults to <root>/package. */
  outDir?: string;
  /** The compiler for the declarations. null builds the JavaScript only (the tests use that; a published package never). */
  tsc: Compiler | null;
}

export interface PackageResult {
  outDir: string;
  /** The published package.json as written. */
  manifest: Record<string, unknown>;
  /** Source files (relative) the entries reach. */
  sources: string[];
  /** Files written under the output directory, relative, POSIX, sorted. */
  files: string[];
  jsBytes: number;
  declarationBytes: number;
  ms: number;
}

function listFiles(dir: string, base = dir, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(path, base, out);
    else out.push(toPosix(relative(base, path)));
  }
  return out;
}

// The output directory is deleted before each build, so it must be one this script made: a new or
// empty directory, or an earlier build of the same package, and never the repository or a part of it.
function guardOutDir(root: string, outDir: string, name: string): void {
  const top = toPosix(relative(root, outDir)).split('/')[0];
  const refuse = (why: string): never => { throw new Error(`refusing to empty ${outDir}: ${why}; choose a directory of its own for the package`); };
  if (!relative(outDir, root).startsWith('..')) refuse('it holds the repository');
  if (['src', 'shaders', 'tools', 'test', 'examples', 'docs', 'bench', '.git', '.github'].includes(top)) refuse('it is part of the repository');
  if (!existsSync(outDir) || readdirSync(outDir).length === 0) return;
  let previous: unknown = null;
  try { previous = JSON.parse(readFileSync(join(outDir, 'package.json'), 'utf8')); } catch { /* not a package */ }
  const built = typeof previous === 'object' && previous !== null && (previous as { name?: unknown }).name === name
    && existsSync(join(outDir, DIST)) && !existsSync(join(outDir, '.git'));
  if (!built) refuse(`it is not empty and holds no earlier build of ${name}`);
}

/** Runs tsc over the entries and writes the declarations into outDir/dist. */
function emitDeclarations(root: string, outDir: string, entries: readonly string[], tsc: Compiler): void {
  const temp = mkdtempSync(join(tmpdir(), 'zorza-package-'));
  try {
    const { noEmit: _, ...base } = baseCompilerOptions(tsc.version);
    const config = join(temp, 'tsconfig.json');
    writeFileSync(config, JSON.stringify({
      compilerOptions: {
        ...base, ...BROWSER_OPTIONS,
        declaration: true, emitDeclarationOnly: true, rootDir: root, outDir: join(outDir, DIST), newLine: 'lf',
      },
      files: entries.map(e => join(root, e)),
    }, null, 2));
    const run = spawnSync(tsc.command[0], [...tsc.command.slice(1), '-p', config, '--pretty', 'false'], { encoding: 'utf8', cwd: root, maxBuffer: 1 << 26 });
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim();
    if (run.status !== 0) throw new Error(`tsc failed to emit the declarations (TypeScript ${tsc.version.join('.')}, exit ${run.status}):\n${output || run.error?.message || ''}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Builds the package. Throws BuildFailure for sources that do not strip, Error for everything else. */
export async function buildPackage(options: PackageOptions): Promise<PackageResult> {
  const started = performance.now();
  const root = resolve(options.root);
  const outDir = resolve(options.outDir ?? join(root, PACKAGE_DIR));
  const repo = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as RepoManifest;
  guardOutDir(root, outDir, repo.name);
  const entries = entriesOf(repo);
  const librarySources = reachedFiles(root, Object.values(entries));
  for (const s of librarySources) {
    if (!/^(src|shaders)\//.test(s)) throw new Error(`an entry reaches ${s}, which is outside src/ and shaders/`);
  }
  const cliSources = reachedFiles(root, [CLI_ENTRY]);
  for (const s of cliSources) {
    if (!/^(tools|src|shaders)\//.test(s)) throw new Error(`the CLI reaches ${s}, which is outside tools/, src/ and shaders/`);
  }
  const sources = [...new Set([...librarySources, ...cliSources])].sort();
  const declarationSources = sources.filter(s => !s.startsWith('tools/'));

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  // JavaScript.
  const errors: BuildError[] = [];
  const modules: { file: string; code: string; target: string }[] = [];
  for (const source of sources) {
    if (source.endsWith('.d.ts')) continue; // declarations only; copied with the others below
    try {
      const isBin = source === CLI_ENTRY;
      const js = rewriteSpecifiers(stripFile(await readFile(join(root, source), 'utf8'), source));
      const target = join(outDir, jsPathOf(source));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, js, { mode: isBin ? 0o755 : 0o644 });
      modules.push({ file: source, code: js, target });
    } catch (error) {
      if (!(error instanceof BuildError)) throw error;
      errors.push(error);
    }
  }
  errors.push(...checkModuleSyntax(modules));
  if (errors.length > 0) throw new BuildFailure(errors);

  // Declarations.
  if (options.tsc) {
    emitDeclarations(root, outDir, declarationSources, options.tsc);
    for (const source of declarationSources) {
      const target = join(outDir, declarationPathOf(source));
      if (source.endsWith('.d.ts')) {
        await mkdir(dirname(target), { recursive: true });
        await copyFile(join(root, source), target);
        continue;
      }
      if (!existsSync(target)) throw new Error(`tsc wrote no declarations for ${source}`);
      let dts = rewriteSpecifiers(await readFile(target, 'utf8'));
      const directives = referenceDirectives(await readFile(join(root, source), 'utf8')).filter(d => !dts.includes(d));
      if (directives.length > 0) dts = `${directives.join('\n')}\n${dts}`;
      await writeFile(target, dts);
    }
  }

  // The rest of the package.
  const manifest = publishedManifest(repo);
  await writeFile(join(outDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const file of ROOT_FILES) await copyFile(join(root, file), join(outDir, file));

  // What was written must be exactly what the sources map to, and every relative specifier must
  // name a file of the package.
  const files = listFiles(outDir).sort();
  const expected = new Set<string>(['package.json', ...ROOT_FILES]);
  for (const s of sources) if (!s.endsWith('.d.ts')) expected.add(jsPathOf(s));
  if (options.tsc) for (const s of declarationSources) expected.add(declarationPathOf(s));
  const extra = files.filter(f => !expected.has(f));
  const missing = [...expected].filter(f => !files.includes(f));
  if (extra.length > 0 || missing.length > 0) {
    throw new Error(`the package does not match its sources:${extra.map(f => `\n  unexpected ${f}`).join('')}${missing.map(f => `\n  missing ${f}`).join('')}`);
  }
  let jsBytes = 0, declarationBytes = 0;
  const problems: string[] = [];
  for (const file of files.filter(f => f.endsWith('.js') || f.endsWith('.d.ts'))) {
    const code = await readFile(join(outDir, file), 'utf8');
    if (file.endsWith('.d.ts')) declarationBytes += Buffer.byteLength(code); else jsBytes += Buffer.byteLength(code);
    for (const spec of leftoverTsSpecifiers(code)) problems.push(`${file}: '${spec}' still ends in .ts`);
    if (file.endsWith('.d.ts')) {
      for (const name of multilineLiteralTypes(code)) {
        problems.push(`${file}: ${name} is declared with its whole text as its type; annotate the export as string`);
      }
    }
    const specs = findImports(lex(code)).map(r => r.specifier);
    // In the JavaScript a reference directive is a comment that nothing reads.
    if (file.endsWith('.d.ts')) for (const m of code.matchAll(REFERENCE)) specs.push(m[1]);
    for (const spec of specs) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        if (file.startsWith(`${DIST}/tools/`) && spec.startsWith('node:') && isBuiltin(spec)) continue;
        problems.push(`${file}: '${spec}' is not a relative specifier (the package has no dependencies)`);
        continue;
      }
      const target = toPosix(relative(outDir, resolve(join(outDir, dirname(file)), spec)));
      const resolved = file.endsWith('.d.ts') && target.endsWith('.js') ? `${target.slice(0, -3)}.d.ts` : target;
      if (!expected.has(resolved)) problems.push(`${file}: '${spec}' names no file of the package`);
    }
  }
  if (problems.length > 0) throw new Error(`the package has broken files:\n  ${problems.join('\n  ')}`);

  return { outDir, manifest, sources, files, jsBytes, declarationBytes, ms: Math.round(performance.now() - started) };
}

/** The compiler TSC names, or an Error that says how to give one. */
export function compilerFromEnv(value: string | undefined): Compiler {
  if (!value) {
    throw new Error('TSC is not set. The declarations need a TypeScript compiler, and the repository has none (ARCHITECTURE §1).\n'
      + 'Install one outside the repository and point TSC at it, for example:\n'
      + '  npm install --prefix /tmp/ts --ignore-scripts typescript@6.0.3\n'
      + '  TSC=/tmp/ts/node_modules/.bin/tsc node tools/build-package.ts');
  }
  const tsc = value.endsWith('.js') ? probe([process.execPath, value], 'TSC') : probe([value], 'TSC');
  if (!tsc) throw new Error(`TSC=${value} is not a working TypeScript compiler (\`${value} --version\` failed)`);
  if (!atLeast(tsc.version, 6, 0)) throw new Error(`TSC is TypeScript ${tsc.version.join('.')}; the engine needs 6.0 or newer (lib.dom has the WebGPU types from 6.0)`);
  return tsc;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  try {
    const tsc = compilerFromEnv(process.env.TSC);
    const r = await buildPackage({ root: ENGINE_ROOT, outDir: values.out, tsc });
    const kB = (n: number): string => `${(n / 1024).toFixed(0)} kB`;
    console.log(`build-package: ${r.manifest.name}@${r.manifest.version}: ${r.sources.length} sources -> ${r.files.length} files `
      + `(${kB(r.jsBytes)} JavaScript, ${kB(r.declarationBytes)} declarations; TypeScript ${tsc.version.join('.')}) `
      + `-> ${relative(process.cwd(), r.outDir) || '.'} (${r.ms} ms)`);
    return 0;
  } catch (error) {
    console.error(`build-package: FAILED\n${(error as Error).message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
