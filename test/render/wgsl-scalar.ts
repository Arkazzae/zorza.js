// A translator of small WGSL functions to JavaScript, for tests that check shader arithmetic (test/render/fog.test.ts,
// test/render/additive.test.ts): statements of let, var, if, assignment and return over scalar and vector expressions
// (+ − × ÷, unary −, !=, <, calls, members, swizzles and indexing, a matrix being an array of its columns). Vectors are arrays; arithmetic is componentwise with scalars
// broadcast. With `f32` every operation rounds to single precision, as the GPU does. Anything outside that subset
// throws, so a test cannot pass on a text it did not read.
import assert from 'node:assert/strict';

export type Value = number | number[] | boolean | Record<string, unknown>;

function tokens(src: string): string[] {
  const out: string[] = [];
  const re = /\s*(\d+\.?\d*(?:e-?\d+)?|\w+|!=|==|<=|>=|[-+*/().,<>!\[\]])/gy;
  let m: RegExpExecArray | null;
  let at = 0;
  while ((m = re.exec(src)) !== null) { out.push(m[1]); at = re.lastIndex; }
  assert.equal(src.slice(at).trim(), '', `untranslatable text: ${src.slice(at)}`);
  return out;
}

/** JavaScript text of a WGSL expression, built of the helper calls in `runtime`. */
function expression(src: string): string {
  const t = tokens(src);
  let i = 0;
  const peek = (): string | undefined => t[i];
  const take = (s?: string): string => {
    const v = t[i++];
    if (s !== undefined) assert.equal(v, s, `expected ${s} in ${src}`);
    return v;
  };
  const binary: Record<string, [number, string]> = { '!=': [1, 'ne'], '==': [1, 'eq'], '<': [1, 'lt'], '+': [2, 'add'], '-': [2, 'sub'], '*': [3, 'mul'], '/': [3, 'div'] };
  const primary = (): string => {
    const v = take();
    let e: string;
    if (v === '(') { e = parse(0); take(')'); } else if (v === '-') e = `neg(${primary()})`;
    else if (/^\d/.test(v)) e = `num(${v})`;
    else if (peek() === '(') {
      take('(');
      const args: string[] = [];
      while (peek() !== ')') { args.push(parse(0)); if (peek() === ',') take(','); }
      take(')');
      e = `call(${JSON.stringify(v)}, ${args.join(', ')})`;
    } else e = `id(${JSON.stringify(v)})`;
    while (peek() === '.' || peek() === '[') {
      if (take() === '.') e = `member(${e}, ${JSON.stringify(take())})`;
      else { e = `index(${e}, ${parse(0)})`; take(']'); }
    }
    return e;
  };
  const parse = (min: number): string => {
    let left = primary();
    for (let op = peek(); op !== undefined && op in binary && binary[op][0] > min; op = peek()) {
      take();
      left = `${binary[op][1]}(${left}, ${parse(binary[op][0])})`;
    }
    return left;
  };
  const e = parse(0);
  assert.equal(i, t.length, `unparsed tokens in ${src}`);
  return e;
}

export interface Translated {
  readonly fns: Record<string, (...args: Value[]) => Value>;
  /** The module-scope names the functions read (here `frame`), shared by every call. */
  readonly globals: Record<string, unknown>;
}

/** The parameter names of a WGSL parameter list `(a: T, @builtin(x) b: U)`: attributes and types dropped. */
function parameters(list: string): string[] {
  const open = list.indexOf('(');
  let depth = 0, end = open;
  for (; end < list.length; end++) {
    if (list[end] === '(') depth++;
    else if (list[end] === ')' && --depth === 0) break;
  }
  const inner = list.slice(open + 1, end).replace(/@\w+(\([^)]*\))?/g, '');
  return inner.split(',').map((p) => p.split(':')[0].trim()).filter(Boolean);
}

/**
 * Translates the named WGSL functions of `src` to JavaScript. Calls to functions not translated are looked up in
 * `globals` (Translated), as are module-scope names such as `frame`. Parameters may carry attributes
 * (`@builtin(front_facing) front: bool`) and may be named as JavaScript keywords are (`in`).
 */
export function translate(src: string, names: readonly string[], f32: boolean): Translated {
  const fns = names.map((name) => {
    const start = src.indexOf(`fn ${name}(`);
    assert.ok(start >= 0, `fn ${name} not found`);
    const open = src.indexOf('{', start);
    let depth = 0, end = open;
    for (; end < src.length; end++) {
      if (src[end] === '{') depth++;
      else if (src[end] === '}' && --depth === 0) break;
    }
    const params = parameters(src.slice(start + `fn ${name}`.length, open));
    const lines = src.slice(open + 1, end).replace(/\/\/.*$/gm, '').split('\n').map((l) => l.trim()).filter(Boolean);
    const body = lines.map((l) => {
      let m: RegExpExecArray | null;
      if ((m = /^(let|var) (\w+) = (.*);$/.exec(l))) return `${m[1] === 'let' ? 'const' : 'let'} ${m[2]} = ${expression(m[3])}; scope.${m[2]} = ${m[2]};`;
      if ((m = /^if \((.*)\) \{$/.exec(l))) return `if (${expression(m[1])} === true) {`;
      if ((m = /^return (.*);$/.exec(l))) return `return ${expression(m[1])};`;
      if ((m = /^(\w+) = (.*);$/.exec(l))) return `${m[1]} = ${expression(m[2])}; scope.${m[1]} = ${m[1]};`;
      if (l === '}') return '}';
      throw new Error(`untranslatable statement: ${l}`);
    });
    // Parameters reach the scope through `arguments`, so a WGSL name that JavaScript reserves (`in`) works.
    return `function ${name}() { const scope = Object.create(outer); ${params.map((p, k) => `scope[${JSON.stringify(p)}] = arguments[${k}];`).join(' ')}\n`
      + `const id = (n) => { if (!(n in scope)) throw new Error('unknown name ' + n); return scope[n]; };\n${body.join('\n')}\n}`;
  });
  const r = f32 ? Math.fround : (x: number): number => x;
  const map = (a: Value, b: Value, f: (x: number, y: number) => number): Value => {
    if (Array.isArray(a) || Array.isArray(b)) {
      const n = Array.isArray(a) ? a.length : (b as number[]).length;
      return Array.from({ length: n }, (_, k) => r(f(Array.isArray(a) ? a[k] : a as number, Array.isArray(b) ? b[k] : b as number)));
    }
    return r(f(a as number, b as number));
  };
  const SWIZZLE = /^([xyzw]{1,4}|[rgba]{1,4})$/;
  const runtime = {
    num: (x: number): number => r(x),
    neg: (a: Value): Value => map(a, 0, (x) => -x),
    add: (a: Value, b: Value): Value => map(a, b, (x, y) => x + y),
    sub: (a: Value, b: Value): Value => map(a, b, (x, y) => x - y),
    mul: (a: Value, b: Value): Value => map(a, b, (x, y) => x * y),
    div: (a: Value, b: Value): Value => map(a, b, (x, y) => x / y),
    ne: (a: Value, b: Value): boolean => a !== b,
    eq: (a: Value, b: Value): boolean => a === b,
    lt: (a: Value, b: Value): boolean => (a as number) < (b as number),
    index: (o: Value, k: Value): Value => {
      assert.ok(Array.isArray(o) && Number.isInteger(k) && (k as number) >= 0 && (k as number) < o.length, `index ${String(k)}`);
      return (o as Value[])[k as number];
    },
    member: (o: Value, name: string): Value => {
      if (Array.isArray(o)) {
        assert.match(name, SWIZZLE, `swizzle ${name}`);
        const idx = [...name].map((c) => 'xyzwrgba'.indexOf(c) % 4);
        return idx.length === 1 ? o[idx[0]] : idx.map((k) => o[k]);
      }
      const v = (o as Record<string, Value>)[name];
      assert.ok(v !== undefined, `no member ${name}`);
      return v;
    },
    call: (name: string, ...args: Value[]): Value => {
      switch (name) {
        case 'max': return map(args[0], args[1], Math.max);
        case 'select': return args[2] ? args[1] : args[0];
        case 'exp': return map(args[0], 0, Math.exp);
        case 'dot': return r((args[0] as number[]).reduce((s, x, k) => r(s + r(x * (args[1] as number[])[k])), 0));
        case 'vec4f': return args.flatMap((a) => (Array.isArray(a) ? a : [a as number]));
        default: {
          const fn = (runtime.outer as Record<string, unknown>)[name];
          assert.equal(typeof fn, 'function', `unknown call ${name}`);
          return (fn as (...a: Value[]) => Value)(...args);
        }
      }
    },
    outer: {} as Record<string, unknown>,
  };
  const make = new Function('runtime', `const { num, neg, add, sub, mul, div, ne, eq, lt, index, member, call } = runtime; const outer = runtime.outer;\n${fns.join('\n')}\nreturn { ${names.join(', ')} };`);
  const out = make(runtime) as Record<string, (...args: Value[]) => Value>;
  Object.assign(runtime.outer, out);
  return { fns: out, globals: runtime.outer };
}
