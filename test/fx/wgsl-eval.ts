// An interpreter of the small WGSL subset the particle motion is written in (shaders/particles.wgsl.ts,
// PARTICLE_MOTION_WGSL), so tests run the shader's own text: functions with `let`, `var` (typed or initialised),
// assignment and compound assignment to names and members, `if` / `else if` / `else` blocks and `return`;
// expressions with + − * / unary − and !, comparisons, && ||, >> and ^ on u32, calls, members and swizzles.
// Scalars are f32 (every result rounded with Math.fround, as the GPU computes) or u32 ({ u }: wrapping arithmetic);
// vectors are { x, y, z[, w] } or { x, y } of f32. Built-ins: vec2f, vec3f, f32, select, sqrt, max, min, floor,
// log, exp, pow, sin, cos, abs, clamp, length, normalize, cross, dot. Anything else is an error.

type U32 = { readonly u: number };
type Vec = { x: number; y: number; z?: number; w?: number };
export type Value = number | boolean | U32 | Vec | Record<string, unknown>;

const f = Math.fround;
const isU = (v: Value): v is U32 => typeof v === 'object' && v !== null && 'u' in v;
const isVec = (v: Value): v is Vec => typeof v === 'object' && v !== null && 'x' in v && typeof (v as Vec).x === 'number';
const KEYS = ['x', 'y', 'z', 'w'] as const;

function lanes(v: Vec): number { return v.w !== undefined ? 4 : v.z !== undefined ? 3 : 2; }

function zip(a: Value, b: Value, op: (x: number, y: number) => number): Value {
  if (isVec(a) || isVec(b)) {
    const n = isVec(a) ? lanes(a) : lanes(b as Vec);
    const out: Record<string, number> = {};
    for (let k = 0; k < n; k++) {
      const x = isVec(a) ? (a as Record<string, number>)[KEYS[k]] : (a as number);
      const y = isVec(b) ? (b as Record<string, number>)[KEYS[k]] : (b as number);
      out[KEYS[k]] = f(op(x, y));
    }
    return out as Vec;
  }
  return f(op(a as number, b as number));
}

function u32op(a: U32, b: U32, op: string): U32 {
  switch (op) {
    case '+': return { u: (a.u + b.u) >>> 0 };
    case '-': return { u: (a.u - b.u) >>> 0 };
    case '*': return { u: Math.imul(a.u, b.u) >>> 0 };
    case '/': return { u: Math.floor(a.u / b.u) >>> 0 };
    case '>>': return { u: (a.u >>> b.u) >>> 0 };
    case '^': return { u: (a.u ^ b.u) >>> 0 };
    case '&': return { u: (a.u & b.u) >>> 0 };
    default: throw new Error(`wgsl-eval: ${op} on u32`);
  }
}

function binary(op: string, a: Value, b: Value): Value {
  if (op === '&&') return (a as boolean) && (b as boolean);
  if (op === '||') return (a as boolean) || (b as boolean);
  if (isU(a) || isU(b)) {
    if (!(isU(a) && isU(b))) throw new Error(`wgsl-eval: u32 ${op} with a non-u32`);
    if (op === '==') return a.u === b.u;
    if (op === '!=') return a.u !== b.u;
    if (op === '<') return a.u < b.u;
    if (op === '>') return a.u > b.u;
    if (op === '<=') return a.u <= b.u;
    if (op === '>=') return a.u >= b.u;
    return u32op(a, b, op);
  }
  switch (op) {
    case '+': return zip(a, b, (x, y) => x + y);
    case '-': return zip(a, b, (x, y) => x - y);
    case '*': return zip(a, b, (x, y) => x * y);
    case '/': return zip(a, b, (x, y) => x / y);
    case '<': return (a as number) < (b as number);
    case '>': return (a as number) > (b as number);
    case '<=': return (a as number) <= (b as number);
    case '>=': return (a as number) >= (b as number);
    case '==': return a === b;
    case '!=': return a !== b;
    default: throw new Error(`wgsl-eval: operator ${op}`);
  }
}

const builtins: Record<string, (...a: Value[]) => Value> = {
  vec2f: (...a) => (a.length === 1 ? { x: f(a[0] as number), y: f(a[0] as number) } : { x: f(a[0] as number), y: f(a[1] as number) }),
  vec3f: (...a) => (a.length === 1 ? { x: f(a[0] as number), y: f(a[0] as number), z: f(a[0] as number) } : { x: f(a[0] as number), y: f(a[1] as number), z: f(a[2] as number) }),
  f32: (a) => (isU(a) ? f(a.u) : f(a as number)),
  select: (no, yes, c) => (c ? yes : no),
  sqrt: (a) => zip(a, 0, Math.sqrt),
  max: (a, b) => zip(a, b, Math.max),
  min: (a, b) => zip(a, b, Math.min),
  floor: (a) => zip(a, 0, Math.floor),
  log: (a) => zip(a, 0, Math.log),
  exp: (a) => zip(a, 0, Math.exp),
  // The GPU's pow is exp2(y · log2(x)); in f32 that is what the shader keeps its bases above 0 for.
  pow: (a, b) => zip(a, b, (x, y) => Math.pow(2, f(y * f(Math.log2(x))))),
  sin: (a) => zip(a, 0, Math.sin),
  cos: (a) => zip(a, 0, Math.cos),
  abs: (a) => zip(a, 0, Math.abs),
  clamp: (a, lo, hi) => zip(zip(a, lo, Math.max), hi, Math.min),
  dot: (a, b) => { const p = zip(a, b, (x, y) => x * y) as Vec; return f(f(f(p.x + p.y) + (p.z ?? 0)) + (p.w ?? 0)); },
  length: (a) => { const v = a as Vec; return f(Math.sqrt(builtins.dot(v, v) as number)); },
  normalize: (a) => zip(a, builtins.length(a), (x, l) => x / l),
  cross: (a, b) => {
    const u = a as Required<Vec>, v = b as Required<Vec>;
    return { x: f(f(u.y * v.z) - f(u.z * v.y)), y: f(f(u.z * v.x) - f(u.x * v.z)), z: f(f(u.x * v.y) - f(u.y * v.x)) };
  },
};

function member(o: Value, name: string): Value {
  if (isVec(o) && /^[xyzw]{1,4}$/.test(name)) {
    if (name.length === 1) return (o as Record<string, number>)[name];
    const out: Record<string, number> = {};
    for (let k = 0; k < name.length; k++) out[KEYS[k]] = (o as Record<string, number>)[name[k]];
    return out as Vec;
  }
  const v = (o as Record<string, Value>)[name];
  if (v === undefined) throw new Error(`wgsl-eval: no member ${name}`);
  return v;
}

// ---- parsing ----

const TOKEN = /\s*(\d+\.\d*(?:e[-+]?\d+)?|\d+e[-+]?\d+|\d+u|\d+|[A-Za-z_]\w*|->|&&|\|\||>>|<=|>=|==|!=|\+=|-=|\*=|\/=|[-+*/<>(){},.;:=!^&])/y;

function tokenize(src: string): string[] {
  const out: string[] = [];
  let pos = 0;
  const clean = src.replace(/\/\/.*$/gm, '');
  while (pos < clean.length) {
    if (/^\s*$/.test(clean.slice(pos))) break;
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(clean);
    if (!m) throw new Error(`wgsl-eval: cannot read ${JSON.stringify(clean.slice(pos, pos + 20))}`);
    out.push(m[1]);
    pos = TOKEN.lastIndex;
  }
  return out;
}

type Expr = (scope: Scope) => Value;
type Stmt = (scope: Scope) => { value: Value } | undefined;
interface Scope { vars: Map<string, Value>; parent: Scope | null }

const PRECEDENCE: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4, '^': 5, '&': 6, '>>': 7, '+': 8, '-': 8, '*': 9, '/': 9 };

function lookup(s: Scope, name: string): Value {
  for (let c: Scope | null = s; c !== null; c = c.parent) if (c.vars.has(name)) return c.vars.get(name)!;
  throw new Error(`wgsl-eval: unknown name ${name}`);
}

function assign(s: Scope, name: string, v: Value): void {
  for (let c: Scope | null = s; c !== null; c = c.parent) if (c.vars.has(name)) { c.vars.set(name, v); return; }
  throw new Error(`wgsl-eval: assignment to unknown ${name}`);
}

/** Interprets `names` of `src` (functions); `globals` are module-scope values (structs, override constants). */
export function interpretWgsl(src: string, names: readonly string[], globals: Record<string, Value>): Record<string, (...args: Value[]) => Value> {
  const fns: Record<string, (...args: Value[]) => Value> = {};
  const root: Scope = { vars: new Map(Object.entries(globals)), parent: null };
  for (const name of names) {
    const start = src.indexOf(`fn ${name}(`);
    if (start < 0) throw new Error(`wgsl-eval: fn ${name} not found`);
    const t = tokenize(src.slice(start));
    let i = 0;
    const peek = (k = 0): string => t[i + k];
    const take = (s?: string): string => {
      const v = t[i++];
      if (s !== undefined && v !== s) throw new Error(`wgsl-eval: expected ${s}, got ${v} in fn ${name}`);
      return v;
    };
    const skipType = (): void => {
      // A type: a name, optionally with <…>.
      take();
      if (peek() === '<') { let depth = 0; do { const v = take(); if (v === '<') depth++; else if (v === '>') depth--; } while (depth > 0); }
    };
    const primary = (): Expr => {
      const v = take();
      let e: Expr;
      if (v === '(') { const inner = expr(0); take(')'); e = inner; }
      else if (v === '-') { const a = primary(); e = (s) => { const x = a(s); return zip(x, 0, (p) => -p); }; }
      else if (v === '!') { const a = primary(); e = (s) => !a(s); }
      else if (/^\d+u$/.test(v)) { const u = Number(v.slice(0, -1)) >>> 0; e = () => ({ u }); }
      else if (/^\d/.test(v)) { const n = f(Number(v)); e = () => n; }
      else if (v === 'true' || v === 'false') { const b = v === 'true'; e = () => b; }
      else if (peek() === '(') {
        take('(');
        const args: Expr[] = [];
        while (peek() !== ')') { args.push(expr(0)); if (peek() === ',') take(','); }
        take(')');
        if (v in builtins) { const fn = builtins[v]; e = (s) => fn(...args.map((a) => a(s))); }
        else e = (s) => { const fn = fns[v] ?? (lookup(s, v) as unknown as (...a: Value[]) => Value); return fn(...args.map((a) => a(s))); };
      } else { e = (s) => lookup(s, v); }
      while (peek() === '.') { take('.'); const m = take(); const inner = e; e = (s) => member(inner(s), m); }
      return e;
    };
    const expr = (min: number): Expr => {
      let left = primary();
      for (;;) {
        const op = peek();
        const prec = PRECEDENCE[op];
        if (prec === undefined || prec < min) break;
        take();
        const right = expr(prec + 1);
        const l = left;
        left = (s) => binary(op, l(s), right(s));
      }
      return left;
    };
    const block = (): Stmt => {
      take('{');
      const list: Stmt[] = [];
      while (peek() !== '}') list.push(statement());
      take('}');
      return (outer) => {
        const s: Scope = { vars: new Map(), parent: outer };
        for (const st of list) { const r = st(s); if (r) return r; }
        return undefined;
      };
    };
    const statement = (): Stmt => {
      const v = peek();
      if (v === 'let' || v === 'var') {
        take();
        const n = take();
        let init: Expr | null = null;
        if (peek() === ':') { take(':'); skipType(); }
        if (peek() === '=') { take('='); init = expr(0); }
        take(';');
        return (s) => { s.vars.set(n, init ? init(s) : {}); return undefined; };
      }
      if (v === 'return') {
        take();
        if (peek() === ';') { take(';'); return () => ({ value: undefined as unknown as Value }); }
        const e = expr(0);
        take(';');
        return (s) => ({ value: e(s) });
      }
      if (v === 'if') {
        take(); take('(');
        const c = expr(0);
        take(')');
        const yes = block();
        let no: Stmt | null = null;
        if (peek() === 'else') {
          take();
          no = peek() === 'if' ? statement() : block();
        }
        return (s) => (c(s) ? yes(s) : no ? no(s) : undefined);
      }
      // Assignment: name or name.member, with = or a compound operator.
      const target = take();
      let field: string | null = null;
      if (peek() === '.') { take('.'); field = take(); }
      const op = take();
      const e = expr(0);
      take(';');
      return (s) => {
        const value = e(s);
        if (field === null) {
          const now = op === '=' ? value : binary(op[0], lookup(s, target), value);
          assign(s, target, now);
        } else {
          const obj = lookup(s, target) as Record<string, Value>;
          obj[field] = op === '=' ? value : binary(op[0], obj[field], value);
        }
        return undefined;
      };
    };
    take('fn'); take(name); take('(');
    const params: string[] = [];
    while (peek() !== ')') { params.push(take()); take(':'); skipType(); if (peek() === ',') take(','); }
    take(')');
    if (peek() === '->') { take('->'); skipType(); }
    const body = block();
    fns[name] = (...args: Value[]) => {
      const s: Scope = { vars: new Map(params.map((p, k) => [p, typeof args[k] === 'object' && args[k] !== null && !isU(args[k]) ? { ...(args[k] as object) } as Value : args[k]])), parent: root };
      return body(s)?.value as Value;
    };
  }
  return fns;
}

/** A u32 value for the interpreter. */
export const u32 = (u: number): Value => ({ u: u >>> 0 });
