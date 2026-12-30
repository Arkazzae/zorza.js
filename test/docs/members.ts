// Keeps the option and member tables of the docs in step with the TypeScript types. members.test.ts runs it over the
// pages under docs/start, docs/guides and docs/reference/api and compares the counts with members-allowances.json.
//
// A table is checked when an HTML comment just above it, with only blank lines between, reads
//
//   <!-- members: <entry> <TypeName>; omit: a, b; defaults: <repo path> <export> -->
//
// where <entry> is a package export (`zorzajs`, `zorzajs/physics`). The type is found by following the entry's
// exports with ts.createSourceFile alone: no program, no type checker. For every marked table:
//   1. each name in the first column is a member of the type;
//   2. each member of the type has a row in some table of that type on the page, or is in `omit`;
//   3. with a Default column, `required` belongs to a required member, and a required member has `required`, an empty
//      cell or `—` (or a runtime value from `defaults:`);
//   4. a documented default matches the runtime value (`defaults:`) or the member's `@default` tag.
//      Prose and formula tags must match in full. Without a comparable value the row counts as unchecked.

import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readableLines, rowCells, scopePages } from './readability.ts';

// ---------------------------------------------------------------------------
// Markdown

/** A parsed `members:` marker. */
export interface Marker { entry: string; type: string; omit: string[]; defaults?: { path: string; name: string } }
/** A table row: its 1-based line and its cells, trimmed. */
export interface Row { line: number; cells: string[] }
/** A Markdown table with the marker above it, if any. `line` is the header row's. */
export interface Table {
  line: number;
  header: string[];
  rows: Row[];
  marker?: { line: number; text: string };
}

const DELIMITER = /^[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|)+(?:[ \t]*:?-+:?[ \t]*)?$/;
const MARKER = /^<!--\s*members:([\s\S]*?)-->$/;

/**
 * The tables of a page (fenced code skipped) and the `members:` markers that sit above no table. A marker is the
 * HTML comment that ends on the last non-blank line above a table's header.
 */
export function parseTables(markdown: string): { tables: Table[]; stray: { line: number; text: string }[] } {
  const lines = readableLines(markdown, true);
  const tables: Table[] = [];
  const used = new Set<number>();
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!/^[ \t]*\|/.test(lines[i]!) || !DELIMITER.test(lines[i + 1]!)) continue;
    if (i > 0 && /^[ \t]*\|/.test(lines[i - 1]!)) continue;
    const table: Table = { line: i + 1, header: rowCells(lines[i]!).map((c) => c.trim()), rows: [] };
    let j = i + 2;
    for (; j < lines.length && /^[ \t]*\|/.test(lines[j]!); j++) {
      table.rows.push({ line: j + 1, cells: rowCells(lines[j]!).map((c) => c.trim()) });
    }
    let k = i - 1;
    while (k >= 0 && !lines[k]!.trim()) k--;
    if (k >= 0 && lines[k]!.trim().endsWith('-->')) {
      let s = k;
      while (s > 0 && !lines[s]!.includes('<!--')) s--;
      const text = lines.slice(s, k + 1).join('\n').trim();
      if (MARKER.test(text)) {
        table.marker = { line: s + 1, text };
        used.add(s + 1);
      }
    }
    tables.push(table);
    i = j - 1;
  }
  const stray: { line: number; text: string }[] = [];
  lines.forEach((line, i) => {
    if (/<!--\s*members:/.test(line) && !used.has(i + 1)) stray.push({ line: i + 1, text: line.trim() });
  });
  return { tables, stray };
}

/** A marker's comment text parsed, or a message saying what is wrong with it. */
export function parseMarker(text: string): Marker | string {
  const body = MARKER.exec(text.trim())?.[1];
  if (body === undefined) return `not a members marker: ${text}`;
  const [head = '', ...parts] = body.split(';').map((p) => p.replace(/\s+/g, ' ').trim());
  const words = head.split(' ').filter(Boolean);
  if (words.length !== 2) return `the marker reads "members: ${head}"; expected "members: <entry> <TypeName>"`;
  const marker: Marker = { entry: words[0]!, type: words[1]!, omit: [] };
  for (const part of parts) {
    if (!part) continue;
    const m = /^(omit|defaults):\s*(.*)$/.exec(part);
    if (!m) return `unknown marker part "${part}"; expected "omit: a, b" or "defaults: <repo path> <export>"`;
    if (m[1] === 'omit') {
      marker.omit.push(...m[2]!.split(',').map((s) => s.replace(/`/g, '').trim()).filter(Boolean));
    } else {
      const d = m[2]!.split(' ');
      if (d.length !== 2) return `"defaults: ${m[2]}" must name a repo path and an export`;
      marker.defaults = { path: d[0]!, name: d[1]! };
    }
  }
  return marker;
}

/**
 * The member names a first-column cell names: each backticked name, or the comma-separated text when there is none.
 * A call such as `step(dt)` names `step`; a trailing `?` or `()` is ignored.
 */
export function rowNames(cell: string): string[] {
  const spans = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
  const raw = spans.length ? spans : cell.split(',');
  return raw.map((s) => s.trim().split('(')[0]!.replace(/\?$/, '').trim()).filter(Boolean);
}

/** The index of the Default column, or -1. */
export const defaultColumn = (header: readonly string[]): number =>
  header.findIndex((h) => h.replace(/`/g, '').trim().toLowerCase() === 'default');

// ---------------------------------------------------------------------------
// Default values

/** A Default cell that says there is no default value to compare. */
const NO_VALUE = new Set(['', '—', '-', 'none', 'required']);

/**
 * A default as the docs write it, normalized for comparison: backticks stripped, a trailing ` (comment)` cut, `−` as
 * `-`, thousands separators dropped, no spaces around operators or after commas, strings in single quotes, numbers as
 * JavaScript prints them.
 */
export function normalizeDefault(text: string): string {
  let s = text.replace(/`/g, '').trim();
  s = s.replace(/\s+\([^()]*\)$/, '').trim();
  s = s.replace(/\u2212/g, '-');
  if (/^0x[0-9a-f]+$/i.test(s)) return String(Number(s));
  s = s.replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');
  s = s.replace(/\s+/g, ' ').replace(/\s*([-+*/%<>=!&|^,:?])\s*/g, '$1');
  const dq = /^"([^"'\\]*)"$/.exec(s);
  if (dq) s = `'${dq[1]}'`;
  return /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(s) ? String(Number(s)) : s;
}

const LITERAL = /^(?:-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|-?Infinity|NaN|'[^']*'|true|false|null|undefined)$/i;
const NAME = /^-?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

// Arithmetic on number literals, such as 1/60 or 2*1024: compared as written, against a @default tag only.
const ARITHMETIC = /^[-+]?\(*(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?\)*(?:[-+*/]\(*(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?\)*)+$/i;

/**
 * Whether a normalized default is one literal (an array of literals included) or one constant name, or, with
 * `arithmetic`, an expression of number literals such as `1/60`.
 */
export function isComparable(s: string, arithmetic = false): boolean {
  if (LITERAL.test(s) || NAME.test(s) || (arithmetic && ARITHMETIC.test(s))) return true;
  const arr = /^\[(.*)\]$/.exec(s);
  return !!arr && (arr[1] === '' || arr[1]!.split(',').every((e) => LITERAL.test(e) || NAME.test(e)));
}

/** A runtime value written the way the docs write it, or undefined when it has no such form (objects, functions). */
export function formatValue(v: unknown): string | undefined {
  if (typeof v === 'string') return `'${v}'`;
  if (typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined) return String(v);
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    const parts = Array.from(v as ArrayLike<unknown>, formatValue);
    return parts.every((p) => p !== undefined) ? `[${parts.join(', ')}]` : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Types

/** A member of a type: where it is declared, whether it may be left out, and its `@default` tag. */
export interface Member { name: string; optional: boolean; file: string; line: number; tag?: string }
type Members = Map<string, Member>;
type Found = { file: string; node: ts.Node } | { error: string };

const UTILITY = new Set(['Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Record', 'Exclude', 'Extract', 'NonNullable', 'ReturnType', 'Parameters']);

/**
 * Finds the declaration of an exported type through a package's exports and reads its members. Each source file is
 * parsed once per index; share one index across every page of a run.
 */
export class TypeIndex {
  readonly read: (path: string) => string | undefined;
  readonly entries: Readonly<Record<string, string>>;
  private readonly files = new Map<string, ts.SourceFile | null>();

  /** `read` gets a repo path (`src/index.ts`); `entries` maps an entry (`zorzajs/pack`) to its repo path. */
  constructor(read: (path: string) => string | undefined, entries: Readonly<Record<string, string>>) {
    this.read = read;
    this.entries = entries;
  }

  /** The parsed file at a repo path, or null when it does not exist. */
  source(path: string): ts.SourceFile | null {
    let sf = this.files.get(path);
    if (sf === undefined) {
      const text = this.read(path);
      sf = text === undefined ? null : ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      this.files.set(path, sf);
    }
    return sf;
  }

  /** The members of `type` as exported by `entry`, or a message. */
  members(entry: string, type: string): { members: Members } | { error: string } {
    const path = this.entries[entry];
    if (!path) return { error: `"${entry}" is not an entry of package.json "exports"` };
    const found = this.exported(path, type, new Set());
    if (!found) return { error: `${entry} does not export ${type} (followed from ${path})` };
    if ('error' in found) return found;
    return this.readDecl(found, new Set());
  }

  private exported(path: string, name: string, seen: Set<string>): Found | undefined {
    const key = `${path}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const sf = this.source(path);
    if (!sf) return { error: `${path} does not exist` };
    for (const st of sf.statements) {
      if (declName(st) === name && hasExport(st)) return { file: path, node: st };
    }
    for (const st of sf.statements) {
      if (!ts.isExportDeclaration(st)) continue;
      const from = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : undefined;
      if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          if (el.name.text !== name) continue;
          const local = (el.propertyName ?? el.name).text;
          if (from === undefined) return this.local(path, local, seen);
          const target = resolveSpecifier(path, from);
          return target ? this.exported(target, local, seen) : { error: `${path}: cannot follow "${from}"` };
        }
      } else if (!st.exportClause && from !== undefined) {
        const target = resolveSpecifier(path, from);
        const hit = target ? this.exported(target, name, seen) : undefined;
        if (hit) return hit;
      }
    }
    return undefined;
  }

  /** A name as seen inside a file: declared there or imported. */
  private local(path: string, name: string, seen: Set<string>): Found | undefined {
    const sf = this.source(path);
    if (!sf) return { error: `${path} does not exist` };
    for (const st of sf.statements) if (declName(st) === name) return { file: path, node: st };
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const bindings = st.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const el of bindings.elements) {
        if (el.name.text !== name) continue;
        const target = resolveSpecifier(path, st.moduleSpecifier.text);
        if (!target) return { error: `${path}: cannot follow "${st.moduleSpecifier.text}" to ${name}` };
        return this.exported(target, (el.propertyName ?? el.name).text, seen);
      }
    }
    return undefined;
  }

  private reference(file: string, ref: ts.TypeReferenceNode | ts.ExpressionWithTypeArguments, seen: Set<string>):
    { members: Members } | { error: string } {
    const name = ts.isTypeReferenceNode(ref) ? ref.typeName.getText() : ref.expression.getText();
    const at = `${file}:${lineOf(ref)}`;
    if (UTILITY.has(name)) return { error: `${at}: ${name}<…> is a utility type; mark a plain interface or type literal` };
    if (name.includes('.')) return { error: `${at}: ${name} is a qualified name; mark a plain interface or type literal` };
    const found = this.local(file, name, new Set());
    if (!found) return { error: `${at}: cannot find the declaration of ${name}` };
    if ('error' in found) return found;
    return this.readDecl(found, seen);
  }

  private readDecl(found: { file: string; node: ts.Node }, seen: Set<string>): { members: Members } | { error: string } {
    const { file, node } = found;
    const key = `${file}:${node.pos}`;
    if (seen.has(key)) return { error: `${file}:${lineOf(node)}: the type refers to itself` };
    const inner = new Set(seen).add(key);
    if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) {
      const out: Members = new Map();
      for (const clause of node.heritageClauses ?? []) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const t of clause.types) {
          const base = this.reference(file, t, inner);
          if ('error' in base) return base;
          for (const [n, m] of base.members) out.set(n, m);
        }
      }
      const own = ownMembers(file, node.members, ts.isClassDeclaration(node));
      if ('error' in own) return own;
      for (const [n, m] of own.members) out.set(n, m);
      return { members: out };
    }
    if (ts.isTypeAliasDeclaration(node)) return this.shape(file, node.type, inner);
    return { error: `${file}:${lineOf(node)}: ${ts.SyntaxKind[node.kind]} is not an interface, type alias or class` };
  }

  private shape(file: string, type: ts.TypeNode, seen: Set<string>): { members: Members } | { error: string } {
    if (ts.isParenthesizedTypeNode(type)) return this.shape(file, type.type, seen);
    if (ts.isTypeLiteralNode(type)) return ownMembers(file, type.members, false);
    if (ts.isTypeReferenceNode(type)) return this.reference(file, type, seen);
    if (ts.isIntersectionTypeNode(type) || ts.isUnionTypeNode(type)) {
      const parts: Members[] = [];
      for (const t of type.types) {
        const r = this.shape(file, t, seen);
        if ('error' in r) return r;
        parts.push(r.members);
      }
      return { members: ts.isUnionTypeNode(type) ? unionOf(parts) : intersectionOf(parts) };
    }
    const kind = ts.isMappedTypeNode(type) ? 'a mapped type' : ts.isConditionalTypeNode(type) ? 'a conditional type'
      : ts.SyntaxKind[type.kind];
    return { error: `${file}:${lineOf(type)}: ${kind} is not supported; mark a plain interface or type literal` };
  }
}

/** A member is required in an intersection when any part requires it. */
function intersectionOf(parts: Members[]): Members {
  const out: Members = new Map();
  for (const part of parts) {
    for (const [n, m] of part) {
      const had = out.get(n);
      out.set(n, had ? { ...had, optional: had.optional && m.optional } : m);
    }
  }
  return out;
}

/** A member is required in a union only when every variant has it and requires it. */
function unionOf(parts: Members[]): Members {
  const out: Members = new Map();
  for (const part of parts) {
    for (const [n, m] of part) {
      const had = out.get(n);
      out.set(n, had ? { ...had, optional: had.optional || m.optional } : m);
    }
  }
  for (const [n, m] of out) if (!parts.every((p) => p.has(n))) out.set(n, { ...m, optional: true });
  return out;
}

function ownMembers(file: string, list: ts.NodeArray<ts.Node>, isClass: boolean): { members: Members } | { error: string } {
  const out: Members = new Map();
  for (const m of list) {
    if (ts.isIndexSignatureDeclaration(m)) return { error: `${file}:${lineOf(m)}: an index signature is not supported` };
    if (ts.isCallSignatureDeclaration(m) || ts.isConstructSignatureDeclaration(m) || ts.isConstructorDeclaration(m)) continue;
    if (ts.isClassStaticBlockDeclaration(m) || ts.isSemicolonClassElement(m)) continue;
    const name = (m as ts.NamedDeclaration).name;
    if (!name) continue;
    if (isClass) {
      const mods = ts.canHaveModifiers(m) ? ts.getModifiers(m) ?? [] : [];
      if (mods.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword
        || x.kind === ts.SyntaxKind.StaticKeyword)) continue;
      if (ts.isPrivateIdentifier(name)) continue;
    }
    if (!ts.isIdentifier(name)) {
      return { error: `${file}:${lineOf(m)}: the member ${name.getText()} has a quoted or computed name, which is not supported` };
    }
    const doc = jsdoc(m);
    if (/@internal\b/.test(doc)) continue;
    const tag = /@default[ \t]+([^\n]*?)[ \t]*(?:\*\/|\n|$)/.exec(doc)?.[1]?.replace(/^\*\s*/, '');
    const optional = !!(m as { questionToken?: ts.Node }).questionToken;
    const member: Member = { name: name.text, optional, file, line: lineOf(m) };
    if (tag) member.tag = tag;
    out.set(name.text, member);
  }
  return { members: out };
}

/**
 * The text of the last `/** … *\/` comment between a node and the token before it. ts.getLeadingCommentRanges skips a
 * comment on the line of that token, as in `{ /** @default 1 *\/ a?: number }`, so the trivia is read here.
 */
function jsdoc(node: ts.Node): string {
  const trivia = node.getSourceFile().text.slice(node.pos, node.getStart());
  return trivia.match(/\/\*\*[\s\S]*?\*\//g)?.at(-1) ?? '';
}

function declName(st: ts.Statement): string | undefined {
  return (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isClassDeclaration(st)) ? st.name?.text : undefined;
}

const hasExport = (st: ts.Statement): boolean =>
  ts.canHaveModifiers(st) && !!ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

const lineOf = (node: ts.Node): number => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;

/** A relative module specifier resolved against the importing repo path, or undefined for a bare one. */
function resolveSpecifier(from: string, spec: string): string | undefined {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
  const parts = from.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

/** The entries of a package.json: `zorzajs` → `src/index.ts`, `zorzajs/pack` → `src/pack/index.ts`. */
export function packageEntries(pkg: { name: string; exports: Record<string, string> }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, path] of Object.entries(pkg.exports)) {
    if (!path.endsWith('.ts')) continue;
    out[key === '.' ? pkg.name : `${pkg.name}/${key.replace(/^\.\//, '')}`] = path.replace(/^\.\//, '');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Checking a page

/** Runtime defaults by `defaults:` key (`path name`): the object, or a message saying why it could not be read. */
export type DefaultsMap = ReadonlyMap<string, Record<string, unknown> | string>;

/**
 * What one page gives: failures, unchecked defaults (`page:line: Type.member = value`) and unmarked Default tables (`page:line`, the header row).
 */
export interface PageResult { failures: string[]; unchecked: string[]; unmarked: string[] }

const where = (m: Member): string => `${m.file}:${m.line}`;

/** Checks every marked table of a page against its type. */
export function checkPage(page: string, markdown: string, types: TypeIndex, defaults: DefaultsMap): PageResult {
  const failures: string[] = [];
  const unchecked: string[] = [];
  const { tables, stray } = parseTables(markdown);
  for (const s of stray) failures.push(`${page}:${s.line}: a members marker with no table below it: ${s.text}`);
  const unmarked: string[] = [];
  // Tables grouped by type, for coverage over all tables of one type on the page.
  const groups = new Map<string, { marker: Marker; line: number; members: Members; covered: Set<string>; unknown: string[]; omit: Set<string> }>();
  for (const table of tables) {
    const col = defaultColumn(table.header);
    if (!table.marker) {
      if (col >= 0) unmarked.push(`${page}:${table.line}`);
      continue;
    }
    const marker = parseMarker(table.marker.text);
    const at = `${page}:${table.marker.line}`;
    if (typeof marker === 'string') {
      failures.push(`${at}: ${marker}`);
      continue;
    }
    const key = `${marker.entry} ${marker.type}`;
    let group = groups.get(key);
    if (!group) {
      const r = types.members(marker.entry, marker.type);
      if ('error' in r) {
        failures.push(`${at}: ${marker.type}: ${r.error}`);
        continue;
      }
      group = { marker, line: table.marker.line, members: r.members, covered: new Set(), unknown: [], omit: new Set() };
      groups.set(key, group);
    }
    for (const name of marker.omit) {
      if (!group.members.has(name)) failures.push(`${at}: omit names ${name}, which is not a member of ${marker.type}; remove it`);
      group.omit.add(name);
    }
    let runtime: Record<string, unknown> | undefined;
    if (marker.defaults) {
      const d = defaults.get(`${marker.defaults.path} ${marker.defaults.name}`);
      if (typeof d === 'string' || d === undefined) failures.push(`${at}: defaults: ${d ?? 'not loaded'}`);
      else runtime = d;
    }
    for (const row of table.rows) {
      const names = rowNames(row.cells[0] ?? '');
      if (!names.length) failures.push(`${page}:${row.line}: the first cell names no member of ${marker.type}`);
      const cell = col >= 0 ? (row.cells[col] ?? '') : undefined;
      for (const name of names) {
        const member = group.members.get(name);
        if (!member) {
          group.unknown.push(`${page}:${row.line}: \`${name}\` is not a member of ${marker.type}`);
          continue;
        }
        group.covered.add(name);
        if (cell === undefined) continue;
        checkDefault(page, row.line, marker.type, member, cell, runtime, failures, unchecked);
      }
    }
  }
  for (const group of groups.values()) {
    const missing = [...group.members.values()].filter((m) => !group.covered.has(m.name) && !group.omit.has(m.name));
    const list = missing.map((m) => `\`${m.name}\` (${where(m)})`).join(', ');
    if (group.unknown.length) {
      const tail = missing.length ? `; members without a row: ${list}` : `; members are ${[...group.members.keys()].join(', ')}`;
      for (const u of group.unknown) failures.push(`${u}${tail}`);
    } else {
      for (const m of missing) {
        failures.push(`${page}:${group.line}: ${group.marker.type}.${m.name} (${where(m)}) has no row in a table of ${group.marker.type} on this page; add one or list it in omit`);
      }
    }
  }
  return { failures, unchecked, unmarked };
}

function checkDefault(page: string, line: number, type: string, member: Member, cell: string,
  runtime: Record<string, unknown> | undefined, failures: string[], unchecked: string[]): void {
  const at = `${page}:${line}: ${type}.${member.name} (${where(member)})`;
  const raw = cell.replace(/`/g, '').trim();
  const fromRuntime = runtime !== undefined && Object.hasOwn(runtime, member.name);
  if (raw.toLowerCase() === 'required') {
    if (member.optional) failures.push(`${at}: the Default cell says required, but the member is optional (it has ?)`);
    return;
  }
  if (NO_VALUE.has(raw.toLowerCase())) {
    if (raw.toLowerCase() === 'none' && !member.optional) failures.push(`${at}: the member is required, but the Default cell says none; write required`);
    return;
  }
  if (!member.optional && !fromRuntime) {
    failures.push(`${at}: the member is required (no ?), but the Default cell gives ${cell}; write required`);
    return;
  }
  const doc = normalizeDefault(cell);
  let source: string | undefined;
  let from = '';
  if (fromRuntime) {
    const v = formatValue(runtime![member.name]);
    if (v !== undefined) {
      source = normalizeDefault(v);
      from = `the runtime default`;
    }
  } else if (member.tag !== undefined) {
    source = normalizeDefault(member.tag);
    from = `@default ${member.tag}`;
  }
  const tagged = !fromRuntime;
  // Compare the entire tag before stripping parenthetical comments. Formulas can end in parentheses.
  if (tagged && member.tag && !isComparable(source!, true)) {
    const full = (s: string) => s.replace(/`/g, '').replace(/−/g, '-').replace(/\s+/g, ' ').trim();
    if (full(raw) === full(member.tag)) return;
  }
  if (source === undefined || !isComparable(doc, tagged) || !isComparable(source, tagged)) {
    unchecked.push(`${page}:${line}: ${type}.${member.name} = ${cell}`);
    return;
  }
  if (doc !== source) failures.push(`${at}: the Default cell gives ${cell} (${doc}), but ${from} is ${source}`);
}

// ---------------------------------------------------------------------------
// The tree and its allowances

/** A page's allowed counts; a missing key means 0. */
export interface PageCounts { unmarked?: number; unchecked?: number }
/** Allowed counts by page (`docs/...md`); a page with none has no entry. */
export type MemberAllowances = Record<string, PageCounts>;

const COUNT_KEYS = ['unmarked', 'unchecked'] as const;
const COUNT_TEXT = { unmarked: 'Default tables without a members marker', unchecked: 'unchecked defaults' } as const;

/**
 * Compares the counts of each page with its allowance. A listed page must have exactly its counts, so they can only
 * fall: more fails with the list, fewer fails with the change to make. A page not listed may have none. A page in
 * flight on a lane branch (`inFlight`, from readability-allowances.json) is only reported, in `notes`; the errors of
 * its marked tables still fail in checkPage.
 */
export function checkMemberAllowances(results: ReadonlyMap<string, PageResult>, allowances: MemberAllowances,
  inFlight: ReadonlyMap<string, string> = new Map()): { failures: string[]; notes: string[] } {
  const failures: string[] = [];
  const notes: string[] = [];
  const have = (r: PageResult | undefined, key: (typeof COUNT_KEYS)[number]): string[] =>
    !r ? [] : key === 'unmarked' ? r.unmarked : r.unchecked;
  const pages = new Set([...Object.keys(allowances), ...[...results].filter(([, r]) => r.unmarked.length || r.unchecked.length).map(([p]) => p)]);
  for (const page of [...pages].sort()) {
    const entry = allowances[page];
    const r = results.get(page);
    if (entry) {
      let bad = false;
      for (const [key, value] of Object.entries(entry)) {
        if (!(COUNT_KEYS as readonly string[]).includes(key)) {
          failures.push(`${page}: unknown key "${key}"; the keys are ${COUNT_KEYS.join(' and ')}`);
          bad = true;
        } else if (!Number.isInteger(value) || (value as number) < 1) {
          failures.push(`${page}: "${key}" is ${String(value)}; a count is a positive integer, and 0 is written by removing the key`);
          bad = true;
        }
      }
      if (bad) continue;
    }
    const lane = inFlight.get(page);
    if (lane !== undefined) {
      const counts = COUNT_KEYS.map((k) => `${k} ${have(r, k).length} (base ${entry?.[k] ?? 0})`).join(', ');
      notes.push(`${page} (in flight on ${lane}): ${r ? counts : 'not in the tree'}`);
      continue;
    }
    if (entry && !r) {
      failures.push(`${page} is not a page in scope, or it has moved; remove its entry`);
      continue;
    }
    if (entry && !COUNT_KEYS.some((k) => (entry[k] ?? 0) > 0)) {
      failures.push(`${page}: the entry allows nothing; remove it`);
      continue;
    }
    for (const key of COUNT_KEYS) {
      const items = have(r, key);
      const allowed = entry?.[key] ?? 0;
      if (items.length > allowed) {
        const hint = key === 'unmarked' ? 'mark the table (docs/development/writing-docs.md, "A reference page")' : 'give the members @default tags, or a defaults: module';
        failures.push(`${page}: ${items.length} ${COUNT_TEXT[key]}, ${allowed} allowed; ${hint}:\n  ${items.join('\n  ')}`);
      } else if (items.length < allowed) {
        const tail = items.length === 0 ? ' (remove the key, and the page when no key is left)' : '';
        failures.push(`lower ${page} "${key}" from ${allowed} to ${items.length}${tail}`);
      }
    }
  }
  return { failures, notes };
}

/** The pages marked `inFlight` in readability-allowances.json, with their lane branches. */
export function inFlightPages(readability: { pages: Record<string, { inFlight?: string }> }): Map<string, string> {
  return new Map(Object.entries(readability.pages).flatMap(([p, e]) => (e.inFlight ? [[p, e.inFlight] as [string, string]] : [])));
}

/** Imports each `defaults:` module named on the pages and reads its export: a const object or a zero-argument function. */
export async function loadDefaults(root: string, keys: Iterable<string>): Promise<Map<string, Record<string, unknown> | string>> {
  const out = new Map<string, Record<string, unknown> | string>();
  for (const key of keys) {
    const [path, name] = key.split(' ') as [string, string];
    try {
      const mod = (await import(pathToFileURL(join(root, path)).href)) as Record<string, unknown>;
      const v = mod[name];
      const obj: unknown = typeof v === 'function' ? (v as () => unknown)() : v;
      out.set(key, obj !== null && typeof obj === 'object' ? (obj as Record<string, unknown>) : `${path} ${name} is not an object or a function returning one`);
    } catch (e) {
      out.set(key, `${path}: ${(e as Error).message}`);
    }
  }
  return out;
}

/** Checks every page in scope under `root`, with one type index for all of them. */
export async function checkTree(root: string): Promise<Map<string, PageResult>> {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string; exports: Record<string, string> };
  const types = new TypeIndex((p) => {
    try {
      return readFileSync(join(root, p), 'utf8');
    } catch {
      return undefined;
    }
  }, packageEntries(pkg));
  const pages = scopePages(root).map((page) => [page, readFileSync(join(root, page), 'utf8')] as const);
  const keys = new Set<string>();
  for (const [, md] of pages) {
    for (const t of parseTables(md).tables) {
      const m = t.marker && parseMarker(t.marker.text);
      if (m && typeof m !== 'string' && m.defaults) keys.add(`${m.defaults.path} ${m.defaults.name}`);
    }
  }
  const defaults = await loadDefaults(root, keys);
  const out = new Map<string, PageResult>();
  for (const [page, md] of pages) out.set(page, checkPage(page, md, types, defaults));
  return out;
}
