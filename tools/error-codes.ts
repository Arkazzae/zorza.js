// Error codes of the production build. The sources keep their full messages (fail, assert, new EngineError in
// src/core/assert.ts), and so do the dev build (tools/build.ts) and the tests. The shipped package
// (tools/build-package.ts) and the benchmarks' production bundles replace each message written in place (a string, a
// template, or a `+` of them) by a short code and the message's interpolated values, `ZE3K9QF 3 leaf`, and EngineError
// adds a link to docs/reference/errors.md, which lists every code with its full text (`node tools/error-codes.ts
// --docs`). A code is stable: a hash of the message's text with its placeholders and of its file, so moving the line
// keeps it and editing the text gives a new one.
//
// The transform keeps the line count of every file, and the column of every character where the shorter message fits
// on its first line (most sites): the rest of the span is padded with spaces outside the string. A site whose
// message is not written in place (a variable, a conditional) keeps its text.
//
//   node tools/error-codes.ts --docs     write docs/reference/errors.md
//   node tools/error-codes.ts --check    fail unless docs/reference/errors.md is current
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Where a code's full text is documented (the repository's reference page). */
export const ERRORS_DOC = 'docs/reference/errors.md';
export const ERRORS_URL = 'https://github.com/Arkazzae/zorza.js/blob/main/docs/reference/errors.md';

/** A code: `ZE` and five base-36 characters. */
export const CODE_PATTERN = /\bZE[0-9A-Z]{5}\b/g;

export interface ErrorSite {
  readonly code: string;
  /** The message's text with `{0}`, `{1}`, … where its values go. */
  readonly template: string;
  /** The values' source text, in order. */
  readonly values: readonly string[];
  /** Repository path of the file. */
  readonly file: string;
  /** 1-based line of the message. */
  readonly line: number;
}

/** The code of a message `template` written in `file`. */
export function errorCode(file: string, template: string): string {
  const h = createHash('sha256').update(`${file}\n${template}`).digest();
  const n = h.readUInt32BE(0) % 36 ** 5;
  return `ZE${n.toString(36).toUpperCase().padStart(5, '0')}`;
}

/** The message argument of an error call, or null: fail(m), assert(c, m), new EngineError(m). */
function messageOf(node: ts.Node): ts.Expression | null {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    if (node.expression.text === 'fail' && node.arguments.length >= 1) return node.arguments[0];
    if (node.expression.text === 'assert' && node.arguments.length === 2) return node.arguments[1];
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'EngineError' && node.arguments?.length === 1) {
    return node.arguments[0];
  }
  return null;
}

/** A message written in place as text and values, or null (a variable, a call, a conditional: kept as it is). */
function parts(e: ts.Expression, sf: ts.SourceFile): { text: string; values: string[] } | null {
  const esc = (t: string): string => t.replace(/[{}]/g, (c) => c + c);
  const literal = (x: ts.Expression): boolean => ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x) || ts.isTemplateExpression(x);
  // A `+` chain, flattened along its left spine (`+` groups to the left, so a right operand that is itself a `+` was
  // parenthesized and is one value: `'n ' + (i + 1)`). It is concatenation from its first text on, so that text must be
  // its first or second operand (`a + b + 'x'` adds a and b first).
  const operands: ts.Expression[] = [];
  const flatten = (x: ts.Expression): void => {
    while (ts.isParenthesizedExpression(x)) x = x.expression;
    if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken) { flatten(x.left); operands.push(x.right); } else operands.push(x);
  };
  flatten(e);
  const first = operands.findIndex(literal);
  if (first < 0 || first > 1) return null;
  let text = '';
  const values: string[] = [];
  const value = (x: ts.Expression): void => { text += `{${values.length}}`; values.push(x.getText(sf)); };
  for (const x of operands) {
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) text += esc(x.text);
    else if (ts.isTemplateExpression(x)) {
      text += esc(x.head.text);
      for (const span of x.templateSpans) { value(span.expression); text += esc(span.literal.text); }
    } else value(x);
  }
  return { text, values };
}

/** Every error site of `code` (a module's TypeScript or stripped JavaScript), in source order. */
export function errorSites(code: string, file: string): { site: ErrorSite; node: ts.Expression }[] {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const out: { site: ErrorSite; node: ts.Expression }[] = [];
  const visit = (n: ts.Node): void => {
    const m = messageOf(n);
    if (m !== null) {
      const p = parts(m, sf);
      if (p !== null && !/^ZE[0-9A-Z]{5}\b/.test(p.text)) {
        out.push({
          node: m,
          site: { code: errorCode(file, p.text), template: p.text, values: p.values, file, line: sf.getLineAndCharacterOfPosition(m.getStart(sf)).line + 1 },
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The short message of a site: its code and its values, as a template literal. */
function shortMessage(site: ErrorSite): string {
  return `\`${site.code}${site.values.map((v) => ` \${${v}}`).join('')}\``;
}

/**
 * `code` with every error message written in place replaced by its code and values. The line count stays; where the
 * short message fits on the original's first line, so does every column (the rest is spaces outside the string).
 */
export function transformErrors(code: string, file: string): { code: string; sites: ErrorSite[] } {
  const found = errorSites(code, file);
  // Innermost first would be wrong for nested sites (a message that builds another): replace outermost spans only.
  const spans = found.map((f) => ({ ...f, start: f.node.getStart(), end: f.node.getEnd() })).sort((a, b) => a.start - b.start);
  const kept: typeof spans = [];
  for (const s of spans) if (!kept.some((k) => s.start >= k.start && s.end <= k.end)) kept.push(s);
  let out = '', at = 0;
  for (const s of kept) {
    const original = code.slice(s.start, s.end);
    const short = shortMessage(s.site);
    const firstLine = original.indexOf('\n') < 0 ? original.length : original.indexOf('\n');
    let replacement: string;
    if (!short.includes('\n') && short.length <= firstLine) {
      // Same length and the same newlines: every column of the file stays.
      replacement = short + original.slice(short.length).replace(/[^\n]/g, ' ');
    } else {
      // The values span lines: keep the line count, the columns of this site's lines move.
      const lines = original.split('\n').length - short.split('\n').length;
      replacement = short + '\n'.repeat(Math.max(0, lines));
    }
    out += code.slice(at, s.start) + replacement;
    at = s.end;
  }
  return { code: out + code.slice(at), sites: kept.map((k) => k.site) };
}

/** src/core/assert.ts's EngineError in the production build: a coded message gets the link to its full text. */
export function transformAssert(code: string): string {
  const anchor = '    super(message);\n';
  if (code.split(anchor).length !== 2) throw new Error('error-codes.ts: EngineError\'s constructor no longer reads `super(message);`');
  return code.replace(anchor, `    super(/^ZE[0-9A-Z]{5}( |$)/.test(message) ? \`\${message} (${ERRORS_URL}#\${message.slice(0, 7).toLowerCase()})\` : message);\n`);
}

/** The production transform of one module of the package or a bundle (`file`: its repository path). */
export function productionModule(code: string, file: string): string {
  const transformed = transformErrors(code, file).code;
  return file === 'src/core/assert.ts' || file === 'src/core/assert.js' ? transformAssert(transformed) : transformed;
}

interface LoadArgs { path: string }
interface PluginBuild { onLoad(o: { filter: RegExp }, cb: (a: LoadArgs) => { contents: string; loader: string } | undefined): void }

/**
 * An esbuild plugin for a production bundle: each module of src/ or shaders/ under one of `roots` (the repository, or
 * a type-stripped build of it whose files are `.js`) is loaded through productionModule, coded as the package is.
 */
export function errorCodesPlugin(roots: readonly string[]): { name: string; setup(b: PluginBuild): void } {
  const real = roots.map((r) => realpathSync(r));
  return {
    name: 'error-codes',
    setup(b) {
      b.onLoad({ filter: /[\\/](src|shaders)[\\/].*\.[jt]s$/ }, ({ path }) => {
        for (const root of real) {
          const rel = relative(root, path).split(sep).join('/');
          if (!/^(src|shaders)\//.test(rel) || rel.endsWith('.d.ts')) continue;
          // The code is keyed on the source's path: a stripped module has the codes its TypeScript has.
          const file = rel.replace(/\.js$/, '.ts');
          return { contents: productionModule(readFileSync(path, 'utf8'), file), loader: path.endsWith('.ts') ? 'ts' : 'js' };
        }
        return undefined;
      });
    },
  };
}

/**
 * Every site of the repository's sources (src/ and shaders/), by code; throws on a code two texts share. The files are
 * those of the working tree the build sees: tracked ones still on disk and new ones git does not ignore, so a module
 * not yet added is in the table as it is in the package.
 */
export function errorTable(root = ROOT): Map<string, ErrorSite[]> {
  const listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'shaders'], { cwd: root, encoding: 'utf8' });
  const files = [...new Set(listed.trim().split('\n'))].sort()
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts') && existsSync(join(root, f)));
  const table = new Map<string, ErrorSite[]>();
  for (const f of files) {
    for (const { site } of errorSites(readFileSync(join(root, f), 'utf8'), f)) {
      const list = table.get(site.code) ?? [];
      if (list.length > 0 && (list[0].template !== site.template || list[0].file !== site.file)) {
        throw new Error(`error-codes.ts: ${site.code} is both ${list[0].file}:${list[0].line} and ${site.file}:${site.line}; change one text`);
      }
      list.push(site);
      table.set(site.code, list);
    }
  }
  return table;
}

/** docs/reference/errors.md: every code with its text, file and lines, sorted by file then code. */
export function errorsDoc(table: Map<string, ErrorSite[]>): string {
  const rows = [...table.values()].sort((a, b) => a[0].file.localeCompare(b[0].file) || a[0].code.localeCompare(b[0].code));
  const esc = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const lines = [
    '# Error codes',
    '',
    'The published package throws `EngineError`s with a short code and the values the message interpolates, `ZE3K9QF 3 leaf`, and a link here. Each code below gives the full text, with `{0}`, `{1}`, … where those values go, in order. The repository\'s sources, its dev build and its tests throw the full text itself.',
    '',
    'This page is generated by `node tools/error-codes.ts --docs` from the sources (`tools/error-codes.ts`).',
    '',
    '| Code | Message | Where |',
    '|---|---|---|',
  ];
  for (const sites of rows) {
    const s = sites[0];
    lines.push(`| <a id="${s.code.toLowerCase()}"></a>\`${s.code}\` | ${esc(s.template)} | \`${s.file}\`:${sites.map((x) => x.line).join(', ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const doc = errorsDoc(errorTable());
  const path = join(ROOT, ERRORS_DOC);
  if (process.argv.includes('--docs')) {
    writeFileSync(path, doc);
    console.log(`error-codes: wrote ${ERRORS_DOC}`);
  } else if (process.argv.includes('--check')) {
    let current = '';
    try { current = readFileSync(path, 'utf8'); } catch { /* missing */ }
    if (current !== doc) { console.error(`error-codes: ${ERRORS_DOC} is out of date; run node tools/error-codes.ts --docs`); process.exit(1); }
    console.log(`error-codes: ${ERRORS_DOC} is current`);
  } else {
    console.log('node tools/error-codes.ts --docs | --check');
  }
}
