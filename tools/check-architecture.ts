// Architecture guard: reads the sources and fails, naming file, line and rule,
// where they break what ARCHITECTURE.md states (§1, §3, §12):
//
//   direction    an import between modules that the table below does not allow (§3)
//   type-only    a runtime import where the table allows `import type` only (§3)
//   cycle        a cycle of runtime imports between files, or a cycle in the table itself
//   node         a `node:` import in browser code: src/, shaders/, examples/ (§3)
//   package      a bare specifier that is not a `node:` builtin, outside bench/ (§1: zero dependencies)
//   browser      a browser-only global in tools/, or a module tools/ reaches that uses one (§3)
//   erasable     TypeScript that type stripping cannot erase (enum, namespace, parameter properties, …), or a decorator (§1)
//   extension    a relative import that does not end in `.ts`, or names no file (§1)
//   determinism  in code listed as deterministic: a Math function other than the allowed ones, `**`,
//                Math.random, Date, performance.now or crypto randomness (§12)
//
//   node tools/check-architecture.ts [--root <dir>]
//
// Zero dependencies: sources are read with a small lexer (strings, template
// literals, comments and regular expressions are told apart from code), and
// runtime imports are what survives Node's own type stripping
// (module.stripTypeScriptTypes, as tools/build.ts uses it): it keeps offsets, so
// an import present in the source and absent after stripping is type-only, and
// `import { type A } from …` correctly stays a runtime import (of nothing).
//
// Not checked (no TypeScript parser, no scopes):
//   - determinism is per listed file: a deterministic file calling a helper in
//     another module that uses Math.sin passes (following imports would also
//     reject helpers it never calls, since a file is the unit);
//   - a name declared anywhere in a file (const, let, var, function, class,
//     import) hides the browser global of that name in the whole file, and a
//     function parameter does not hide it;
//   - `globalThis.Math`, `window.document` and other access through an object
//     (`Math[name]` and `const m = Math` are reported);
//   - `require()`, and imports built at run time (`import(variable)`,
//     template-literal specifiers);
//   - whether a module that mentions a browser global only in a branch tools/
//     never takes would run in Node (any mention counts).
// The regular-expression test is a heuristic on the previous token; a division
// right after `}` would be read as the start of one. On this repository the
// imports found equal V8's own list (vm.SourceTextModule) for every file.

import { stripTypeScriptTypes } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// stripTypeScriptTypes emits an ExperimentalWarning per process (tools/build.ts drops it the same way).
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  if (String(typeof warning === 'string' ? warning : warning.message).includes('stripTypeScriptTypes')) return;
  (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;

// ---------------------------------------------------------------------------
// The tables

/**
 * One permitted dependency of a module. `to` is a module (`src/render`, `shaders`, `src/*` for every
 * module of src/) or one file (`src/scene/camera.ts`). `from` limits it to some files of the
 * importing module; `typeOnly` permits `import type` only. `exception` marks an edge §3 does not
 * state (or states the other way), with the reason it is accepted; `back` marks one that runs
 * against the stated direction, so the table's own cycle check passes over it.
 */
export interface Edge {
  readonly to: string;
  readonly from?: readonly string[];
  readonly typeOnly?: boolean;
  readonly why: string;
  readonly exception?: boolean;
  readonly back?: boolean;
}

/** Which module may import which (ARCHITECTURE §3). Imports inside one module are always allowed. */
export const MODULES: Readonly<Record<string, readonly Edge[]>> = {
  'src/core': [],
  'src/gpu': [
    { to: 'src/core', why: '§3: core ← gpu' },
    { to: 'shaders/mipmap.wgsl.ts', why: 'the mip generator (load-time uploads) compiles its own shader; §3 places no shader below render', exception: true },
  ],
  'src/render': [
    { to: 'src/core', why: '§3: core ← gpu ← render' },
    { to: 'src/gpu', why: '§3: gpu ← render' },
    { to: 'shaders', why: '§6: the renderer compiles the shaders' },
    { to: 'src/scene/camera.ts', why: 'the renderer reads the camera record and updates it for the canvas aspect; §3 puts scene above render, camera.ts depends on core only', exception: true, back: true },
  ],
  'src/scene': [
    { to: 'src/core', why: '§3' },
    { to: 'src/render/dynamic-draws.ts', why: '§3: attachments.ts and lifecycle.ts work on the renderer\'s dynamic set' },
    { to: 'src/render/instance-layout.ts', from: ['src/scene/attachments.ts'], why: 'the transform layout of the slots the resolver writes; not named in §3', exception: true },
    { to: 'src/render/meshes.ts', from: ['src/scene/lifecycle.ts'], typeOnly: true, why: 'the flush reads the mesh arena through its type; not named in §3', exception: true },
  ],
  'src/anim': [
    { to: 'src/core', why: '§3: anim depends on core only' },
    { to: 'src/gpu', why: '§3: plus gpu for uploads' },
    { to: 'src/asset', typeOnly: true, why: '§3: the rest of anim imports asset with import type only' },
    { to: 'src/asset/pack-format.ts', from: ['src/anim/compress.ts'], why: '§3: the clip compressor imports the pack format\'s quantisers' },
  ],
  'src/asset': [
    { to: 'src/core', why: '§3: asset depends on core only' },
    { to: 'src/gpu', why: '§3: plus gpu for uploads' },
    {
      to: 'src/render/content-types.ts', from: ['src/asset/pack-reader.ts', 'src/asset/mesh-builder.ts', 'src/asset/model.ts', 'src/asset/geometry.ts'],
      typeOnly: true,
      why: '§3: pack-reader.ts, mesh-builder.ts and model.ts return the renderer\'s content records (geometry.ts re-exports their types)',
    },
  ],
  'src/physics': [
    { to: 'src/core', why: '§12: the module depends on src/core/ only' },
  ],
  'src/physics2d': [
    { to: 'src/core', why: '§12: the standalone XY solver uses only core' },
  ],
  'src/2d': [
    { to: 'src/core', why: '§3: 2D handles and math' },
    { to: 'src/gpu', why: '§3: the 2D renderer uses the shared GPU layer' },
  ],
  'src/audio': [
    { to: 'src/core', why: '§3: audio depends on core only' },
    { to: 'src/gpu', why: '§3: plus gpu for uploads' },
  ],
  'src/input': [
    { to: 'src/core', why: '§3: input depends on core only' },
    { to: 'src/gpu', why: '§3: plus gpu for uploads' },
    { to: 'src/scene/camera.ts', from: ['src/input/picking.ts'], typeOnly: true, why: 'picking reads the camera through its type; not in §3', exception: true },
  ],
  'src/fx': [
    { to: 'src/core', why: '§3: fx depends on core' },
    { to: 'src/gpu', why: '§3, §18: the particle buffers and pipelines are made through the GPU layer' },
    { to: 'src/render', why: '§3, §18: particles draw in the main pass with the renderer\'s bindings, targets and stats; render reaches them only through its structural hook (SceneEffects)' },
    { to: 'shaders', why: '§6, §18: the particle module and the tables generated with it' },
    { to: 'src/scene/camera.ts', typeOnly: true, why: 'the particle prepare reads the camera through its type; not in §3', exception: true },
  ],
  'src/ui': [
    { to: 'src/core', why: '§3: anchors.ts depends on core only and reads the scene through structural types' },
  ],
  'src/engine.ts': [
    { to: 'src/*', why: '§3: engine.ts is the public entry point and runs the modules' },
  ],
  'src/index.ts': [
    { to: 'src/*', why: '§3, §10: the package entry (package.json "exports" ".") re-exports engine.ts and the public parts of the modules' },
  ],
  shaders: [
    {
      to: 'src/render', why: '§5, §6: WGSL declarations are generated from the binding, struct and constant tables; §3 does not place shaders',
      exception: true, back: true,
    },
  ],
  tools: [
    { to: 'src/*', why: '§3: tools use the pure modules (the browser rule below keeps browser-only ones out)' },
  ],
  examples: [
    { to: 'src/*', why: 'test pages use the engine as a game does' },
    { to: 'shaders', why: 'test pages' },
  ],
  bench: [
    { to: 'src/*', why: 'the benchmark adapters' },
    { to: 'shaders', why: 'the benchmark adapters' },
    { to: 'examples', why: 'shared scene builders' },
    { to: 'tools', why: 'the benchmark runner' },
  ],
  test: [
    { to: '*', why: 'tests may import anything' },
  ],
};

/** Shaders may import only the render modules that hold tables (a shader importing anything else is a direction error). */
export const SHADER_TABLES: readonly string[] = [
  'src/render/bindings.ts', 'src/render/output-bindings.ts', 'src/render/frame-uniforms.ts', 'src/render/instance-layout.ts',
  'src/render/lights.ts', 'src/render/material-layout.ts', 'src/render/post-settings.ts', 'src/render/post-tonemap.ts',
  'src/render/struct-layout.ts', 'src/render/brdf.ts',
];

/** Code that runs in the browser: no `node:` imports. */
export const BROWSER_CODE: readonly string[] = ['src/', 'shaders/', 'examples/'];
/** The only place packages may be imported (§1: the competing engines appear only in bench/). */
export const PACKAGES_ALLOWED: readonly string[] = ['bench/'];

/**
 * Code whose results must be bit-identical on every machine and browser (§12). Not listed, though
 * they mention determinism: src/input/ (a replay reproduces a run "through the same code", and
 * gestures and look use atan2 and hypot) and src/anim/compress.ts (deterministic on one engine; it
 * uses asin and hypot). Their claims are about one JavaScript engine, not §12's.
 */
export const DETERMINISTIC: readonly { path: string; why: string }[] = [
  { path: 'src/physics/', why: '§12: the step path uses only + − × ÷ and Math.sqrt' },
  { path: 'src/physics2d/', why: '§12: the XY step and snapshot replay are deterministic' },
  { path: 'src/core/math/deterministic-angle.ts', why: '§12: both solvers use the same deterministic angle reduction' },
  { path: 'src/asset/pack-format.ts', why: '§3: its quantisers run in the Node packer and in every browser\'s reader, which must agree bit for bit' },
];

/**
 * Math members allowed in deterministic code: sqrt, which §12 names, and the functions ECMA-262
 * specifies exactly (IEEE operations or integer results), whose results cannot differ between
 * engines; and the constants. sin, cos, tan, their inverses and hyperbolic forms, exp, expm1, log,
 * log1p, log2, log10, pow, cbrt and hypot are approximated by each engine and are not allowed.
 */
export const MATH_ALLOWED: ReadonlySet<string> = new Set([
  'sqrt', 'abs', 'sign', 'min', 'max', 'floor', 'ceil', 'round', 'trunc', 'fround', 'imul', 'clz32',
  'PI', 'E', 'LN2', 'LN10', 'LOG2E', 'LOG10E', 'SQRT1_2', 'SQRT2',
]);

/** Globals a browser has and Node 24 does not (navigator is checked by member: Node has a small one). */
export const BROWSER_GLOBALS: ReadonlySet<string> = new Set([
  'window', 'document', 'location', 'history', 'localStorage', 'sessionStorage', 'indexedDB', 'requestAnimationFrame',
  'cancelAnimationFrame', 'requestIdleCallback', 'devicePixelRatio', 'innerWidth', 'innerHeight', 'matchMedia', 'getComputedStyle',
  'createImageBitmap', 'OffscreenCanvas', 'ImageBitmap', 'ImageData', 'Image', 'Audio', 'AudioContext', 'OfflineAudioContext',
  'webkitAudioContext', 'AudioWorkletNode', 'ResizeObserver', 'IntersectionObserver', 'MutationObserver', 'PointerEvent',
  'KeyboardEvent', 'MouseEvent', 'WheelEvent', 'TouchEvent', 'GamepadEvent', 'Worker', 'GPUBufferUsage', 'GPUTextureUsage',
  'GPUShaderStage', 'GPUMapMode', 'GPUColorWrite',
]);
const BROWSER_PATTERN = /^(HTML|SVG)\w*Element$/;
/** Members of Node's own navigator: anything else on navigator is the browser's. */
const NODE_NAVIGATOR: ReadonlySet<string> = new Set(['hardwareConcurrency', 'language', 'languages', 'platform', 'userAgent']);

/** Directories read, relative to the root. Anything under a directory starting with '.', node_modules and dist is skipped. */
export const ROOTS: readonly string[] = ['src', 'shaders', 'tools', 'examples', 'test', 'bench'];

// ---------------------------------------------------------------------------
// Lexer

export const ID = 0, STR = 1, NUM = 2, PUNCT = 3, TEMPLATE = 4, REGEX = 5;

export interface Token {
  readonly type: number;
  /** Identifier name, punctuator, or a string literal's contents. */
  readonly value: string;
  readonly line: number;
  /** Offset in the source (of the opening quote for strings). */
  readonly start: number;
}

const EXPRESSION_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'extends']);
const isIdStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 0x80;
const isIdPart = (c: number): boolean => isIdStart(c) || (c >= 48 && c <= 57);
const isDigit = (c: number): boolean => c >= 48 && c <= 57;

/** Tokens of JavaScript or TypeScript source; comments are dropped, template text is one token per chunk. */
export function lex(code: string): Token[] {
  const out: Token[] = [];
  const n = code.length;
  let i = 0, line = 1, depth = 0;
  // Brace depth at each open `${`: the `}` that brings depth back to it resumes the template.
  const templates: number[] = [];
  const push = (type: number, value: string, start: number, at = line): void => { out.push({ type, value, line: at, start }); };

  const template = (): void => {
    const start = i, at = line;
    while (i < n) {
      const ch = code[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '\n') line++;
      if (ch === '`') { push(TEMPLATE, code.slice(start, i), start, at); i++; return; }
      if (ch === '$' && code[i + 1] === '{') {
        push(TEMPLATE, code.slice(start, i), start, at);
        templates.push(depth);
        i += 2;
        return;
      }
      i++;
    }
    push(TEMPLATE, code.slice(start), start, at);
  };

  const regexAllowed = (): boolean => {
    const p = out[out.length - 1];
    if (p === undefined) return true;
    if (p.type === ID) return EXPRESSION_KEYWORDS.has(p.value);
    if (p.type !== PUNCT) return false;
    return p.value !== ')' && p.value !== ']';
  };

  while (i < n) {
    const c = code.charCodeAt(i), ch = code[i];
    if (c === 10) { line++; i++; continue; }
    if (c === 32 || c === 9 || c === 13 || c === 11 || c === 12 || c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029) { i++; continue; }
    if (ch === '/' && code[i + 1] === '/') {
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) if (code[k] === '\n') line++;
      i = stop;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      const start = i;
      let j = i + 1, value = '';
      while (j < n && code[j] !== ch && code[j] !== '\n') {
        if (code[j] === '\\') { value += code[j + 1] ?? ''; j += 2; continue; }
        value += code[j++];
      }
      push(STR, value, start);
      i = j + 1;
      continue;
    }
    if (ch === '`') { i++; template(); continue; }
    if (ch === '{') { depth++; push(PUNCT, '{', i); i++; continue; }
    if (ch === '}') {
      if (templates.length > 0 && templates[templates.length - 1] === depth) { templates.pop(); i++; template(); continue; }
      depth--;
      push(PUNCT, '}', i);
      i++;
      continue;
    }
    if (ch === '/' && regexAllowed()) {
      let j = i + 1, inClass = false, ok = false;
      while (j < n && code[j] !== '\n') {
        const r = code[j];
        if (r === '\\') { j += 2; continue; }
        if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) { ok = true; break; }
        j++;
      }
      if (ok) {
        j++;
        while (j < n && isIdPart(code.charCodeAt(j))) j++;
        push(REGEX, code.slice(i, j), i);
        i = j;
        continue;
      }
    }
    if (isDigit(c) || (ch === '.' && isDigit(code.charCodeAt(i + 1)))) {
      const start = i;
      while (i < n) {
        const d = code[i];
        if ((d === '+' || d === '-') && /[eE]/.test(code[i - 1]) && !/^0[xX]/.test(code.slice(start, i))) { i++; continue; }
        if (!/[0-9A-Za-z_.]/.test(d)) break;
        i++;
      }
      push(NUM, code.slice(start, i), start);
      continue;
    }
    if (isIdStart(c) || (ch === '#' && isIdStart(code.charCodeAt(i + 1)))) {
      const start = i;
      i++;
      while (i < n && isIdPart(code.charCodeAt(i))) i++;
      push(ID, code.slice(start, i), start);
      continue;
    }
    let p = ch;
    if (code.startsWith('**=', i)) p = '**=';
    else if (code.startsWith('**', i)) p = '**';
    else if (code.startsWith('...', i)) p = '...';
    else if (code.startsWith('?.', i) && !isDigit(code.charCodeAt(i + 2))) p = '?.';
    else if (code.startsWith('=>', i)) p = '=>';
    push(PUNCT, p, i);
    i += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Imports

export interface ImportRef {
  readonly specifier: string;
  readonly line: number;
  /** Offset of the specifier's string token: the same before and after type stripping. */
  readonly offset: number;
  readonly form: 'import' | 'export' | 'dynamic' | 'url';
}

const isPunct = (t: Token | undefined, v: string): boolean => t !== undefined && t.type === PUNCT && t.value === v;
const isId = (t: Token | undefined, v: string): boolean => t !== undefined && t.type === ID && t.value === v;

/** The string after `from` that ends an import or re-export clause starting at `j`, or null. */
function fromClause(tokens: readonly Token[], j: number): Token | null {
  let depth = 0;
  for (const end = Math.min(tokens.length, j + 2000); j < end; j++) {
    const t = tokens[j];
    if (t.type === PUNCT) {
      if (t.value === '{') depth++;
      else if (t.value === '}') depth--;
      else if (depth === 0 && (t.value === ';' || t.value === '=' || t.value === '(')) return null;
    } else if (depth === 0 && t.type === ID && t.value === 'from' && tokens[j + 1]?.type === STR) {
      return tokens[j + 1];
    } else if (depth === 0 && t.type === STR) return null;
  }
  return null;
}

/**
 * Every module reference in the tokens: static imports (including side-effect ones), re-exports,
 * `import()` of a string and `new URL('…', import.meta.url)`.
 */
export function findImports(tokens: readonly Token[]): ImportRef[] {
  const out: ImportRef[] = [];
  const add = (s: Token | null, form: ImportRef['form']): void => {
    if (s !== null) out.push({ specifier: s.value, line: s.line, offset: s.start, form });
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== ID) continue;
    const prev = tokens[i - 1], next = tokens[i + 1];
    if (isPunct(prev, '.') || isPunct(prev, '?.') || next === undefined || isPunct(next, ':')) continue;
    if (t.value === 'import') {
      if (isPunct(next, '(')) { if (tokens[i + 2]?.type === STR && (isPunct(tokens[i + 3], ')') || isPunct(tokens[i + 3], ','))) add(tokens[i + 2], 'dynamic'); continue; }
      if (isPunct(next, '.')) continue; // import.meta
      if (next.type === STR) { add(next, 'import'); continue; }
      add(fromClause(tokens, i + 1), 'import');
    } else if (t.value === 'export') {
      let j = i + 1;
      if (isId(tokens[j], 'type')) j++;
      if (isPunct(tokens[j], '{') || isPunct(tokens[j], '*')) add(fromClause(tokens, j), 'export');
    } else if (t.value === 'new' && isId(next, 'URL') && isPunct(tokens[i + 2], '(') && tokens[i + 3]?.type === STR && isPunct(tokens[i + 4], ',')
      && isId(tokens[i + 5], 'import') && isPunct(tokens[i + 6], '.') && isId(tokens[i + 7], 'meta') && isPunct(tokens[i + 8], '.') && isId(tokens[i + 9], 'url')) {
      add(tokens[i + 3], 'url');
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Files

export interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

interface SourceFile {
  readonly path: string;
  readonly module: string;
  readonly tokens: readonly Token[];
  /** Tokens after type stripping (the original tokens when stripping failed). */
  readonly runtime: readonly Token[];
  readonly imports: readonly (ImportRef & { readonly typeOnly: boolean; readonly target: string | null })[];
}

/** The module a root-relative path belongs to: src/<dir>, src/<file>, or the top-level directory. */
export function moduleOf(path: string): string {
  const parts = path.split('/');
  if (parts[0] === 'src') return parts.length === 2 ? path : `src/${parts[1]}`;
  return parts[0];
}

function listFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'dist') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) files.push(p);
    }
  };
  for (const r of ROOTS) walk(join(root, r));
  return files.sort();
}

const posix = (p: string): string => p.split(sep).join('/');

/** Line of the first error Node reports while stripping, from the stack frame it adds (as tools/build.ts reads it). */
function stripError(e: unknown): { line: number; message: string } {
  const err = e as { code?: string; message?: string; stack?: string };
  const frame = /^:(\d+)\n/m.exec(err.stack ?? '');
  const reason = err.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' ? 'TypeScript that type stripping cannot erase' : 'syntax type stripping cannot read';
  return { line: frame ? Number(frame[1]) : 1, message: `${reason}: ${(err.message ?? String(e)).split('\n')[0]}` };
}

function loadFile(root: string, abs: string, violations: Violation[]): SourceFile {
  const path = posix(relative(root, abs));
  const code = readFileSync(abs, 'utf8');
  const tokens = lex(code);
  let runtime: readonly Token[] = tokens;
  let stripped = true;
  try {
    runtime = lex(stripTypeScriptTypes(code, { mode: 'strip' }));
  } catch (e) {
    stripped = false;
    const { line, message } = stripError(e);
    violations.push({ file: path, line, rule: 'erasable', message: `${message} (§1: erasable TypeScript only)` });
  }
  const runtimeOffsets = new Set(findImports(runtime).map(r => r.offset));
  const imports = findImports(tokens).map(r => {
    // When stripping failed, only statements written `import type` / `export type` count as type-only.
    const statement = tokens.findIndex(t => t.start === r.offset);
    const typeOnly = stripped ? !runtimeOffsets.has(r.offset) : statementIsType(tokens, statement);
    let target: string | null = null;
    if (r.specifier.startsWith('./') || r.specifier.startsWith('../')) target = posix(relative(root, resolve(dirname(abs), r.specifier)));
    return { ...r, typeOnly, target };
  });
  return { path, module: moduleOf(path), tokens, runtime, imports };
}

function statementIsType(tokens: readonly Token[], at: number): boolean {
  for (let j = at; j >= 0 && at - j < 2000; j--) {
    const t = tokens[j];
    if (t.type === ID && (t.value === 'import' || t.value === 'export') && !isPunct(tokens[j - 1], '.')) return isId(tokens[j + 1], 'type');
  }
  return false;
}

// ---------------------------------------------------------------------------
// Rules

/** The edges of `from`'s module that admit an import of `target` by file `file`. */
function matching(table: Readonly<Record<string, readonly Edge[]>>, file: string, fromModule: string, target: string): Edge[] {
  const toModule = moduleOf(target);
  return (table[fromModule] ?? []).filter(e => {
    if (e.from && !e.from.includes(file)) return false;
    if (e.to === '*') return true;
    if (e.to === 'src/*') return toModule.startsWith('src/');
    if (e.to.endsWith('.ts')) return e.to === target;
    return e.to === toModule;
  });
}

/** Cycles of the table (modules, without back edges): the stated direction must itself be a partial order. */
export function tableCycles(table: Readonly<Record<string, readonly Edge[]>>): string[][] {
  const graph = new Map<string, Set<string>>();
  for (const [from, edges] of Object.entries(table)) {
    const set = graph.get(from) ?? new Set<string>();
    graph.set(from, set);
    for (const e of edges) {
      if (e.back || e.to === '*' || e.to === 'src/*') continue;
      const to = e.to.endsWith('.ts') ? moduleOf(e.to) : e.to;
      if (to !== from) set.add(to);
    }
  }
  return stronglyConnected(graph).filter(c => c.length > 1);
}

/** Tarjan's strongly connected components. */
function stronglyConnected(graph: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const index = new Map<string, number>(), low = new Map<string, number>(), onStack = new Set<string>();
  const stack: string[] = [], out: string[][] = [];
  let next = 0;
  const visit = (v: string): void => {
    index.set(v, next); low.set(v, next); next++;
    stack.push(v); onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) {
      const scc: string[] = [];
      let w: string;
      do { w = stack.pop()!; onStack.delete(w); scc.push(w); } while (w !== v);
      out.push(scc.sort());
    }
  };
  for (const v of [...graph.keys()].sort()) if (!index.has(v)) visit(v);
  return out;
}

/** Names a file declares (const/let/var/function/class and import bindings): those shadow globals. */
function declaredNames(tokens: readonly Token[]): Set<string> {
  const names = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i];
    if (t.type !== ID) continue;
    if (t.value === 'function' || t.value === 'class') { if (tokens[i + 1].type === ID) names.add(tokens[i + 1].value); continue; }
    if (t.value === 'const' || t.value === 'let' || t.value === 'var' || t.value === 'import') {
      const n = tokens[i + 1];
      if (n.type === ID) { names.add(n.value); continue; }
      if (isPunct(n, '{') || isPunct(n, '[')) {
        // Destructuring or import bindings: the names before `,` `}` `]` or `=` (renames take the last name).
        let depth = 0;
        for (let j = i + 1; j < tokens.length; j++) {
          const x = tokens[j];
          if (isPunct(x, '{') || isPunct(x, '[')) depth++;
          else if (isPunct(x, '}') || isPunct(x, ']')) { if (--depth === 0) break; }
          else if (x.type === ID && (isPunct(tokens[j + 1], ',') || isPunct(tokens[j + 1], '}') || isPunct(tokens[j + 1], ']') || isPunct(tokens[j + 1], '='))) names.add(x.value);
        }
      }
    }
  }
  return names;
}

/** Browser-only globals the runtime code uses: [name, line], in order. */
export function browserGlobals(tokens: readonly Token[]): [string, number][] {
  const declared = declaredNames(tokens);
  const found: [string, number][] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== ID || declared.has(t.value)) continue;
    const prev = tokens[i - 1], next = tokens[i + 1];
    if (isPunct(prev, '.') || isPunct(prev, '?.')) continue;
    // An object key (`{ window: 1 }`) or a label is not a use; a conditional `a ? window : b` is.
    if (isPunct(next, ':') && !isPunct(prev, '?')) continue;
    if (t.value === 'navigator') {
      const member = (isPunct(next, '.') || isPunct(next, '?.')) ? tokens[i + 2] : undefined;
      if (member !== undefined && member.type === ID && NODE_NAVIGATOR.has(member.value)) continue;
      found.push([t.value, t.line]);
    } else if (BROWSER_GLOBALS.has(t.value) || BROWSER_PATTERN.test(t.value)) found.push([t.value, t.line]);
  }
  return found;
}

/** Determinism violations in runtime tokens: [line, message]. */
export function determinismIssues(tokens: readonly Token[]): [number, string][] {
  const out: [number, string][] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === PUNCT && (t.value === '**' || t.value === '**=')) { out.push([t.line, `\`${t.value}\` (Math.pow: approximated differently by each engine)`]); continue; }
    if (t.type !== ID) continue;
    const prev = tokens[i - 1], next = tokens[i + 1];
    if (isPunct(prev, '.') || isPunct(prev, '?.') || (isPunct(next, ':') && !isPunct(prev, '?'))) continue;
    if (t.value === 'Math') {
      const member = (isPunct(next, '.') || isPunct(next, '?.')) ? tokens[i + 2] : undefined;
      if (member !== undefined && member.type === ID && MATH_ALLOWED.has(member.value)) continue;
      out.push([t.line, member !== undefined && member.type === ID
        ? `Math.${member.value} (allowed: ${[...MATH_ALLOWED].filter(m => m === m.toLowerCase()).join(', ')})`
        : 'Math used other than as Math.<allowed member> (an alias, destructuring or computed access hides which function runs)']);
    } else if (t.value === 'Date') out.push([t.line, 'Date (time is an input, not something the deterministic path reads)']);
    else if (t.value === 'performance') out.push([t.line, 'performance (time is an input, not something the deterministic path reads)']);
    else if (t.value === 'crypto') out.push([t.line, 'crypto (randomness)']);
  }
  return out;
}

export interface CheckOptions {
  readonly modules?: Readonly<Record<string, readonly Edge[]>>;
  readonly deterministic?: readonly { path: string; why: string }[];
}

export interface CheckResult {
  readonly files: number;
  readonly imports: number;
  readonly typeOnly: number;
  readonly violations: Violation[];
}

/** Runs every rule over the sources under `root`. */
export function checkArchitecture(root: string, options: CheckOptions = {}): CheckResult {
  const table = options.modules ?? MODULES;
  const deterministic = options.deterministic ?? DETERMINISTIC;
  const violations: Violation[] = [];
  const files = listFiles(root).map(f => loadFile(root, f, violations));
  const byPath = new Map(files.map(f => [f.path, f]));
  let imports = 0, typeOnly = 0;

  for (const cycle of tableCycles(table)) {
    violations.push({ file: 'tools/check-architecture.ts', line: 1, rule: 'cycle', message: `the table lets these modules import each other: ${cycle.join(' ↔ ')}` });
  }

  for (const f of files) {
    const browser = BROWSER_CODE.some(p => f.path.startsWith(p));
    for (const r of f.imports) {
      imports++;
      if (r.typeOnly) typeOnly++;
      const at = (rule: string, message: string): void => { violations.push({ file: f.path, line: r.line, rule, message }); };
      if (r.target === null) {
        if (r.specifier.startsWith('node:')) {
          if (browser) at('node', `'${r.specifier}' in browser code (§3: src/ never imports node: modules)`);
        } else if (r.specifier.startsWith('/') || /^[a-z]+:/i.test(r.specifier)) {
          at('package', `'${r.specifier}': absolute and URL specifiers are not modules of this repository`);
        } else if (!PACKAGES_ALLOWED.some(p => f.path.startsWith(p))) {
          at('package', `'${r.specifier}' is a package (§1: zero dependencies; only bench/ imports other engines${browser ? '' : '; Node builtins are imported as node:…'})`);
        }
        continue;
      }
      // new URL('…', import.meta.url) names any file (a worker, a .wasm, a directory): only a .ts one is a module edge.
      if (r.form === 'url' && !r.specifier.endsWith('.ts')) continue;
      if (!r.specifier.endsWith('.ts')) { at('extension', `'${r.specifier}': relative imports end in .ts (§1)`); continue; }
      // A static import of a missing file fails at load; a dynamic one may be a branch for a module still to come.
      const exists = byPath.has(r.target) || existsSync(join(root, r.target));
      if (!exists && (r.form === 'import' || r.form === 'export')) { at('extension', `'${r.specifier}' names no file`); continue; }
      if (!exists) continue;
      const toModule = moduleOf(r.target);
      if (toModule === f.module) continue;
      const edges = matching(table, f.path, f.module, r.target);
      const shaderTable = f.module === 'shaders' && toModule === 'src/render' && !SHADER_TABLES.includes(r.target);
      if (edges.length === 0 || shaderTable) {
        const allowed = (table[f.module] ?? []).map(e => e.to + (e.typeOnly ? ' (type only)' : '')).join(', ') || 'nothing outside itself';
        at('direction', table[f.module] === undefined
          ? `${f.module} has no row in the module table (tools/check-architecture.ts); add it with what §3 lets it import`
          : `${f.module} may not import ${r.target} (§3; ${f.module} may import: ${shaderTable ? 'the render tables listed in SHADER_TABLES' : allowed})`);
      } else if (!r.typeOnly && edges.every(e => e.typeOnly)) {
        at('type-only', `${f.module} may import ${r.target} with import type only (${edges[0].why})`);
      }
    }

    // §12
    const det = deterministic.find(d => f.path === d.path || (d.path.endsWith('/') && f.path.startsWith(d.path)));
    if (det) for (const [line, message] of determinismIssues(f.runtime)) violations.push({ file: f.path, line, rule: 'determinism', message: `${message}; ${det.why}` });

    // §1: decorators survive stripping as JavaScript syntax no browser runs.
    for (const t of f.runtime) if (t.type === PUNCT && t.value === '@') violations.push({ file: f.path, line: t.line, rule: 'erasable', message: 'a decorator (§1: erasable TypeScript only)' });

    if (f.module === 'tools') {
      for (const [name, line] of browserGlobals(f.runtime)) violations.push({ file: f.path, line, rule: 'browser', message: `\`${name}\` is a browser global (§3: tools/ never uses browser-only modules)` });
    }
  }

  // tools/ → anything it reaches through runtime imports that uses a browser global.
  const browserUse = new Map<string, [string, number] | null>();
  const usesBrowser = (path: string): [string, number] | null => {
    if (!browserUse.has(path)) {
      const f = byPath.get(path);
      browserUse.set(path, f && !f.path.startsWith('tools/') ? browserGlobals(f.runtime)[0] ?? null : null);
    }
    return browserUse.get(path)!;
  };
  for (const f of files) {
    if (f.module !== 'tools') continue;
    for (const r of f.imports) {
      if (r.typeOnly || r.target === null || moduleOf(r.target) === 'tools') continue;
      // Breadth-first over runtime imports, keeping the path for the message.
      const seen = new Set<string>([r.target]);
      const queue: string[][] = [[r.target]];
      let found: { chain: string[]; use: [string, number] } | null = null;
      while (queue.length > 0 && found === null) {
        const chain = queue.shift()!;
        const here = chain[chain.length - 1];
        const use = usesBrowser(here);
        if (use) { found = { chain, use }; break; }
        for (const next of byPath.get(here)?.imports ?? []) {
          if (next.typeOnly || next.target === null || seen.has(next.target)) continue;
          seen.add(next.target);
          queue.push([...chain, next.target]);
        }
      }
      if (found) {
        violations.push({
          file: f.path, line: r.line, rule: 'browser',
          message: `reaches ${found.chain.join(' → ')}, which uses \`${found.use[0]}\` (line ${found.use[1]}) (§3: tools/ never imports browser-only modules)`,
        });
      }
    }
  }

  // Cycles of runtime imports between files.
  const graph = new Map<string, Set<string>>();
  for (const f of files) {
    const set = new Set<string>();
    for (const r of f.imports) if (!r.typeOnly && r.target !== null && byPath.has(r.target)) set.add(r.target);
    graph.set(f.path, set);
  }
  for (const scc of stronglyConnected(graph)) {
    const self = scc.length === 1 && graph.get(scc[0])!.has(scc[0]);
    if (scc.length < 2 && !self) continue;
    const members = new Set(scc);
    for (const path of scc) {
      for (const r of byPath.get(path)!.imports) {
        if (!r.typeOnly && r.target !== null && members.has(r.target)) {
          violations.push({ file: path, line: r.line, rule: 'cycle', message: `runtime import of ${r.target} closes a cycle: ${scc.join(' → ')}` });
        }
      }
    }
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return { files: files.length, imports, typeOnly, violations };
}

/** The table's recorded exceptions, for the summary. */
export function exceptions(table: Readonly<Record<string, readonly Edge[]>> = MODULES): string[] {
  const out: string[] = [];
  for (const [from, edges] of Object.entries(table)) {
    for (const e of edges) if (e.exception) out.push(`${from} → ${e.to}${e.typeOnly ? ' (type only)' : ''}${e.back ? ' [against the direction]' : ''}: ${e.why}`);
  }
  return out;
}

function main(): number {
  const { values } = parseArgs({ options: { root: { type: 'string' }, exceptions: { type: 'boolean', default: false } } });
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`check-architecture: ${root} is not a directory`);
    return 2;
  }
  const result = checkArchitecture(root);
  for (const v of result.violations) console.log(`${v.file}:${v.line}: ${v.rule}: ${v.message}`);
  if (values.exceptions) for (const e of exceptions()) console.log(`exception: ${e}`);
  const n = result.violations.length;
  console.log(`check-architecture: ${result.files} files, ${result.imports} imports (${result.typeOnly} type-only), ${exceptions().length} recorded exceptions (--exceptions lists them), ${n} violation${n === 1 ? '' : 's'}`);
  return n === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
