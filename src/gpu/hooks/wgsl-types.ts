// The types of the portable WGSL subset (WType and its scalars) and the rules by which an abstract number meets another
// type and settles. Below them is the tree the subset check returns: expressions, statements and declarations, each
// typed. The check (wgsl-subset.ts), its lexer and its builtins read them; other modules import them from
// wgsl-subset.ts, which re-exports them.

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

export const scalar = (s: ScalarKind): WType => ({ k: 'scalar', s });
export const F32 = scalar('f32'), I32 = scalar('i32'), U32 = scalar('u32'), BOOL = scalar('bool'), VOID: WType = { k: 'void' };
export const vec = (n: 2 | 3 | 4, s: ScalarKind): WType => ({ k: 'vec', n, s });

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
export const isAbstract = (s: ScalarKind | null): boolean => s === 'aint' || s === 'afloat';
export const isFloatish = (s: ScalarKind | null): boolean => s === 'f32' || s === 'afloat' || s === 'aint';
export const isIntish = (s: ScalarKind | null): boolean => s === 'i32' || s === 'u32' || s === 'aint';
export const withScalar = (t: WType, s: ScalarKind): WType => (t.k === 'vec' ? vec(t.n, s) : scalar(s));
export const shapeOf = (t: WType): number => (t.k === 'vec' ? t.n : t.k === 'scalar' ? 1 : 0);

/** An abstract type as it settles where nothing gives it one: i32, f32. */
export function concrete(t: WType): WType {
  const s = scalarOf(t);
  if (s === 'aint') return withScalar(t, 'i32');
  if (s === 'afloat') return withScalar(t, 'f32');
  return t;
}

/** The scalar two numeric operands meet at, or null: an abstract one takes the other's type (an int literal a float's). */
export function meet(a: ScalarKind, b: ScalarKind): ScalarKind | null {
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
