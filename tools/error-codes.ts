// Production messages keep a code and their interpolated values. The code identifies the template independent of
// the module that contains it. error-code-history.json pins codes from v0.6.0 and the pre-change 0.7.0 candidate (f9806999), in
// that order. Additional codes for the same text remain as documentation anchors.
// The dev build, the package's development copy (tools/build-package.ts) and tests retain the full original messages.
//
// The transform keeps the line count of every file, and the column of every character where the shorter message fits
// on its first line (most sites): the rest of the span is padded with spaces outside the string. A site whose
// message is not written in place (a variable, a conditional) keeps its text.
//
// The packer's modules (PACKER) are held to more: their messages describe the user's input, which development
// builds name in full and production files only by code. There the transform also knows GlbError, a fail callback
// called as a property (`r.fail(m)`), warnings (`warn(m)`, `warnings.push(m)`), the phrase arguments of the helpers
// in PACKER_ARGUMENTS, both branches of a conditional, and a phrase written in place as a value of a message; and the
// gate (packerFindings) fails on any message it cannot code and on any text left in the production form.
//
//   node tools/error-codes.ts --docs     write docs/reference/errors.md
//   node tools/error-codes.ts --check    fail unless docs/reference/errors.md is current
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripDevelopmentOnly } from './development-only.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Where a code's full text is documented (the repository's reference page). */
export const ERRORS_DOC = 'docs/reference/errors.md';
const REPO_URL = 'https://github.com/Arkazzae/zorza.js';
export const ERRORS_VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const history = new Map(Object.entries(JSON.parse(readFileSync(new URL('./error-code-history.json', import.meta.url), 'utf8')) as Record<string, string[]>));
const reserved = new Set([...history.values()].flat());

/** A code: `ZE` and five base-36 characters. */
export const CODE_PATTERN = /\bZE[0-9A-Z]{5}\b/g;

/**
 * What a site's text is: an error's message; a warning the packer returns in PackResult.warnings; or a phrase, a part
 * of another message that stands in it as a value (`accessor {0}` in `{0} refers to missing bufferView {1}`).
 */
export type SiteKind = 'error' | 'warning' | 'phrase';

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
  readonly kind: SiteKind;
}

/** Stable code for a template. Never reuse an earlier code for different text. */
export function errorCode(template: string): string {
  const pinned = history.get(template);
  if (pinned !== undefined) return pinned[0];
  const h = createHash('sha256').update(template).digest();
  let n = h.readUInt32BE(0) % 36 ** 5;
  for (;;) {
    const code = `ZE${n.toString(36).toUpperCase().padStart(5, '0')}`;
    if (!reserved.has(code)) return code;
    n = (n + 1) % 36 ** 5;
  }
}

/**
 * The packer's modules: their messages describe the user's input. Production files carry them as codes, as they carry
 * every other module's; the forms the transform knows here are wider, and the gate (packerFindings) holds them to it.
 */
export const PACKER: readonly string[] = ['src/pack/'];
const isPacker = (file: string): boolean => PACKER.some((prefix) => file.startsWith(prefix));

/**
 * The packer's helpers that take message text, by name: the position of each such argument and what it is. A message
 * the helper throws as it is or with a prefix (`glbFail(glb, m)`), or a phrase the helper puts into a message of its
 * own as a value (`requireCodec(codecs, name, what)`: `{what} needs the {name} codec …`). A literal there is coded
 * like a message; a variable passes a text coded where it was written. A new helper that takes text needs a row.
 */
export const PACKER_ARGUMENTS: Readonly<Record<string, Readonly<Record<number, SiteKind>>>> = {
  glbFail: { 1: 'error' },
  workerRefusal: { 0: 'phrase' },
  requireCodec: { 2: 'phrase' },
  unknown: { 1: 'phrase' },
  decodeReducedClipSection: { 2: 'phrase' },
  bufferViewBytes: { 2: 'phrase' },
  accessorInfo: { 2: 'phrase' },
  readFloatAccessor: { 2: 'phrase' },
  readUintAccessor: { 2: 'phrase' },
  varint: { 3: 'phrase' },
  buildTable: { 3: 'phrase' },
  need: { 0: 'phrase' },
  chargeBytes: { 2: 'phrase' },
  chargeSteps: { 2: 'phrase' },
  chargeVolume: { 2: 'phrase' },
  chargeDecode: { 3: 'phrase' },
  chargeImpostor: { 4: 'phrase' },
  chargeMesh: { 2: 'phrase' },
  chargePoses: { 4: 'phrase' },
  chargeVariants: { 4: 'phrase' },
  refuseBeyond: { 3: 'phrase' },
  inFile: { 2: 'phrase' },
  u64: { 1: 'phrase' },
  section: { 1: 'phrase' },
  huffmanTable: { 1: 'phrase' },
  readFseTable: { 5: 'phrase' },
  readRansBits: { 1: 'phrase' },
  ransSymbols: { 7: 'phrase' },
  decodeSymbols: { 3: 'phrase' },
  writeAttribute: { 2: 'phrase' },
  none: { 0: 'phrase' },
};

/** `warnings`, or `x.warnings`: the list a packer module collects its warnings in. */
function isWarningList(x: ts.Expression): boolean {
  return ts.isIdentifier(x) ? x.text === 'warnings' : ts.isPropertyAccessExpression(x) && x.name.text === 'warnings';
}

/**
 * The message arguments of a node: fail(m), assert(c, m), either engine-owned error class; in the packer's modules also
 * GlbError, `x.fail(m)`, warn(m), `warnings.push(m)` and the arguments of PACKER_ARGUMENTS.
 */
function messagesOf(node: ts.Node, packer: boolean): { arg: ts.Expression; kind: SiteKind }[] {
  if (ts.isCallExpression(node)) {
    const callee = node.expression, args = node.arguments;
    const name = ts.isIdentifier(callee) ? callee.text : null;
    // fail(m), the packer's fail(glb, m) and the TOC reader's fail(path, m) all take the message last.
    if (name === 'fail' && args.length >= 1) return [{ arg: args[args.length - 1], kind: 'error' }];
    if (name === 'assert' && args.length === 2) return [{ arg: args[1], kind: 'error' }];
    if (!packer) return [];
    const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
    if (method === 'fail' && args.length >= 1) return [{ arg: args[args.length - 1], kind: 'error' }];
    if ((name === 'warn' || method === 'warn') && args.length === 1) return [{ arg: args[0], kind: 'warning' }];
    if (method === 'push' && args.length === 1 && isWarningList((callee as ts.PropertyAccessExpression).expression)) return [{ arg: args[0], kind: 'warning' }];
    const helper = name !== null && Object.hasOwn(PACKER_ARGUMENTS, name) ? PACKER_ARGUMENTS[name] : null;
    if (helper !== null) {
      return Object.entries(helper).filter(([at]) => Number(at) < args.length).map(([at, kind]) => ({ arg: args[Number(at)], kind }));
    }
    return [];
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.arguments?.length === 1) {
    const name = node.expression.text;
    if (name === 'EngineError' || name === 'PackError' || (packer && name === 'GlbError')) return [{ arg: node.arguments[0], kind: 'error' }];
  }
  return [];
}

/** An expression without its parentheses, `as` and `!`. */
function bare(x: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isSatisfiesExpression(x)) x = x.expression;
    else return x;
  }
}

/** A variable or a property of one (`msg`, `e.message`): it passes on a text coded where it was written. */
function passesText(x: ts.Expression): boolean {
  x = bare(x);
  while (ts.isPropertyAccessExpression(x)) x = bare(x.expression);
  return ts.isIdentifier(x) || x.kind === ts.SyntaxKind.ThisKeyword;
}

/**
 * Text in a string or a template's text: a word of two letters or more beside a space ("not a GLB", "index {0}"), once
 * codes and links are taken out. camelCase and CAPITALS are identifiers (` specularTexture`, `{0} POSITION`), and a
 * word that a glTF path puts beside `.` or `[` (`{0} targets[{1}]`) is no text either.
 */
export function hasText(text: string): boolean {
  const plain = text.replace(/https?:\/\/\S*/g, '').replace(CODE_PATTERN, '');
  for (const m of plain.matchAll(/[A-Za-z]{2,}/g)) {
    if (/[a-z][A-Z]/.test(m[0]) || m[0] === m[0].toUpperCase()) continue;
    const before = plain[m.index - 1] ?? '', after = plain[m.index + m[0].length] ?? '';
    if ((before === ' ' || after === ' ') && !/[.[\]\w]/.test(before) && !/[.[\w]/.test(after)) return true;
  }
  return false;
}

/**
 * Names that hold a phrase of the packer's messages: the phrase written in place where one is declared, assigned or
 * pushed (`const where = `node '${name}'``), and the values of an object literal under one (a table of descriptions).
 * Only a phrase with text (hasText) is coded, so a `where` that holds a glTF path keeps it.
 */
export const PACKER_PHRASE_NAMES: readonly string[] = [
  'where', 'what', 'reason', 'separator', 'at', 'SCHEME_NAMES', 'kinds', 'found', 'allowed', 'skipped', 'shearNote', 'below', 'REJECTED_EXTENSIONS', 'OTHER_FORMATS',
];

/** A message written in place as text and values, or null (a variable, a call, a conditional: kept as it is). */
function parts(e: ts.Expression, sf: ts.SourceFile): { text: string; values: string[]; nodes: ts.Expression[] } | null {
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
  const values: string[] = [], nodes: ts.Expression[] = [];
  const value = (x: ts.Expression): void => { text += `{${values.length}}`; values.push(x.getText(sf)); nodes.push(x); };
  for (const x of operands) {
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) text += esc(x.text);
    else if (ts.isTemplateExpression(x)) {
      text += esc(x.head.text);
      for (const span of x.templateSpans) { value(span.expression); text += esc(span.literal.text); }
    } else value(x);
  }
  return { text, values, nodes };
}

interface Scan {
  readonly sites: { site: ErrorSite; node: ts.Expression }[];
  /** Packer message arguments that are neither written in place nor a variable passing a coded text on. */
  readonly uncoded: { node: ts.Expression; kind: SiteKind; line: number }[];
}

const scriptKind = (file: string): ts.ScriptKind => (file.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS);

/**
 * The sites of `code`. With `asValue`, `code` is one value of a message (packer modules only): a phrase written in place
 * in it is a site of its own.
 */
function scan(code: string, file: string, asValue = false): Scan {
  const packer = isPacker(file);
  // A value is parsed in parentheses, so that `{…}` is an object (its positions are one more than in `code`).
  // A development-only region holds no message: blanked in place, so every position stays that of `code`.
  const text = asValue ? `(${code})` : stripDevelopmentOnly(code, file);
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const sites: Scan['sites'] = [];
  const uncoded: Scan['uncoded'] = [];
  const lineOf = (x: ts.Node): number => sf.getLineAndCharacterOfPosition(x.getStart(sf)).line + 1;
  // A phrase written in place as a value of a message: a literal standing as the value, a branch of a conditional or a
  // side of `??` and `||` (`${SCHEMES[s] ?? `scheme ${s}`}`). A literal in any other place (`.join(' or ')`) is not
  // one, and the gate finds its words.
  const valuePhrases = (x: ts.Expression): void => {
    x = bare(x);
    if (ts.isConditionalExpression(x)) { valuePhrases(x.whenTrue); valuePhrases(x.whenFalse); return; }
    if (ts.isBinaryExpression(x) && (x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || x.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      valuePhrases(x.left); valuePhrases(x.right); return;
    }
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x) || ts.isTemplateExpression(x)) add(x, 'phrase');
  };
  const declaredPhrases = (x: ts.Expression): void => {
    x = bare(x);
    if (ts.isArrayLiteralExpression(x)) { for (const element of x.elements) declaredPhrases(element); return; }
    if (!ts.isObjectLiteralExpression(x)) { valuePhrases(x); return; }
    for (const property of x.properties) if (ts.isPropertyAssignment(property)) valuePhrases(property.initializer);
  };
  const named = (x: ts.Node): boolean => (ts.isIdentifier(x) || ts.isStringLiteral(x)) && PACKER_PHRASE_NAMES.includes(x.text);
  const add = (e: ts.Expression, kind: SiteKind): void => {
    const x = packer ? bare(e) : e;
    if (packer && ts.isConditionalExpression(x)) { add(x.whenTrue, kind); add(x.whenFalse, kind); return; }
    const p = parts(x, sf);
    if (p === null) {
      if (packer && !passesText(x)) uncoded.push({ node: x, kind, line: lineOf(x) });
      return;
    }
    if (/^ZE[0-9A-Z]{5}\b/.test(p.text)) return;
    // A phrase without text (` (${name})`, `meshes[${m}]`) stays as it is; a phrase in one of its values does not.
    if (kind === 'phrase' && !hasText(p.text)) { for (const v of p.nodes) valuePhrases(v); return; }
    sites.push({ node: x, site: { code: errorCode(p.text), template: p.text, values: p.values, file, line: lineOf(x), kind } });
    if (packer) for (const v of p.nodes) valuePhrases(v);
  };
  if (asValue && packer) {
    const [statement] = sf.statements;
    if (statement !== undefined && ts.isExpressionStatement(statement)) valuePhrases(statement.expression);
  }
  const visit = (n: ts.Node): void => {
    for (const { arg, kind } of messagesOf(n, packer)) add(arg, kind);
    if (packer) {
      // A decoder's readers, meters and traversal helpers take labels for a failed read or charge.
      // Other arguments are numeric counts, arrays, callbacks or readers, never string data.
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
          /^(?:u8|i8|u16|i16|u32|i32|f32|f64|varU32|varU64|bytes|steps|need)$/.test(n.expression.name.text)) {
        for (const arg of n.arguments) valuePhrases(arg);
      } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) &&
                 /^(?:Bits|BitReader|IntStack|RabsReader|BackwardBits)$/.test(n.expression.text)) {
        for (const arg of n.arguments ?? []) valuePhrases(arg);
      } else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'readHuffmanTable' && n.arguments.length === 4) {
        valuePhrases(n.arguments[1]);
      } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'add' &&
                 ts.isPropertyAccessExpression(n.expression.expression) && n.expression.expression.name.text === 'features') {
        add(n.arguments[0], 'phrase');
      }
      if (ts.isVariableDeclaration(n) && named(n.name) && n.initializer !== undefined) declaredPhrases(n.initializer);
      else if (ts.isPropertyAssignment(n) && named(n.name)) declaredPhrases(n.initializer);
      else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && named(n.left)) declaredPhrases(n.right);
      else if (ts.isCallExpression(n) && n.arguments.length === 1 && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'push'
        && named(n.expression.expression)) declaredPhrases(n.arguments[0]);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { sites, uncoded };
}

/** Every error site of `code` (a module's TypeScript or stripped JavaScript), in source order. */
export function errorSites(code: string, file: string): { site: ErrorSite; node: ts.Expression }[] {
  return scan(code, file).sites;
}

/** The short message of a site: its code and its values (in their production form), as a template literal. */
function shortMessage(site: ErrorSite, values: readonly string[]): string {
  return `\`${site.code}${values.map((v, i) => `${i === 0 ? ' ' : '|'}\${${v}}`).join('')}\``;
}

/**
 * `code` with every error message written in place replaced by its code and values. The line count stays; where the
 * short message fits on the original's first line, so does every column (the rest is spaces outside the string).
 */
export function transformErrors(code: string, file: string): { code: string; sites: ErrorSite[] } {
  return replaceSites(code, file, scan(code, file).sites, 0);
}

/** `code` with every site's message replaced by its short one; `shift` is where `code` starts in the parsed text. */
function replaceSites(code: string, file: string, found: Scan['sites'], shift: number): { code: string; sites: ErrorSite[] } {
  // Innermost first would be wrong for nested sites (a message that builds another): replace outermost spans only,
  // and the values of each in their own production form.
  const spans = found.map((f) => ({ ...f, start: f.node.getStart() - shift, end: f.node.getEnd() - shift })).sort((a, b) => a.start - b.start);
  const kept: typeof spans = [];
  for (const s of spans) if (!kept.some((k) => s.start >= k.start && s.end <= k.end)) kept.push(s);
  let out = '', at = 0;
  for (const s of kept) {
    const original = code.slice(s.start, s.end);
    const values = isPacker(file) ? s.site.values.map((v) => replaceSites(v, file, scan(v, file, true).sites, 1).code) : s.site.values;
    const short = shortMessage(s.site, values);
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

/** A place where the gate finds a packer message that production files would still carry as text. */
export interface PackerFinding {
  readonly file: string;
  /** 1-based line. */
  readonly line: number;
  readonly text: string;
}

/** Packer messages the transform cannot code: not written in place, and not a variable that passes a coded text on. */
export function uncodedSites(code: string, file: string): PackerFinding[] {
  if (!isPacker(file)) return [];
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKind(file));
  return scan(code, file).uncoded.map(({ node, kind, line }) => ({ file, line, text: `${kind}: ${node.getText(sf)}` }));
}

/**
 * Strings in production files that are not diagnostics although they have words beside a space; each entry is one
 * string or one piece of template text as the production form holds it.
 */
export const TEXT_ALLOWED: readonly string[] = [
  // The generator a pack records (src/pack/build-write.ts GENERATOR, re-exported by build.ts): data written into every pack.
  'Zorza.js tools/pack.ts v1',
];

/**
 * The text left in a module's production form: every string, and every piece of a template's text, that has text
 * (hasText), outside module specifiers and TEXT_ALLOWED.
 */
export function productionText(code: string, file: string): PackerFinding[] {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKind(file));
  const found: PackerFinding[] = [];
  const check = (node: ts.Node, text: string): void => {
    if (!TEXT_ALLOWED.includes(text) && hasText(text)) found.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text });
  };
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier !== undefined) return;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) check(n, n.text);
    else if (ts.isTemplateExpression(n)) {
      check(n.head, n.head.text);
      for (const span of n.templateSpans) check(span.literal, span.literal.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** The errors page of a version, as the production build links to it. */
export function errorsUrl(version: string): string {
  return `${REPO_URL}/blob/${version.includes('-dev') ? 'main' : `v${version}`}/${ERRORS_DOC}`;
}

/**
 * In the production build a coded error links to its full text. The link is ERRORS_LINK of src/core/errors-link.ts
 * (transformErrorsLink), which both error classes import, so a chunk that holds both holds the link once.
 */
export function transformErrorClass(code: string): string {
  const anchor = '    super(message + ERRORS_LINK);\n';
  if (code.split(anchor).length !== 2) throw new Error('error-codes.ts: coded error constructor no longer reads `super(message + ERRORS_LINK);`');
  return code.replace(anchor, '    super(/^ZE[0-9A-Z]{5}( |$)/.test(message) ? `${message} ${ERRORS_LINK}#${message.slice(0, 7).toLowerCase()}` : message);\n');
}

/** The production form of src/core/errors-link.ts: the errors page of the version. */
export function transformErrorsLink(code: string, version = ERRORS_VERSION): string {
  const anchor = "export const ERRORS_LINK = '';\n";
  if (code.split(anchor).length !== 2) throw new Error("error-codes.ts: errors-link.ts no longer reads `export const ERRORS_LINK = '';`");
  return code.replace(anchor, `export const ERRORS_LINK = '${errorsUrl(version)}';\n`);
}

// Add links to the final, deduplicated warnings, including a possible warning about the list being truncated.
export function transformWarningLink(code: string, version = ERRORS_VERSION): string {
  const anchor = '    warnings,\n';
  if (code.split(anchor).length !== 2) throw new Error("error-codes.ts: buildPack's result no longer reads `warnings,`");
  const link = `/^ZE[0-9A-Z]{5}( |$)/.test(m) ? \`\${m} ${errorsUrl(version)}#\${m.slice(0, 7).toLowerCase()}\` : m`;
  return code.replace(anchor, `    warnings: warnings.map(m => ${link}),\n`);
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
      if (list.length > 0 && list[0].template !== site.template) {
        throw new Error(`error-codes.ts: ${site.code} is both ${list[0].file}:${list[0].line} and ${site.file}:${site.line}; change one text`);
      }
      list.push(site);
      table.set(site.code, list);
    }
  }
  return table;
}

/** docs/reference/errors.md: current and historical messages, including earlier codes for identical templates. */
export function errorsDoc(table: Map<string, ErrorSite[]>): string {
  const rows = [...table.values()].sort((a, b) => a[0].file.localeCompare(b[0].file) || a[0].code.localeCompare(b[0].code));
  const esc = (s: string): string => s.replace(/[&\\|<>`*_~[\]]/g, c => `&#${c.charCodeAt(0)};`).replace(/\r\n?|\n/g, ' ');
  const anchor = (code: string): string => `<a id="${code.toLowerCase()}"></a>\`${code}\``;
  const labels = (template: string): string => (history.get(template) ?? [errorCode(template)]).map(anchor).join(', ');
  const lines = [
    '# Error codes',
    '',
    'Production builds of the npm package give a code and any interpolated values, separated by `|`, with a link to this page for that version. Each row gives the full message. Match `{0}`, `{1}`, and subsequent placeholders to the values in order. The source, the dev build and the package\'s development copy report the full text. Vite\'s dev server and `node --conditions=development` load that copy ([Installing](../start/installing.md#error-messages)).',
    '',
    'A value that starts with a code is a message or a phrase of its own, with its own values after it: look that code up too. The packer\'s messages nest this way, a message that names the file holding the one that says what is wrong in it. The packer\'s [warnings](#warnings) and the [phrases](#phrases) its messages are made of are listed after the errors.',
    '',
    'This page is generated by `node tools/error-codes.ts --docs`.',
    '',
  ];
  // A row is an error if one of its sites is; a warning if one of the rest is; otherwise a phrase.
  const kindOf = (sites: ErrorSite[]): SiteKind => (sites.some((x) => x.kind === 'error') ? 'error' : sites.some((x) => x.kind === 'warning') ? 'warning' : 'phrase');
  const section = (kind: SiteKind, heading: string[]): void => {
    const of = rows.filter((sites) => kindOf(sites) === kind);
    if (of.length === 0) return;
    lines.push(...heading, '| Code | Message | Source |', '|---|---|---|');
    for (const sites of of) {
      const s = sites[0];
      const files = [...new Set(sites.map(site => `\`${site.file}\``))].join(', ');
      // A template with no words of its own that ends in a value (`{0}: {1}`) puts a file or a path before a message.
      const nested = !hasText(s.template) && /\{\d+\}$/.test(s.template) ? ' (if the last value starts with a code, it is the message: look that code up)' : '';
      lines.push(`| ${labels(s.template)} | ${esc(s.template)}${nested} | ${files} |`);
    }
  };
  section('error', []);
  section('warning', ['', '## Warnings', '', 'What `buildPack` (`zorzajs/pack`) returns in `PackResult.warnings` and the `zorzajs pack` command prints: production builds give the code, the values and a link, as for an error.', '']);
  section('phrase', ['', '## Phrases', '', 'Parts of the packer\'s messages that stand in another message as one of its values.', '']);
  const retired = [...history].filter(([, [code]]) => !table.has(code));
  if (retired.length > 0) {
    lines.push('', '## Earlier messages', '', '| Code | Message |', '|---|---|');
    for (const [template] of retired) lines.push(`| ${labels(template)} | ${esc(template)} |`);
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
