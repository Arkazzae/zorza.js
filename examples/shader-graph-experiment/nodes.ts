// The nodes of the shader graph experiment (docs/development/experiments/shader-graph.md). A node is an immutable
// expression whose WGSL type is its TypeScript type argument, so adding a vec3f to a vec2f does not compile. compile.ts
// turns nodes into portable hook text (RFC 20 rung 1, the WGSL of the W3C specification).

export type VecType = 'vec2f' | 'vec3f' | 'vec4f';
export type NumType = 'f32' | VecType;
export type ValueType = NumType | 'bool';
export type Stage = 'vertex' | 'surface' | 'screen';

/** A node, or for a scalar a number, which becomes a literal. */
export type Arg<T extends ValueType> = Node<T> | (T extends 'f32' ? number : never);

type Lane<T extends VecType> = T extends 'vec2f' ? 'x' | 'y' : T extends 'vec3f' ? 'x' | 'y' | 'z' : 'x' | 'y' | 'z' | 'w';
type Swizzle<T extends VecType> = Lane<T> | `${Lane<T>}${Lane<T>}` | `${Lane<T>}${Lane<T>}${Lane<T>}` | `${Lane<T>}${Lane<T>}${Lane<T>}${Lane<T>}`;
type Length<S extends string, A extends 1[] = []> = S extends '' ? A['length'] : S extends `${string}${infer R}` ? Length<R, [...A, 1]> : never;
type Swizzled<S extends string> = [NumType, 'f32', 'vec2f', 'vec3f', 'vec4f'][Length<S>];

export type NodeData =
  | { readonly op: 'const'; readonly value: number }
  | { readonly op: 'input'; readonly stage: Stage; readonly name: string; readonly only?: 'grade' | 'display' }
  | { readonly op: 'param'; readonly name: string; readonly value: ParamValue | undefined }
  | { readonly op: 'attribute' | 'field'; readonly name: string }
  | { readonly op: 'arg'; readonly fn: FnDef; readonly index: number }
  | { readonly op: 'binary'; readonly symbol: '+' | '-' | '*' | '/' | '%' | '<' | '>' }
  | { readonly op: 'neg' }
  | { readonly op: 'builtin'; readonly name: string }
  | { readonly op: 'construct' }
  | { readonly op: 'swizzle'; readonly lanes: string }
  | { readonly op: 'sample'; readonly texture: string; readonly level: boolean }
  | { readonly op: 'scene'; readonly name: 'sceneColorAt' | 'sceneDepthAt' | 'sceneWorldAt' | 'sceneProject' }
  | { readonly op: 'call'; readonly fn: FnDef };

export type ParamValue = number | readonly number[];

/** A WGSL helper function: compile.ts builds its body from argument nodes and emits it once. */
export interface FnDef {
  readonly name: string;
  readonly params: readonly NumType[];
  readonly returns: ValueType;
  readonly body: (...args: Node[]) => Node;
}

const WIDTH: Readonly<Record<ValueType, number>> = { bool: 1, f32: 1, vec2f: 2, vec3f: 3, vec4f: 4 };
export const widthOf = (t: ValueType): number => WIDTH[t];
const TYPES: readonly NumType[] = ['f32', 'vec2f', 'vec3f', 'vec4f'];
const vecOf = (n: number): NumType => TYPES[n - 1];

export function graphError(message: string): never {
  throw new Error(`shader graph: ${message}`);
}

export class Node<T extends ValueType = ValueType> {
  readonly type: T;
  readonly data: NodeData;
  readonly args: readonly Node[];
  /** The name of the `let` this value gets in the text. */
  readonly label: string | undefined;

  constructor(type: T, data: NodeData, args: readonly Node[] = [], label?: string) {
    this.type = type; this.data = data; this.args = args; this.label = label;
  }

  /** The same value under a name in the generated text. */
  as(label: string): Node<T> { return new Node(this.type, this.data, this.args, label); }

  add<N extends NumType>(this: Node<N>, b: Arg<NoInfer<N>> | Node<'f32'> | number): Node<N>;
  add<V extends VecType>(this: Node<'f32'>, b: Node<V>): Node<V>;
  add(this: Node, b: Node | number): Node { return binary('+', this, b); }
  sub<N extends NumType>(this: Node<N>, b: Arg<NoInfer<N>> | Node<'f32'> | number): Node<N>;
  sub<V extends VecType>(this: Node<'f32'>, b: Node<V>): Node<V>;
  sub(this: Node, b: Node | number): Node { return binary('-', this, b); }
  mul<N extends NumType>(this: Node<N>, b: Arg<NoInfer<N>> | Node<'f32'> | number): Node<N>;
  mul<V extends VecType>(this: Node<'f32'>, b: Node<V>): Node<V>;
  mul(this: Node, b: Node | number): Node { return binary('*', this, b); }
  div<N extends NumType>(this: Node<N>, b: Arg<NoInfer<N>> | Node<'f32'> | number): Node<N>;
  div<V extends VecType>(this: Node<'f32'>, b: Node<V>): Node<V>;
  div(this: Node, b: Node | number): Node { return binary('/', this, b); }
  /** `%`. The portable subset takes it between two values of one type only, so no scalar stands for a vector here. */
  mod<N extends NumType>(this: Node<N>, b: Arg<NoInfer<N>>): Node<N> {
    const other = scalar(b);
    if (other.type !== this.type) graphError(`${this.type} % ${other.type}`);
    return binary('%', this, other) as Node<N>;
  }
  neg<N extends NumType>(this: Node<N>): Node<N> { return new Node(this.type, { op: 'neg' }, [this]); }
  lt(this: Node<'f32'>, b: Arg<'f32'>): Node<'bool'> { return new Node('bool', { op: 'binary', symbol: '<' }, [this, scalar(b)]); }
  gt(this: Node<'f32'>, b: Arg<'f32'>): Node<'bool'> { return new Node('bool', { op: 'binary', symbol: '>' }, [this, scalar(b)]); }

  swizzle<V extends VecType, S extends Swizzle<V>>(this: Node<V>, lanes: S): Node<Swizzled<S>> {
    const names = 'xyzw'.slice(0, widthOf(this.type));
    if (lanes.length < 1 || lanes.length > 4 || [...lanes].some((c) => !names.includes(c))) graphError(`${this.type} has no swizzle .${lanes}`);
    return new Node(vecOf(lanes.length) as Swizzled<S>, { op: 'swizzle', lanes }, [this]);
  }
}

function scalar(v: Node | number): Node {
  if (typeof v !== 'number') return v;
  // WGSL has no literal for infinity or NaN.
  if (!Number.isFinite(v)) graphError(`${v} is not a finite number`);
  return new Node('f32', { op: 'const', value: v });
}

/** A literal. */
export const float = (v: number): Node<'f32'> => scalar(v) as Node<'f32'>;

function binary(symbol: '+' | '-' | '*' | '/' | '%', a: Node, v: Node | number): Node {
  const b = scalar(v);
  if (a.type === 'bool' || b.type === 'bool' || (a.type !== b.type && a.type !== 'f32' && b.type !== 'f32')) graphError(`${a.type} ${symbol} ${b.type}`);
  return new Node(a.type === 'f32' ? b.type : a.type, { op: 'binary', symbol }, [a, b]);
}

/** A builtin whose arguments share one type; `returns` defaults to it. */
function call(name: string, values: readonly (Node | number)[], returns?: ValueType): Node {
  const args = values.map(scalar);
  const type = args[0].type;
  if (type === 'bool' || args.some((a) => a.type !== type)) graphError(`${name}(${args.map((a) => a.type).join(', ')})`);
  return new Node(returns ?? type, { op: 'builtin', name }, args);
}

const unary = (name: string) => <N extends NumType>(a: Node<N>): Node<N> => call(name, [a]) as Node<N>;
export const abs = unary('abs');
export const ceil = unary('ceil');
export const cos = unary('cos');
export const exp = unary('exp');
export const floor = unary('floor');
export const fract = unary('fract');
export const log = unary('log');
export const saturate = unary('saturate');
export const sin = unary('sin');
export const sqrt = unary('sqrt');

const two = (name: string) => <N extends NumType>(a: Node<N>, b: Arg<NoInfer<N>>): Node<N> => call(name, [a, b]) as Node<N>;
export const max = two('max');
export const min = two('min');
export const pow = two('pow');
/** 1 where `x` is at least `edge`, else 0. */
export const step = <N extends NumType>(edge: Node<N> | Arg<N>, x: Node<N>): Node<N> => call('step', [edge as Node, x]) as Node<N>;

export const clamp = <N extends NumType>(x: Node<N>, lo: Arg<NoInfer<N>>, hi: Arg<NoInfer<N>>): Node<N> => call('clamp', [x, lo, hi]) as Node<N>;
export const smoothstep = <N extends NumType>(lo: Arg<NoInfer<N>>, hi: Arg<NoInfer<N>>, x: Node<N>): Node<N> => call('smoothstep', [lo, hi, x]) as Node<N>;
export function mix<N extends NumType>(a: Node<N>, b: Arg<NoInfer<N>>, t: Arg<NoInfer<N>> | Node<'f32'> | number): Node<N> {
  const args = [a, scalar(b), scalar(t)];
  if (args[1].type !== a.type || (args[2].type !== a.type && args[2].type !== 'f32')) graphError(`mix(${args.map((v) => v.type).join(', ')})`);
  return new Node(a.type, { op: 'builtin', name: 'mix' }, args);
}
/** `b` where `condition` holds, else `a`, as WGSL's select orders them. */
export function select<N extends NumType>(a: Arg<N>, b: Arg<NoInfer<N>>, condition: Node<'bool'>): Node<N> {
  const x = scalar(a), y = scalar(b);
  if (x.type !== y.type || condition.type !== 'bool') graphError(`select(${x.type}, ${y.type}, ${condition.type})`);
  return new Node(x.type as N, { op: 'builtin', name: 'select' }, [x, y, condition]);
}

export const dot = <V extends VecType>(a: Node<V>, b: Node<NoInfer<V>>): Node<'f32'> => call('dot', [a, b], 'f32') as Node<'f32'>;
export const distance = <V extends VecType>(a: Node<V>, b: Node<NoInfer<V>>): Node<'f32'> => call('distance', [a, b], 'f32') as Node<'f32'>;
export const length = <V extends VecType>(a: Node<V>): Node<'f32'> => call('length', [a], 'f32') as Node<'f32'>;
export const normalize = <V extends VecType>(a: Node<V>): Node<V> => call('normalize', [a]) as Node<V>;
export const cross = (a: Node<'vec3f'>, b: Node<'vec3f'>): Node<'vec3f'> => call('cross', [a, b]) as Node<'vec3f'>;

function construct(width: number, parts: readonly (Node | number)[]): Node {
  const args = parts.map(scalar);
  const sum = args.reduce((n, a) => n + (a.type === 'bool' ? 5 : widthOf(a.type)), 0);
  // One scalar fills every lane.
  if (sum !== width && !(args.length === 1 && args[0].type === 'f32')) graphError(`vec${width}f(${args.map((a) => a.type).join(', ')})`);
  return new Node(vecOf(width), { op: 'construct' }, args);
}
type F = Arg<'f32'>;
export function vec2(all: F): Node<'vec2f'>;
export function vec2(x: F, y: F): Node<'vec2f'>;
export function vec2(...parts: (Node | number)[]): Node { return construct(2, parts); }
export function vec3(all: F): Node<'vec3f'>;
export function vec3(xy: Node<'vec2f'>, z: F): Node<'vec3f'>;
export function vec3(x: F, yz: Node<'vec2f'>): Node<'vec3f'>;
export function vec3(x: F, y: F, z: F): Node<'vec3f'>;
export function vec3(...parts: (Node | number)[]): Node { return construct(3, parts); }
export function vec4(all: F): Node<'vec4f'>;
export function vec4(xyz: Node<'vec3f'>, w: F): Node<'vec4f'>;
export function vec4(xy: Node<'vec2f'>, zw: Node<'vec2f'>): Node<'vec4f'>;
export function vec4(x: F, y: F, z: F, w: F): Node<'vec4f'>;
export function vec4(...parts: (Node | number)[]): Node { return construct(4, parts); }

function input<T extends ValueType>(stage: Stage, name: string, type: T, only?: 'grade' | 'display'): Node<T> {
  return new Node(type, { op: 'input', stage, name, only });
}

/** VertexHookIn's fields. */
export const vertexIn = {
  position: input('vertex', 'position', 'vec3f'), normal: input('vertex', 'normal', 'vec3f'), tangent: input('vertex', 'tangent', 'vec3f'),
  uv: input('vertex', 'uv', 'vec2f'), time: input('vertex', 'time', 'f32'), user: input('vertex', 'user', 'vec3f'),
} as const;

/** SurfaceHookIn's fields. */
export const surfaceIn = {
  base: input('surface', 'base', 'vec3f'), alpha: input('surface', 'alpha', 'f32'), normal: input('surface', 'normal', 'vec3f'),
  roughness: input('surface', 'roughness', 'f32'), metallic: input('surface', 'metallic', 'f32'), occlusion: input('surface', 'occlusion', 'f32'),
  emissive: input('surface', 'emissive', 'vec3f'), world: input('surface', 'world', 'vec3f'), uv: input('surface', 'uv', 'vec2f'),
  time: input('surface', 'time', 'f32'), user: input('surface', 'user', 'vec3f'),
} as const;

/** ScreenHookIn's fields, and the colour a grade or a display function receives. */
export const screenIn = {
  uv: input('screen', 'uv', 'vec2f'), pixel: input('screen', 'pixel', 'vec2f'), size: input('screen', 'size', 'vec2f'),
  time: input('screen', 'time', 'f32'), hdr: input('screen', 'hdr', 'vec3f', 'grade'), color: input('screen', 'color', 'vec3f', 'display'),
} as const;

/** A live value: a material's hookParams or a scene's screen params. `value` is where it starts; it is not in the text. */
export function param<T extends NumType>(name: string, type: T, value?: T extends 'f32' ? number : readonly number[]): Node<T> {
  return new Node(type, { op: 'param', name, value });
}
/** A mesh vertex attribute (HookDesc.attributes). */
export const attribute = <T extends NumType>(name: string, type: T): Node<T> => new Node(type, { op: 'attribute', name });
/** An instance field (HookDesc.instance): declare them in the scene's layout order. */
export const instanceField = <T extends NumType>(name: string, type: T): Node<T> => new Node(type, { op: 'field', name });

/** Implicit-LOD sampling of a hook texture: the surface stage only. */
export const sample = (texture: string, uv: Node<'vec2f'>): Node<'vec4f'> => new Node('vec4f', { op: 'sample', texture, level: false }, [uv]);
/** Explicit-LOD sampling of a hook texture: vertex and surface. */
export const sampleLevel = (texture: string, uv: Node<'vec2f'>, level: Arg<'f32'> = 0): Node<'vec4f'> =>
  new Node('vec4f', { op: 'sample', texture, level: true }, [uv, scalar(level)]);

export const sceneColor = (uv: Node<'vec2f'>): Node<'vec3f'> => new Node('vec3f', { op: 'scene', name: 'sceneColorAt' }, [uv]);
export const sceneDepth = (uv: Node<'vec2f'>): Node<'f32'> => new Node('f32', { op: 'scene', name: 'sceneDepthAt' }, [uv]);
export const sceneWorld = (uv: Node<'vec2f'>, depth: Node<'f32'>): Node<'vec3f'> => new Node('vec3f', { op: 'scene', name: 'sceneWorldAt' }, [uv, depth]);
export const sceneProject = (world: Node<'vec3f'>): Node<'vec4f'> => new Node('vec4f', { op: 'scene', name: 'sceneProject' }, [world]);

/**
 * A WGSL helper function. The body sees its arguments only, not stage inputs or params, and is built by compile.ts.
 * A call to itself, direct or through other functions, is a cycle, which WGSL forbids and compile.ts names.
 */
export function defineFn<const P extends readonly NumType[], R extends ValueType>(
  name: string, params: P, returns: R, body: (...args: { [K in keyof P]: Node<P[K]> }) => Node<R>,
): (...args: { [K in keyof P]: Arg<P[K]> }) => Node<R> {
  const def: FnDef = { name, params, returns, body: body as unknown as FnDef['body'] };
  return (...values) => {
    const args = (values as readonly (Node | number)[]).map(scalar);
    if (args.length !== params.length || args.some((a, i) => a.type !== params[i])) graphError(`${name}(${args.map((a) => a.type).join(', ')}) takes (${params.join(', ')})`);
    return new Node(returns, { op: 'call', fn: def }, args);
  };
}
