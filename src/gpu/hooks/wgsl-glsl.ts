// WebGL 2's form of a portable hook (RFC 20 rung 1): the GLSL ES 3.00 text of a module src/gpu/hooks/wgsl-subset.ts
// checked and typed. The text holds the hook's structs, constants, private variables and functions, and the helpers
// it needs; the engine declares the environment (its structs, uniform blocks, samplers) itself and puts this after it.
// With `environment: true` the environment is emitted too (tests and the check page do that).
//
// Where GLSL ES 3.00 leaves a result undefined or rounds otherwise, the text keeps WGSL's (examples/hook-check runs
// each case on both backends):
//   - float `%` truncates (x − y · trunc(x / y)); integer `/` and `%` by zero give x and 0, and i32's MIN / −1 gives
//     MIN and MIN % −1 gives 0, computed in uint;
//   - a shift takes its count modulo 32; `round` rounds a tie to even; `fma` is a multiply and an add;
//   - dpdy and its variants change sign (GL's window y points up, WebGPU's down); texture coordinates do not (both
//     upload rows top first);
//   - vector comparisons are component-wise (lessThan, equal, …), `select` with a bool vector picks per component;
//   - countOneBits, reverseBits, firstLeadingBit and firstTrailingBit, which GLSL ES 3.00 lacks, are loops;
//   - a runtime array, vector or matrix index stays in range as WebGPU in Chrome keeps it: as u32, at most the last
//     (so −1 reads the last element);
//   - a var without a value starts at zero.
// A name GLSL reserves (a keyword, a built-in function, gl_…, a double underscore) gets a suffix.

import { fail } from '../../core/assert.ts';
import { constInt, literalValue, reachableFunctions, scalarOf, sameType, type Expr, type FnDecl, type GlobalDecl, type HookModule, type ScalarKind, type Stmt, type StructDecl, type WType } from './wgsl-subset.ts';
import { GLSL_RESERVED, glslReserves } from './glsl-reserved.ts';

export interface HookGlslOptions {
  /** Emit the environment's structs, constants, uniform blocks and samplers too. */
  readonly environment?: boolean;
  /** Emit only these functions and their callees. Omit for a translation of the whole module. */
  readonly entryPoints?: readonly string[];
  /**
   * Names the text the hook joins already declares (the engine's GLSL: its functions, structs, blocks): a hook name
   * among them gets a suffix, as a reserved word does. hookGlslNames says what each hook name became.
   */
  readonly reserved?: Iterable<string>;
  /** GLSL expression converting dFdy to the destination's logical Y direction. */
  readonly yDerivative?: string;
}



const MIN_I32 = '(-2147483647 - 1)';

class Emitter {
  private readonly names = new Map<string, string>();
  /** The environment's names and the joined text's: a hook name may keep such a spelling (it shadows), a renamed one never takes it. */
  private readonly used = new Set<string>();
  /** What hook names became: no two share one. */
  private readonly taken = new Set<string>();
  /** The joined text's own names (HookGlslOptions.reserved), which a hook name never takes. */
  private readonly reserved: ReadonlySet<string>;
  readonly helpers = new Map<string, string>();
  private indent = '';

  readonly yDerivative: string;

  constructor(mod: HookModule, options: HookGlslOptions = {}) {
    this.reserved = new Set(options.reserved);
    this.yDerivative = options.yDerivative ?? '-1.0';
    for (const n of this.reserved) this.used.add(n);
    for (const d of mod.decls) {
      if (d.env) { this.used.add(d.name); if (d.kind === 'struct') for (const f of d.type.fields) this.used.add(f.name); }
    }
  }

  /** The GLSL name of a hook name (an environment name is the engine's and stays). */
  name(n: string, env = false): string {
    if (env) {
      if (glslReserves(n)) fail(`hook environment: '${n}' is a name GLSL reserves`);
      return n;
    }
    let out = this.names.get(n);
    if (out !== undefined) return out;
    out = n.replace(/__+/g, (m) => `_${'u'.repeat(m.length - 1)}_`);
    if (out.startsWith('gl_') || out.startsWith('wgsl_')) out = `w${out}`;
    // A suffix never makes `__`, which GLSL ES reserves. An unchanged name may equal an environment name (a local shadows it); a changed one may not.
    while (GLSL_RESERVED.has(out) || this.reserved.has(out) || this.taken.has(out) || (out !== n && this.used.has(out))) out = out.endsWith('_') ? `${out}x` : `${out}_`;
    this.names.set(n, out);
    this.taken.add(out);
    return out;
  }

  type(t: WType): string {
    switch (t.k) {
      case 'scalar': return { f32: 'float', afloat: 'float', i32: 'int', aint: 'int', u32: 'uint', bool: 'bool' }[t.s];
      case 'vec': return `${{ f32: '', afloat: '', i32: 'i', aint: 'i', u32: 'u', bool: 'b' }[t.s]}vec${t.n}`;
      case 'mat': return t.c === t.r ? `mat${t.c}` : `mat${t.c}x${t.r}`;
      case 'array':
        if (t.of.k === 'array') fail('hook: GLSL ES 3.00 has no arrays of arrays');
        return `${this.type(t.of)}[${t.n}]`;
      case 'struct': return this.name(t.name, t.env);
      case 'texture': return `${t.s === 'i32' ? 'i' : t.s === 'u32' ? 'u' : ''}sampler${{ '2d': '2D', '2d_array': '2DArray', '3d': '3D', cube: 'Cube' }[t.dim]}`;
      case 'sampler': fail('hook: a sampler is not a GLSL value');
      case 'void': return 'void';
    }
  }

  zero(t: WType): string {
    switch (t.k) {
      case 'scalar': return { f32: '0.0', afloat: '0.0', i32: '0', aint: '0', u32: '0u', bool: 'false' }[t.s];
      case 'vec': case 'mat': return `${this.type(t)}(${t.k === 'vec' ? this.zero({ k: 'scalar', s: t.s }) : '0.0'})`;
      case 'array': return `${this.type(t)}(${Array.from({ length: t.n }, () => this.zero(t.of)).join(', ')})`;
      case 'struct': return `${this.type(t)}(${t.fields.map((f) => this.zero(f.type)).join(', ')})`;
      default: fail(`hook: ${t.k} has no zero value`);
    }
  }

  private lit(e: Expr & { kind: 'lit' }): string {
    const s = scalarOf(e.type);
    if (s === 'bool') return e.text;
    const n = literalValue(e.text);
    if (s === 'f32' || s === 'afloat') {
      if (/^0[xX]/.test(e.text)) return `${n}.0`;
      const raw = e.text.replace(/[fiu]$/, ''), t = raw.startsWith('.') ? `0${raw}` : raw;
      return /[.eE]/.test(t) ? (t.endsWith('.') ? `${t}0` : t) : `${t}.0`;
    }
    if (s === 'u32') return `${n}u`;
    return String(n);
  }

  private helper(name: string, text: string): string {
    if (!this.helpers.has(name)) this.helpers.set(name, text);
    return name;
  }

  /** WGSL's integer `/` or `%` for a scalar or vector type. */
  private intDivRem(op: '/' | '%', t: WType): string {
    const s = scalarOf(t)!, n = t.k === 'vec' ? t.n : 1;
    const ty = this.type(t), st = s === 'u32' ? 'uint' : 'int';
    const base = `wgsl_${op === '/' ? 'div' : 'rem'}_${st}`;
    if (s === 'u32') this.helper(base, op === '/'
      ? `uint ${base}(uint a, uint b) { return b == 0u ? a : a / b; }\n`
      : `uint ${base}(uint a, uint b) { return b == 0u ? 0u : a % b; }\n`);
    else this.helper(base, op === '/'
      ? `int ${base}(int a, int b) {\n  if (b == 0 || (a == ${MIN_I32} && b == -1)) return a;\n  uint ua = a < 0 ? 0u - uint(a) : uint(a), ub = b < 0 ? 0u - uint(b) : uint(b), q = ua / ub;\n  return int((a < 0) != (b < 0) ? 0u - q : q);\n}\n`
      : `int ${base}(int a, int b) {\n  if (b == 0 || (a == ${MIN_I32} && b == -1)) return 0;\n  uint ua = a < 0 ? 0u - uint(a) : uint(a), ub = b < 0 ? 0u - uint(b) : uint(b), r = ua % ub;\n  return int(a < 0 ? 0u - r : r);\n}\n`);
    if (n === 1) return base;
    const v = `${base}${n}`;
    const comps = ['x', 'y', 'z', 'w'].slice(0, n);
    return this.helper(v, `${ty} ${v}(${ty} a, ${ty} b) { return ${ty}(${comps.map((c) => `${base}(a.${c}, b.${c})`).join(', ')}); }\n`);
  }

  private floatRem(t: WType): string {
    const ty = this.type(t), name = `wgsl_rem_${ty}`;
    return this.helper(name, `${ty} ${name}(${ty} a, ${ty} b) { return a - b * trunc(a / b); }\n`);
  }

  private bits(fn: string, t: WType): string {
    const s = scalarOf(t)!, st = s === 'u32' ? 'uint' : 'int', n = t.k === 'vec' ? t.n : 1, ty = this.type(t);
    const base = `wgsl_${fn}_${st}`;
    const body: Record<string, string> = {
      countOneBits: `  uint v = uint(x), c = 0u;\n  for (int i = 0; i < 32; i++) { c += (v >> uint(i)) & 1u; }\n  return ${st}(c);`,
      reverseBits: `  uint v = uint(x), r = 0u;\n  for (int i = 0; i < 32; i++) { r |= ((v >> uint(i)) & 1u) << uint(31 - i); }\n  return ${st}(r);`,
      firstTrailingBit: `  uint v = uint(x);\n  for (int i = 0; i < 32; i++) { if (((v >> uint(i)) & 1u) != 0u) return ${st}(i); }\n  return ${st}(-1);`,
      firstLeadingBit: s === 'u32'
        ? '  for (int i = 31; i >= 0; i--) { if (((x >> uint(i)) & 1u) != 0u) return uint(i); }\n  return 0xFFFFFFFFu;'
        : '  uint v = x < 0 ? ~uint(x) : uint(x);\n  for (int i = 31; i >= 0; i--) { if (((v >> uint(i)) & 1u) != 0u) return i; }\n  return -1;',
    };
    this.helper(base, `${st} ${base}(${st} x) {\n${body[fn]}\n}\n`);
    if (n === 1) return base;
    const v = `${base}${n}`, comps = ['x', 'y', 'z', 'w'].slice(0, n);
    return this.helper(v, `${ty} ${v}(${ty} a) { return ${ty}(${comps.map((c) => `${base}(a.${c})`).join(', ')}); }\n`);
  }

  private select(t: WType): string {
    const ty = this.type(t), n = (t as { n: number }).n, name = `wgsl_select_${ty}`, comps = ['x', 'y', 'z', 'w'].slice(0, n);
    return this.helper(name, `${ty} ${name}(${ty} f, ${ty} t, bvec${n} c) { return ${ty}(${comps.map((k) => `c.${k} ? t.${k} : f.${k}`).join(', ')}); }\n`);
  }

  /** A runtime index kept in range as WebGPU in Chrome keeps it: taken as u32 (−1 is the largest), then at most the last. */
  private index(i: Expr, size: number): string {
    const text = this.expr(i);
    if (i.kind === 'lit') return text;
    return scalarOf(i.type) === 'u32' ? `min(${text}, ${size - 1}u)` : `min(uint(${text}), ${size - 1}u)`;
  }

  expr(e: Expr): string {
    switch (e.kind) {
      case 'lit': return this.lit(e);
      case 'ident': {
        const d = e.decl!;
        const env = 'env' in d && d.env === true;
        return this.name(e.name, env);
      }
      case 'unary': return e.op === '-' && e.e.kind === 'lit' && scalarOf(e.type) === 'i32' && constInt(e.e) === 2147483648 ? MIN_I32 : `(${e.op}${this.expr(e.e)})`;
      case 'binary': return this.binary(e);
      case 'index': {
        const t = e.e.type, size = t.k === 'vec' ? t.n : t.k === 'mat' ? t.c : t.k === 'array' ? t.n : 0;
        return `${this.expr(e.e)}[${this.index(e.i, size)}]`;
      }
      case 'member': {
        const base = this.expr(e.e);
        if (e.swizzle) return `${base}.${e.name}`;
        const st = e.e.type as WType & { k: 'struct' };
        return `${base}.${this.name(e.name, st.env)}`;
      }
      case 'call': return this.call(e);
    }
  }

  private binary(e: Expr & { kind: 'binary' }): string {
    const l = this.expr(e.l), r = this.expr(e.r), lt = e.l.type, rt = e.r.type, s = scalarOf(lt);
    const vectorCompare = lt.k === 'vec' && (['<', '>', '<=', '>=', '==', '!='].includes(e.op));
    if (vectorCompare) {
      const fn = { '<': 'lessThan', '>': 'greaterThan', '<=': 'lessThanEqual', '>=': 'greaterThanEqual', '==': 'equal', '!=': 'notEqual' }[e.op as '<'];
      return `${fn}(${l}, ${r})`;
    }
    if (e.op === '%' || (e.op === '/' && (s === 'i32' || s === 'u32' || s === 'aint'))) {
      const t = lt.k === 'vec' || rt.k !== 'vec' ? lt : rt;
      if (s === 'f32' || s === 'afloat') return `${this.floatRem(t)}(${l}, ${r})`;
      // The integer helper takes two operands of the same shape.
      const a = t.k === 'vec' && lt.k === 'scalar' ? `${this.type(t)}(${l})` : l;
      const b = t.k === 'vec' && rt.k === 'scalar' ? `${this.type(t)}(${r})` : r;
      return `${this.intDivRem(e.op as '/' | '%', t)}(${a}, ${b})`;
    }
    if (e.op === '<<' || e.op === '>>') return `(${l} ${e.op} (${r} & ${rt.k === 'vec' ? `uvec${rt.n}(31u)` : '31u'}))`;
    if (s === 'bool' && (e.op === '&' || e.op === '|')) return `(${l} ${e.op}${e.op} ${r})`;
    return `(${l} ${e.op} ${r})`;
  }

  private call(e: Expr & { kind: 'call' }): string {
    const args = e.args.map((a) => this.expr(a));
    if (e.target === 'function') return `${this.name(e.name, e.fn!.env)}(${args.join(', ')})`;
    if (e.target === 'construct') {
      const t = e.type;
      if (args.length === 0) return this.zero(t);
      if (t.k === 'scalar' && sameType(t, e.args[0].type)) return args[0];
      return `${this.type(t)}(${args.join(', ')})`;
    }
    if (e.target === 'bitcast') {
      const from = scalarOf(e.args[0].type), to = scalarOf(e.type), ty = this.type(e.type);
      if (from === to) return args[0];
      if (to === 'f32') return `${from === 'u32' ? 'uintBitsToFloat' : 'intBitsToFloat'}(${args[0]})`;
      if (from === 'f32') return `${to === 'u32' ? 'floatBitsToUint' : 'floatBitsToInt'}(${args[0]})`;
      return `${ty}(${args[0]})`;
    }
    const a0 = e.args[0]?.type;
    switch (e.name) {
      case 'inverseSqrt': return `inversesqrt(${args[0]})`;
      case 'atan2': return `atan(${args[0]}, ${args[1]})`;
      case 'faceForward': return `faceforward(${args.join(', ')})`;
      case 'saturate': return `clamp(${args[0]}, 0.0, 1.0)`;
      case 'round': return `roundEven(${args[0]})`;
      case 'fma': return `(${args[0]} * ${args[1]} + ${args[2]})`;
      case 'dpdx': case 'dpdxCoarse': case 'dpdxFine': return `dFdx(${args[0]})`;
      case 'dpdy': case 'dpdyCoarse': case 'dpdyFine': return this.yDerivative === '-1.0' ? `(-dFdy(${args[0]}))` : `(${this.yDerivative} * dFdy(${args[0]}))`;
      case 'fwidth': case 'fwidthCoarse': case 'fwidthFine': return `fwidth(${args[0]})`;
      case 'countOneBits': case 'reverseBits': case 'firstLeadingBit': case 'firstTrailingBit': return `${this.bits(e.name, a0)}(${args[0]})`;
      case 'select': {
        const c = e.args[2].type;
        if (c.k === 'scalar') return `(${args[2]} ? ${args[1]} : ${args[0]})`;
        return `${this.select(e.type)}(${args[0]}, ${args[1]}, ${args[2]})`;
      }
      case 'all': case 'any': return a0.k === 'scalar' ? args[0] : `${e.name}(${args[0]})`;
      case 'ldexp': return `(${args[0]} * exp2(${e.args[1].type.k === 'vec' ? `vec${e.args[1].type.n}` : 'float'}(${args[1]})))`;
      case 'pack2x16float': return `packHalf2x16(${args[0]})`;
      case 'unpack2x16float': return `unpackHalf2x16(${args[0]})`;
      case 'pack2x16snorm': return `packSnorm2x16(${args[0]})`;
      case 'pack2x16unorm': return `packUnorm2x16(${args[0]})`;
      case 'unpack2x16snorm': return `unpackSnorm2x16(${args[0]})`;
      case 'unpack2x16unorm': return `unpackUnorm2x16(${args[0]})`;
      case 'textureSample': case 'textureSampleLevel': case 'textureSampleBias': case 'textureSampleGrad': {
        const t = a0 as WType & { k: 'texture' };
        const layered = t.dim === '2d_array';
        const coords = layered ? `vec3(${args[2]}, float(${args[3]}))` : args[2];
        const rest = args.slice(layered ? 4 : 3);
        const fn = e.name === 'textureSampleLevel' ? 'textureLod' : e.name === 'textureSampleGrad' ? 'textureGrad' : 'texture';
        return `${fn}(${[args[0], coords, ...rest].join(', ')})`;
      }
      case 'textureLoad': {
        const t = a0 as WType & { k: 'texture' };
        const ivec = (x: string, ct: WType): string => (scalarOf(ct) === 'i32' ? x : `ivec${(ct as { n: number }).n}(${x})`);
        const c = ivec(args[1], e.args[1].type);
        const int = (x: string, it: WType): string => (scalarOf(it) === 'i32' ? x : `int(${x})`);
        if (t.dim === '2d_array') return `texelFetch(${args[0]}, ivec3(${c}, ${int(args[2], e.args[2].type)}), ${int(args[3], e.args[3].type)})`;
        return `texelFetch(${args[0]}, ${c}, ${int(args[2], e.args[2].type)})`;
      }
      case 'textureDimensions': {
        const t = a0 as WType & { k: 'texture' };
        const level = args.length > 1 ? (scalarOf(e.args[1].type) === 'i32' ? args[1] : `int(${args[1]})`) : '0';
        const size = `textureSize(${args[0]}, ${level})`;
        return t.dim === '3d' ? `uvec3(${size})` : t.dim === '2d_array' ? `uvec2(${size}.xy)` : `uvec2(${size})`;
      }
    }
    return `${e.name}(${args.join(', ')})`;
  }

  // ---- statements

  private line(s: string): string { return `${this.indent}${s}\n`; }

  stmt(s: Stmt): string {
    switch (s.kind) {
      case 'block': {
        let out = this.line('{');
        const saved = this.indent;
        this.indent += '  ';
        for (const b of s.body) out += this.stmt(b);
        this.indent = saved;
        return out + this.line('}');
      }
      case 'decl': return this.line(`${this.declText(s.decl)};`);
      case 'assign': {
        if (s.lhs === null) return this.line(`${this.expr(s.rhs)};`);
        const lhs = this.expr(s.lhs), op = s.op;
        if (op === '=') return this.line(`${lhs} = ${this.expr(s.rhs)};`);
        const bop = op.slice(0, -1);
        const fake: Expr = { kind: 'binary', pos: s.pos, op: bop, l: s.lhs, r: s.rhs, type: s.lhs.type };
        const sc = scalarOf(s.lhs.type);
        if (bop === '%' || bop === '<<' || bop === '>>' || (bop === '/' && (sc === 'i32' || sc === 'u32'))) return this.line(`${lhs} = ${this.binary(fake as Expr & { kind: 'binary' })};`);
        if (sc === 'bool') return this.line(`${lhs} = ${this.binary(fake as Expr & { kind: 'binary' })};`);
        return this.line(`${lhs} ${op} ${this.expr(s.rhs)};`);
      }
      case 'incdec': return this.line(`${this.expr(s.lhs)}${s.op};`);
      case 'call': return this.line(`${this.expr(s.call)};`);
      case 'if': {
        let out = this.line(`if (${this.expr(s.cond)})`) + this.stmt(s.then);
        if (s.else !== null) out += this.line('else') + this.stmt(s.else);
        return out;
      }
      case 'for': {
        const inline = (x: Stmt | null): string => (x === null ? '' : this.stmtInline(x));
        return this.line(`for (${inline(s.init)}; ${s.cond === null ? '' : this.expr(s.cond)}; ${inline(s.update)})`) + this.stmt(s.body);
      }
      case 'while': return this.line(`while (${this.expr(s.cond)})`) + this.stmt(s.body);
      case 'loop': return this.line('for (;;)') + this.stmt(s.body);
      case 'break': case 'continue': return this.line(`${s.kind};`);
      case 'return': return this.line(s.e === null ? 'return;' : `return ${this.expr(s.e)};`);
      case 'switch': {
        let out = this.line(`switch (${this.expr(s.sel)}) {`);
        for (const c of s.cases) {
          for (const sel of c.selectors) out += this.line(sel === 'default' ? 'default:' : `case ${this.expr(sel)}:`);
          const saved = this.indent;
          this.indent += '  ';
          out += this.stmt(c.body) + this.line('break;');
          this.indent = saved;
        }
        return out + this.line('}');
      }
    }
  }

  /** A for loop's init or update, without its semicolon. */
  private stmtInline(s: Stmt): string {
    const saved = this.indent;
    this.indent = '';
    const text = this.stmt(s).trim().replace(/;$/, '');
    this.indent = saved;
    return text;
  }

  private declText(d: { kind: string; name: string; type: WType; init: Expr | null }): string {
    const ty = this.type(d.type), n = this.name(d.name);
    const init = d.init !== null ? this.expr(d.init) : this.zero(d.type);
    return `${d.kind === 'const' ? 'const ' : ''}${ty} ${n} = ${init}`;
  }

  // ---- declarations

  struct(d: StructDecl): string {
    return `struct ${this.name(d.name, d.env)} {\n${d.type.fields.map((f) => `  ${this.type(f.type)} ${this.name(f.name, d.env)};\n`).join('')}};\n`;
  }

  global(d: GlobalDecl): string {
    if (d.kind === 'uniform') {
      const t = d.type as WType & { k: 'struct' };
      return `layout(std140) uniform ${t.name}Block {\n${t.fields.map((f) => `  ${this.type(f.type)} ${f.name};\n`).join('')}} ${this.name(d.name, true)};\n`;
    }
    if (d.kind === 'resource') return d.type.k === 'sampler' ? '' : `uniform highp ${this.type(d.type)} ${this.name(d.name, d.env)};\n`;
    const ty = this.type(d.type), n = this.name(d.name, d.env);
    const init = d.init !== null ? this.expr(d.init) : this.zero(d.type);
    return `${d.kind === 'const' ? 'const ' : ''}${ty} ${n} = ${init};\n`;
  }

  signature(f: FnDecl): string {
    const params = f.params.map((p) => `${this.type(p.type)} ${this.name(p.name)}`);
    return `${this.type(f.ret)} ${this.name(f.name, f.env)}(${params.join(', ')})`;
  }

  fn(f: FnDecl): string {
    this.indent = '';
    return `${this.signature(f)}\n${this.stmt(f.body)}`;
  }
}

/** The GLSL ES 3.00 text of a checked hook module: helpers, then its declarations in order. */
export function hookGlsl(mod: HookModule, options: HookGlslOptions = {}): string {
  return hookGlslNames(mod, options).text;
}

/** hookGlsl's text, and the GLSL name each of the hook's names took there (its functions', for the engine's glue). */
export function hookGlslNames(mod: HookModule, options: HookGlslOptions = {}): { readonly text: string; name(n: string): string } {
  const em = new Emitter(mod, options);
  const decls = mod.decls.filter((d) => options.environment === true || !d.env);
  // GL validates even unused functions against the stage. Keep the module order for names and prototypes.
  const entries = options.entryPoints;
  const reachable = entries && reachableFunctions(mod.decls.filter((d): d is FnDecl => d.kind === 'fn' && entries.includes(d.name)));
  const fns = decls.filter((d): d is FnDecl => d.kind === 'fn' && (!reachable || reachable.has(d)));
  for (const f of fns) {
    for (const p of f.params) if (p.type.k === 'texture' || p.type.k === 'sampler') fail(`hook: function ${f.name} takes a ${p.type.k}; read the environment's textures directly`);
  }
  let body = '';
  for (const d of decls) {
    if (d.kind === 'struct') body += em.struct(d);
    else if (d.kind === 'const' || d.kind === 'private' || d.kind === 'uniform' || d.kind === 'resource') body += em.global(d);
  }
  // Prototypes, so a function may call one declared below it, as WGSL allows.
  for (const f of fns) body += `${em.signature(f)};\n`;
  for (const f of fns) body += em.fn(f);
  return { text: `${[...em.helpers.values()].join('')}${body}`, name: (n: string) => em.name(n) };
}

/** The type name GLSL gives a WGSL type (for the engine's glue). */
export function glslTypeOf(mod: HookModule, t: WType): string {
  return new Emitter(mod).type(t);
}

export type { ScalarKind };

/** Removes GLSL line comments before scanning identifiers. */
export function stripGlslLineComments(text: string): string {
  return text.replace(/\/\/[^\n]*/g, '');
}
