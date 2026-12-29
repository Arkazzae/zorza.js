// Type-checks the code blocks of the docs against the engine's sources. snippets.test.ts runs it over the pages.
// Nothing is written: each page becomes one module that only the compiler's host knows.
//
// A block may use what the blocks above it declared (docs/development/writing-docs.md). So each block sits in a scope
// inside that of the block before it, where it may declare a name again, and all imports of a page move to its top. A
// name that no block declares is one of GIVEN, or an export of the engine that the page used without its import, or the
// game's own. The compiler does not know a name of the last kind and says nothing of what is done with it. What is left
// are imports, calls, fields and options that the engine does not have.

import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSource, walkSource } from '../../tools/typescript-source.ts';

/** A block of code: its page, the 1-based line of its first line there, and its text. */
export interface Block { readonly page: string; readonly line: number; readonly text: string; readonly js: boolean }
/** What the compiler says of a line of a page, inside `block`. */
export interface Problem { readonly block: Block; readonly line: number; readonly message: string }

/** What the names stand for that pages use without making them. `content` is a scene's on some pages and a pack's on others. */
const GIVEN: Readonly<Record<string, string>> = {
  audio: "ReturnType<typeof import('zorzajs/audio').createAudio>",
  camera: "import('zorzajs').Camera",
  canvas: 'HTMLCanvasElement',
  content: "import('zorzajs').SceneContent & Omit<import('zorzajs').PackContent, 'models'>"
    + " & { models: any; statics: import('zorzajs').StaticInstanceDesc[]; lights: import('zorzajs').LightDesc[] }",
  dt: 'number',
  engine: "import('zorzajs').Engine",
  event: 'PointerEvent',
  hit: "import('zorzajs').MeshHit",
  input: "ReturnType<typeof import('zorzajs/input').createInput>",
  now: 'number',
  pack: "import('zorzajs').Pack",
  ray: 'Float32Array',
  scene: "import('zorzajs').Scene",
  skeleton: "import('zorzajs/anim').Skeleton",
  time: 'number',
  trace: "import('zorzajs/devtools').Trace",
  video: 'HTMLVideoElement',
  views: "import('zorzajs').ViewList",
  world: "import('zorzajs/physics').World",
};
/** The same on the pages of the 2D engine. A page with code of both engines means either of them. */
const GIVEN_2D: Readonly<Record<string, string>> = {
  camera: "import('zorzajs/2d').Camera2D",
  engine: "import('zorzajs/2d').Engine2D",
  scene: "import('zorzajs/2d').Scene2D",
  world: "import('zorzajs/physics2d').World2D",
};

/**
 * Not the engine's to answer for: a name nobody declares (2304, 2503, 2552, 18004; 258x and 259x are its forms for names
 * of Node, jQuery and test runners), and a parameter whose type would have come from such a name (7006, 7019, 7031).
 * Nor is a file of the game's own that a block imports with `import()` (2307).
 */
const UNKNOWN_NAMES = new Set([2304, 2503, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2592, 2593, 7006, 7019, 7031, 18004]);
/** The same said of a name that moduleOf() gave the type `never`. */
const OF_NEVER = /on type 'never'|Type 'never' (has no|must have)/;

/** The `ts` and `js` blocks of a page, and the `html` blocks with all but their module script empty. */
export function blocksOf(page: string, markdown: string): Block[] {
  const text = markdown.replaceAll('\r\n', '\n'), empty = (s: string): string => s.replace(/.+/g, '');
  return [...text.matchAll(/^( *)```(ts|typescript|js|javascript|html)\b.*\n([\s\S]*?)\n\1```/gm)].map((m) => {
    const start = m.index + m[0].indexOf('\n') + 1, indent = m[1]!.length, language = m[2]!;
    const code = language === 'html' ? m[3]!.replace(/(^|<\/script>)[\s\S]*?(<script type="module">|$)/g, empty) : m[3]!;
    return {
      page, line: text.slice(0, start).split('\n').length, js: !language.startsWith('t'),
      text: code.split('\n').map((l) => l.slice(Math.min(indent, l.length - l.trimStart().length))).join('\n'),
    };
  });
}

/** `text` with the lines of an older version empty: a block may show `// 0.7.2` and then `// 0.8.0`. */
function newest(text: string): string {
  const lines = text.split('\n'), last = lines.findLastIndex((l) => /^\/\/ \d+\.\d+(\.\d+)?$/.test(l));
  return lines.map((l, i) => (i < last ? '' : l)).join('\n');
}

/** The first syntax error. A program lists them too, but only for a whole page; this list is not in the public type. */
function syntaxError(source: ts.SourceFile): ts.DiagnosticWithLocation | undefined {
  return (source as unknown as { parseDiagnostics: ts.DiagnosticWithLocation[] }).parseDiagnostics[0];
}

/**
 * A block of signatures alone, `name(a: A, b = 1): R`, as statements that ask whether the function of that name can be
 * called so. Undefined for any other block, such as one of functions with their bodies.
 */
function signatures(text: string): string | undefined {
  const parts = text.split(/\n(?=\S)/).map((part, i) => {
    const m = /^(?:function )?([\w.]+)(<[^(]*>)?(\([\s\S]*\)): ([\s\S]+?);?\s*$/.exec(part);
    return m && `const s${i}: ${m[2] ?? ''}${m[3]!.replace(/(\w)(: [^,()=]+)? = [^,)]+/g, '$1?$2')} => ${m[4]} = ${m[1]};`;
  });
  const code = parts.join('\n');
  return parts.includes(null) || syntaxError(parseSource(code)) !== undefined ? undefined : code;
}

/** Lines of a module that stand for lines of a page, from `line` of it on. */
interface Piece { readonly block: Block; readonly line: number; readonly code: string }

/**
 * The statements of a block as they can stand inside a function, line for line. Its imports go to `imports` under their
 * local names, `export` is dropped and `declare const` becomes a variable. A syntax error is returned instead.
 */
function statements(block: Block, imports: Map<string, Piece>): string | Problem {
  const source = parseSource(`${newest(block.text)}\nexport {};`);
  const lineAt = (position: number): number => source.getLineAndCharacterOfPosition(position).line;
  const wrong = syntaxError(source);
  if (wrong !== undefined) {
    // What is missing at the end of the block is missed on the line after it.
    return { block, line: block.line + Math.min(lineAt(wrong.start), block.text.split('\n').length - 1), message: messageOf(wrong) };
  }
  const text = source.text.split('');
  const replace = (from: number, to: number, put = ''): void => {
    for (let i = from; i < to; i++) if (text[i] !== '\n') text[i] = '';
    text[from] = put + text[from];
  };
  for (const s of source.statements) {
    const start = s.getStart();
    if (ts.isImportDeclaration(s)) {
      const from = s.moduleSpecifier.getText(), clause = s.importClause, named = clause?.namedBindings;
      // The first import of a name counts for the page, and a later one is only asked whether it exists. What another
      // package exports stays a name nobody declares.
      const add = (local: string, what: (name: string) => string): void => {
        const name = imports.has(local) ? `again${imports.size}` : local;
        if (/^.zorzajs\b/.test(from)) imports.set(name, { block, line: block.line + lineAt(start), code: `import ${what(name)} from ${from};` });
      };
      if (clause?.name) add(clause.name.text, (name) => name);
      if (named && ts.isNamespaceImport(named)) add(named.name.text, (name) => `* as ${name}`);
      if (named && ts.isNamedImports(named)) for (const e of named.elements) add(e.name.text, (name) => `{ ${(e.propertyName ?? e.name).text} as ${name} }`);
      replace(start, s.end);
    } else if (ts.isExportDeclaration(s)) {
      replace(start, s.end);
    } else if (ts.isExportAssignment(s)) {
      replace(start, s.expression.getStart(), 'void ');
    } else if (ts.isVariableStatement(s) && s.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
      replace(start, s.end, `let ${s.declarationList.declarations.map((d) => `${d.name.getText()}!: ${d.type?.getText() ?? 'any'}`).join(', ')};`);
    } else if (ts.canHaveModifiers(s)) {
      for (const m of ts.getModifiers(s) ?? []) if (m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword) replace(m.getStart(), m.end);
    }
  }
  return text.join('');
}

function messageOf(d: ts.Diagnostic): string {
  const text = ts.flattenDiagnosticMessageText(d.messageText, ' ').replace(/\s+/g, ' ');
  return `${text.length > 400 ? `${text.slice(0, 400)}…` : text} (TS${d.code})`;
}

/** A page as a module, and for each of its lines the line of the page it stands for; undefined for one added here. */
interface Module { readonly text: string; readonly origins: readonly (Omit<Problem, 'message'> | undefined)[]; readonly problems: readonly Problem[] }

/** `names`: those of a browser, with undefined, and the public ones of the engine, each with an entry that has it. */
function moduleOf(blocks: readonly Block[], names: ReadonlyMap<string, string | undefined>): Module {
  const imports = new Map<string, Piece>(), bodies: Piece[] = [], problems: Problem[] = [], used = new Set<string>(), listed = new Set<string>();
  for (const block of blocks) {
    const code = signatures(block.text) ?? statements(block, imports);
    if (typeof code !== 'string') { problems.push(code); continue; }
    bodies.push({ block, line: block.line, code });
    walkSource(parseSource(code), (n) => {
      if (!ts.isIdentifier(n)) return;
      used.add(n.text);
      if (ts.isArrayLiteralExpression(n.parent)) listed.add(n.text);
    });
  }
  const text: string[] = [], origins: Module['origins'][number][] = [];
  const put = (piece: Piece | string): void => {
    const page = typeof piece === 'string' ? undefined : piece;
    (page?.code ?? piece as string).split('\n').forEach((l, i) => { text.push(l); origins.push(page && { block: page.block, line: page.line + i }); });
  };
  const flat = blocks[0]!.page.includes('2d'), both = blocks.some((b) => b.text.includes("'zorzajs/2d'"));
  for (const piece of imports.values()) put(piece);
  for (const name of new Set([...Object.keys(GIVEN), ...used])) {
    if (imports.has(name)) continue;
    const type = GIVEN[name], type2D = GIVEN_2D[name];
    if (type === undefined) {
      const entry = names.get(name);
      if (entry !== undefined) put(`import { ${name} } from '${entry}';`);
      // As a name nobody declares it would make `any` of the list that holds it, and hide what is wrong with the rest.
      else if (listed.has(name) && !names.has(name)) put(`declare let ${name}: never;`);
      continue;
    }
    put(`declare let ${name}: ${type2D !== undefined && flat ? type2D : type2D !== undefined && both ? `${type} & ${type2D}` : type};`);
  }
  put('export async function page(): Promise<unknown> {');
  for (const piece of bodies) { put('{'); put(piece); }
  put(`${'}'.repeat(bodies.length)} return; }`);
  return { text: text.join('\n'), origins, problems };
}

/** Everything wrong with the blocks of `pages` (blocksOf), checked against the sources under `root`. */
export function checkBlocks(root: string, pages: readonly (readonly Block[])[]): Problem[] {
  const { exports } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
  const entries = Object.entries(exports).flatMap(([path, file]) => (
    typeof file === 'string' && file.endsWith('.ts') ? [{ name: `zorzajs${path.slice(1)}`, file: join(root, file) }] : []));
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2023,
    lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], types: [], strict: true, noEmit: true, skipLibCheck: true,
    allowImportingTsExtensions: true, allowUnreachableCode: true, allowUnusedLabels: true,
    paths: Object.fromEntries(entries.map(({ name, file }) => [name, [file]])),
  };
  const texts = new Map<string, string>(), sources = new Map<string, ts.SourceFile | undefined>();
  const host = ts.createCompilerHost(options), { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => texts.has(file) || fileExists.call(host, file);
  host.readFile = (file) => texts.get(file) ?? readFile.call(host, file);
  host.getSourceFile = (file, target, ...rest) => {
    const text = texts.get(file);
    if (text !== undefined) return ts.createSourceFile(file, text, target, true);
    if (!sources.has(file)) sources.set(file, getSourceFile.call(host, file, target, ...rest));
    return sources.get(file);
  };
  const at = (name: string | number): string => join(root, 'snippets', `${name}.ts`), files = entries.map((e) => e.file);

  // The entries alone first, for their public names. A name that browsers have stays theirs.
  texts.set(at('empty'), 'export {};');
  const first = ts.createProgram([...files, at('empty')], options, host), checker = first.getTypeChecker();
  const global = checker.getSymbolsInScope(first.getSourceFile(at('empty'))!, ts.SymbolFlags.Value | ts.SymbolFlags.Type);
  const names = new Map<string, string | undefined>(global.map((s) => [s.name, undefined]));
  for (const entry of entries) {
    const module = checker.getSymbolAtLocation(first.getSourceFile(entry.file)!);
    if (module === undefined) continue; // a worker's file exports nothing
    for (const { name } of checker.getExportsOfModule(module)) if (!names.has(name)) names.set(name, entry.name);
  }

  const modules = pages.map((blocks) => (blocks.length === 0 ? undefined : moduleOf(blocks, names)));
  modules.forEach((module, i) => { if (module !== undefined) texts.set(at(i), module.text); });
  const program = ts.createProgram([...files, ...texts.keys()], options, host, first);
  return modules.flatMap((module, i) => {
    if (module === undefined) return [];
    const source = program.getSourceFile(at(i))!, found = [...module.problems];
    for (const d of [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]) {
      const origin = module.origins[source.getLineAndCharacterOfPosition(d.start ?? 0).line], message = messageOf(d);
      if (UNKNOWN_NAMES.has(d.code) || OF_NEVER.test(message) || (d.code === 2307 && !message.includes("'zorzajs"))) continue;
      if (origin === undefined) throw new Error(`test/docs/snippets.ts gives a page something that is not there: ${message}`);
      // JavaScript need not say what may be null or what has no type.
      if (origin.block.js && (Math.trunc(d.code / 1000) === 7 || /'null' is not assignable|is possibly 'null'/.test(message))) continue;
      found.push({ ...origin, message });
    }
    return found.sort((a, b) => a.line - b.line);
  });
}
