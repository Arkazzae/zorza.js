// Builds the npm package of the engine into package/: JavaScript and .d.ts
// declarations for the library, a JavaScript CLI, a package.json for
// publication, README.md and LICENSE. The publish
// workflow runs it, then tools/check-package.ts, then `npm publish ./package`.
//
//   node tools/build-package.ts [--out <dir>] [--no-barrels]
//
// The repository's own package.json keeps "exports" on the TypeScript sources,
// so a git install and the repository's pages work without a build (ARCHITECTURE
// §10). This script is the only place that produces JavaScript for npm.
//
// JavaScript: the type stripping of tools/build.ts (Node's stripTypeScriptTypes
// in strip mode), so line and column in each .js equal the .ts source and no
// source maps are needed, after the library takes its production form
// (tools/production.ts: error messages become codes, shader text loses its
// comments; same lines, and same columns outside those); relative `.ts`
// specifiers become `.js`, which has the same length. Declarations: `tsc --declaration --emitDeclarationOnly`
// with the browser options from tsconfig.json, then the
// same specifier rewrite (tsc keeps `.ts` in declaration output) and the
// `/// <reference path>` directives of the sources (tsc drops those).
//
// Development copy: the library modules a package entry reaches, a second time under dist/dev/ in the form of
// tools/build.ts (type stripping only: messages as written, shader comments kept), for the "development" export
// condition that dev servers set. The production files and their declarations are the same with or without it; the
// copy has no declarations of its own, and its modules import only one another, so one app never loads both.
//
// Start barrels (tools/start-barrels.ts): in the production files, a lazy module's imports of modules that are
// already loaded when it loads go through a generated barrel of the stage that brought them, under dist/barrels/, so a
// bundler that makes a chunk per set of entries (esbuild) puts a start in fewer files. Which modules a barrel may list
// comes from tools/start-live.json; the development copy and the declarations keep the direct imports.
//
// The CLI (the bin, `npx zorzajs`) is a developer's tool and prints full messages: it lives in the development copy
// alone, dist/dev/tools/ beside the library modules it loads, and the modules only it reaches (src/pack/report.ts) have
// no production form.
import ts from 'typescript';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BuildError, BuildFailure, checkModuleSyntax, rewriteSpecifiers, stripFile } from './build.ts';
import { commentIndex, productionModule } from './production.ts';
import { findImports, parseSource } from './typescript-source.ts';
import { barrelProblems, planBarrels, readLiveStarts, type BarrelPlan, START_LIVE_COMMAND, START_LIVE_FILE } from './start-barrels.ts';

const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Where the package is built, relative to the repository root (git-ignored). */
export const PACKAGE_DIR = 'package';
/** The directory inside the package that holds the built files, mirroring the repository (dist/src, dist/shaders). */
export const DIST = 'dist';
/** The directory of the development copy (dist/dev/src, dist/dev/shaders), mirroring the repository the same way. */
export const DEV_DIST = `${DIST}/dev`;
/** The export condition that selects the development copy; it sits between "types" and "default". */
export const DEVELOPMENT_CONDITION = 'development';
/** The directory of the start barrels, which no entry exports. */
export const BARRELS = `${DIST}/barrels`;
const CLI_ENTRY = 'tools/cli.ts';
/** Files written from the repository root into the package (README.md has its relative links rewritten for npm). */
export const ROOT_FILES: readonly string[] = ['README.md', 'LICENSE'];

const GITHUB_REPO = /(?:git\+)?https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/;

/**
 * Rewrites repository-relative image and document links in README.md to absolute
 * GitHub URLs so images and links resolve on npmjs.com. Fenced code blocks are untouched.
 */
export function rewriteReadmeForNpm(readme: string, repo: RepoManifest): string {
  const rawUrl = typeof repo.repository === 'string'
    ? repo.repository
    : (typeof repo.repository === 'object' && repo.repository !== null && typeof (repo.repository as { url?: unknown }).url === 'string'
      ? (repo.repository as { url: string }).url
      : '');
  const match = GITHUB_REPO.exec(rawUrl);
  if (!match) return readme;
  const slug = `${match[1]}/${match[2]}`;
  const ref = repo.version.includes('-dev') ? 'main' : `v${repo.version}`;
  const rawBase = `https://raw.githubusercontent.com/${slug}/${ref}/`;
  const blobBase = `https://github.com/${slug}/blob/${ref}/`;
  const treeBase = `https://github.com/${slug}/tree/${ref}/`;
  const isRelative = (target: string): boolean =>
    target.length > 0 && !/^(?:https?:|mailto:|#|data:|\/)/i.test(target);
  const toRaw = (target: string): string => (isRelative(target) ? `${rawBase}${target.replace(/^\.\//, '')}` : target);
  const toLink = (target: string): string => {
    if (!isRelative(target)) return target;
    const clean = target.replace(/^\.\//, '');
    const pathOnly = clean.split('#')[0] ?? clean;
    return `${pathOnly.endsWith('/') ? treeBase : blobBase}${clean}`;
  };
  let inFence = false;
  return readme.split('\n').map(line => {
    if (/^\s*```/.test(line)) { inFence = !inFence; return line; }
    if (inFence) return line;
    return line
      .replace(/\b(srcset|src)="([^"]+)"/g, (_, attr: string, target: string) => `${attr}="${toRaw(target)}"`)
      .replace(/(!?)\[([^\]]*)\]\(([^)\s]+)\)/g, (_, bang: string, label: string, target: string) =>
        `${bang}[${label}](${bang ? toRaw(target) : toLink(target)})`);
  }).join('\n');
}

/** The fields of the repository's package.json this script reads. */
export interface RepoManifest {
  name: string;
  version: string;
  exports: Record<string, string>;
  sideEffects?: false | readonly string[];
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

/** The development copy of one source of the library or the CLI: `src/a/b.ts` → `dist/dev/src/a/b.js`. */
export function devJsPathOf(source: string): string {
  if (!/^(src|shaders|tools)\//.test(source)) throw new Error(`not a module of the package: ${source}`);
  return `${DEV_DIST}/${jsPathOf(source).slice(DIST.length + 1)}`;
}

/**
 * How an import from `file` of the package to `target` crosses between the development copy and the rest, or null when
 * it stays on one side. A crossing would load parts of both copies in one app: two EngineError classes, two of every
 * module's state.
 */
export function copyCrossing(file: string, target: string): string | null {
  const from = file.startsWith(`${DEV_DIST}/`), to = target.startsWith(`${DEV_DIST}/`);
  if (from && !to) return `leaves the development copy for ${target}`;
  if (!from && to) return `names ${target} of the development copy`;
  return null;
}

/** The declarations of one source: `src/a/b.ts` → `dist/src/a/b.d.ts`; a `.d.ts` source keeps its name. */
export function declarationPathOf(source: string): string {
  return source.endsWith('.d.ts') ? `${DIST}/${source}` : `${DIST}/${source.slice(0, -3)}.d.ts`;
}

/**
 * The package.json npm receives: the identity fields of the repository's, the exports map on the built
 * files with "types" first (TypeScript takes the first condition that matches, so the development copy shares the
 * declarations), then "development" on the development copy, then "default" on the production files, the CLI bin in
 * the development copy, no scripts, no dependencies, and no "engines" (the repository's `node >=24` is for its tools;
 * the package is JavaScript that needs no particular Node).
 */
export function publishedManifest(repo: RepoManifest): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of COPIED_FIELDS) if (repo[field] !== undefined) out[field] = repo[field];
  out.type = 'module';
  const entries = entriesOf(repo);
  out.types = `./${declarationPathOf(entries['.'])}`;
  const exports: Record<string, unknown> = {};
  for (const [subpath, source] of Object.entries(entries)) {
    exports[subpath] = { types: `./${declarationPathOf(source)}`, [DEVELOPMENT_CONDITION]: `./${devJsPathOf(source)}`, default: `./${jsPathOf(source)}` };
  }
  exports['./package.json'] = './package.json';
  out.exports = exports;
  out.bin = { zorzajs: `./${devJsPathOf(CLI_ENTRY)}` };
  out.files = [DIST];
  out.sideEffects = repo.sideEffects
    ? repo.sideEffects.flatMap(source => {
      const path = source.replace(/^\.\//, '');
      return [`./${jsPathOf(path)}`, `./${devJsPathOf(path)}`];
    })
    : false;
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
    const specs = findImports(parseSource(code)).map(r => r.specifier);
    if (file.endsWith('.ts')) for (const m of code.matchAll(REFERENCE)) specs.push(m[1]);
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
  for (const r of findImports(parseSource(code))) {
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
  /** Route lazy modules' imports through start barrels (default); tools/start-live.ts builds without them. */
  barrels?: boolean;
}

export interface PackageResult {
  outDir: string;
  /** The published package.json as written. */
  manifest: Record<string, unknown>;
  /** Source files (relative) the entries or the CLI reach. */
  sources: string[];
  /** Files written under the output directory, relative, POSIX, sorted. */
  files: string[];
  /** The production JavaScript (dist/src, dist/shaders). */
  jsBytes: number;
  /** The JavaScript of the development copy (dist/dev), the CLI's included. */
  developmentBytes: number;
  declarationBytes: number;
  /** The start barrels the build wrote and the production files it rewrote for them, or null without barrels. */
  barrels: BarrelPlan | null;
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

/** Emit declarations with the same strict browser options as npm run typecheck. */
function emitDeclarations(root: string, outDir: string, entries: readonly string[]): void {
  const config = ts.parseJsonConfigFileContent({
    extends: join(ENGINE_ROOT, 'tsconfig.json'),
    compilerOptions: { noEmit: false, noEmitOnError: true, declaration: true, emitDeclarationOnly: true, stripInternal: true, rootDir: root, outDir: join(outDir, DIST), newLine: 'lf' },
    files: entries,
    include: [],
  }, ts.sys, root);
  const program = ts.createProgram(config.fileNames, config.options);
  const diagnostics = [...config.errors, ...program.emit().diagnostics];
  if (diagnostics.length) {
    throw new Error(ts.formatDiagnostics(diagnostics, {
      getCurrentDirectory: () => root, getNewLine: () => '\n', getCanonicalFileName: path => path,
    }));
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
  // The production files and their declarations hold what the entries reach; the development copy holds that and
  // what the CLI reaches.
  const productionSources = new Set(librarySources);
  const declarationSources = librarySources;
  const developmentSources = new Set(sources.filter(s => !s.endsWith('.d.ts')));

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  // JavaScript.
  const errors: BuildError[] = [];
  const modules: { file: string; code: string; target: string }[] = [];
  const index = commentIndex(root);
  for (const source of sources) {
    if (source.endsWith('.d.ts')) continue; // declarations only; copied with the others below
    try {
      const text = await readFile(join(root, source), 'utf8');
      if (productionSources.has(source)) {
        // The library ships in its production form: error codes in place of its messages, shader text without its
        // comments (tools/production.ts).
        const js = rewriteSpecifiers(stripFile(productionModule(text, source, index, repo.version), source));
        const target = join(outDir, jsPathOf(source));
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, js, { mode: 0o644 });
        modules.push({ file: source, code: js, target });
      }
      // The development copy: the module as tools/build.ts writes it, with every message as written.
      const dev = rewriteSpecifiers(stripFile(text, source));
      const devTarget = join(outDir, devJsPathOf(source));
      await mkdir(dirname(devTarget), { recursive: true });
      await writeFile(devTarget, dev, { mode: source === CLI_ENTRY ? 0o755 : 0o644 });
      modules.push({ file: devJsPathOf(source), code: dev, target: devTarget });
    } catch (error) {
      if (!(error instanceof BuildError)) throw error;
      errors.push(error);
    }
  }
  errors.push(...checkModuleSyntax(modules));
  if (errors.length > 0) throw new BuildFailure(errors);

  // Start barrels, over the production modules.
  const barrelFiles: string[] = [];
  let barrels: BarrelPlan | null = null;
  if (options.barrels ?? true) {
    const live = readLiveStarts(root) ?? readLiveStarts(ENGINE_ROOT);
    if (live === null) throw new Error(`${START_LIVE_FILE} is missing: run ${START_LIVE_COMMAND}`);
    const production = new Map(modules.filter(m => !m.file.startsWith(`${DEV_DIST}/`)).map(m => [jsPathOf(m.file), m.code]));
    const entryFiles = Object.values(entries).map(jsPathOf);
    const plan = planBarrels(production, entryFiles, BARRELS, live);
    barrels = plan;
    const problems = barrelProblems(production, entryFiles, plan);
    if (problems.length > 0) throw new Error(`the start barrels break the package:\n  ${problems.join('\n  ')}`);
    await mkdir(join(outDir, BARRELS), { recursive: true });
    for (const b of plan.barrels) { await writeFile(join(outDir, b.path), b.code, { mode: 0o644 }); barrelFiles.push(b.path); }
    for (const [path, code] of plan.rewritten) await writeFile(join(outDir, path), code, { mode: 0o644 });
  }

  // Declarations.
  emitDeclarations(root, outDir, declarationSources);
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

  // The rest of the package.
  const manifest = publishedManifest(repo);
  await writeFile(join(outDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const file of ROOT_FILES) {
    if (file === 'README.md') {
      const readme = await readFile(join(root, file), 'utf8');
      await writeFile(join(outDir, file), rewriteReadmeForNpm(readme, repo));
    } else {
      await copyFile(join(root, file), join(outDir, file));
    }
  }

  // What was written must be exactly what the sources map to, every relative specifier must
  // name a file of the package, and the development copy and the rest must not name each other's files.
  const files = listFiles(outDir).sort();
  const expected = new Set<string>(['package.json', ...ROOT_FILES]);
  for (const s of productionSources) if (!s.endsWith('.d.ts')) expected.add(jsPathOf(s));
  for (const s of developmentSources) expected.add(devJsPathOf(s));
  for (const s of declarationSources) expected.add(declarationPathOf(s));
  for (const b of barrelFiles) expected.add(b);
  const extra = files.filter(f => !expected.has(f));
  const missing = [...expected].filter(f => !files.includes(f));
  if (extra.length > 0 || missing.length > 0) {
    throw new Error(`the package does not match its sources:${extra.map(f => `\n  unexpected ${f}`).join('')}${missing.map(f => `\n  missing ${f}`).join('')}`);
  }
  let jsBytes = 0, developmentBytes = 0, declarationBytes = 0;
  const problems: string[] = [];
  const inDevelopment = (path: string): boolean => path.startsWith(`${DEV_DIST}/`);
  for (const file of files.filter(f => f.endsWith('.js') || f.endsWith('.d.ts'))) {
    const code = await readFile(join(outDir, file), 'utf8');
    if (file.endsWith('.d.ts')) declarationBytes += Buffer.byteLength(code);
    else if (inDevelopment(file)) developmentBytes += Buffer.byteLength(code);
    else jsBytes += Buffer.byteLength(code);
    for (const spec of leftoverTsSpecifiers(code)) problems.push(`${file}: '${spec}' still ends in .ts`);
    if (file.endsWith('.d.ts')) {
      for (const name of multilineLiteralTypes(code)) {
        problems.push(`${file}: ${name} is declared with its whole text as its type; annotate the export as string`);
      }
    }
    const specs = findImports(parseSource(code)).map(r => r.specifier);
    // In the JavaScript a reference directive is a comment that nothing reads.
    if (file.endsWith('.d.ts')) for (const m of code.matchAll(REFERENCE)) specs.push(m[1]);
    for (const spec of specs) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        if (file.startsWith(`${DEV_DIST}/tools/`) && spec.startsWith('node:') && isBuiltin(spec)) continue;
        problems.push(`${file}: '${spec}' is not a relative specifier (the package has no dependencies)`);
        continue;
      }
      const target = toPosix(relative(outDir, resolve(join(outDir, dirname(file)), spec)));
      const resolved = file.endsWith('.d.ts') && target.endsWith('.js') ? `${target.slice(0, -3)}.d.ts` : target;
      const crossing = copyCrossing(file, resolved);
      if (!expected.has(resolved)) problems.push(`${file}: '${spec}' names no file of the package`);
      else if (crossing !== null) problems.push(`${file}: '${spec}' ${crossing}`);
    }
  }
  if (problems.length > 0) throw new Error(`the package has broken files:\n  ${problems.join('\n  ')}`);

  return { outDir, manifest, sources, files, jsBytes, developmentBytes, declarationBytes, barrels, ms: Math.round(performance.now() - started) };
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { out: { type: 'string' }, 'no-barrels': { type: 'boolean', default: false } } });
  try {
    const r = await buildPackage({ root: ENGINE_ROOT, outDir: values.out, barrels: !values['no-barrels'] });
    const kB = (n: number): string => `${(n / 1024).toFixed(0)} kB`;
    console.log(`build-package: ${r.manifest.name}@${r.manifest.version}: ${r.sources.length} sources -> ${r.files.length} files `
      + `(${kB(r.jsBytes)} JavaScript, ${kB(r.developmentBytes)} development copy, ${kB(r.declarationBytes)} declarations; TypeScript ${ts.version}) `
      + `-> ${relative(process.cwd(), r.outDir) || '.'} (${r.ms} ms)`);
    return 0;
  } catch (error) {
    console.error(`build-package: FAILED\n${(error as Error).message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
