// Start barrels for the npm package (tools/build-package.ts). A bundler such as esbuild makes a chunk for every distinct
// set of entries that reaches a module, and every dynamic import is such an entry. A lazy module that imports a few
// start modules directly gives those a set of their own, so a start breaks into many files. Routing those imports
// through a barrel per stage makes every lazy module of the stage reach the same start modules, and the start
// collapses into a few files. The sources keep their direct imports; only the built production files change.
//
// What may go through a barrel follows from the graph alone. `loaded(F)` is the set of modules every way of loading F
// has already evaluated when F's own imports start: nothing for a package entry, the importer's `loaded` for a static
// import, and for a dynamic import everything the static graph that loaded the importer evaluated (an import() runs
// after that graph has been evaluated; a module that awaits at its top level would break this, so the plan refuses
// one). It is the largest solution of those equations (ModuleGraph.analyse), so a module that a public entry reaches
// statically has an empty `loaded` and keeps its direct imports, and an entry used alone loads no module it did not
// load before. An import of F goes through a barrel only when its target is in `loaded(F)`; the barrel's own imports
// stay inside `loaded(F)`, so it adds no module to any start and closes no cycle with F.
//
// A rewritten import statement keeps its lines: it is written on its first line, and its other lines are left empty.
// The stage root's pull of its barrel goes on the line of its last import.
import ts from 'typescript';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

/** One import of a module, resolved to a module of the package. */
export interface ImportEdge {
  readonly target: string;
  readonly dynamic: boolean;
  /** The statement of a static import or re-export. */
  readonly statement?: ts.ImportDeclaration | ts.ExportDeclaration;
  /** The specifier as written. */
  readonly specifier: string;
}

/** A module of the package: its path (package-relative, POSIX), its code, its parsed source and its imports. */
interface Module {
  readonly path: string;
  readonly code: string;
  readonly source: ts.SourceFile;
  readonly imports: readonly ImportEdge[];
}

const isRelative = (spec: string): boolean => spec.startsWith('./') || spec.startsWith('../');

/** Every import of `code` with a relative specifier, static and dynamic, each resolved against `path`. */
export function importsOf(path: string, code: string, source = parse(code)): ImportEdge[] {
  const found: ImportEdge[] = [];
  const add = (spec: ts.Expression | undefined, dynamic: boolean, statement?: ts.ImportDeclaration | ts.ExportDeclaration): void => {
    if (spec === undefined || !ts.isStringLiteral(spec) || !isRelative(spec.text)) return;
    found.push({ target: posix.normalize(posix.join(posix.dirname(path), spec.text)), dynamic, statement, specifier: spec.text });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) { if (!node.importClause?.isTypeOnly) add(node.moduleSpecifier, false, node); return; }
    if (ts.isExportDeclaration(node)) { if (!node.isTypeOnly) add(node.moduleSpecifier, false, node); return; }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], true);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function parse(code: string): ts.SourceFile {
  return ts.createSourceFile('module.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

/**
 * Lazy modules an entry without the renderer asks for, which can only run once a scene exists: the outline passes of
 * `zorzajs/editing`, the upscaler of `zorzajs/upscale` and `zorzajs/tone`. The analysis cannot know that, and would count them as
 * loading the engine first, so every engine module they import would leave its barrel in every page. They are left out
 * of it, with what only they import, and keep their direct imports.
 */
const OUTSIDE_THE_PLAN: ReadonlySet<string> = new Set([
  'dist/src/render/outline-pass.js', 'dist/src/render/gl/outline-pass.js', 'dist/src/render/upscale-webgpu.js',
  'dist/src/render/tone-webgpu.js', 'dist/src/render/gl/tone.js',
]);

/**
 * Entries whose dynamic imports only run on a scene that exists: `zorzajs/volumes` asks for the pass the renderer loads
 * itself. The pass stays in the plan by the renderer's import. The entry's are not counted: when they run, every module
 * the pass takes from a barrel is loaded. `zorzajs/pass-times` and
 * `zorzajs/water` take a scene too, and `zorzajs/probe-boxes` asks for its
 * halves from inside `createScene`, after the renderer has loaded the grid module they build on.
 * `zorzajs/decals` likewise: what it asks for needs a scene. `zorzajs/first-person`
 * loads its backend's layer for a scene that exists.
 * `zorzajs/reflection-probes` likewise takes a scene.
 */
const AFTER_A_SCENE: ReadonlySet<string> = new Set([
  'dist/src/scene/add-volume.js',
  'dist/src/pass-times/index.js',
  'dist/src/water/index.js',
  'dist/src/render/probe-boxes.js',
  'dist/src/decals/index.js',
  'dist/src/decals/create.js',
  'dist/src/first-person/index.js',
  'dist/src/reflection-probes/index.js',
  'dist/src/reflection-probes/create.js',
]);

/** The module graph of the package's production files. */
export class ModuleGraph {
  readonly modules = new Map<string, Module>();
  readonly importers = new Map<string, { from: string; dynamic: boolean }[]>();
  private readonly closures = new Map<string, ReadonlySet<string>>();

  constructor(files: ReadonlyMap<string, string>) {
    for (const [path, code] of files) {
      const source = parse(code);
      this.modules.set(path, { path, code, source, imports: importsOf(path, code, source) });
    }
    for (const m of this.modules.values()) {
      for (const edge of m.imports) {
        if (!this.modules.has(edge.target)) throw new Error(`${m.path}: '${edge.specifier}' names no module of the package`);
        let list = this.importers.get(edge.target);
        if (list === undefined) this.importers.set(edge.target, list = []);
        list.push({ from: m.path, dynamic: edge.dynamic });
      }
    }
  }

  /** The module and every module it imports statically, transitively. */
  closure(path: string): ReadonlySet<string> {
    let set = this.closures.get(path);
    if (set !== undefined) return set;
    const seen = new Set<string>([path]);
    const todo = [path];
    for (let p = todo.pop(); p !== undefined; p = todo.pop()) {
      for (const e of this.modules.get(p)!.imports) if (!e.dynamic && !seen.has(e.target)) { seen.add(e.target); todo.push(e.target); }
    }
    this.closures.set(path, set = seen);
    return set;
  }

  /** Every module the entries can load: static and dynamic imports, transitively. */
  reachable(entries: Iterable<string>, skip: ReadonlySet<string> = new Set()): Set<string> {
    const seen = new Set<string>();
    const todo = [...entries];
    for (let p = todo.pop(); p !== undefined; p = todo.pop()) {
      if (seen.has(p) || skip.has(p)) continue;
      if (!this.modules.has(p)) throw new Error(`no module ${p} in the package`);
      seen.add(p);
      for (const e of this.modules.get(p)!.imports) if (!e.dynamic || !AFTER_A_SCENE.has(p)) todo.push(e.target);
    }
    return seen;
  }

  /**
   * What each module the entries reach can count on (see the head of this file), as the greatest fixed point of:
   *   loaded(E) = {} for an entry; otherwise the intersection, over its importers P, of loaded(P) for a static import
   *   and evaluated(P) for a dynamic one;
   *   evaluated(X) = what has been evaluated once the static graph that loaded X is: for an entry or the target of a
   *   dynamic import, loaded(X) with X's static closure; intersected with evaluated(P) of every static importer P.
   * Every set starts as every module and only shrinks.
   */
  analyse(entries: readonly string[]): { loaded: Map<string, ReadonlySet<string>>; evaluated: Map<string, ReadonlySet<string>>; roots: Set<string> } {
    const reach = this.reachable(entries, OUTSIDE_THE_PLAN);
    const entrySet = new Set(entries);
    const roots = new Set(entries);
    for (const p of reach) for (const e of this.modules.get(p)!.imports) if (e.dynamic && reach.has(e.target)) roots.add(e.target);
    const loaded = new Map<string, ReadonlySet<string>>(), evaluated = new Map<string, ReadonlySet<string>>();
    for (const p of reach) { loaded.set(p, entrySet.has(p) ? new Set() : reach); evaluated.set(p, reach); }
    const order = [...reach].sort();
    for (let changed = true; changed;) {
      changed = false;
      for (const p of order) {
        let l: Set<string> | null = entrySet.has(p) ? new Set() : null;
        let g: Set<string> | null = null;
        for (const { from, dynamic } of this.importers.get(p) ?? []) {
          if (!reach.has(from) || (dynamic && AFTER_A_SCENE.has(from))) continue;
          if (!entrySet.has(p)) {
            const c = dynamic ? evaluated.get(from)! : loaded.get(from)!;
            l = l === null ? new Set(c) : intersect(l, c);
          }
          if (!dynamic) g = g === null ? new Set(evaluated.get(from)!) : intersect(g, evaluated.get(from)!);
        }
        l ??= new Set();
        if (roots.has(p)) {
          const own = union(l, this.closure(p));
          g = g === null ? new Set(own) : intersect(g, own);
        }
        g ??= new Set();
        if (l.size !== loaded.get(p)!.size) { loaded.set(p, l); changed = true; }
        if (g.size !== evaluated.get(p)!.size) { evaluated.set(p, g); changed = true; }
      }
    }
    return { loaded, evaluated, roots };
  }

  /** Modules that await at their top level: their graphs evaluate asynchronously, which the analysis does not model. */
  topLevelAwaits(): string[] {
    const found: string[] = [];
    for (const m of this.modules.values()) {
      let hit = false;
      const visit = (node: ts.Node): void => {
        if (hit || ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node)) return;
        if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier !== undefined)) { hit = true; return; }
        ts.forEachChild(node, visit);
      };
      visit(m.source);
      if (hit) found.push(m.path);
    }
    return found.sort();
  }
}

function union(a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  if (b.size === 0) return a;
  const out = new Set(a);
  for (const x of b) out.add(x);
  return out;
}

function intersect(a: Set<string>, b: ReadonlySet<string>): Set<string> {
  for (const x of a) if (!b.has(x)) a.delete(x);
  return a;
}

/** How an import statement takes its bindings, when a barrel can carry them. */
interface Binding { readonly imported: string; readonly local: string }

/**
 * The bindings of a static import or re-export that a barrel can carry: named imports, a default import and named
 * re-exports. A namespace import, `export *`, `export * as` and a bare import keep their direct form (null).
 */
function bindingsOf(statement: ts.ImportDeclaration | ts.ExportDeclaration): Binding[] | null {
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (clause === undefined) return null;
    const out: Binding[] = [];
    if (clause.name !== undefined) out.push({ imported: 'default', local: clause.name.text });
    const named = clause.namedBindings;
    if (named !== undefined) {
      if (!ts.isNamedImports(named)) return null;
      for (const el of named.elements) if (!el.isTypeOnly) out.push({ imported: (el.propertyName ?? el.name).text, local: el.name.text });
    }
    return out.length > 0 ? out : null;
  }
  const clause = statement.exportClause;
  if (clause === undefined || !ts.isNamedExports(clause)) return null;
  const out = clause.elements.filter(el => !el.isTypeOnly).map(el => ({ imported: (el.propertyName ?? el.name).text, local: el.name.text }));
  return out.length > 0 ? out : null;
}

/**
 * The modules of each reference start (tools/start-live.json): those its files hold, and those with code in them (live),
 * package-relative, from a build of the package without barrels.
 */
export interface LiveStarts { readonly starts: Readonly<Record<string, { readonly loaded: readonly string[]; readonly live: readonly string[] }>> }

/** The list, relative to the repository root. */
export const START_LIVE_FILE = 'tools/start-live.json';
/** The command that writes it. */
export const START_LIVE_COMMAND = 'node tools/start-live.ts';
/** The esbuild the list is made with; a patch can change what its tree shaking keeps. */
export const START_LIVE_ESBUILD = '0.28.2';

/** The committed list of the repository at `root`, or null when it has none. */
export function readLiveStarts(root: string): LiveStarts | null {
  const path = join(root, START_LIVE_FILE);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as LiveStarts : null;
}

/** A generated barrel: its path, the stage root it serves, the modules it re-exports from and its code. */
export interface Barrel { readonly path: string; readonly root: string; readonly modules: readonly string[]; readonly code: string }

export interface BarrelPlan {
  readonly barrels: readonly Barrel[];
  /** Rewritten modules: path → code. */
  readonly rewritten: ReadonlyMap<string, string>;
  /** Imports that now go through a barrel: [module, target, barrel]. */
  readonly routed: readonly (readonly [string, string, string])[];
  /** `loaded` of every reachable module, before the rewrite. */
  readonly loaded: ReadonlyMap<string, ReadonlySet<string>>;
  /** For each rewritten module, the lines (0-based) that the rewrite changed: a routed import or re-export, and the pull. */
  readonly lines: ReadonlyMap<string, ReadonlySet<number>>;
}

const relativeSpecifier = (from: string, to: string): string => {
  const rel = posix.relative(posix.dirname(from), to);
  return rel.startsWith('.') ? rel : `./${rel}`;
};

/**
 * Plans the barrels for the package's production modules (`files`: package-relative path → code) and its public
 * entries. `dir` is the directory the barrels are written to, package-relative.
 *
 * A stage is an entry or the target of a dynamic import, R; it brings the modules of its static closure that were not
 * loaded before it. An import of F whose target M is already loaded goes through the barrel of the stage that brought
 * M, chosen among the stages loaded before F (the one that brings the most modules, so every importer picks the same).
 * The barrel lists what those imports take. R itself imports its barrel last, so the barrel's own file has every entry
 * that its modules have and a bundler puts it beside them rather than in a file of its own.
 */
export function planBarrels(files: ReadonlyMap<string, string>, entries: readonly string[], dir: string, live: LiveStarts): BarrelPlan {
  const graph = new ModuleGraph(files);
  const awaits = graph.topLevelAwaits();
  if (awaits.length > 0) throw new Error(`start barrels: ${awaits.join(', ')} await at the top level, so their graphs evaluate asynchronously`);
  const { loaded, roots } = graph.analyse(entries);
  // A barrel lists a module only when every reference start that loads its root has that module live (StartLive), and
  // never its root or a module that leads back to its root.
  const starts = Object.values(live.starts).map(s => ({ loaded: new Set(s.loaded), live: new Set(s.live) }));
  const listable = (root: string, module: string): boolean => {
    if (module === root || graph.closure(module).has(root)) return false;
    const using = starts.filter(s => s.loaded.has(root));
    return using.length > 0 && using.every(s => s.live.has(module));
  };
  // What each stage brings, and for each module the stages that bring it, largest first.
  const brings = new Map<string, Set<string>>();
  for (const r of roots) brings.set(r, new Set([...graph.closure(r)].filter(m => !loaded.get(r)!.has(m))));
  const stagesOf = new Map<string, string[]>();
  for (const [r, set] of brings) {
    for (const m of set) {
      let l = stagesOf.get(m);
      if (l === undefined) stagesOf.set(m, l = []);
      l.push(r);
    }
  }
  for (const l of stagesOf.values()) l.sort((a, b) => brings.get(b)!.size - brings.get(a)!.size || (a < b ? -1 : 1));
  interface Use { module: string; edge: ImportEdge; bindings: Binding[] }
  const uses = new Map<string, Use[]>();
  for (const path of [...loaded.keys()].sort()) {
    const set = loaded.get(path)!;
    if (set.size === 0 || set.has(path)) continue;
    for (const edge of graph.modules.get(path)!.imports) {
      if (edge.dynamic || edge.statement === undefined || !set.has(edge.target)) continue;
      const bindings = bindingsOf(edge.statement);
      const stage = stagesOf.get(edge.target)?.find(r => set.has(r) && listable(r, edge.target));
      if (bindings === null || stage === undefined) continue;
      let list = uses.get(stage);
      if (list === undefined) uses.set(stage, list = []);
      list.push({ module: path, edge, bindings });
    }
  }
  const barrels: Barrel[] = [];
  const edits = new Map<string, { start: number; end: number; text: string }[]>();
  const lines = new Map<string, Set<number>>();
  const edit = (module: string, e: { start: number; end: number; text: string }): void => {
    const source = graph.modules.get(module)!.source;
    let changed = lines.get(module);
    if (changed === undefined) lines.set(module, changed = new Set());
    const last = source.getLineAndCharacterOfPosition(e.end).line;
    for (let l = source.getLineAndCharacterOfPosition(e.start).line; l <= last; l++) changed.add(l);
    let list = edits.get(module);
    if (list === undefined) edits.set(module, list = []);
    list.push(e);
  };
  const routed: [string, string, string][] = [];
  for (const [root, list] of [...uses].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const path = `${dir}/${root.replace(/^dist\//, '').replace(/\.js$/, '').replaceAll('/', '-')}.js`;
    // Each (module, export) once; an export keeps its name unless two modules of the barrel export the same one.
    const modules = [...new Set(list.map(u => u.edge.target))].sort();
    const exported = new Map<string, Set<string>>(modules.map(m => [m, new Set<string>()]));
    for (const u of list) for (const b of u.bindings) exported.get(u.edge.target)!.add(b.imported);
    const owners = new Map<string, number>();
    for (const names of exported.values()) for (const x of names) owners.set(x, (owners.get(x) ?? 0) + 1);
    const alias = (module: string, imported: string): string =>
      (imported !== 'default' && owners.get(imported) === 1 ? imported : `${imported}$${modules.indexOf(module)}`);
    const lines = modules.map(m => {
      const names = [...exported.get(m)!].sort().map(x => (alias(m, x) === x ? x : `${x} as ${alias(m, x)}`));
      return `export { ${names.join(', ')} } from '${relativeSpecifier(path, m)}';`;
    });
    barrels.push({ path, root, modules, code: `// Generated by tools/build-package.ts: the modules of one stage that later stages import.\n${lines.join('\n')}\n` });
    for (const u of list) {
      const s = u.edge.statement!;
      const names = u.bindings.map(b => {
        const a = alias(u.edge.target, b.imported);
        return a === b.local ? a : `${a} as ${b.local}`;
      });
      const head = ts.isImportDeclaration(s) ? 'import' : 'export';
      const newlines = s.getText().split('\n').length - 1;
      edit(u.module, { start: s.getStart(), end: s.getEnd(), text: `${head} { ${names.join(', ')} } from '${relativeSpecifier(u.module, path)}';${'\n'.repeat(newlines)}` });
      routed.push([u.module, u.edge.target, path]);
    }
    // The root pulls its barrel in after its own imports, on the line of the last one.
    const source = graph.modules.get(root)!.source;
    const last = source.statements.filter(st => ts.isImportDeclaration(st) || (ts.isExportDeclaration(st) && st.moduleSpecifier !== undefined)).at(-1);
    const at = last === undefined ? 0 : last.getEnd();
    edit(root, { start: at, end: at, text: `${last === undefined ? '' : ' '}export {} from '${relativeSpecifier(root, path)}';` });
  }
  const rewritten = new Map<string, string>();
  for (const [path, list] of edits) {
    let code = graph.modules.get(path)!.code;
    for (const e of list.sort((a, b) => b.start - a.start)) code = code.slice(0, e.start) + e.text + code.slice(e.end);
    rewritten.set(path, code);
  }
  return { barrels: barrels.sort((a, b) => (a.path < b.path ? -1 : 1)), rewritten, routed, loaded, lines };
}

/**
 * What the rewrite must not change, checked on the graph it produces: every module keeps its line count; each public
 * entry used alone can load the same modules as before; no module's static closure gains a module that was not already
 * loaded when it loads (no module joins a start); every routed import's target was loaded before its importer; and no
 * barrel leads back to a module that imports through it. Returns the problems found.
 */
export function barrelProblems(files: ReadonlyMap<string, string>, entries: readonly string[], plan: BarrelPlan): string[] {
  const problems: string[] = [];
  const after = new Map(files);
  const lines = (s: string): number => s.split('\n').length;
  for (const [path, code] of plan.rewritten) {
    if (lines(code) !== lines(files.get(path)!)) problems.push(`${path}: the rewrite changed its line count`);
    after.set(path, code);
  }
  const barrelPaths = new Set(plan.barrels.map(b => b.path));
  for (const b of plan.barrels) after.set(b.path, b.code);
  const before = new ModuleGraph(files), now = new ModuleGraph(after);
  const real = (set: Iterable<string>): string[] => [...set].filter(p => !barrelPaths.has(p)).sort();
  for (const entry of entries) {
    const a = real(before.reachable([entry], OUTSIDE_THE_PLAN)), b = real(now.reachable([entry], OUTSIDE_THE_PLAN));
    if (a.join('\n') !== b.join('\n')) problems.push(`${entry} used alone can load ${b.length} modules, not the ${a.length} it loaded before`);
  }
  for (const [path, set] of plan.loaded) {
    const allowed = before.closure(path);
    for (const m of real(now.closure(path))) if (!allowed.has(m) && !set.has(m)) problems.push(`${path} now loads ${m} statically, which was not loaded before it`);
  }
  for (const [module, target, barrel] of plan.routed) {
    if (!plan.loaded.get(module)?.has(target)) problems.push(`${module} imports ${target} through ${barrel}, but it is not loaded before ${module}`);
    if (now.closure(barrel).has(module)) problems.push(`${barrel} leads back to ${module}, which imports through it`);
  }
  return problems;
}
