// A CPU reading of a shader graph, apart from the text compile.ts writes: tests compare the two. Every operation
// rounds to f32, as the GPU computes. A scalar is a number, a vector an array of its lanes.

import { graphError, Node, widthOf, type Stage } from './nodes.ts';

export type Value = number | boolean | readonly number[];

export interface Inputs {
  /** A stage input by name ('uv', 'time', 'hdr', …). */
  input(stage: Stage, name: string): Value;
  param(name: string): Value;
}

const f = Math.fround;
const lanes = (v: Value): readonly number[] => (typeof v === 'number' ? [v] : v as readonly number[]);
const pack = (out: number[]): Value => (out.length === 1 ? out[0] : out);

/** `op` over the lanes of every argument, a scalar standing for all of them. */
function each(args: readonly Value[], op: (...x: number[]) => number): Value {
  const n = Math.max(...args.map((a) => lanes(a).length));
  return pack(Array.from({ length: n }, (_, i) => f(op(...args.map((a) => lanes(a)[lanes(a).length === 1 ? 0 : i])))));
}

const dotOf = (a: Value, b: Value): number => lanes(a).reduce((sum, x, i) => f(sum + f(x * lanes(b)[i])), 0);
const lengthOf = (a: Value): number => (typeof a === 'number' ? Math.abs(a) : f(Math.sqrt(dotOf(a, a))));
const clampOf = (x: number, lo: number, hi: number): number => Math.min(Math.max(x, lo), hi);

const BUILTINS: Readonly<Record<string, (a: readonly Value[]) => Value>> = {
  abs: (a) => each(a, Math.abs), ceil: (a) => each(a, Math.ceil), cos: (a) => each(a, Math.cos), exp: (a) => each(a, Math.exp),
  floor: (a) => each(a, Math.floor), fract: (a) => each(a, (x) => x - Math.floor(x)), log: (a) => each(a, Math.log),
  saturate: (a) => each(a, (x) => clampOf(x, 0, 1)), sin: (a) => each(a, Math.sin), sqrt: (a) => each(a, Math.sqrt),
  max: (a) => each(a, Math.max), min: (a) => each(a, Math.min), pow: (a) => each(a, Math.pow),
  step: (a) => each(a, (edge, x) => (x >= edge ? 1 : 0)),
  clamp: (a) => each(a, clampOf),
  mix: (a) => each(a, (x, y, t) => f(x * f(1 - t)) + f(y * t)),
  smoothstep: (a) => each(a, (lo, hi, x) => {
    const t = clampOf(f(f(x - lo) / f(hi - lo)), 0, 1);
    return f(t * t) * f(3 - f(2 * t));
  }),
  select: (a) => (a[2] ? a[1] : a[0]),
  dot: (a) => dotOf(a[0], a[1]),
  length: (a) => lengthOf(a[0]),
  distance: (a) => lengthOf(each(a, (x, y) => x - y)),
  normalize: (a) => { const l = lengthOf(a[0]); return each(a, (x) => x / l); },
  cross: (a) => {
    const [u, v] = [lanes(a[0]), lanes(a[1])];
    return [1, 2, 0].map((i) => { const j = (i + 1) % 3; return f(f(u[i] * v[j]) - f(u[j] * v[i])); });
  },
};

export function evaluate(node: Node, inputs: Inputs, args: readonly Value[] = [], memo: Map<Node, Value> = new Map()): Value {
  const known = memo.get(node);
  if (known !== undefined) return known;
  const d = node.data;
  const a = node.args.map((x) => evaluate(x, inputs, args, memo));
  let out: Value;
  switch (d.op) {
    case 'const': out = f(d.value); break;
    case 'input': out = inputs.input(d.stage, d.name); break;
    case 'param': out = inputs.param(d.name); break;
    case 'arg': out = args[d.index]; break;
    case 'binary':
      if (d.symbol === '<') out = (a[0] as number) < (a[1] as number);
      else if (d.symbol === '>') out = (a[0] as number) > (a[1] as number);
      else {
        const op = d.symbol;
        out = each(a, (x, y) => (op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : op === '/' ? x / y : x - f(y * Math.trunc(f(x / y)))));
      }
      break;
    case 'neg': out = each(a, (x) => -x); break;
    case 'builtin': out = BUILTINS[d.name](a); break;
    case 'construct': {
      const flat = a.flatMap(lanes);
      out = flat.length === 1 ? Array.from({ length: widthOf(node.type) }, () => flat[0]) : flat;
      break;
    }
    case 'swizzle': out = pack([...d.lanes].map((c) => lanes(a[0])['xyzw'.indexOf(c)])); break;
    case 'call': {
      const inner = d.fn.params.map((type, index) => new Node(type, { op: 'arg', fn: d.fn, index }));
      out = evaluate(d.fn.body(...inner), inputs, a);
      break;
    }
    default: return graphError(`the CPU reading has no ${d.op}`);
  }
  memo.set(node, out);
  return out;
}
