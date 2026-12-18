// The public names of package entries with their types, for the migration page test (migrating-to-0.8.0.test.ts):
// every export of an entry, and every member of an exported interface, class or object type as `Type.member`, with
// its declaration as written.
//
// The list of v0.7.2 is committed (migrating-to-0.8.0.names.tsv) and made from the tag with
//
//   node test/docs/migration-names.ts --write v0.7.2
//
// List missing migration rows with node test/docs/migration-names.ts --missing [entry].
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const NAMES_FILE = join(ROOT, 'test/docs/migrating-to-0.8.0.names.tsv');
export const PAGE_FILE = join(ROOT, 'docs/guides/migrating-to-0.8.0.md');

/**
 * Public entries of 0.7.2. The worker entries expose no public API.
 */
export const MODULES: Readonly<Record<string, string>> = {
  'zorzajs': 'src/index.ts',
  'zorzajs/2d': 'src/2d/index.ts',
  'zorzajs/anim': 'src/anim/index.ts',
  'zorzajs/asset': 'src/asset/pack-reader.ts',
  'zorzajs/audio': 'src/audio/index.ts',
  'zorzajs/core': 'src/core/index.ts',
  'zorzajs/geometry': 'src/asset/geometry.ts',
  'zorzajs/gi': 'src/gi/index.ts',
  'zorzajs/input': 'src/input/index.ts',
  'zorzajs/materials': 'src/materials/index.ts',
  'zorzajs/pack': 'src/pack/index.ts',
  'zorzajs/physics': 'src/physics/index.ts',
  'zorzajs/physics2d': 'src/physics2d/index.ts',
};

const FLAGS = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrowStyleSignature;

/** Name → type text, for each entry of MODULES under `root`. */
export function publicNames(root: string): Map<string, Map<string, string>> {
  const files = Object.values(MODULES).map(f => join(root, f));
  const program = ts.createProgram(files, {
    module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2023,
    allowImportingTsExtensions: true, types: [], noEmit: true, strict: true, skipLibCheck: true,
    lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  });
  const checker = program.getTypeChecker();
  // TypeScript prints an absolute path for typeof import(...). Keep module identity when moving the checkout
  // or reading the baseline from a temporary archive, including on Windows.
  const prefix = resolve(root).replaceAll('\\', '/') + '/';
  const text = (t: ts.Type): string => checker.typeToString(t, undefined, FLAGS).replaceAll(prefix, './');
  const out = new Map<string, Map<string, string>>();
  for (const [entry, file] of Object.entries(MODULES)) {
    const names = new Map<string, string>();
    const source = program.getSourceFile(join(root, file));
    if (!source) throw new Error(`${entry}: no source file ${file}`);
    for (const exported of checker.getExportsOfModule(checker.getSymbolAtLocation(source)!)) {
      const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const decl = symbol.declarations?.[0];
      if (!decl) continue;
      const name = exported.name;
      let objectType: ts.Type | null = null;
      if (ts.isSourceFile(decl)) {
        // export * as vec3: a removed or changed helper needs its own row, even when the namespace survives.
        names.set(name, 'namespace');
        for (const item of checker.getExportsOfModule(symbol)) {
          const value = item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item;
          const node = value.declarations?.[0];
          if (!node) continue;
          const type = ts.isTypeAliasDeclaration(node) ? `type ${node.type.getText()}` : text(checker.getTypeOfSymbolAtLocation(value, node));
          names.set(`${name}.${item.name}`, type);
        }
      } else if (symbol.flags & ts.SymbolFlags.Class) {
        names.set(name, `class ${text(checker.getTypeOfSymbolAtLocation(symbol, decl))}`);
        objectType = checker.getDeclaredTypeOfSymbol(symbol);
      } else if (symbol.flags & ts.SymbolFlags.Interface) {
        names.set(name, 'interface');
        objectType = checker.getDeclaredTypeOfSymbol(symbol);
      } else if (symbol.flags & ts.SymbolFlags.TypeAlias) {
        const t = checker.getDeclaredTypeOfSymbol(symbol);
        // On one line, as the list holds it: a union may be written with a leading `|` on each line.
        const alias = ts.isTypeAliasDeclaration(decl) ? decl.type.getText().replace(/\s+/g, ' ') : text(t);
        names.set(name, `type ${alias}`);
        if (ts.isTypeAliasDeclaration(decl) && ts.isTypeLiteralNode(decl.type)) objectType = t;
      } else {
        names.set(name, text(checker.getTypeOfSymbolAtLocation(symbol, decl)));
      }
      if (!objectType) continue;
      for (const member of checker.getPropertiesOfType(objectType)) {
        const md = member.declarations?.[0];
        if (!md || (ts.getCombinedModifierFlags(md) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) || member.name.startsWith('#')) continue;
        const readonly = ts.getCombinedModifierFlags(md) & ts.ModifierFlags.Readonly ? 'readonly ' : '';
        const optional = member.flags & ts.SymbolFlags.Optional ? '?' : '';
        // The declaration as written: the checker would print a union under whichever alias it met first.
        const body = ts.isMethodDeclaration(md) || ts.isGetAccessor(md) ? md.body : undefined;
        const written = ts.isPropertySignature(md) || ts.isMethodSignature(md) || ts.isPropertyDeclaration(md) || ts.isMethodDeclaration(md) || ts.isGetAccessor(md)
          ? md.getText().slice(0, body && body.getStart() - md.getStart()).trimEnd().replace(/[;,]$/, '')
          : `${readonly}${optional}${text(checker.getTypeOfSymbolAtLocation(member, md))}`;
        names.set(`${name}.${member.name}`, written);
      }
    }
    out.set(entry, names);
  }
  return out;
}

/** The committed list: entry, name and type text, one per line, tab-separated. */
export function formatNames(names: Map<string, Map<string, string>>): string {
  const lines: string[] = [];
  for (const [entry, m] of names) for (const [name, type] of [...m].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) {
    lines.push(`${entry}\t${name}\t${type.replace(/\s+/g, ' ')}`);
  }
  return lines.join('\n') + '\n';
}

export function parseNames(tsv: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const line of tsv.split('\n')) {
    if (!line) continue;
    const [entry, name, type] = line.split('\t');
    let m = out.get(entry!);
    if (!m) { m = new Map(); out.set(entry!, m); }
    m.set(name!, type!);
  }
  return out;
}

/** A span of a row's first cell: [`Type.member` or null, `Type`]. */
export type RowName = [string | null, string];

/** Entry → the leading names of the code spans in the first cell of its rows, for each `## \`entry\`` section. */
export function pageRows(markdown: string): Map<string, RowName[]> {
  const out = new Map<string, RowName[]>();
  let section: RowName[] | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const h = /^## `([^`]+)`/.exec(line);
    if (h) {
      if (out.has(h[1]!)) throw new Error(`duplicate migration section for ${h[1]}`);
      section = []; out.set(h[1]!, section); continue;
    }
    if (/^#{1,2} /.test(line)) { section = null; continue; }
    if (!section || !line.startsWith('|') || /^\|\s*-/.test(line)) continue;
    const first = line.split('|')[1] ?? '';
    for (const span of first.matchAll(/`([^`]+)`/g)) {
      const m = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?/.exec(span[1]!);
      if (m) section.push([m[2] ? `${m[1]}.${m[2]}` : null, m[1]!]);
    }
  }
  return out;
}

/** The v0.7.2 name a span names, or null. */
export function nameOf(names: ReadonlyMap<string, string>, [member, type]: RowName): string | null {
  if (member === null) return names.has(type) ? type : null;
  if (names.has(member)) return member;
  // A property of a value such as Key.KeyW counts as Key. A typo on an interface must never cover the whole type.
  const signature = names.get(type);
  if (!signature || /^(?:interface$|class |namespace$)/.test(signature)) return null;
  return type;
}

/**
 * The names of v0.7.2 (`old`) that changed or went in `now` and have no row in `section`, comparing declarations on
 * one line as the list holds them. A row that names a type
 * covers its members: the type moved or went as a whole.
 */
export function missingRows(old: ReadonlyMap<string, string>, now: ReadonlyMap<string, string> | undefined, section: readonly RowName[] | undefined): string[] {
  const covered = new Set((section ?? []).map(span => nameOf(old, span)));
  const isCovered = (name: string): boolean => covered.has(name) || covered.has(name.split('.')[0]!);
  return [...old].filter(([name, type]) => now?.get(name)?.replace(/\s+/g, ' ') !== type && !isCovered(name)).map(([name]) => name);
}

if (import.meta.main) {
  const [flag, arg] = process.argv.slice(2);
  if (flag === '--write' && arg) {
    const dir = mkdtempSync(join(tmpdir(), 'migration-names-'));
    try {
      const sha = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${arg}^{commit}`], { cwd: ROOT, encoding: 'utf8' }).trim();
      const archive = join(dir, 'sources.tar');
      execFileSync('git', ['archive', '--output', archive, sha, 'src'], { cwd: ROOT });
      execFileSync('tar', ['-xf', archive, '-C', dir]);
      writeFileSync(NAMES_FILE, formatNames(publicNames(dir)));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  } else if (flag === '--missing') {
    const old = parseNames(readFileSync(NAMES_FILE, 'utf8'));
    if (arg !== undefined && !old.has(arg)) throw new Error(`--missing: ${arg} is not an entry of the list (${[...old.keys()].join(', ')})`);
    for (const entry of Object.keys(MODULES)) {
      if (!old.has(entry)) throw new Error(`Missing baseline for ${entry}. Run node test/docs/migration-names.ts --write v0.7.2`);
    }
    const now = publicNames(ROOT), rows = pageRows(readFileSync(PAGE_FILE, 'utf8'));
    for (const entry of arg === undefined ? old.keys() : [arg]) {
      const stray = (rows.get(entry) ?? []).filter(span => !nameOf(old.get(entry)!, span));
      for (const [member, type] of stray) console.log(`  unknown in 0.7.2: ${member ?? type}`);
      const missing = missingRows(old.get(entry)!, now.get(entry), rows.get(entry));
      console.log(`${entry}: ${missing.length} without a row`);
      for (const name of missing) console.log(`  ${name}`);
    }
  } else {
    throw new Error('Usage: node test/docs/migration-names.ts --write <git ref> | --missing [entry]');
  }
}
