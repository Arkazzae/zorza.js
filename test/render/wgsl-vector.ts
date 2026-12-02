// A translator of small WGSL vertex functions to JavaScript, for tests that check shader arithmetic against exact
// values (test/render/stretch.test.ts). It understands the subset those functions are written in: `let` and `var`
// (with a struct type, which becomes an object), member assignment, `return`, the operators + − * / < > == != and
// unary −, swizzles of up to four components, and the calls vec3f, vec4f, select, cross, dot, normalize; any other
// call must be supplied as a JavaScript function. Values include scalars, vectors and structs. Every arithmetic result is
// rounded to float32 (Math.fround), as the GPU computes it. Anything outside the subset throws.

interface Vector { x: number; y: number; z: number; w?: number }
interface Struct { [member: string]: Value }
type Value = number | boolean | Vector | Struct;
type Fn = (...args: Value[]) => Value;

const f = Math.fround;
const COMPONENTS = ['x', 'y', 'z', 'w'] as const;
type Component = typeof COMPONENTS[number];

function isVec(v: Value): v is Vector {
  return typeof v === 'object' && typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number';
}

function lanes(a: Value): number { return isVec(a) ? (a.w === undefined ? 3 : 4) : 1; }

function zip(a: Value, b: Value, op: (x: number, y: number) => number): Value {
  if (!isVec(a) && !isVec(b)) return f(op(a as number, b as number));
  const n = Math.max(lanes(a), lanes(b));
  const at = (v: Value, k: number): number => isVec(v) ? v[COMPONENTS[k]] as number : v as number;
  const out: Record<string, number> = {};
  for (let k = 0; k < n; k++) out[COMPONENTS[k]] = f(op(at(a, k), at(b, k)));
  return out;
}

const helpers: Record<string, Fn> = {
  add: (a, b) => zip(a, b, (x, y) => x + y),
  sub: (a, b) => zip(a, b, (x, y) => x - y),
  mul: (a, b) => zip(a, b, (x, y) => x * y),
  div: (a, b) => zip(a, b, (x, y) => x / y),
  neg: (a) => zip(a, 0, (x) => -x),
  lt: (a, b) => (a as number) < (b as number),
  gt: (a, b) => (a as number) > (b as number),
  eq: (a, b) => a === b,
  ne: (a, b) => a !== b,
  vec3f: (...a) => (a.length === 1 ? { x: a[0] as number, y: a[0] as number, z: a[0] as number } : { x: f(a[0] as number), y: f(a[1] as number), z: f(a[2] as number) }),
  vec4f: (...a) => {
    if (a.length === 2 && isVec(a[0])) return { x: a[0].x, y: a[0].y, z: a[0].z, w: f(a[1] as number) };
    return { x: f(a[0] as number), y: f(a[1] as number), z: f(a[2] as number), w: f(a[3] as number) };
  },
  select: (no, yes, cond) => (cond ? yes : no),
  dot: (a, b) => { const p = zip(a, b, (x, y) => x * y) as { x: number; y: number; z: number; w?: number }; return f(f(f(p.x + p.y) + p.z) + (p.w ?? 0)); },
  cross: (a, b) => {
    const u = a as { x: number; y: number; z: number }, v = b as { x: number; y: number; z: number };
    return { x: f(f(u.y * v.z) - f(u.z * v.y)), y: f(f(u.z * v.x) - f(u.x * v.z)), z: f(f(u.x * v.y) - f(u.y * v.x)) };
  },
  normalize: (a) => { const v = a as { x: number; y: number; z: number }; const l = f(Math.sqrt(f(f(f(v.x * v.x) + f(v.y * v.y)) + f(v.z * v.z)))); return zip(a, l, (x, y) => x / y); },
};

/** Swizzle or member access of a value. */
function member(a: Value, name: string): Value {
  if (!isVec(a)) {
    if (typeof a === 'object') return a[name];
    throw new Error(`wgsl-vector: .${name} of a scalar`);
  }
  if (name.length === 1 && 'xyzw'.includes(name)) return a[name as Component] as number;
  if (/^[xyzw]{2,4}$/.test(name)) {
    const out: Record<string, number> = {};
    for (let k = 0; k < name.length; k++) out[COMPONENTS[k]] = a[name[k] as Component] as number;
    return out;
  }
  throw new Error(`wgsl-vector: invalid vector member .${name}`);
}

// ---- expressions ----

const TOKEN = /\s*(\d+\.\d*|\d+|[A-Za-z_]\w*|!=|==|<=|>=|[-+*/<>(),.])/y;

function tokenize(src: string): string[] {
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(src);
    if (!m) throw new Error(`wgsl-vector: cannot read ${JSON.stringify(src.slice(pos, pos + 20))}`);
    out.push(m[1]);
    pos = TOKEN.lastIndex;
  }
  return out;
}

const BINARY: Record<string, [number, string]> = {
  '<': [1, 'lt'], '>': [1, 'gt'], '==': [1, 'eq'], '!=': [1, 'ne'], '+': [2, 'add'], '-': [2, 'sub'], '*': [3, 'mul'], '/': [3, 'div'],
};

/** WGSL expression → a JavaScript expression over the helpers (h.*) and the locals. */
function expression(src: string, calls: ReadonlySet<string>): string {
  const t = tokenize(src);
  let i = 0;
  const peek = (): string | undefined => t[i];
  const take = (s?: string): string => {
    const v = t[i++];
    if (s !== undefined && v !== s) throw new Error(`wgsl-vector: expected ${s}, got ${v} in ${src}`);
    return v;
  };
  const primary = (): string => {
    const v = take();
    let e: string;
    if (v === '(') { e = parse(0); take(')'); }
    else if (v === '-') e = `h.neg(${unary()})`;
    else if (/^\d/.test(v)) e = String(Number(v));
    else if (peek() === '(') {
      take('(');
      const args: string[] = [];
      while (peek() !== ')') { args.push(parse(0)); if (peek() === ',') take(','); }
      take(')');
      if (v in helpers) e = `h.${v}(${args.join(', ')})`;
      else if (calls.has(v)) e = `fns.${v}(${args.join(', ')})`;
      else throw new Error(`wgsl-vector: unknown call ${v}`);
    } else e = v;
    while (peek() === '.') { take('.'); e = `h.member(${e}, '${take()}')`; }
    return e;
  };
  const unary = (): string => (peek() === '-' ? (take(), `h.neg(${unary()})`) : primary());
  const parse = (min: number): string => {
    let left = unary();
    for (;;) {
      const op = peek();
      if (op === undefined || !(op in BINARY) || BINARY[op][0] < min) break;
      const [prec, fn] = BINARY[op];
      take();
      const right = parse(prec + 1);
      left = `h.${fn}(${left}, ${right})`;
    }
    return left;
  };
  const e = parse(0);
  if (i !== t.length) throw new Error(`wgsl-vector: unread ${t.slice(i).join(' ')} in ${src}`);
  return e;
}

/** The body of `fn name(` in src, its parameter names and its statements. */
function functionOf(src: string, name: string): { params: string[]; statements: string[] } {
  const start = src.indexOf(`fn ${name}(`);
  if (start < 0) throw new Error(`wgsl-vector: fn ${name} not found`);
  const open = src.indexOf('{', start);
  let depth = 0, end = open;
  for (; end < src.length; end++) {
    if (src[end] === '{') depth++;
    else if (src[end] === '}' && --depth === 0) break;
  }
  const params = /\(([^)]*)\)/.exec(src.slice(start, open))![1].split(',').map((p) => p.split(':')[0].trim()).filter(Boolean);
  const body = src.slice(open + 1, end).replace(/\/\/.*$/gm, '');
  if (/[{}]/.test(body)) throw new Error(`wgsl-vector: fn ${name} has blocks`);
  return { params, statements: body.split(';').map((s) => s.trim()).filter(Boolean) };
}

/**
 * Translates the named WGSL functions of `src` to JavaScript; `extern` supplies the calls they make to functions not
 * translated (for example a storage read). Returns the translated functions by name.
 */
export function translateWgsl(src: string, names: readonly string[], extern: Record<string, Fn> = {}): Record<string, Fn> {
  const calls = new Set([...names, ...Object.keys(extern)]);
  const fns: Record<string, Fn> = { ...extern };
  for (const name of names) {
    const { params, statements } = functionOf(src, name);
    const lines = statements.map((s) => {
      let m = /^let (\w+) = (.+)$/s.exec(s);
      if (m) return `const ${m[1]} = ${expression(m[2], calls)};`;
      m = /^var (\w+): \w+$/.exec(s);
      if (m) return `const ${m[1]} = {};`;
      m = /^var (\w+) = (.+)$/s.exec(s);
      if (m) return `let ${m[1]} = ${expression(m[2], calls)};`;
      m = /^(\w+)\.(\w+) = (.+)$/s.exec(s);
      if (m) return `${m[1]}.${m[2]} = ${expression(m[3], calls)};`;
      m = /^return (.+)$/s.exec(s);
      if (m) return `return ${expression(m[1], calls)};`;
      throw new Error(`wgsl-vector: statement outside the subset: ${s}`);
    });
    fns[name] = new Function('h', 'fns', `return function ${name}(${params.join(', ')}) {\n${lines.join('\n')}\n};`)({ ...helpers, member }, fns) as Fn;
  }
  return fns;
}

/** Evaluates one WGSL expression with the given locals (and the helpers above). */
export function evaluateWgsl(src: string, locals: Record<string, Value>, extern: Record<string, Fn> = {}): Value {
  const names = Object.keys(locals);
  const body = expression(src, new Set(Object.keys(extern)));
  return new Function('h', 'fns', ...names, `return ${body};`)({ ...helpers, member }, extern, ...names.map((n) => locals[n])) as Value;
}
