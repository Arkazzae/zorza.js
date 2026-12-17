// The public names of package entries with their types, for the migration page test (migrating-to-0.8.0.test.ts):
// every export of an entry, and every member of an exported interface, class or object type as `Type.member`, with
// its declaration as written.
//
// The list of v0.7.2 is committed (migrating-to-0.8.0.names.tsv) and made from the tag with
//
//   node test/docs/migration-names.ts --write v0.7.2
//
// A later stage that adds its module to the page adds the entry to MODULES and writes the list again.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const NAMES_FILE = join(ROOT, 'test/docs/migrating-to-0.8.0.names.tsv');

/** Package entry → its source file, for each module the migration page covers. */
export const MODULES: Readonly<Record<string, string>> = {
  'zorzajs/audio': 'src/audio/index.ts',
  'zorzajs/input': 'src/input/index.ts',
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
  const text = (t: ts.Type): string => checker.typeToString(t, undefined, FLAGS);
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
      if (symbol.flags & ts.SymbolFlags.Class) {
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
        const written = ts.isPropertySignature(md) || ts.isMethodSignature(md) || ts.isPropertyDeclaration(md) || ts.isMethodDeclaration(md) || ts.isGetAccessor(md)
          ? md.getText().replace(/\s*\{[\s\S]*\}\s*$/, '').replace(/[;,]$/, '')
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

if (import.meta.main) {
  const [flag, ref] = process.argv.slice(2);
  if (flag !== '--write' || !ref) throw new Error('Usage: node test/docs/migration-names.ts --write <git ref>');
  const dir = mkdtempSync(join(tmpdir(), 'migration-names-'));
  try {
    execFileSync('sh', ['-c', `git archive ${JSON.stringify(ref)} src | tar -x -C ${JSON.stringify(dir)}`], { cwd: ROOT, stdio: 'inherit' });
    writeFileSync(NAMES_FILE, formatNames(publicNames(dir)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
