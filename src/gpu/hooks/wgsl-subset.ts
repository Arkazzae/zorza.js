// RFC 20 rung 1, the portable part: the WGSL a hook may use, parsed, checked and typed on the CPU. A hook runs as
// WGSL on WebGPU and as GLSL ES 3.00 on WebGL 2 (src/gpu/hooks/wgsl-glsl.ts translates the module this returns), so
// its source keeps to the RFC's translatable subset: no f16, pointers, atomics, runtime arrays, recursion, discard,
// textureGather, comparison or storage textures, 4 × 8 pack ops, arrayLength, workgroup or subgroup operations. A
// construct outside it is refused with an EngineError naming the hook, the line and the column.
//
// Every expression gets its type here, as GLSL declares the type of every variable and its literals must match their
// operands: an abstract literal (WGSL's `1` or `1.0` without a suffix) takes the type of what it meets, and i32 or
// f32 where it meets nothing typed.
//
// What the engine provides to a hook (its input and output structs, uniform blocks, textures and samplers) comes as
// a second WGSL text, the environment: it is parsed with the same rules, may declare resources, and is not emitted.
//
// This is not a WGSL validator. A module accepted here translates and its GLSL compiles; WebGPU's compiler still
// checks what WGSL requires besides (uniform control flow around derivatives and sampling, for one), so a hook is
// compiled on its backend at registration too.

import { fail } from '../../core/assert.ts';
import { WGSL_RESERVED } from './wgsl-reserved.ts';

// ---------------------------------------------------------------------------
// Types

/** 'aint' and 'afloat' are WGSL's abstract numbers: literals not yet given a type by what they meet. */
export type ScalarKind = 'f32' | 'i32' | 'u32' | 'bool' | 'aint' | 'afloat';
export type TextureDim = '2d' | '2d_array' | '3d' | 'cube';

export type WType =
  | { readonly k: 'scalar'; readonly s: ScalarKind }
  | { readonly k: 'vec'; readonly n: 2 | 3 | 4; readonly s: ScalarKind }
  | { readonly k: 'mat'; readonly c: 2 | 3 | 4; readonly r: 2 | 3 | 4 }
  | { readonly k: 'array'; readonly of: WType; readonly n: number }
  | { readonly k: 'struct'; readonly name: string; readonly fields: readonly { readonly name: string; readonly type: WType }[]; readonly env: boolean }
  | { readonly k: 'texture'; readonly dim: TextureDim; readonly s: 'f32' | 'i32' | 'u32' }
  | { readonly k: 'sampler' }
  | { readonly k: 'void' };

const scalar = (s: ScalarKind): WType => ({ k: 'scalar', s });
export const F32 = scalar('f32'), I32 = scalar('i32'), U32 = scalar('u32'), BOOL = scalar('bool'), VOID: WType = { k: 'void' };
const vec = (n: 2 | 3 | 4, s: ScalarKind): WType => ({ k: 'vec', n, s });

export function typeName(t: WType): string {
  switch (t.k) {
    case 'scalar': return t.s === 'aint' ? 'abstract-int' : t.s === 'afloat' ? 'abstract-float' : t.s;
    case 'vec': return `vec${t.n}<${typeName(scalar(t.s))}>`;
    case 'mat': return `mat${t.c}x${t.r}<f32>`;
    case 'array': return `array<${typeName(t.of)}, ${t.n}>`;
    case 'struct': return t.name;
    case 'texture': return `texture_${t.dim}<${t.s}>`;
    case 'sampler': return 'sampler';
    case 'void': return 'nothing';
  }
}

export function sameType(a: WType, b: WType): boolean {
  if (a.k !== b.k) return false;
  switch (a.k) {
    case 'scalar': return a.s === (b as typeof a).s;
    case 'vec': return a.n === (b as typeof a).n && a.s === (b as typeof a).s;
    case 'mat': return a.c === (b as typeof a).c && a.r === (b as typeof a).r;
    case 'array': return a.n === (b as typeof a).n && sameType(a.of, (b as typeof a).of);
    case 'struct': return a.name === (b as typeof a).name;
    case 'texture': return a.dim === (b as typeof a).dim && a.s === (b as typeof a).s;
    default: return true;
  }
}

/** The scalar kind of a scalar or vector, else null. */
export function scalarOf(t: WType): ScalarKind | null {
  return t.k === 'scalar' || t.k === 'vec' ? t.s : null;
}
const isAbstract = (s: ScalarKind | null): boolean => s === 'aint' || s === 'afloat';
const isFloatish = (s: ScalarKind | null): boolean => s === 'f32' || s === 'afloat' || s === 'aint';
const isIntish = (s: ScalarKind | null): boolean => s === 'i32' || s === 'u32' || s === 'aint';
const withScalar = (t: WType, s: ScalarKind): WType => (t.k === 'vec' ? vec(t.n, s) : scalar(s));
const shapeOf = (t: WType): number => (t.k === 'vec' ? t.n : t.k === 'scalar' ? 1 : 0);

/** An abstract type as it settles where nothing gives it one: i32, f32. */
export function concrete(t: WType): WType {
  const s = scalarOf(t);
  if (s === 'aint') return withScalar(t, 'i32');
  if (s === 'afloat') return withScalar(t, 'f32');
  return t;
}

/** The scalar two numeric operands meet at, or null: an abstract one takes the other's type (an int literal a float's). */
function meet(a: ScalarKind, b: ScalarKind): ScalarKind | null {
  if (a === b) return a;
  if (a === 'aint') return b === 'afloat' || b === 'f32' || b === 'i32' || b === 'u32' ? b : null;
  if (b === 'aint') return meet(b, a);
  if (a === 'afloat') return b === 'f32' ? b : null;
  if (b === 'afloat') return meet(b, a);
  return null;
}

// ---------------------------------------------------------------------------
// The tree

export interface Pos { readonly line: number; readonly col: number }

export type Expr =
  | { kind: 'lit'; pos: Pos; text: string; type: WType }
  | { kind: 'ident'; pos: Pos; name: string; type: WType; decl: Decl | null }
  | { kind: 'unary'; pos: Pos; op: string; e: Expr; type: WType }
  | { kind: 'binary'; pos: Pos; op: string; l: Expr; r: Expr; type: WType }
  | { kind: 'call'; pos: Pos; name: string; template: WType | null; args: Expr[]; type: WType; target: 'builtin' | 'construct' | 'function' | 'bitcast'; fn: FnDecl | null }
  | { kind: 'index'; pos: Pos; e: Expr; i: Expr; type: WType }
  | { kind: 'member'; pos: Pos; e: Expr; name: string; type: WType; swizzle: boolean };

export type Stmt =
  | { kind: 'block'; pos: Pos; body: Stmt[] }
  | { kind: 'decl'; pos: Pos; decl: LocalDecl }
  | { kind: 'assign'; pos: Pos; op: string; lhs: Expr | null; rhs: Expr }
  | { kind: 'incdec'; pos: Pos; op: '++' | '--'; lhs: Expr }
  | { kind: 'call'; pos: Pos; call: Expr }
  | { kind: 'if'; pos: Pos; cond: Expr; then: Stmt; else: Stmt | null }
  | { kind: 'for'; pos: Pos; init: Stmt | null; cond: Expr | null; update: Stmt | null; body: Stmt }
  | { kind: 'while'; pos: Pos; cond: Expr; body: Stmt }
  | { kind: 'loop'; pos: Pos; body: Stmt }
  | { kind: 'break' | 'continue'; pos: Pos }
  | { kind: 'return'; pos: Pos; e: Expr | null }
  | { kind: 'switch'; pos: Pos; sel: Expr; cases: { selectors: (Expr | 'default')[]; body: Stmt }[] };

export interface LocalDecl {
  readonly kind: 'let' | 'var' | 'const';
  readonly name: string;
  readonly pos: Pos;
  declared: WType | null;
  init: Expr | null;
  type: WType;
}

export interface Param { readonly name: string; readonly pos: Pos; readonly type: WType }

export interface FnDecl {
  readonly kind: 'fn';
  readonly name: string;
  readonly pos: Pos;
  readonly params: Param[];
  readonly ret: WType;
  readonly body: Stmt;
  readonly env: boolean;
  /** Functions this one calls (the checker refuses recursion). */
  readonly calls: Set<FnDecl>;
  /** First direct use of a fragment-only builtin, in the original source. */
  fragmentOnly?: { readonly name: string; readonly pos: Pos };
}

export interface StructDecl { readonly kind: 'struct'; readonly name: string; readonly pos: Pos; readonly type: WType & { k: 'struct' }; readonly env: boolean }

export interface GlobalDecl {
  readonly kind: 'const' | 'private' | 'uniform' | 'resource';
  readonly name: string;
  readonly pos: Pos;
  init: Expr | null;
  type: WType;
  readonly env: boolean;
}

export type Decl = FnDecl | StructDecl | GlobalDecl | (LocalDecl & { scope: 'local' }) | (Param & { kind: 'param' });

export interface HookModule {
  /** Declarations in source order, the environment's first (marked env). */
  readonly decls: readonly (FnDecl | StructDecl | GlobalDecl)[];
}

// ---------------------------------------------------------------------------
// Errors

class Where {
  readonly hook: string;
  readonly env: boolean;
  constructor(hook: string, env: boolean) { this.hook = hook; this.env = env; }
  at(pos: Pos, message: string): never {
    fail(`hook ${this.hook}${this.env ? ' (environment)' : ''}: ${pos.line}:${pos.col}: ${message}`);
  }
}

// ---------------------------------------------------------------------------
// Lexer

interface Token { readonly t: 'id' | 'num' | 'op' | 'eof'; readonly v: string; readonly pos: Pos }

const OPS = [
  '<<=', '>>=', '->', '&&', '||', '==', '!=', '<=', '>=', '<<', '>>', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '(', ')', '{', '}', '[', ']', ',', ';', ':', '.', '@', '=', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^', '~', '!', '_',
];

function lex(src: string, where: Where): Token[] {
  const out: Token[] = [];
  let i = 0, line = 1, col = 1;
  const adv = (n: number): void => {
    for (let k = 0; k < n; k++) {
      if (src[i] === '\n') { line++; col = 1; } else col++;
      i++;
    }
  };
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { adv(1); continue; }
    if (src.startsWith('//', i)) { while (i < src.length && src[i] !== '\n') adv(1); continue; }
    if (src.startsWith('/*', i)) {
      const at = { line, col };
      let depth = 0;
      do {
        if (src.startsWith('/*', i)) { depth++; adv(2); } else if (src.startsWith('*/', i)) { depth--; adv(2); } else if (i >= src.length) where.at(at, 'unterminated comment'); else adv(1);
      } while (depth > 0);
      continue;
    }
    const pos = { line, col };
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 256));
    if (id !== null && !(id[0] === '_' && id[0].length === 1)) { out.push({ t: 'id', v: id[0], pos }); adv(id[0].length); continue; }
    const num = /^(0[xX][0-9a-fA-F]+[iu]?|(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?[fhiu]?)/.exec(src.slice(i, i + 64));
    if (num !== null && /[0-9.]/.test(c) && !(c === '.' && !/\d/.test(src[i + 1] ?? ''))) { out.push({ t: 'num', v: num[0], pos }); adv(num[0].length); continue; }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op === undefined) where.at(pos, `unexpected character '${c}'`);
    out.push({ t: 'op', v: op, pos });
    adv(op.length);
  }
  out.push({ t: 'eof', v: '', pos: { line, col } });
  return out;
}

// ---------------------------------------------------------------------------
// What the subset leaves out, by name

const FORBIDDEN_CALLS: Readonly<Record<string, string>> = {
  arrayLength: 'arrayLength needs a runtime-sized array', textureGather: 'textureGather has no portable form', textureGatherCompare: 'textureGatherCompare has no portable form',
  textureSampleCompare: 'comparison sampling has no portable form', textureSampleCompareLevel: 'comparison sampling has no portable form',
  textureStore: 'storage textures have no portable form', pack4x8snorm: '4 × 8 pack ops have no portable form', pack4x8unorm: '4 × 8 pack ops have no portable form',
  unpack4x8snorm: '4 × 8 pack ops have no portable form', unpack4x8unorm: '4 × 8 pack ops have no portable form', pack4xI8: '4 × 8 pack ops have no portable form',
  pack4xU8: '4 × 8 pack ops have no portable form', unpack4xI8: '4 × 8 pack ops have no portable form', unpack4xU8: '4 × 8 pack ops have no portable form',
  dot4I8Packed: '4 × 8 pack ops have no portable form', dot4U8Packed: '4 × 8 pack ops have no portable form',
  workgroupBarrier: 'workgroup operations are compute only', storageBarrier: 'workgroup operations are compute only', textureBarrier: 'workgroup operations are compute only',
  workgroupUniformLoad: 'workgroup operations are compute only', atomicLoad: 'atomics are not portable', atomicStore: 'atomics are not portable', atomicAdd: 'atomics are not portable',
  textureNumLevels: 'GLSL ES 3.00 cannot query a texture\'s levels', textureNumLayers: 'GLSL ES 3.00 cannot query a texture\'s layers', textureNumSamples: 'multisampled textures are not portable',
  quantizeToF16: 'f16 is not portable',
};

const FORBIDDEN_TYPES: Readonly<Record<string, string>> = {
  f16: 'f16 is not portable', ptr: 'pointers are not portable', atomic: 'atomics are not portable',
  texture_depth_2d: 'depth textures are not portable', texture_depth_2d_array: 'depth textures are not portable', texture_depth_cube: 'depth textures are not portable',
  texture_depth_cube_array: 'depth textures are not portable', texture_depth_multisampled_2d: 'depth textures are not portable', sampler_comparison: 'comparison samplers are not portable',
  texture_storage_1d: 'storage textures are not portable', texture_storage_2d: 'storage textures are not portable', texture_storage_2d_array: 'storage textures are not portable',
  texture_storage_3d: 'storage textures are not portable', texture_multisampled_2d: 'multisampled textures are not portable', texture_external: 'external textures are not portable',
  texture_1d: 'GLSL ES 3.00 has no 1D textures', texture_cube_array: 'GLSL ES 3.00 has no cube arrays',
};

// ---------------------------------------------------------------------------
// Parser and checker in one pass: declarations are checked as they are read, so a name is used after it is declared
// (functions may be called before, as in WGSL: they are collected first).

const TYPE_GENERATORS = new Set(['vec2', 'vec3', 'vec4', 'mat2x2', 'mat2x3', 'mat2x4', 'mat3x2', 'mat3x3', 'mat3x4', 'mat4x2', 'mat4x3', 'mat4x4', 'array', 'ptr', 'atomic', 'bitcast']);
const isTextureName = (n: string): boolean => n.startsWith('texture_');

type Scope = Map<string, Decl>;

class Parser {
  private p = 0;
  private readonly scopes: Scope[] = [];
  private fn: FnDecl | null = null;
  private loops = 0;
  private switches = 0;

  private readonly toks: Token[];
  private readonly where: Where;
  private readonly globals: Map<string, Decl>;
  private readonly aliases: Map<string, WType>;
  private readonly env: boolean;

  constructor(toks: Token[], where: Where, globals: Map<string, Decl>, aliases: Map<string, WType>, env: boolean) {
    this.toks = toks; this.where = where; this.globals = globals; this.aliases = aliases; this.env = env;
  }

  private get tok(): Token { return this.toks[this.p]; }
  private atEnd(): boolean { return this.toks[this.p].t === 'eof'; }
  private peek(k = 1): Token { return this.toks[Math.min(this.p + k, this.toks.length - 1)]; }
  private next(): Token { return this.toks[this.p++]; }
  private is(v: string): boolean { return this.tok.v === v && this.tok.t !== 'num'; }
  private accept(v: string): boolean { if (this.is(v)) { this.p++; return true; } return false; }
  private expect(v: string): Token {
    if (!this.is(v)) this.where.at(this.tok.pos, `expected '${v}', found ${this.tok.t === 'eof' ? 'the end' : `'${this.tok.v}'`}`);
    return this.next();
  }
  private ident(): Token {
    if (this.tok.t !== 'id') this.where.at(this.tok.pos, `expected a name, found ${this.tok.t === 'eof' ? 'the end' : `'${this.tok.v}'`}`);
    return this.next();
  }
  /** A name being declared: not one WGSL reserves. */
  private declName(): Token {
    const t = this.ident();
    if (WGSL_RESERVED.has(t.v) || t.v === 'true' || t.v === 'false') this.where.at(t.pos, `'${t.v}' is a word WGSL reserves`);
    if (t.v.startsWith('__')) this.where.at(t.pos, 'names starting with __ are reserved');
    return t;
  }
  /** Closes a template: `>`, or the first half of `>>` / `>=` / `>>=`. */
  private closeTemplate(): void {
    const t = this.tok;
    if (t.v === '>') { this.p++; return; }
    if (t.t === 'op' && (t.v === '>>' || t.v === '>=' || t.v === '>>=')) {
      (this.toks as Token[])[this.p] = { t: 'op', v: t.v.slice(1), pos: { line: t.pos.line, col: t.pos.col + 1 } };
      return;
    }
    this.where.at(t.pos, `expected '>' closing a template, found '${t.v}'`);
  }

  // ---- module

  /**
   * The module's declarations, which WGSL lets come in any order: structs and aliases first (in order), then every
   * function's signature, then constants and private variables (in order), then the function bodies. The list comes
   * back in that order, which is also an order GLSL accepts.
   */
  module(): (FnDecl | StructDecl | GlobalDecl)[] {
    const items: { kind: string; at: number }[] = [];
    while (!this.atEnd()) {
      const at = this.p;
      this.attributes();
      const t = this.tok;
      if (t.v === 'enable' || t.v === 'requires' || t.v === 'diagnostic') this.where.at(t.pos, `'${t.v}' directives are not portable`);
      if (t.v === 'override') this.where.at(t.pos, 'override declarations are not portable; use a const');
      if (t.v === ';') { this.next(); continue; }
      if (t.v !== 'struct' && t.v !== 'fn' && t.v !== 'const' && t.v !== 'var' && t.v !== 'alias') this.where.at(t.pos, `expected a declaration, found '${t.v}'`);
      items.push({ kind: t.v, at });
      this.skipDeclaration(t.v === 'struct' || t.v === 'fn');
    }
    const out: (FnDecl | StructDecl | GlobalDecl)[] = [];
    for (const it of items) {
      if (it.kind !== 'struct' && it.kind !== 'alias') continue;
      this.p = it.at;
      this.attributes();
      if (it.kind === 'struct') out.push(this.structDecl()); else this.aliasDecl();
    }
    const fns: { decl: FnDecl; body: number }[] = [];
    for (const it of items) {
      if (it.kind !== 'fn') continue;
      this.p = it.at;
      fns.push(this.fnHeader(this.attributes()));
    }
    for (const it of items) {
      if (it.kind !== 'const' && it.kind !== 'var') continue;
      this.p = it.at;
      const attrs = this.attributes();
      out.push(it.kind === 'const' ? this.globalConst() : this.globalVar(attrs));
    }
    for (const f of fns) {
      this.p = f.body;
      this.fn = f.decl;
      this.scopes.push(new Map(f.decl.params.map((pa) => [pa.name, { kind: 'param', ...pa } as Decl])));
      (f.decl as { body: Stmt }).body = this.block();
      this.scopes.pop();
      this.fn = null;
      out.push(f.decl);
    }
    return out;
  }

  /** Steps over one top-level declaration: to its closing brace (struct, fn) or semicolon. */
  private skipDeclaration(braced: boolean): void {
    let depth = 0;
    while (!this.atEnd()) {
      const v = this.tok.t === 'op' ? this.tok.v : '';
      this.next();
      if (v === '{') depth++;
      else if (v === '}') { depth--; if (depth === 0 && braced) return; }
      else if (v === ';' && depth === 0 && !braced) return;
    }
  }

  private declareGlobal(name: string, pos: Pos): void {
    if (this.globals.has(name)) this.where.at(pos, `'${name}' is declared twice`);
  }

  private attributes(): { name: string; pos: Pos }[] {
    const out: { name: string; pos: Pos }[] = [];
    while (this.is('@')) {
      const pos = this.next().pos, name = this.ident().v;
      if (this.accept('(')) { let depth = 1; while (depth > 0 && this.tok.t !== 'eof') { if (this.is('(')) depth++; if (this.is(')')) depth--; this.next(); } }
      out.push({ name, pos });
    }
    return out;
  }

  private structDecl(): StructDecl {
    const pos = this.expect('struct').pos, name = this.declName().v;
    this.declareGlobal(name, pos);
    this.expect('{');
    const fields: { name: string; type: WType }[] = [];
    while (!this.is('}')) {
      const attrs = this.attributes();
      if (attrs.length > 0 && !this.env) this.where.at(attrs[0].pos, 'a hook\'s struct fields take no attributes');
      const f = this.declName();
      if (fields.some((x) => x.name === f.v)) this.where.at(f.pos, `field '${f.v}' is declared twice`);
      this.expect(':');
      const type = this.type();
      if (type.k === 'texture' || type.k === 'sampler' || type.k === 'void') this.where.at(f.pos, `a struct cannot hold a ${typeName(type)}`);
      fields.push({ name: f.v, type });
      if (!this.accept(',')) break;
    }
    this.expect('}');
    if (fields.length === 0) this.where.at(pos, `struct ${name} has no fields`);
    const d: StructDecl = { kind: 'struct', name, pos, type: { k: 'struct', name, fields, env: this.env }, env: this.env };
    this.globals.set(name, d);
    return d;
  }

  private aliasDecl(): void {
    const pos = this.expect('alias').pos, name = this.declName().v;
    this.declareGlobal(name, pos);
    this.expect('=');
    this.aliases.set(name, this.type());
    this.expect(';');
  }

  private globalConst(): GlobalDecl {
    const pos = this.expect('const').pos, name = this.declName().v;
    this.declareGlobal(name, pos);
    const declared = this.accept(':') ? this.type() : null;
    this.expect('=');
    const init = this.expr();
    const type = this.settleDecl(init, declared, pos);
    this.expect(';');
    const d: GlobalDecl = { kind: 'const', name, pos, init, type, env: this.env };
    this.globals.set(name, d);
    return d;
  }

  private globalVar(attrs: { name: string; pos: Pos }[]): GlobalDecl {
    const pos = this.expect('var').pos;
    let space = '';
    if (this.accept('<')) {
      space = this.ident().v;
      while (this.accept(',')) this.ident();
      this.closeTemplate();
    }
    const name = this.declName().v;
    this.declareGlobal(name, pos);
    const declared = this.accept(':') ? this.type() : null;
    let kind: GlobalDecl['kind'];
    if (space === 'private') kind = 'private';
    else if (space === 'workgroup') this.where.at(pos, 'workgroup variables are compute only');
    else if (space === 'storage') this.where.at(pos, 'storage buffers are not portable yet');
    else if (space === 'uniform' || space === '') {
      if (!this.env) this.where.at(pos, `a hook declares no ${space === 'uniform' ? 'uniform buffers' : 'resources'}: the engine's environment declares them`);
      kind = space === 'uniform' ? 'uniform' : 'resource';
      if (kind === 'uniform' && declared?.k !== 'struct') this.where.at(pos, 'a uniform buffer holds a struct');
      if (kind === 'resource' && declared?.k !== 'texture' && declared?.k !== 'sampler') this.where.at(pos, 'a module-scope var without an address space is a texture or a sampler');
    } else this.where.at(pos, `address space '${space}' is not portable`);
    void attrs;
    let init: Expr | null = null;
    if (this.accept('=')) {
      if (kind! !== 'private') this.where.at(pos, 'only a private variable has an initializer');
      init = this.expr();
    }
    this.expect(';');
    const type = kind! === 'private' ? this.settleDecl(init, declared, pos) : declared!;
    const d: GlobalDecl = { kind: kind!, name, pos, init, type, env: this.env };
    this.globals.set(name, d);
    return d;
  }

  /** A function's signature, registered so calls may come before it; returns where its body starts. */
  private fnHeader(attrs: { name: string; pos: Pos }[]): { decl: FnDecl; body: number } {
    for (const a of attrs) if (a.name !== 'must_use') this.where.at(a.pos, `a hook function takes no @${a.name}: hooks are plain functions`);
    const pos = this.expect('fn').pos, name = this.declName().v;
    this.declareGlobal(name, pos);
    this.expect('(');
    const params: Param[] = [];
    while (!this.is(')')) {
      const pa = this.attributes();
      if (pa.length > 0) this.where.at(pa[0].pos, 'a hook function\'s parameters take no attributes');
      const t = this.declName();
      this.expect(':');
      const type = this.type();
      if (params.some((x) => x.name === t.v)) this.where.at(t.pos, `parameter '${t.v}' is declared twice`);
      params.push({ name: t.v, pos: t.pos, type });
      if (!this.accept(',')) break;
    }
    this.expect(')');
    let ret = VOID;
    if (this.accept('->')) {
      const ra = this.attributes();
      if (ra.length > 0) this.where.at(ra[0].pos, 'a hook function\'s result takes no attributes');
      ret = this.type();
    }
    const d: FnDecl = { kind: 'fn', name, pos, params, ret, body: { kind: 'block', pos, body: [] }, env: this.env, calls: new Set() };
    this.globals.set(name, d);
    return { decl: d, body: this.p };
  }

  // ---- types

  type(): WType {
    const t = this.ident();
    const n = t.v;
    if (n in FORBIDDEN_TYPES) this.where.at(t.pos, FORBIDDEN_TYPES[n]);
    const alias = this.aliases.get(n);
    if (alias !== undefined) return alias;
    switch (n) {
      case 'f32': return F32;
      case 'i32': return I32;
      case 'u32': return U32;
      case 'bool': return BOOL;
      case 'sampler': return { k: 'sampler' };
    }
    const short = /^vec([234])([fiuh])$/.exec(n);
    if (short !== null) {
      if (short[2] === 'h') this.where.at(t.pos, 'f16 is not portable');
      return vec(Number(short[1]) as 2 | 3 | 4, short[2] === 'f' ? 'f32' : short[2] === 'i' ? 'i32' : 'u32');
    }
    const mshort = /^mat([234])x([234])([fh])$/.exec(n);
    if (mshort !== null) {
      if (mshort[3] === 'h') this.where.at(t.pos, 'f16 is not portable');
      return { k: 'mat', c: Number(mshort[1]) as 2 | 3 | 4, r: Number(mshort[2]) as 2 | 3 | 4 };
    }
    if (/^vec[234]$/.test(n) || /^mat[234]x[234]$/.test(n) || n === 'array' || isTextureName(n)) return this.templated(n, t.pos);
    const s = this.globals.get(n);
    if (s?.kind === 'struct') return s.type;
    this.where.at(t.pos, `unknown type '${n}'`);
  }

  private templated(n: string, pos: Pos): WType {
    if (!this.accept('<')) this.where.at(pos, `${n} needs its template arguments`);
    if (n === 'array') {
      const of = this.type();
      if (!this.accept(',')) this.where.at(pos, 'runtime-sized arrays are not portable');
      const size = this.unary();
      const v = constInt(size);
      if (v === null || v < 1) this.where.at(size.pos, 'an array size is a positive integer constant');
      this.closeTemplate();
      return { k: 'array', of, n: v };
    }
    const of = this.type();
    this.closeTemplate();
    if (n.startsWith('vec')) {
      if (of.k !== 'scalar' || isAbstract(of.s)) this.where.at(pos, `${n} holds a scalar type`);
      return vec(Number(n[3]) as 2 | 3 | 4, of.s);
    }
    if (n.startsWith('mat')) {
      if (!sameType(of, F32)) this.where.at(pos, `${n} holds f32`);
      return { k: 'mat', c: Number(n[3]) as 2 | 3 | 4, r: Number(n[5]) as 2 | 3 | 4 };
    }
    const dim = n.slice('texture_'.length);
    if (dim !== '2d' && dim !== '2d_array' && dim !== '3d' && dim !== 'cube') this.where.at(pos, `${n} is not portable`);
    if (of.k !== 'scalar' || of.s === 'bool' || isAbstract(of.s)) this.where.at(pos, `${n} holds f32, i32 or u32`);
    return { k: 'texture', dim: dim as TextureDim, s: of.s as 'f32' | 'i32' | 'u32' };
  }

  // ---- statements

  private block(): Stmt {
    const pos = this.expect('{').pos, body: Stmt[] = [];
    this.scopes.push(new Map());
    while (!this.is('}')) {
      if (this.tok.t === 'eof') this.where.at(pos, 'this block is not closed');
      body.push(this.stmt());
    }
    this.next();
    this.scopes.pop();
    return { kind: 'block', pos, body };
  }

  private stmt(): Stmt {
    const t = this.tok, pos = t.pos;
    if (t.t === 'op' && t.v === '{') return this.block();
    if (t.t === 'op' && t.v === '@') this.where.at(pos, 'statements take no attributes');
    if (t.t === 'op' && t.v === ';') { this.next(); return { kind: 'block', pos, body: [] }; }
    switch (t.v) {
      case 'let': case 'var': case 'const': { const s = this.localDecl(); this.expect(';'); return s; }
      case 'return': {
        this.next();
        const fn = this.fn!;
        let e: Expr | null = null;
        if (!this.is(';')) {
          e = this.expr();
          if (fn.ret.k === 'void') this.where.at(pos, `${fn.name} returns nothing`);
          this.settleTo(e, fn.ret, `${fn.name} returns ${typeName(fn.ret)}`);
        } else if (fn.ret.k !== 'void') this.where.at(pos, `${fn.name} returns ${typeName(fn.ret)}`);
        this.expect(';');
        return { kind: 'return', pos, e };
      }
      case 'if': return this.ifStmt();
      case 'for': {
        this.next();
        this.expect('(');
        this.scopes.push(new Map());
        const init = this.is(';') ? null : this.simpleStmt();
        this.expect(';');
        const cond = this.is(';') ? null : this.condition();
        this.expect(';');
        const update = this.is(')') ? null : this.simpleStmt();
        this.expect(')');
        this.loops++;
        const body = this.block();
        this.loops--;
        this.scopes.pop();
        if (init !== null && init.kind !== 'decl' && init.kind !== 'assign' && init.kind !== 'incdec' && init.kind !== 'call') this.where.at(pos, 'a for loop starts with a declaration, an assignment or a call');
        return { kind: 'for', pos, init, cond, update, body };
      }
      case 'while': {
        this.next();
        const cond = this.condition();
        this.loops++;
        const body = this.block();
        this.loops--;
        return { kind: 'while', pos, cond, body };
      }
      case 'loop': {
        this.next();
        this.loops++;
        const bpos = this.expect('{').pos, stmts: Stmt[] = [];
        this.scopes.push(new Map());
        while (!this.is('}')) {
          if (this.is('continuing')) this.where.at(this.tok.pos, 'continuing blocks are not portable; use a for or while loop');
          stmts.push(this.stmt());
        }
        this.next();
        this.scopes.pop();
        this.loops--;
        return { kind: 'loop', pos, body: { kind: 'block', pos: bpos, body: stmts } };
      }
      case 'break': {
        this.next();
        if (this.is('if')) this.where.at(pos, '`break if` belongs to continuing blocks, which are not portable');
        if (this.loops === 0 && this.switches === 0) this.where.at(pos, 'break outside a loop or switch');
        this.expect(';');
        return { kind: 'break', pos };
      }
      case 'continue':
        this.next();
        if (this.loops === 0) this.where.at(pos, 'continue outside a loop');
        this.expect(';');
        return { kind: 'continue', pos };
      case 'discard': this.where.at(pos, 'discard is not portable: a hook leaves coverage to the engine');
      case 'switch': return this.switchStmt();
      case 'const_assert': this.where.at(pos, 'const_assert is not portable');
    }
    const s = this.simpleStmt();
    this.expect(';');
    return s;
  }

  private condition(): Expr {
    const e = this.expr();
    if (!sameType(e.type, BOOL)) this.where.at(e.pos, `a condition is a bool, not ${typeName(e.type)}`);
    return e;
  }

  private ifStmt(): Stmt {
    const pos = this.expect('if').pos;
    const cond = this.condition();
    const then = this.block();
    let els: Stmt | null = null;
    if (this.accept('else')) els = this.is('if') ? this.ifStmt() : this.block();
    return { kind: 'if', pos, cond, then, else: els };
  }

  private switchStmt(): Stmt {
    const pos = this.expect('switch').pos;
    const sel = this.expr();
    if (sel.type.k !== 'scalar' || !isIntish(sel.type.s)) this.where.at(sel.pos, `a switch selects on i32 or u32, not ${typeName(sel.type)}`);
    this.expect('{');
    const cases: { selectors: (Expr | 'default')[]; body: Stmt }[] = [];
    const seen = new Set<string>();
    let selType: WType = sel.type;
    let hasDefault = false;
    while (!this.is('}')) {
      const selectors: (Expr | 'default')[] = [];
      if (this.accept('default')) { selectors.push('default'); hasDefault = true; } else {
        this.expect('case');
        do {
          if (this.accept('default')) { selectors.push('default'); hasDefault = true; continue; }
          const e = this.expr();
          const v = constInt(e);
          if (v === null) this.where.at(e.pos, 'a case selector is an integer constant');
          const m = meet(selType.k === 'scalar' ? selType.s : 'i32', (e.type as { s: ScalarKind }).s);
          if (m === null) this.where.at(e.pos, `case ${e.type.k === 'scalar' ? typeName(e.type) : ''} does not match the selector's ${typeName(selType)}`);
          selType = scalar(m);
          if (seen.has(String(v))) this.where.at(e.pos, `case ${v} appears twice`);
          seen.add(String(v));
          selectors.push(e);
        } while (this.accept(',') && !this.is(':') && !this.is('{'));
      }
      this.accept(':');
      this.switches++;
      const body = this.block();
      this.switches--;
      cases.push({ selectors, body });
    }
    this.next();
    if (!hasDefault) this.where.at(pos, 'a switch needs a default clause');
    const st = concrete(selType);
    this.settle(sel, st);
    for (const c of cases) for (const s of c.selectors) if (s !== 'default') this.settle(s, st);
    return { kind: 'switch', pos, sel, cases };
  }

  private localDecl(): Stmt {
    const t = this.next(), kind = t.v as 'let' | 'var' | 'const';
    if (kind === 'var' && this.is('<')) this.where.at(t.pos, 'a function variable takes no address space');
    const n = this.declName();
    const declared = this.accept(':') ? this.type() : null;
    let init: Expr | null = null;
    if (this.accept('=')) init = this.expr();
    else if (kind !== 'var') this.where.at(t.pos, `${kind} ${n.v} needs a value`);
    if (init === null && declared === null) this.where.at(t.pos, `var ${n.v} needs a type or a value`);
    if (declared !== null && (declared.k === 'texture' || declared.k === 'sampler')) this.where.at(t.pos, 'a local variable cannot hold a texture or a sampler');
    if (kind === 'const' && init !== null && !isConstExpr(init)) this.where.at(init.pos, `const ${n.v} needs a constant value; use let`);
    const type = this.settleDecl(init, declared, t.pos);
    const decl: LocalDecl = { kind, name: n.v, pos: n.pos, declared, init, type };
    const scope = this.scopes[this.scopes.length - 1];
    if (scope.has(n.v)) this.where.at(n.pos, `'${n.v}' is declared twice in this scope`);
    scope.set(n.v, { ...decl, scope: 'local' } as Decl);
    // Keep the same object in the scope as in the statement, so identifiers resolve to it.
    scope.set(n.v, Object.assign(decl, { scope: 'local' }) as Decl);
    return { kind: 'decl', pos: t.pos, decl };
  }

  /** An assignment, increment, decrement, call or phony assignment. */
  private simpleStmt(): Stmt {
    const pos = this.tok.pos;
    if (this.is('let') || this.is('var') || this.is('const')) return this.localDecl();
    if (this.accept('_')) {
      this.expect('=');
      const rhs = this.expr();
      this.settle(rhs, concrete(rhs.type));
      return { kind: 'assign', pos, op: '=', lhs: null, rhs };
    }
    const lhs = this.expr();
    if (this.is('++') || this.is('--')) {
      const op = this.next().v as '++' | '--';
      this.checkAssignable(lhs);
      if (lhs.type.k !== 'scalar' || !isIntish(lhs.type.s)) this.where.at(pos, `${op} takes an i32 or u32 variable`);
      return { kind: 'incdec', pos, op, lhs };
    }
    const op = this.tok.v;
    if (this.tok.t === 'op' && (op === '=' || /^(\+|-|\*|\/|%|&|\||\^|<<|>>)=$/.test(op))) {
      this.next();
      this.checkAssignable(lhs);
      const rhs = this.expr();
      if (op === '=') this.settleTo(rhs, lhs.type, `assigning to ${typeName(lhs.type)}`);
      else {
        const res = this.binaryType(op.slice(0, -1), lhs, rhs, pos);
        if (!sameType(res, lhs.type)) this.where.at(pos, `${op} gives ${typeName(res)}, which does not fit ${typeName(lhs.type)}`);
      }
      return { kind: 'assign', pos, op, lhs, rhs };
    }
    if (lhs.kind === 'call') {
      if (lhs.target === 'function' || lhs.target === 'builtin') return { kind: 'call', pos, call: lhs };
    }
    this.where.at(pos, 'expected an assignment or a call');
  }

  private checkAssignable(e: Expr): void {
    let root: Expr = e;
    while (root.kind === 'member' || root.kind === 'index') {
      if (root.kind === 'member' && root.swizzle && root.name.length > 1) this.where.at(root.pos, 'WGSL assigns one vector component at a time');
      root = root.e;
    }
    if (root.kind !== 'ident' || root.decl === null) this.where.at(e.pos, 'only a variable can be assigned');
    const d = root.decl;
    const ok = (d.kind === 'var') || (d.kind === 'private');
    if (!ok) this.where.at(e.pos, `'${root.name}' is not a var`);
  }

  // ---- expressions

  expr(): Expr { return this.binary(0); }

  private static readonly PREC: readonly (readonly string[])[] = [
    ['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%'],
  ];

  private binary(level: number): Expr {
    if (level === Parser.PREC.length) return this.unary();
    let l = this.binary(level + 1);
    while (this.tok.t === 'op' && Parser.PREC[level].includes(this.tok.v)) {
      const op = this.next().v, r = this.binary(level + 1);
      const type = this.binaryType(op, l, r, l.pos);
      l = { kind: 'binary', pos: l.pos, op, l, r, type };
    }
    return l;
  }

  /** The type of `l op r`, settling an abstract side to the other's type. */
  private binaryType(op: string, l: Expr, r: Expr, pos: Pos): WType {
    const lt = l.type, rt = r.type;
    if (op === '&&' || op === '||') {
      if (!sameType(lt, BOOL) || !sameType(rt, BOOL)) this.where.at(pos, `${op} takes bools`);
      return BOOL;
    }
    if (op === '<<' || op === '>>') {
      const ls = scalarOf(lt), rs = scalarOf(rt);
      if (!isIntish(ls) || !(rs === 'u32' || rs === 'aint') || shapeOf(lt) !== shapeOf(rt)) this.where.at(pos, `${op} shifts an integer by u32 of the same shape`);
      this.settle(r, withScalar(rt, 'u32'));
      if (ls === 'aint') this.settle(l, withScalar(lt, 'i32'));
      return concrete(l.type);
    }
    // Matrix products.
    if (op === '*' && (lt.k === 'mat' || rt.k === 'mat')) {
      if (lt.k === 'mat' && rt.k === 'mat') {
        if (lt.c !== rt.r) this.where.at(pos, `${typeName(lt)} × ${typeName(rt)}: the sizes do not chain`);
        return { k: 'mat', c: rt.c, r: lt.r };
      }
      if (lt.k === 'mat' && rt.k === 'vec' && isFloatish(rt.s) && rt.n === lt.c) { this.settle(r, vec(rt.n, 'f32')); return vec(lt.r, 'f32'); }
      if (rt.k === 'mat' && lt.k === 'vec' && isFloatish(lt.s) && lt.n === rt.r) { this.settle(l, vec(lt.n, 'f32')); return vec(rt.c, 'f32'); }
      const sc = lt.k === 'mat' ? r : l;
      if (sc.type.k === 'scalar' && isFloatish(sc.type.s)) { this.settle(sc, F32); return lt.k === 'mat' ? lt : rt; }
      this.where.at(pos, `${typeName(lt)} × ${typeName(rt)} is not a product WGSL has`);
    }
    if ((op === '+' || op === '-') && lt.k === 'mat' && rt.k === 'mat') {
      if (!sameType(lt, rt)) this.where.at(pos, `${op} takes matrices of one size`);
      return lt;
    }
    const ls = scalarOf(lt), rs = scalarOf(rt);
    if (ls === null || rs === null) this.where.at(pos, `${op} does not take ${typeName(lt)} and ${typeName(rt)}`);
    const m = meet(ls, rs);
    if (m === null) this.where.at(pos, `${op} mixes ${typeName(lt)} and ${typeName(rt)}; convert one (f32(x), i32(x), u32(x))`);
    const ln = shapeOf(lt), rn = shapeOf(rt);
    if (ln !== rn && ln !== 1 && rn !== 1) this.where.at(pos, `${op} mixes vectors of ${ln} and ${rn} components`);
    // Settle the abstract side(s) to the common scalar.
    if (ls !== m) this.settle(l, withScalar(lt, m));
    if (rs !== m) this.settle(r, withScalar(rt, m));
    const n = Math.max(ln, rn);
    const shaped = (s: ScalarKind): WType => (n === 1 ? scalar(s) : vec(n as 2 | 3 | 4, s));
    if (op === '==' || op === '!=') {
      if (ln !== rn) this.where.at(pos, `${op} compares values of one shape`);
      return shaped('bool');
    }
    if (op === '<' || op === '>' || op === '<=' || op === '>=') {
      if (m === 'bool' || ln !== rn) this.where.at(pos, `${op} compares numbers of one shape`);
      return shaped('bool');
    }
    if (op === '&' || op === '|' || op === '^') {
      if (m === 'bool') {
        if (op === '^' || n !== 1) this.where.at(pos, `${op} on bools is portable for scalars, as & and |`);
        return BOOL;
      }
      if (!isIntish(m) || ln !== rn) this.where.at(pos, `${op} takes integers of one shape`);
      return shaped(m);
    }
    if (m === 'bool') this.where.at(pos, `${op} does not take bools`);
    if (op === '%' && (ln !== rn)) this.where.at(pos, '% takes operands of one shape here');
    if ((op === '/' || op === '%') && isIntish(m) && constInt(r) === 0) this.where.at(r.pos, `integer ${op === '/' ? 'division' : 'remainder'} by a constant zero is an error in WGSL`);
    return shaped(m);
  }

  private unary(): Expr {
    const t = this.tok;
    if (t.t === 'op' && (t.v === '-' || t.v === '!' || t.v === '~' || t.v === '*' || t.v === '&')) {
      this.next();
      if (t.v === '*' || t.v === '&') this.where.at(t.pos, 'pointers are not portable');
      const e = this.unary();
      const s = scalarOf(e.type);
      if (t.v === '-' && (s === null || s === 'bool' || s === 'u32') && e.type.k !== 'mat') this.where.at(t.pos, `- does not take ${typeName(e.type)}`);
      if (t.v === '!' && s !== 'bool') this.where.at(t.pos, '! takes a bool');
      if (t.v === '~' && !isIntish(s)) this.where.at(t.pos, '~ takes an integer');
      if (t.v === '!' && e.type.k === 'vec') this.where.at(t.pos, '! on a bool vector: use select or compare instead');
      return { kind: 'unary', pos: t.pos, op: t.v, e, type: e.type };
    }
    return this.postfix(this.primary());
  }

  private postfix(e: Expr): Expr {
    for (;;) {
      if (this.accept('.')) {
        const n = this.ident();
        const t = e.type;
        if (t.k === 'vec') {
          if (!/^([xyzw]{1,4}|[rgba]{1,4})$/.test(n.v)) this.where.at(n.pos, `.${n.v} is not a swizzle`);
          const idx = [...n.v].map((ch) => 'xyzwrgba'.indexOf(ch) % 4);
          if (idx.some((k) => k >= t.n)) this.where.at(n.pos, `.${n.v} reaches past ${typeName(t)}`);
          e = { kind: 'member', pos: n.pos, e, name: n.v, swizzle: true, type: n.v.length === 1 ? scalar(t.s) : vec(n.v.length as 2 | 3 | 4, t.s) };
        } else if (t.k === 'struct') {
          const f = t.fields.find((x) => x.name === n.v);
          if (f === undefined) this.where.at(n.pos, `${t.name} has no field '${n.v}'`);
          e = { kind: 'member', pos: n.pos, e, name: n.v, swizzle: false, type: f.type };
        } else this.where.at(n.pos, `${typeName(t)} has no members`);
      } else if (this.accept('[')) {
        const i = this.expr();
        this.expect(']');
        const it = i.type;
        if (it.k !== 'scalar' || !isIntish(it.s)) this.where.at(i.pos, `an index is i32 or u32, not ${typeName(it)}`);
        if (it.s === 'aint') this.settle(i, I32);
        const t = e.type;
        let type: WType;
        if (t.k === 'vec') type = scalar(t.s);
        else if (t.k === 'mat') type = vec(t.r, 'f32');
        else if (t.k === 'array') type = t.of;
        else this.where.at(i.pos, `${typeName(t)} cannot be indexed`);
        const c = constInt(i), size = t.k === 'vec' ? t.n : t.k === 'mat' ? t.c : t.n;
        if (c !== null && (c < 0 || c >= size)) this.where.at(i.pos, `index ${c} is outside ${typeName(t)}`);
        e = { kind: 'index', pos: i.pos, e, i, type };
      } else return e;
    }
  }

  private primary(): Expr {
    const t = this.tok;
    if (t.t === 'num') { this.next(); return literal(t, this.where); }
    if (this.accept('(')) { const e = this.expr(); this.expect(')'); return e; }
    if (t.t !== 'id') this.where.at(t.pos, `expected an expression, found ${t.t === 'eof' ? 'the end' : `'${t.v}'`}`);
    if (t.v === 'true' || t.v === 'false') { this.next(); return { kind: 'lit', pos: t.pos, text: t.v, type: BOOL }; }
    // A type, a template or a function followed by its arguments.
    const generator = TYPE_GENERATORS.has(t.v) || isTextureName(t.v);
    if (generator && this.peek().v === '<') {
      this.next();
      if (t.v === 'bitcast') {
        this.next();
        const to = this.type();
        this.closeTemplate();
        return this.call(t, to, 'bitcast');
      }
      if (t.v === 'ptr' || t.v === 'atomic') this.where.at(t.pos, FORBIDDEN_TYPES[t.v]);
      this.p--;
      const ty = this.type();
      return this.call(t, ty, 'construct');
    }
    if (this.peek().v === '(' && this.peek().t === 'op') {
      const ty = this.typeByName(t.v);
      if (ty !== null) { this.next(); return this.call(t, ty, 'construct'); }
      if (/^vec[234]$/.test(t.v) || /^mat[234]x[234]$/.test(t.v) || t.v === 'array') { this.next(); return this.call(t, null, 'construct'); }
      this.next();
      return this.call(t, null, 'call');
    }
    this.next();
    const d = this.lookup(t.v);
    if (d === null) this.where.at(t.pos, `unknown name '${t.v}'`);
    if (d.kind === 'fn' || d.kind === 'struct') this.where.at(t.pos, `'${t.v}' is not a value`);
    return { kind: 'ident', pos: t.pos, name: t.v, type: (d as { type: WType }).type, decl: d };
  }

  /** A type named by an identifier alone (scalars, short vector and matrix names, structs, aliases), else null. */
  private typeByName(n: string): WType | null {
    if (n in FORBIDDEN_TYPES) return null;
    if (n === 'f32' || n === 'i32' || n === 'u32' || n === 'bool' || /^vec[234][fiu]$/.test(n) || /^mat[234]x[234]f$/.test(n) || this.aliases.has(n)) {
      const save = this.p;
      const ty = this.type();
      this.p = save;
      return ty;
    }
    const s = this.globals.get(n);
    return s?.kind === 'struct' ? s.type : null;
  }

  private lookup(name: string): Decl | null {
    for (let k = this.scopes.length - 1; k >= 0; k--) {
      const d = this.scopes[k].get(name);
      if (d !== undefined) return d;
    }
    return this.globals.get(name) ?? null;
  }

  private args(): Expr[] {
    this.expect('(');
    const out: Expr[] = [];
    while (!this.is(')')) { out.push(this.expr()); if (!this.accept(',')) break; }
    this.expect(')');
    return out;
  }

  private call(t: Token, ty: WType | null, how: 'construct' | 'bitcast' | 'call'): Expr {
    const name = t.v, pos = t.pos;
    if (how === 'bitcast') {
      const args = this.args();
      if (args.length !== 1) this.where.at(pos, 'bitcast takes one value');
      const from = args[0].type, to = ty!;
      const fs = scalarOf(from), ts = scalarOf(to);
      if (fs === null || ts === null || shapeOf(from) !== shapeOf(to) || fs === 'bool' || ts === 'bool' || isAbstract(ts)) this.where.at(pos, `bitcast from ${typeName(from)} to ${typeName(to)} is not portable`);
      if (isAbstract(fs)) this.settle(args[0], withScalar(from, fs === 'afloat' ? 'f32' : 'i32'));
      return { kind: 'call', pos, name, template: to, args, type: to, target: 'bitcast', fn: null };
    }
    if (how === 'construct') return this.construct(name, pos, ty);
    if (name in FORBIDDEN_CALLS) this.where.at(pos, FORBIDDEN_CALLS[name]);
    const d = this.lookup(name);
    const args = this.args();
    if (d !== null && d.kind === 'fn') {
      if (args.length !== d.params.length) this.where.at(pos, `${name} takes ${d.params.length} argument${d.params.length === 1 ? '' : 's'}, not ${args.length}`);
      args.forEach((a, k) => this.settleTo(a, d.params[k].type, `argument ${k + 1} of ${name} is ${typeName(d.params[k].type)}`));
      if (this.fn !== null) this.fn.calls.add(d);
      return { kind: 'call', pos, name, template: null, args, type: d.ret, target: 'function', fn: d };
    }
    if (d !== null) this.where.at(pos, `'${name}' is not a function`);
    const type = builtin(name, args, pos, this);
    if (DERIVATIVES.has(name) || name === 'textureSample' || name === 'textureSampleBias') {
      if (this.fn === null) this.where.at(pos, `${name} requires a fragment stage`);
      this.fn.fragmentOnly ??= { name, pos };
    }
    return { kind: 'call', pos, name, template: null, args, type, target: 'builtin', fn: null };
  }

  private construct(name: string, pos: Pos, ty: WType | null): Expr {
    const args = this.args();
    const out = (type: WType): Expr => ({ kind: 'call', pos, name, template: ty, args, type, target: 'construct', fn: null });
    // Inferred element types: vec3(…), mat2x2(…), array(…).
    if (ty === null) {
      if (args.length === 0) this.where.at(pos, `${name}() needs its type spelled out`);
      if (name === 'array') {
        let el = args[0].type;
        for (const a of args) {
          const s = meet(scalarOf(el) ?? 'bool', scalarOf(a.type) ?? 'bool');
          if (sameType(el, a.type)) continue;
          if (s === null || shapeOf(el) !== shapeOf(a.type) || shapeOf(el) === 0) this.where.at(a.pos, 'array elements differ in type');
          el = withScalar(el, s);
        }
        el = concrete(el);
        for (const a of args) this.settle(a, el);
        return out({ k: 'array', of: el, n: args.length });
      }
      let s: ScalarKind | null = null;
      for (const a of args) {
        const as = a.type.k === 'mat' ? 'f32' : scalarOf(a.type);
        if (as === null) this.where.at(a.pos, `${name} does not take ${typeName(a.type)}`);
        s = s === null ? as : meet(s, as);
        if (s === null) this.where.at(a.pos, `${name}'s arguments differ in type`);
      }
      // An abstract element type stays abstract (vec3(0, 1, 0) * x takes x's type); a matrix holds f32.
      ty = name.startsWith('vec') ? vec(Number(name[3]) as 2 | 3 | 4, s!) : name.startsWith('mat') ? { k: 'mat', c: Number(name[3]) as 2 | 3 | 4, r: Number(name[5]) as 2 | 3 | 4 } : null;
      if (ty === null) this.where.at(pos, `${name} needs its type spelled out`);
    }
    const t = ty;
    if (t.k === 'scalar') {
      if (args.length > 1) this.where.at(pos, `${typeName(t)}() converts one value`);
      if (args.length === 1) {
        const at = args[0].type;
        if (at.k !== 'scalar') this.where.at(pos, `${typeName(t)}() converts a scalar, not ${typeName(at)}`);
        if (isAbstract(at.s)) this.settle(args[0], t.s === 'bool' ? concrete(at) : t);
      }
      return out(t);
    }
    if (t.k === 'vec') {
      if (args.length === 1 && args[0].type.k === 'vec') {
        const at = args[0].type;
        if (at.n !== t.n) this.where.at(pos, `${typeName(t)}() converts a vector of ${t.n}`);
        if (isAbstract(at.s)) this.settle(args[0], t.s === 'bool' ? concrete(at) : vec(at.n, t.s));
        return out(t);
      }
      let n = 0;
      for (const a of args) {
        const at = a.type, as = scalarOf(at);
        if (as === null) this.where.at(a.pos, `${typeName(t)}() takes scalars and vectors`);
        if (as !== t.s && meet(as, t.s) !== t.s) this.where.at(a.pos, `${typeName(t)}() takes ${typeName(scalar(t.s))} values, not ${typeName(at)}`);
        if (as !== t.s) this.settle(a, withScalar(at, t.s));
        n += shapeOf(at);
      }
      if (!(n === 0 || n === t.n || (n === 1 && args.length === 1))) this.where.at(pos, `${typeName(t)}() gets ${n} components`);
      return out(t);
    }
    if (t.k === 'mat') {
      if (args.length === 1 && args[0].type.k === 'mat') {
        if (!sameType(args[0].type, t)) this.where.at(pos, `${typeName(t)}() from ${typeName(args[0].type)}`);
        return out(t);
      }
      const cols = args.length > 0 && args.every((a) => a.type.k === 'vec');
      if (cols) {
        if (args.length !== t.c) this.where.at(pos, `${typeName(t)}() takes ${t.c} columns`);
        args.forEach((a) => this.settleTo(a, vec(t.r, 'f32'), `a column of ${typeName(t)} is vec${t.r}<f32>`));
      } else {
        if (args.length !== 0 && args.length !== t.c * t.r) this.where.at(pos, `${typeName(t)}() takes ${t.c * t.r} values or ${t.c} columns`);
        args.forEach((a) => this.settleTo(a, F32, `${typeName(t)}() takes f32 values`));
      }
      return out(t);
    }
    if (t.k === 'array') {
      if (args.length !== 0 && args.length !== t.n) this.where.at(pos, `${typeName(t)}() takes ${t.n} elements`);
      args.forEach((a, k) => this.settleTo(a, t.of, `element ${k} of ${typeName(t)}`));
      return out(t);
    }
    if (t.k === 'struct') {
      if (args.length !== 0 && args.length !== t.fields.length) this.where.at(pos, `${t.name}() takes its ${t.fields.length} fields`);
      args.forEach((a, k) => this.settleTo(a, t.fields[k].type, `field ${t.fields[k].name} of ${t.name} is ${typeName(t.fields[k].type)}`));
      return out(t);
    }
    this.where.at(pos, `${typeName(t)} cannot be constructed`);
  }

  // ---- settling abstract types

  /** Gives an abstract expression the concrete type `to` (of the same shape). */
  settle(e: Expr, to: WType): void {
    const s = scalarOf(e.type);
    if (!isAbstract(s)) return;
    const ts = scalarOf(to);
    if (ts === null || shapeOf(e.type) !== shapeOf(to)) return;
    e.type = to;
    switch (e.kind) {
      case 'lit':
        // WGSL refuses an abstract integer its concrete type cannot hold; only a literal negated at once may be i32's minimum.
        if (s === 'aint' && ((ts === 'i32' && constInt(e)! > 2147483647) || (ts === 'u32' && constInt(e)! > 4294967295))) this.where.at(e.pos, `${e.text} does not fit ${ts}`);
        break;
      case 'unary':
        if (e.op === '-' && ts === 'i32' && e.e.kind === 'lit' && scalarOf(e.e.type) === 'aint' && constInt(e.e) === 2147483648) e.e.type = to;
        else this.settle(e.e, to);
        break;
      case 'binary':
        if (e.op === '<<' || e.op === '>>') this.settle(e.l, to);
        else if (scalarOf(e.l.type) !== 'bool') { this.settle(e.l, withScalar(e.l.type, ts)); this.settle(e.r, withScalar(e.r.type, ts)); }
        break;
      case 'member': if (e.swizzle) this.settle(e.e, withScalar(e.e.type, ts)); break;
      case 'index': this.settle(e.e, withScalar(e.e.type, ts)); break;
      case 'call':
        if (e.target === 'builtin') for (const a of e.args) if (isAbstract(scalarOf(a.type))) this.settle(a, withScalar(a.type, ts));
        if (e.target === 'construct') for (const a of e.args) if (isAbstract(scalarOf(a.type))) this.settle(a, withScalar(a.type, ts));
        break;
      default: break;
    }
  }

  /** Settles `e` to `to` and requires that it then is `to`. */
  settleTo(e: Expr, to: WType, why: string): void {
    this.settle(e, to);
    if (!sameType(e.type, to)) this.where.at(e.pos, `${why}, not ${typeName(e.type)}`);
  }

  private settleDecl(init: Expr | null, declared: WType | null, pos: Pos): WType {
    if (declared !== null) {
      if (init !== null) this.settleTo(init, declared, `the value is ${typeName(declared)}`);
      return declared;
    }
    if (init === null) this.where.at(pos, 'a declaration needs a type or a value');
    const t = concrete(init.type);
    this.settle(init, t);
    if (t.k === 'void') this.where.at(pos, 'the value is nothing');
    return t;
  }

  at(pos: Pos, message: string): never { this.where.at(pos, message); }
}

function literal(t: Token, where: Where): Expr {
  const v = t.v;
  if (/[hH]$/.test(v) && !v.startsWith('0x')) where.at(t.pos, 'f16 is not portable');
  let s: ScalarKind;
  if (/^0[xX]/.test(v)) s = v.endsWith('u') ? 'u32' : v.endsWith('i') ? 'i32' : 'aint';
  else if (v.endsWith('f')) s = 'f32';
  else if (v.endsWith('u')) s = 'u32';
  else if (v.endsWith('i')) s = 'i32';
  else s = /[.eE]/.test(v) ? 'afloat' : 'aint';
  const n = literalValue(v);
  if (!Number.isFinite(n)) where.at(t.pos, `${v} is not a number`);
  if (s === 'i32' && (n > 2147483647)) where.at(t.pos, `${v} does not fit i32`);
  if (s === 'u32' && n > 4294967295) where.at(t.pos, `${v} does not fit u32`);
  return { kind: 'lit', pos: t.pos, text: v, type: scalar(s) };
}

/** The value of a number token: in a hex literal every digit counts (`f` is a digit) and only `i` or `u` is a suffix; in a decimal one `f`, `i` or `u` is. */
export function literalValue(text: string): number {
  return Number(/^0[xX]/.test(text) ? text.replace(/[iu]$/, '') : text.replace(/[fiu]$/, ''));
}

/** The value of an integer literal expression (with unary minus), else null. */
export function constInt(e: Expr): number | null {
  if (e.kind === 'lit' && /^(0[xX][0-9a-fA-F]+|\d+)[iu]?$/.test(e.text)) return literalValue(e.text);
  if (e.kind === 'unary' && e.op === '-') { const v = constInt(e.e); return v === null ? null : -v; }
  if (e.kind === 'ident' && e.decl !== null && (e.decl.kind === 'const') && e.decl.init !== null) return constInt(e.decl.init);
  return null;
}

function isConstExpr(e: Expr): boolean {
  switch (e.kind) {
    case 'lit': return true;
    case 'ident': return e.decl !== null && e.decl.kind === 'const';
    case 'unary': return isConstExpr(e.e);
    case 'binary': return isConstExpr(e.l) && isConstExpr(e.r);
    case 'call': return (e.target === 'construct' || e.target === 'builtin') && e.args.every(isConstExpr);
    case 'index': return isConstExpr(e.e) && isConstExpr(e.i);
    case 'member': return isConstExpr(e.e);
  }
}

// ---------------------------------------------------------------------------
// Builtin functions: their argument rules and result types

const DERIVATIVES = new Set([
  'dpdx', 'dpdxCoarse', 'dpdxFine', 'dpdy', 'dpdyCoarse', 'dpdyFine', 'fwidth', 'fwidthCoarse', 'fwidthFine',
]);
const FLOAT_1 = new Set([
  'acos', 'acosh', 'asin', 'asinh', 'atan', 'atanh', 'ceil', 'cos', 'cosh', 'degrees', 'exp', 'exp2', 'floor', 'fract', 'inverseSqrt',
  'log', 'log2', 'normalize', 'radians', 'round', 'saturate', 'sin', 'sinh', 'sqrt', 'tan', 'tanh', 'trunc', ...DERIVATIVES,
]);
const FLOAT_2 = new Set(['atan2', 'pow', 'step', 'reflect']);
const FLOAT_3 = new Set(['smoothstep', 'fma', 'faceForward']);
const NUMERIC_1 = new Set(['abs', 'sign']);
const NUMERIC_2 = new Set(['max', 'min']);
const INT_1 = new Set(['countOneBits', 'reverseBits', 'firstLeadingBit', 'firstTrailingBit', 'countLeadingZeros', 'countTrailingZeros']);

/** The common type of `args` (one shape, meeting scalars), settled; `family` limits its scalar. */
function common(args: Expr[], family: 'float' | 'numeric' | 'int', name: string, pos: Pos, p: Parser): WType {
  let t = args[0].type;
  for (const a of args) {
    const s = scalarOf(t), as = scalarOf(a.type);
    if (s === null || as === null || shapeOf(t) !== shapeOf(a.type)) p.at(a.pos, `${name} takes arguments of one scalar or vector type`);
    const m = meet(s, as);
    if (m === null) p.at(a.pos, `${name} mixes ${typeName(t)} and ${typeName(a.type)}`);
    t = withScalar(t, m);
  }
  let s = scalarOf(t)!;
  if (family === 'float') { if (!isFloatish(s)) p.at(pos, `${name} takes f32 values, not ${typeName(t)}`); s = 'f32'; }
  else if (family === 'int') { if (!isIntish(s)) p.at(pos, `${name} takes i32 or u32 values, not ${typeName(t)}`); if (s === 'aint') s = 'i32'; }
  else { if (s === 'bool') p.at(pos, `${name} takes numbers`); s = scalarOf(concrete(scalar(s)))!; }
  const out = withScalar(t, s);
  for (const a of args) p.settle(a, withScalar(a.type, s));
  return out;
}

function arity(args: Expr[], n: number, name: string, pos: Pos, p: Parser): void {
  if (args.length !== n) p.at(pos, `${name} takes ${n} argument${n === 1 ? '' : 's'}, not ${args.length}`);
}

function builtin(name: string, args: Expr[], pos: Pos, p: Parser): WType {
  if (FLOAT_1.has(name)) {
    arity(args, 1, name, pos, p);
    const t = common(args, 'float', name, pos, p);
    if (name === 'normalize' && t.k !== 'vec') p.at(pos, 'normalize takes a vector');
    return t;
  }
  if (FLOAT_2.has(name)) {
    arity(args, 2, name, pos, p);
    const t = common(args, 'float', name, pos, p);
    if (name === 'reflect' && t.k !== 'vec') p.at(pos, 'reflect takes vectors');
    return t;
  }
  if (FLOAT_3.has(name)) { arity(args, 3, name, pos, p); return common(args, 'float', name, pos, p); }
  if (NUMERIC_1.has(name)) {
    arity(args, 1, name, pos, p);
    const t = common(args, 'numeric', name, pos, p);
    if (name === 'sign' && scalarOf(t) === 'u32') p.at(pos, 'sign takes f32 or i32');
    return t;
  }
  if (NUMERIC_2.has(name)) { arity(args, 2, name, pos, p); return common(args, 'numeric', name, pos, p); }
  if (INT_1.has(name)) {
    arity(args, 1, name, pos, p);
    if (name === 'countLeadingZeros' || name === 'countTrailingZeros') p.at(pos, `${name} has no GLSL ES 3.00 form`);
    return common(args, 'int', name, pos, p);
  }
  switch (name) {
    case 'clamp': arity(args, 3, name, pos, p); return common(args, 'numeric', name, pos, p);
    case 'mix': {
      arity(args, 3, name, pos, p);
      const t = common(args.slice(0, 2), 'float', name, pos, p);
      const w = args[2].type;
      if (shapeOf(w) === 1) p.settleTo(args[2], F32, 'mix\'s weight is f32');
      else p.settleTo(args[2], t, `mix's weight is ${typeName(t)} or f32`);
      return t;
    }
    case 'length': { arity(args, 1, name, pos, p); common(args, 'float', name, pos, p); return F32; }
    case 'distance': case 'dot': {
      arity(args, 2, name, pos, p);
      const fam = name === 'dot' && isIntish(scalarOf(args[0].type)) && isIntish(scalarOf(args[1].type)) && !(isAbstract(scalarOf(args[0].type)) && isAbstract(scalarOf(args[1].type))) ? 'int' : 'float';
      if (fam === 'int') p.at(pos, 'dot of integer vectors has no GLSL ES 3.00 form');
      const t = common(args, 'float', name, pos, p);
      if (name === 'dot' && t.k !== 'vec') p.at(pos, 'dot takes vectors');
      return F32;
    }
    case 'cross': {
      arity(args, 2, name, pos, p);
      const t = common(args, 'float', name, pos, p);
      if (t.k !== 'vec' || t.n !== 3) p.at(pos, 'cross takes vec3<f32>');
      return t;
    }
    case 'refract': {
      arity(args, 3, name, pos, p);
      const t = common(args.slice(0, 2), 'float', name, pos, p);
      if (t.k !== 'vec') p.at(pos, 'refract takes vectors');
      p.settleTo(args[2], F32, 'refract\'s ratio is f32');
      return t;
    }
    case 'determinant': {
      arity(args, 1, name, pos, p);
      const t = args[0].type;
      if (t.k !== 'mat' || t.c !== t.r) p.at(pos, 'determinant takes a square matrix');
      return F32;
    }
    case 'transpose': {
      arity(args, 1, name, pos, p);
      const t = args[0].type;
      if (t.k !== 'mat') p.at(pos, 'transpose takes a matrix');
      return { k: 'mat', c: t.r, r: t.c };
    }
    case 'all': case 'any': {
      arity(args, 1, name, pos, p);
      if (scalarOf(args[0].type) !== 'bool') p.at(pos, `${name} takes a bool vector or a bool`);
      return BOOL;
    }
    case 'select': {
      arity(args, 3, name, pos, p);
      const t = common(args.slice(0, 2), 'numeric', name, pos, p);
      const c = args[2].type;
      if (scalarOf(c) !== 'bool' || (shapeOf(c) !== 1 && shapeOf(c) !== shapeOf(t))) p.at(pos, 'select\'s condition is a bool, or a bool vector of the values\' size');
      return t;
    }
    case 'ldexp': {
      arity(args, 2, name, pos, p);
      const t = common([args[0]], 'float', name, pos, p);
      if (shapeOf(args[1].type) !== shapeOf(t)) p.at(pos, 'ldexp\'s exponent has the value\'s shape');
      p.settleTo(args[1], withScalar(args[1].type, 'i32'), 'ldexp\'s exponent is i32');
      return t;
    }
    case 'pack2x16float': case 'pack2x16snorm': case 'pack2x16unorm': {
      arity(args, 1, name, pos, p);
      p.settleTo(args[0], vec(2, 'f32'), `${name} takes vec2<f32>`);
      return U32;
    }
    case 'unpack2x16float': case 'unpack2x16snorm': case 'unpack2x16unorm': {
      arity(args, 1, name, pos, p);
      p.settleTo(args[0], U32, `${name} takes u32`);
      return vec(2, 'f32');
    }
    case 'textureSample': case 'textureSampleLevel': case 'textureSampleBias': case 'textureSampleGrad': return textureSample(name, args, pos, p);
    case 'textureLoad': {
      if (args.length !== 3 && args.length !== 4) p.at(pos, 'textureLoad takes a texture, coordinates, (a layer,) and a level');
      const t = args[0].type;
      if (t.k !== 'texture' || t.dim === 'cube') p.at(pos, 'textureLoad reads a 2D, 2D array or 3D texture');
      const n = t.dim === '3d' ? 3 : 2;
      const ct = args[1].type;
      if (shapeOf(ct) !== n || !isIntish(scalarOf(ct))) p.at(args[1].pos, `textureLoad's coordinates are vec${n}<i32> or vec${n}<u32>`);
      if (scalarOf(ct) === 'aint') p.settle(args[1], vec(n as 2 | 3, 'i32'));
      if ((t.dim === '2d_array') !== (args.length === 4)) p.at(pos, t.dim === '2d_array' ? 'textureLoad of a 2D array takes a layer' : 'textureLoad takes a texture, coordinates and a level');
      for (const a of args.slice(2)) { if (a.type.k !== 'scalar' || !isIntish(a.type.s)) p.at(a.pos, 'a layer or level is i32 or u32'); if (a.type.s === 'aint') p.settle(a, I32); }
      return vec(4, t.s);
    }
    case 'textureDimensions': {
      if (args.length !== 1 && args.length !== 2) p.at(pos, 'textureDimensions takes a texture and an optional level');
      const t = args[0].type;
      if (t.k !== 'texture') p.at(pos, 'textureDimensions takes a texture');
      if (args.length === 2) { const l = args[1].type; if (l.k !== 'scalar' || !isIntish(l.s)) p.at(args[1].pos, 'a level is i32 or u32'); if (l.s === 'aint') p.settle(args[1], I32); }
      return t.dim === '3d' ? vec(3, 'u32') : vec(2, 'u32');
    }
  }
  if (name === 'modf' || name === 'frexp') p.at(pos, `${name} returns a struct, which is not portable yet`);
  if (name === 'extractBits' || name === 'insertBits') p.at(pos, `${name} has no GLSL ES 3.00 form`);
  if (name.startsWith('subgroup') || name.startsWith('quad')) p.at(pos, 'subgroup operations are not portable');
  if (name.startsWith('texture')) p.at(pos, `${name} is not portable`);
  p.at(pos, `unknown function '${name}'`);
}

function textureSample(name: string, args: Expr[], pos: Pos, p: Parser): WType {
  const t = args[0]?.type, s = args[1]?.type;
  if (t?.k !== 'texture' || s?.k !== 'sampler') p.at(pos, `${name} takes a texture and a sampler first`);
  if (t.s !== 'f32') p.at(pos, `${name} samples a float texture`);
  const n = t.dim === '2d' || t.dim === '2d_array' ? 2 : 3;
  const layered = t.dim === '2d_array';
  const extra = name === 'textureSample' ? 0 : name === 'textureSampleGrad' ? 2 : 1;
  if (args.length !== 3 + (layered ? 1 : 0) + extra) p.at(pos, `${name} on ${typeName(t)} takes ${3 + (layered ? 1 : 0) + extra} arguments`);
  p.settleTo(args[2], vec(n as 2 | 3, 'f32'), `the coordinates are vec${n}<f32>`);
  let k = 3;
  if (layered) {
    const l = args[3].type;
    if (l.k !== 'scalar' || !isIntish(l.s)) p.at(args[3].pos, 'a layer is i32 or u32');
    if (l.s === 'aint') p.settle(args[3], I32);
    k = 4;
  }
  if (name === 'textureSampleLevel' || name === 'textureSampleBias') p.settleTo(args[k], F32, name === 'textureSampleLevel' ? 'the level is f32' : 'the bias is f32');
  if (name === 'textureSampleGrad') {
    p.settleTo(args[k], vec(n as 2 | 3, 'f32'), `the gradients are vec${n}<f32>`);
    p.settleTo(args[k + 1], vec(n as 2 | 3, 'f32'), `the gradients are vec${n}<f32>`);
  }
  return vec(4, 'f32');
}

// ---------------------------------------------------------------------------
// Entry point

/** Entry functions and their transitive callees. A Set iterator also visits each newly added function. */
export function reachableFunctions(entries: readonly FnDecl[]): ReadonlySet<FnDecl> {
  const functions = new Set(entries);
  for (const f of functions) for (const callee of f.calls) functions.add(callee);
  return functions;
}

/** Check the same call graph that the GL vertex shader will contain, before either backend compiles it. */
export function checkVertexStage(where: string, vertex: FnDecl): void {
  for (const f of reachableFunctions([vertex])) {
    if (f.fragmentOnly === undefined) continue;
    const { name, pos } = f.fragmentOnly;
    fail(`${where}: ${pos.line}:${pos.col}: ${name} requires the fragment stage but '${f.name}' runs in the vertex stage`);
  }
}

export interface HookSource {
  /** For messages. */
  readonly name: string;
  readonly source: string;
  /** WGSL the engine provides: structs, constants, uniform buffers, textures and samplers the hook may use. */
  readonly environment?: string;
}

/**
 * Parses and checks a hook's WGSL, with its environment, and types every expression. Throws an EngineError naming the
 * hook, the line and the column of the first construct outside the portable subset, or of the first type error.
 */
export function checkHook(h: HookSource): HookModule {
  const globals = new Map<string, Decl>(), aliases = new Map<string, WType>();
  const decls: (FnDecl | StructDecl | GlobalDecl)[] = [];
  if (h.environment !== undefined) {
    const w = new Where(h.name, true);
    decls.push(...new Parser(lex(h.environment, w), w, globals, aliases, true).module());
  }
  const w = new Where(h.name, false);
  decls.push(...new Parser(lex(h.source, w), w, globals, aliases, false).module());
  // No recursion: the call graph is acyclic.
  const state = new Map<FnDecl, number>();
  const visit = (f: FnDecl, path: FnDecl[]): void => {
    if (state.get(f) === 2) return;
    if (state.get(f) === 1) w.at(f.pos, `recursion is not portable: ${[...path.slice(path.indexOf(f)), f].map((x) => x.name).join(' → ')}`);
    state.set(f, 1);
    for (const g of f.calls) visit(g, [...path, f]);
    state.set(f, 2);
  };
  for (const d of decls) if (d.kind === 'fn') visit(d, []);
  return { decls };
}
