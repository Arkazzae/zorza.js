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

const RELATIVE_TS_SPEC = /^\.{1,2}\/[^\r\n]*\.ts$/;
// `of` is not here: it is a keyword only in a for header (FOR_PAREN), elsewhere a plain identifier.
const REGEX_PRECEDERS = new Set([
  'return', 'throw', 'case', 'default', 'delete', 'void', 'typeof', 'in', 'instanceof', 'new', 'yield', 'await',
  'else', 'do', 'break', 'continue', 'debugger', 'extends',
]);
const STMT_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const STMT_START_KEYWORDS = new Set(['export', 'default', 'else', 'do', 'try', 'finally']);

/** Kinds of an open parenthesis: an expression's, an if/while/with header's, a for header's. */
const EXPR_PAREN = 0, STMT_PAREN = 1, FOR_PAREN = 2;

/** JavaScript's white space and line terminators, the non-ASCII ones included. */
function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || c === 0xa0 || c === 0xfeff || c === 0x1680
    || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;
}

/** JavaScript's line terminators: they end a line comment and cannot occur in a regex. */
function isLineEnd(c: number): boolean {
  return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
}

/**
 * Whether c can start an identifier: ASCII letters, _ and $, a backslash (a \u escape), and any other non-ASCII code
 * unit that is not white space; outside strings, templates, regexes and comments nothing else of that range is valid.
 */
function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c === 92 || (c >= 128 && !isSpace(c));
}

/** Whether a token makes the next identifier a property or private name: `.x`, `?.x`, `#x`. */
function isMemberMark(t: string): boolean {
  return t === '.' || t === '?.' || t === '#';
}

function isIdentPart(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

function skipWsAndComments(code: string, i: number): number {
  const n = code.length;
  while (i < n) {
    const c = code.charCodeAt(i);
    if (isSpace(c)) { i++; continue; }
    if (c === 47 && i + 1 < n) {
      const next = code.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < n && !isLineEnd(code.charCodeAt(i))) i++;
        continue;
      }
      if (next === 42) {
        i += 2;
        while (i + 1 < n && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++;
        i = Math.min(i + 2, n);
        continue;
      }
    }
    break;
  }
  return i;
}

function matchesImportMetaUrlClose(code: string, pos: number): boolean {
  let i = skipWsAndComments(code, pos);
  if (code[i] !== ',') return false;
  for (const expected of ['import', '.', 'meta', '.', 'url', ')']) {
    i = skipWsAndComments(code, i + (expected === 'import' ? 1 : 0));
    if (!code.startsWith(expected, i)) return false;
    if (expected.length > 1 && i + expected.length < code.length && isIdentPart(code.charCodeAt(i + expected.length))) return false;
    i += expected.length;
  }
  return true;
}

/**
 * Rewrites relative `.ts` specifiers to `.js` in static imports and re-exports,
 * string-literal dynamic `import()`, and `new URL('./x.ts', import.meta.url)`.
 * Comments, string literals and template literals are skipped so code-like text
 * inside them is never altered. Bare, absolute and non-`.ts` specifiers are left
 * alone. Each rewritten specifier (in its original `.ts` form) is pushed to
 * `found` when given.
 */
export function rewriteSpecifiers(code: string, found?: string[]): string {
  const n = code.length;
  let out = '', last = 0, i = 0;
  // Track the last three significant tokens (value + whether an identifier) to recognise specifier contexts.
  type TokenKind = 'id' | 'num' | 'str' | 'punc';
  let t0 = '', t1 = '', t2 = '';
  let k0: TokenKind = 'punc' as TokenKind;
  let atStmtStart = true;
  let afterStmtParen = false;
  let afterExprBrace = false;
  let wasTernaryColon = false;
  let bracketDepth = 0;
  // Paren, brace and ternary stacks so `/` after `)` or `}` is disambiguated accurately.
  const stmtParens: number[] = [];
  const exprBraces: boolean[] = [];
  const pendingBodies: { depth: number; isExpr: boolean }[] = [];
  const ternaryDepths: number[] = [];
  // Nesting stack for template literal `${ ... }` expressions (counts open `{` per active template).
  const templateDepths: number[] = [];
  const depth = (): number => stmtParens.length + exprBraces.length + bracketDepth;
  // After t0, an expression starts (so `/` opens a regex and `{` an object): a keyword operator, or `of` in a for header.
  const keywordBeforeExpression = (): boolean => k0 === 'id' && !isMemberMark(t1)
    && (REGEX_PRECEDERS.has(t0) || (t0 === 'of' && stmtParens[stmtParens.length - 1] === FOR_PAREN));

  const push = (val: string, kind: 'id' | 'num' | 'str' | 'punc', nextStmtStart = false): void => {
    const prevT0 = t0;
    t2 = t1; t1 = t0; t0 = val; k0 = kind;
    atStmtStart = nextStmtStart || (
      kind === 'id' && !isMemberMark(prevT0) && (STMT_START_KEYWORDS.has(val) || (val === 'async' && atStmtStart))
    );
  };

  const scanString = (quote: number): number => {
    let j = i + 1;
    while (j < n) {
      const ch = code.charCodeAt(j);
      if (ch === 92) { j += 2; continue; }
      if (ch === quote) return j + 1;
      if (ch === 10 || ch === 13) return j;
      j++;
    }
    return n;
  };

  // Advances `i` to the end of a template chunk; returns true when stopping at `${`, false at closing `` ` `` or EOF.
  const scanTemplateChunk = (start: number): boolean => {
    let j = start;
    while (j < n) {
      const ch = code.charCodeAt(j);
      if (ch === 92) { j += 2; continue; }
      if (ch === 96) { i = j + 1; return false; }
      if (ch === 36 && j + 1 < n && code.charCodeAt(j + 1) === 123) {
        templateDepths.push(0);
        i = j + 2;
        return true;
      }
      j++;
    }
    i = n;
    return false;
  };

  while (i < n) {
    const c = code.charCodeAt(i);
    // Whitespace
    if (isSpace(c)) { i++; continue; }
    // Comments or regex literal or division
    if (c === 47) {
      const next = i + 1 < n ? code.charCodeAt(i + 1) : 0;
      if (next === 47) {
        i += 2;
        while (i < n && !isLineEnd(code.charCodeAt(i))) i++;
        continue;
      }
      if (next === 42) {
        i += 2;
        while (i + 1 < n && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++;
        i = Math.min(i + 2, n);
        continue;
      }
      const isRegex = k0 === 'punc'
        ? (t0 === ')' ? afterStmtParen : t0 === '}' ? !afterExprBrace : (t0 !== ']' && t0 !== '++' && t0 !== '--'))
        : keywordBeforeExpression();
      if (isRegex) {
        let j = i + 1, inClass = false;
        while (j < n) {
          const ch = code.charCodeAt(j);
          if (ch === 92) { j += 2; continue; }
          if (ch === 91) inClass = true;
          else if (ch === 93) inClass = false;
          else if (ch === 47 && !inClass) { j++; break; }
          else if (isLineEnd(ch)) break;
          j++;
        }
        while (j < n && isIdentPart(code.charCodeAt(j))) j++;
        i = j;
        push('/', 'str');
        continue;
      }
      i++;
      push('/', 'punc');
      continue;
    }
    // Template literal
    if (c === 96) {
      if (scanTemplateChunk(i + 1)) push('${', 'punc');
      else push('`', 'str');
      continue;
    }
    // Single or double quoted string
    if (c === 39 || c === 34) {
      const end = scanString(c);
      const spec = code.slice(i + 1, end - 1);
      if (end > i + 1 && code.charCodeAt(end - 1) === c && RELATIVE_TS_SPEC.test(spec) && !spec.endsWith('.d.ts')) {
        let rewrite = false;
        if ((t0 === 'from' || t0 === 'import') && !isMemberMark(t1)) {
          rewrite = true;
        } else if (t0 === '(' && t1 === 'import' && !isMemberMark(t2)) {
          const after = code[skipWsAndComments(code, end)];
          if (after === ',' || after === ')') rewrite = true;
        } else if (t0 === '(' && t1 === 'URL' && t2 === 'new') {
          if (matchesImportMetaUrlClose(code, end)) rewrite = true;
        }
        if (rewrite) {
          found?.push(spec);
          out += code.slice(last, end - 3) + 'js';
          last = end - 1;
        }
      }
      i = end;
      push('""', 'str');
      continue;
    }
    // Identifier
    if (isIdentStart(c)) {
      let j = i;
      while (j < n && isIdentPart(code.charCodeAt(j))) {
        // A \u{…} escape: its braces belong to the name.
        j = code.charCodeAt(j) === 92 && code.charCodeAt(j + 2) === 123 ? code.indexOf('}', j) + 1 || n : j + 1;
      }
      const id = code.slice(i, j);
      if ((id === 'function' || id === 'class') && !isMemberMark(t0)) {
        pendingBodies.push({ depth: depth(), isExpr: !atStmtStart });
      }
      push(id, 'id');
      i = j;
      continue;
    }
    // Number
    if (c >= 48 && c <= 57) {
      let j = i + 1;
      while (j < n && (isIdentPart(code.charCodeAt(j)) || code.charCodeAt(j) === 46)) j++;
      push('0', 'num');
      i = j;
      continue;
    }
    // Parentheses
    if (c === 40) {
      const isStmt = k0 === 'id' && (
        (!isMemberMark(t1) && STMT_PAREN_KEYWORDS.has(t0)) ||
        (t0 === 'await' && t1 === 'for' && !isMemberMark(t2))
      );
      stmtParens.push(!isStmt ? EXPR_PAREN : t0 === 'for' || t0 === 'await' ? FOR_PAREN : STMT_PAREN);
      push('(', 'punc');
      i++;
      continue;
    }
    if (c === 41) {
      afterStmtParen = (stmtParens.pop() ?? EXPR_PAREN) !== EXPR_PAREN;
      push(')', 'punc', afterStmtParen);
      i++;
      continue;
    }
    // Braces (track template literal `${ ... }` exits and expression vs block braces)
    if (c === 123) {
      if (templateDepths.length > 0) templateDepths[templateDepths.length - 1]++;
      const d = depth();
      let isExpr: boolean;
      if (pendingBodies.length > 0 && pendingBodies[pendingBodies.length - 1].depth === d) {
        isExpr = pendingBodies.pop()!.isExpr;
      } else if (k0 === 'punc') {
        isExpr = t0 === ':'
          ? (wasTernaryColon || exprBraces[exprBraces.length - 1] === true)
          : (t0 !== '' && t0 !== ';' && t0 !== '{' && t0 !== '}' && t0 !== ')' && t0 !== ']' && t0 !== '=>');
      } else if (k0 === 'id') {
        isExpr = keywordBeforeExpression() && t0 !== 'else' && t0 !== 'do';
      } else {
        isExpr = false;
      }
      exprBraces.push(isExpr);
      push('{', 'punc', !isExpr);
      i++;
      continue;
    }
    if (c === 125) {
      if (templateDepths.length > 0) {
        if (templateDepths[templateDepths.length - 1] === 0) {
          templateDepths.pop();
          if (scanTemplateChunk(i + 1)) push('${', 'punc');
          else push('`', 'str');
          continue;
        }
        templateDepths[templateDepths.length - 1]--;
      }
      afterExprBrace = exprBraces.pop() ?? false;
      push('}', 'punc', !afterExprBrace);
      i++;
      continue;
    }
    // Semicolon (clears any bodyless ambient/overload function header at this depth)
    if (c === 59) {
      const d = depth();
      while (pendingBodies.length > 0 && pendingBodies[pendingBodies.length - 1].depth >= d) pendingBodies.pop();
      push(';', 'punc', true);
      i++;
      continue;
    }
    // =>
    if (c === 61 && i + 1 < n && code.charCodeAt(i + 1) === 62) {
      push('=>', 'punc');
      i += 2;
      continue;
    }
    // ?, ?., ??
    if (c === 63) {
      const next = i + 1 < n ? code.charCodeAt(i + 1) : 0;
      if (next === 63) { push('??', 'punc'); i += 2; continue; }
      const afterDot = i + 2 < n ? code.charCodeAt(i + 2) : 0;
      if (next === 46 && !(afterDot >= 48 && afterDot <= 57)) { push('?.', 'punc'); i += 2; continue; }
      ternaryDepths.push(depth());
      push('?', 'punc');
      i++;
      continue;
    }
    // :
    if (c === 58) {
      const d = depth();
      if (ternaryDepths.length > 0 && ternaryDepths[ternaryDepths.length - 1] === d) {
        ternaryDepths.pop();
        wasTernaryColon = true;
      } else {
        wasTernaryColon = false;
      }
      push(':', 'punc', !wasTernaryColon && exprBraces[exprBraces.length - 1] !== true);
      i++;
      continue;
    }
    // Brackets
    if (c === 91) { bracketDepth++; push('[', 'punc'); i++; continue; }
    if (c === 93) { if (bracketDepth > 0) bracketDepth--; push(']', 'punc'); i++; continue; }
    // ++ and --
    if ((c === 43 || c === 45) && i + 1 < n && code.charCodeAt(i + 1) === c) {
      push(c === 43 ? '++' : '--', 'punc');
      i += 2;
      continue;
    }
    // Punctuation
    push(code[i], 'punc');
    i++;
  }
  return last === 0 ? code : out + code.slice(last);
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
// decoded once, whole: a pipe read can end inside a multi-byte character.
// Decoding reads separately can put U+FFFD in valid code, including where the
// input contains Unicode whitespace outside comments and string literals.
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
