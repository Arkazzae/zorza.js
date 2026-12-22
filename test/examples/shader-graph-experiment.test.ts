// The typed shader graph experiment (docs/development/experiments/shader-graph.md): the text of each node, what does
// not compile, determinism and sharing, the errors named at build, and random graphs whose CPU reading must agree with
// an interpreter of the emitted text. Every hook goes through the engine's own check and its GLSL translation.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import outputWgsl, { OUTPUT_TRANSPARENT_WGSL } from '../../shaders/output.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { dissolveGraph, DISSOLVE_HAND, vignetteGraph, VIGNETTE_HAND, windGraph, WIND_HAND } from '../../examples/shader-graph-experiment/cases.ts';
import { compileMaterialHook, compileScreenHook, type MaterialGraph } from '../../examples/shader-graph-experiment/compile.ts';
import { evaluate, type Value } from '../../examples/shader-graph-experiment/evaluate.ts';
import {
  abs, attribute, ceil, clamp, cos, cross, defineFn, distance, dot, exp, log, pow, saturate, sceneProject, sceneWorld, float, floor, fract, instanceField, length, max, min, mix, normalize, param, sample,
  sampleLevel, sceneColor, sceneDepth, screenIn, select, sin, smoothstep, sqrt, step, surfaceIn, vec2, vec3, vec4, vertexIn,
  type Node, type NumType,
} from '../../examples/shader-graph-experiment/nodes.ts';
import { hookGlsl } from '../../src/gpu/hooks/wgsl-glsl.ts';
import type { Expr, FnDecl, Stmt, WType } from '../../src/gpu/hooks/wgsl-types.ts';
import type { HookDesc, ScreenHookDesc } from '../../src/render/hook-core.ts';
import { checkHookDesc, createHookRegistry, engineModuleNames, registerHooks } from '../../src/render/hooks.ts';
import { checkScreenHookDesc } from '../../src/render/screen-hooks.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const SCREEN_NAMES = engineModuleNames(outputWgsl, OUTPUT_TRANSPARENT_WGSL);

/** The engine's check and its WebGL 2 translation; returns the typed tree. */
function accepted(hook: HookDesc) {
  const def = checkHookDesc(hook, NAMES);
  hookGlsl(def.module);
  return def.module;
}
function acceptedScreen(hook: ScreenHookDesc) {
  const def = checkScreenHookDesc(hook, SCREEN_NAMES);
  hookGlsl(def.module);
  return def.module;
}

const s = surfaceIn;
/** The surface text of one vec3 output. */
function baseText(base: Node<'vec3f'>): string {
  const { hook } = compileMaterialHook({ surface: { base } });
  accepted(hook);
  return hook.wgsl;
}
/** The expression written for a scalar, when nothing is shared. */
function alphaExpression(alpha: Node<'f32'>): string {
  const { hook } = compileMaterialHook({ surface: { alpha } });
  accepted(hook);
  return /o\.alpha = (.*);\n/.exec(hook.wgsl)![1];
}

test('each operator, builtin, constructor and swizzle has its WGSL text', () => {
  const a = s.alpha, r = s.roughness, uv = s.uv, n = s.normal;
  const cases: [Node<'f32'>, string][] = [
    [a.add(r), 's.alpha + s.roughness'], [a.sub(r), 's.alpha - s.roughness'], [a.mul(r), 's.alpha * s.roughness'],
    [a.div(r), 's.alpha / s.roughness'], [a.mod(r), 's.alpha % s.roughness'], [a.neg(), '-s.alpha'],
    [a.add(r).mul(a), '(s.alpha + s.roughness) * s.alpha'], [a.add(r.mul(a)), 's.alpha + (s.roughness * s.alpha)'],
    [a.sub(-2), 's.alpha - (-2.0)'], [a.mul(1e-7), 's.alpha * 1e-7'], [a.neg().neg(), '-(-s.alpha)'],
    [sin(a), 'sin(s.alpha)'], [cos(a), 'cos(s.alpha)'], [abs(a), 'abs(s.alpha)'], [floor(a), 'floor(s.alpha)'],
    [fract(a), 'fract(s.alpha)'], [sqrt(a), 'sqrt(s.alpha)'], [min(a, 0.5), 'min(s.alpha, 0.5)'], [max(a, r), 'max(s.alpha, s.roughness)'],
    [step(0.5, a), 'step(0.5, s.alpha)'], [clamp(a, 0, 1), 'clamp(s.alpha, 0.0, 1.0)'], [mix(a, r, 0.5), 'mix(s.alpha, s.roughness, 0.5)'],
    [smoothstep(float(0), 1, a), 'smoothstep(0.0, 1.0, s.alpha)'], [dot(uv, uv), 'dot(s.uv, s.uv)'], [length(n), 'length(s.normal)'],
    [select(a, r, a.lt(r)), 'select(s.alpha, s.roughness, s.alpha < s.roughness)'], [select(a, r, a.gt(0)), 'select(s.alpha, s.roughness, s.alpha > 0.0)'],
    [ceil(a), 'ceil(s.alpha)'], [exp(a), 'exp(s.alpha)'], [log(a), 'log(s.alpha)'], [saturate(a), 'saturate(s.alpha)'],
    [pow(a, 2), 'pow(s.alpha, 2.0)'], [distance(uv, uv), 'distance(s.uv, s.uv)'],
    [uv.swizzle('y'), 's.uv.y'], [uv.add(uv).swizzle('x'), '(s.uv + s.uv).x'], [float(3), '3.0'],
  ];
  for (const [node, text] of cases) assert.equal(alphaExpression(node), text);
  assert.match(baseText(vec3(uv, 1)), /o\.base = vec3f\(s\.uv, 1\.0\);/);
  assert.match(baseText(vec3(a)), /o\.base = vec3f\(s\.alpha\);/);
  assert.match(baseText(cross(n, normalize(s.world))), /o\.base = cross\(s\.normal, normalize\(s\.world\)\);/);
  assert.match(baseText(n.swizzle('zyx').mul(a)), /o\.base = s\.normal\.zyx \* s\.alpha;/);
  assert.match(baseText(vec4(uv, uv).swizzle('xyz')), /o\.base = vec4f\(s\.uv, s\.uv\)\.xyz;/);
  assert.match(baseText(a.mul(n)), /o\.base = s\.alpha \* s\.normal;/);
});

test('inputs hooks allow: params, attributes, instance fields, textures, the scene and its depth', () => {
  const m = compileMaterialHook({
    maxDisplacement: 1, castShadows: false,
    vertex: { position: vertexIn.position.add(sampleLevel('lift', vertexIn.uv).swizzle('xyz').mul(attribute('bend', 'f32'))) },
    surface: { base: sample('paint', s.uv).swizzle('xyz').mul(instanceField('wear', 'f32')).mul(param('gain', 'f32', 2)) },
  });
  accepted(m.hook);
  assert.deepEqual(m.hook.textures, ['lift', 'paint']);
  assert.deepEqual(m.hook.attributes, { bend: 'f32' });
  assert.deepEqual(m.hook.instance, { wear: 'f32' });
  assert.deepEqual(m.hook.params, { gain: 'f32' });
  assert.deepEqual(m.values, { gain: 2 });
  assert.match(m.hook.wgsl, /textureSampleLevel\(lift, hookSampler, v\.uv, 0\.0\)\.xyz \* v\.attributes\.bend/);
  assert.match(m.hook.wgsl, /textureSample\(paint, hookSampler, s\.uv\)\.xyz \* s\.instance\.wear/);
  const screen = compileScreenHook({ grade: sceneColor(screenIn.uv).mul(sceneDepth(screenIn.uv)).add(screenIn.hdr) });
  acceptedScreen(screen.hook);
  assert.equal(screen.hook.depth, true);
  assert.equal(compileScreenHook({ distort: screenIn.uv }).hook.depth, undefined);
  const world = sceneWorld(screenIn.uv, sceneDepth(screenIn.uv));
  const projected = compileScreenHook({ grade: sceneProject(world).swizzle('xyz') });
  acceptedScreen(projected.hook);
  assert.match(projected.hook.wgsl, /sceneProject\(sceneWorldAt\(c\.uv, sceneDepthAt\(c\.uv\)\)\)\.xyz/);
});

test('a value of the wrong WGSL type does not compile', () => {
  const two = surfaceIn.uv, three = surfaceIn.base, one = surfaceIn.alpha;
  // Each refused line has a twin that compiles, so the directive cannot be met by some other mistake. Typecheck is
  // the check (npm run typecheck); the builders also refuse at run time, which is asserted here.
  const good = [three.add(three), three.mul(one), one.mul(three), two.sub(two), one.add(1)];
  // @ts-expect-error vec3f + vec2f
  assert.throws(() => three.add(two), /vec3f \+ vec2f/);
  // @ts-expect-error vec2f * vec3f
  assert.throws(() => two.mul(three), /vec2f \* vec3f/);
  good.push(min(two, two) as never);
  // @ts-expect-error % between a vec2f and a scalar, which the portable subset refuses
  assert.throws(() => two.mod(one), /vec2f % f32/);
  good.push(two.mod(two) as never);
  // @ts-expect-error min of vec2f and vec3f
  assert.throws(() => min(two, three), /min\(vec2f, vec3f\)/);
  good.push(dot(three, three) as never);
  // @ts-expect-error dot of vec3f and vec2f
  assert.throws(() => dot(three, two), /dot\(vec3f, vec2f\)/);
  good.push(two.swizzle('y') as never);
  // @ts-expect-error a vec2f has no z
  assert.throws(() => two.swizzle('z'), /vec2f has no swizzle/);
  good.push(vec3(two, 1) as never);
  // @ts-expect-error three lanes from a vec2f and a vec2f
  assert.throws(() => vec3(two, two), /vec3f\(vec2f, vec2f\)/);
  const takes = defineFn('takes', ['vec2f'], 'f32', (p) => p.swizzle('x'));
  good.push(takes(two) as never);
  // @ts-expect-error a helper's argument type
  assert.throws(() => takes(three), /takes\(vec3f\) takes \(vec2f\)/);
  const typed: Node<'vec3f'> = three;
  // @ts-expect-error a vec2f is not a vec3f
  const wrong: Node<'vec3f'> = two;
  const output: MaterialGraph = { surface: { base: typed } };
  // @ts-expect-error base is a vec3f
  const bad: MaterialGraph = { surface: { base: two } };
  assert.throws(() => compileMaterialHook(bad), /surface output base is vec2f, not vec3f/);
  assert.ok(good.length > 0 && wrong && output);
});

test('the text is the same for the same graph, whatever order its nodes were made in', () => {
  const build = (swapped: boolean) => {
    let uv: Node<'f32'>, sum: Node<'f32'>;
    if (swapped) { sum = s.alpha.add(s.roughness); uv = s.uv.swizzle('x'); } else { uv = s.uv.swizzle('x'); sum = s.alpha.add(s.roughness); }
    return compileMaterialHook({ surface: { alpha: uv.mul(sum), roughness: sum } }).hook;
  };
  assert.deepEqual(build(false), build(true));
  assert.deepEqual(dissolveGraph().hook, dissolveGraph().hook);
  assert.match(build(false).name, /^graph-[0-9a-f]{8}$/);
});

test('a shared sub-expression is one let, also when it was built twice', () => {
  const shared = sin(s.uv.swizzle('x').mul(3));
  const again = sin(s.uv.swizzle('x').mul(3));
  const text = compileMaterialHook({ surface: { alpha: shared.mul(shared), roughness: again } }).hook.wgsl;
  assert.equal(text.match(/sin\(/g)!.length, 1);
  assert.match(text, /let g1 = sin\(s\.uv\.x \* 3\.0\);\n {2}var o = s;\n {2}o\.alpha = g1 \* g1;\n {2}o\.roughness = g1;/);
  // A label names the let, and leaves are not given one of their own.
  assert.match(compileMaterialHook({ surface: { alpha: shared.as('wave') } }).hook.wgsl, /let wave = /);
  assert.doesNotMatch(compileMaterialHook({ surface: { alpha: s.alpha.mul(s.alpha) } }).hook.wgsl, /let/);
  // A helper is emitted once for both stages that call it, before them.
  const half = defineFn('halve', ['f32'], 'f32', (x) => x.mul(0.5));
  const both = compileMaterialHook({ maxDisplacement: 1, vertex: { position: vertexIn.position.mul(half(vertexIn.time)) }, surface: { alpha: half(s.alpha) } }).hook;
  accepted(both);
  assert.equal(both.wgsl.match(/fn halve/g)!.length, 1);
  assert.ok(both.wgsl.indexOf('fn halve') < both.wgsl.indexOf('fn vertex'));
});

test('param values are not in the text; literals are', () => {
  const a = compileMaterialHook({ surface: { alpha: s.alpha.mul(param('k', 'f32', 0.2)) } });
  const b = compileMaterialHook({ surface: { alpha: s.alpha.mul(param('k', 'f32', 0.9)) } });
  assert.deepEqual(a.hook, b.hook);
  assert.deepEqual([a.values, b.values], [{ k: 0.2 }, { k: 0.9 }]);
  const literal = (v: number) => compileMaterialHook({ surface: { alpha: s.alpha.mul(v) } }).hook;
  assert.notEqual(literal(0.2).name, literal(0.9).name);
  // One name in one list is refused, so a scene gives a hook once, however many graphs compiled to it.
  assert.throws(() => registerHooks(createHookRegistry(), [a.hook, b.hook], NAMES), /is given twice/);
  // The hash covers the options, which the engine compares besides the text.
  assert.notEqual(compileMaterialHook({ castShadows: true, surface: { alpha: s.alpha } }).hook.name, compileMaterialHook({ surface: { alpha: s.alpha } }).hook.name);
});

test('cycles, scope and stage mistakes are named when the graph is compiled', () => {
  const surfaceError = (alpha: Node<'f32'>, message: RegExp): void => { assert.throws(() => compileMaterialHook({ surface: { alpha } }), message); };
  const self: (x: Node<'f32'> | number) => Node<'f32'> = defineFn('loops', ['f32'], 'f32', (x) => self(x));
  surfaceError(self(1), /cycle: loops -> loops/);
  const ping: (x: Node<'f32'> | number) => Node<'f32'> = defineFn('ping', ['f32'], 'f32', (x) => pong(x));
  const pong: (x: Node<'f32'> | number) => Node<'f32'> = defineFn('pong', ['f32'], 'f32', (x) => ping(x));
  surfaceError(ping(1), /cycle: ping -> pong -> ping/);
  surfaceError(defineFn('reads', [], 'f32', () => s.alpha)(), /function reads reads the surface input 'alpha'; pass it/);
  surfaceError(defineFn('reads', [], 'f32', () => param('k', 'f32'))(), /function reads reads param 'k'; pass it/);
  let escaped: Node<'f32'> | undefined;
  const leak = defineFn('leak', ['f32'], 'f32', (x) => { escaped = x; return x; });
  compileMaterialHook({ surface: { alpha: leak(s.alpha) } });
  surfaceError(escaped!, /argument 0 of function leak is used in surface, outside it/);
  surfaceError(vertexIn.time, /the vertex input 'time' is used in surface, which is in the surface stage/);
  surfaceError(sceneDepth(s.uv), /sceneDepthAt is used in surface; only a screen hook reads the scene/);
  const vertexError = (position: Node<'vec3f'>, message: RegExp): void => { assert.throws(() => compileMaterialHook({ maxDisplacement: 1, vertex: { position } }), message); };
  vertexError(s.base, /the surface input 'base' is used in vertex/);
  vertexError(sample('t', vertexIn.uv).swizzle('xyz'), /sample\('t'\) takes its mip level from derivatives/);
  const sampled = defineFn('sampled', ['vec2f'], 'vec4f', (uv) => sample('t', uv));
  vertexError(sampled(vertexIn.uv).swizzle('xyz'), /function sampled samples with derivatives and is called from vertex/);
  assert.throws(() => compileScreenHook({ grade: screenIn.color }), /'color' belongs to display, not to grade/);
  assert.throws(() => compileScreenHook({ grade: sample('t', screenIn.uv).swizzle('xyz') }), /a screen hook has no textures/);
  const painted = defineFn('painted', ['vec2f'], 'vec4f', (uv) => sampleLevel('t', uv));
  assert.throws(() => compileScreenHook({ grade: painted(screenIn.uv).swizzle('xyz') }), /function painted samples a texture and is called from grade/);
  assert.throws(() => compileScreenHook({ grade: attribute('n', 'vec3f') }), /a screen hook has no mesh or instance/);
  assert.throws(() => compileScreenHook({ grade: sceneColor(screenIn.uv).mul(sceneDepth(screenIn.uv)), display: screenIn.color }), /reads depth/);
  surfaceError(param('k', 'f32', 1).add(param('k', 'f32', 2)), /param k is declared twice/);
  surfaceError(param('Bad', 'f32'), /param name Bad/);
  surfaceError(s.alpha.as('g1'), /label g1/);
  surfaceError(s.alpha.as('o'), /label o/);
  surfaceError(s.alpha.add(s.roughness.as('x')).add(s.metallic.as('x')), /label x/);
  assert.throws(() => float(Number.NaN), /not a finite number/);
  assert.throws(() => compileMaterialHook({}), /a vertex or a surface output/);
  // Budgets (RFC 20): 12 floats a material, 16 a screen hook, each param within one vec4f.
  const four = (name: string) => param(name, 'vec4f').swizzle('x');
  compileMaterialHook({ surface: { alpha: four('a').add(four('b')).add(four('c')) } });
  surfaceError(four('a').add(four('b')).add(four('c')).add(param('d', 'f32')), /params take at most 12 floats; d does not fit/);
  compileScreenHook({ grade: vec3(four('a').add(four('b')).add(four('c')).add(four('d'))) });
});

// ---------------------------------------------------------------------------
// An interpreter of the emitted text, over the engine's own parse of it. It shares no code with evaluate.ts.

type V = number | boolean | number[] | { [field: string]: V };
const f = Math.fround;
const list = (v: V): number[] => (Array.isArray(v) ? v : [v as number]);
const map = (args: V[], op: (...x: number[]) => number): V => {
  const n = Math.max(...args.map((a) => list(a).length));
  const out = Array.from({ length: n }, (_, i) => f(op(...args.map((a) => list(a)[list(a).length > 1 ? i : 0]))));
  return n === 1 ? out[0] : out;
};
const sum = (v: V): number => list(v).reduce((t, x) => f(t + x), 0);
const builtin: Record<string, (...a: V[]) => V> = {
  abs: (a) => map([a], Math.abs), floor: (a) => map([a], Math.floor), fract: (a) => map([a], (x) => x - Math.floor(x)),
  ceil: (a) => map([a], Math.ceil), exp: (a) => map([a], Math.exp), log: (a) => map([a], Math.log),
  saturate: (a) => map([a], (x) => Math.max(0, Math.min(x, 1))), pow: (a, b) => map([a, b], (x, y) => x ** y),
  distance: (a, b) => builtin.length(map([a, b], (x, y) => x - y)),
  sin: (a) => map([a], Math.sin), cos: (a) => map([a], Math.cos), sqrt: (a) => map([a], Math.sqrt),
  min: (a, b) => map([a, b], Math.min), max: (a, b) => map([a, b], Math.max),
  step: (e, x) => map([e, x], (p, q) => Number(p <= q)), clamp: (x, l, h) => map([x, l, h], (p, q, r) => Math.min(r, Math.max(q, p))),
  mix: (a, b, t) => map([map([a, map([t], (x) => 1 - x)], (x, y) => x * y), map([b, t], (x, y) => x * y)], (x, y) => x + y),
  smoothstep: (l, h, x) => {
    const t = map([map([map([x, l], (p, q) => p - q), map([h, l], (p, q) => p - q)], (p, q) => p / q)], (p) => Math.min(1, Math.max(0, p)));
    return map([map([t, t], (p, q) => p * q), map([t], (p) => 3 - f(2 * p))], (p, q) => p * q);
  },
  dot: (a, b) => sum(map([a, b], (x, y) => x * y)),
  length: (a) => f(Math.sqrt(sum(map([a, a], (x, y) => x * y)))),
  normalize: (a) => { const l = builtin.length(a); return map([a, l], (x, y) => x / y); },
  cross: (a, b) => { const [x, y, z] = list(a), [p, q, r] = list(b); return [f(f(y * r) - f(z * q)), f(f(z * p) - f(x * r)), f(f(x * q) - f(y * p))]; },
  select: (no, yes, c) => (c ? yes : no),
};
const binary = (op: string, l: V, r: V): V => {
  if (op === '<') return (l as number) < (r as number);
  if (op === '>') return (l as number) > (r as number);
  const ops: Record<string, (x: number, y: number) => number> = { '+': (x, y) => x + y, '-': (x, y) => x - y, '*': (x, y) => x * y, '/': (x, y) => x / y, '%': (x, y) => x - f(y * Math.trunc(f(x / y))) };
  return map([l, r], ops[op]);
};

function run(fn: FnDecl, args: V[]): V {
  const names = new Map<string, V>(fn.params.map((p, i) => [p.name, structuredClone(args[i])]));
  const value = (e: Expr): V => {
    switch (e.kind) {
      case 'lit': return f(Number(e.text));
      case 'ident': { const v = names.get(e.name); assert.ok(v !== undefined, `unbound ${e.name}`); return v; }
      case 'unary': return map([value(e.e)], (x) => -x);
      case 'binary': return binary(e.op, value(e.l), value(e.r));
      case 'member': {
        const base = value(e.e);
        if (!e.swizzle) return (base as { [field: string]: V })[e.name];
        const out = [...e.name].map((c) => list(base)['xyzw'.indexOf(c)]);
        return out.length === 1 ? out[0] : out;
      }
      case 'call': {
        const a = e.args.map(value);
        if (e.target === 'function') return run(e.fn!, a);
        if (e.target === 'construct') {
          const t: WType = e.type;
          if (t.k === 'struct') return Object.fromEntries(t.fields.map((field, i) => [field.name, a[i]]));
          assert.equal(t.k, 'vec');
          const flat = a.flatMap(list);
          return flat.length === 1 ? Array<number>((t as { n: number }).n).fill(flat[0]) : flat;
        }
        assert.ok(builtin[e.name], `no builtin ${e.name}`);
        return builtin[e.name](...a);
      }
      default: return assert.fail(e.kind);
    }
  };
  let result: V | undefined;
  const exec = (st: Stmt): void => {
    if (result !== undefined) return;
    switch (st.kind) {
      case 'block': st.body.forEach(exec); break;
      case 'decl': names.set(st.decl.name, structuredClone(value(st.decl.init!))); break;
      case 'return': result = value(st.e!); break;
      case 'if': if (value(st.cond)) exec(st.then); else if (st.else) exec(st.else); break;
      case 'assign': {
        const lhs = st.lhs!;
        const next = st.op === '=' ? value(st.rhs) : binary(st.op[0], value(lhs), value(st.rhs));
        if (lhs.kind === 'ident') { names.set(lhs.name, next); break; }
        assert.equal(lhs.kind, 'member');
        const member = lhs as Extract<Expr, { kind: 'member' }>, target = value(member.e);
        if (member.swizzle) (target as number[])['xyzw'.indexOf(member.name)] = next as number;
        else (target as { [field: string]: V })[member.name] = next;
        break;
      }
      default: assert.fail(st.kind);
    }
  };
  exec(fn.body);
  return result!;
}
const functionOf = (module: ReturnType<typeof accepted>, name: string): FnDecl =>
  module.decls.find((d): d is FnDecl => d.kind === 'fn' && !d.env && d.name === name)!;

function close(a: V | Value, b: V | Value, what: string): void {
  const x = list(a as V), y = list(b as V);
  assert.equal(x.length, y.length, what);
  x.forEach((v, i) => assert.ok(Object.is(v, y[i]) || Math.abs(v - y[i]) <= 1e-4 * Math.max(1, Math.abs(v)), `${what}: ${x} against ${y}`));
}

/** xorshift32, so a failure repeats. */
function random(seed: number): () => number {
  let x = seed | 0 || 1;
  return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 2 ** 32; };
}

/** A random surface graph over every node kind the CPU can read, its operands often reused. */
function randomGraph(next: () => number) {
  const int = (n: number): number => Math.floor(next() * n);
  const constant = (): number => (int(41) - 20) / 8;
  const pool: Record<NumType, Node[]> = {
    f32: [s.alpha, s.roughness, s.time, param('pa', 'f32', 0.3)], vec2f: [s.uv],
    vec3f: [s.base, s.world, s.normal, param('pb', 'vec3f', [1, 2, 3])], vec4f: [],
  };
  const helper = defineFn('helper', ['vec3f', 'f32'], 'vec3f', (v, k) => v.mul(k).add(fract(v)));
  const pick = <T extends NumType>(t: T, depth: number): Node<T> => {
    if (depth <= 0 || next() < 0.25) {
      if (pool[t].length > 0 && next() < 0.85) return pool[t][int(pool[t].length)] as Node<T>;
      if (t === 'f32') return float(constant()) as Node<T>;
      if (t === 'vec4f') return vec4(pick('vec3f', 0), pick('f32', 0)) as Node<T>;
      return pool[t][int(pool[t].length)] as Node<T>;
    }
    const d = depth - 1;
    let out: Node;
    const kind = int(t === 'f32' ? 12 : t === 'vec3f' ? 11 : 9);
    const a = pick(t, d), b = pick(t, d);
    switch (kind) {
      case 0: out = a.add(b); break;
      case 1: out = a.sub(pick('f32', d)); break;
      case 2: {
        const splat = (v: number): Node<T> => (t === 'f32' ? float(v) : t === 'vec2f' ? vec2(v) : t === 'vec3f' ? vec3(v) : vec4(v)) as Node<T>;
        out = clamp(a.mul(b), splat(-8), splat(8));
        break;
      }
      case 3: out = a.div(abs(pick('f32', d)).add(1)); break;
      case 4: out = [sin, cos, fract, floor, abs][int(5)](a); break;
      case 5: out = sqrt(abs(a)); break;
      case 6: out = [min, max][int(2)](a, b); break;
      case 7: out = mix(a, b, fract(pick('f32', d))); break;
      case 8: out = select(a, b, pick('f32', d).lt(pick('f32', d))); break;
      case 9:
        if (t === 'f32') out = dot(pick('vec3f', d), pick('vec3f', d));
        else out = cross(pick('vec3f', d), pick('vec3f', d));
        break;
      case 10:
        if (t === 'f32') out = length(pick('vec2f', d));
        else out = helper(pick('vec3f', d), pick('f32', d));
        break;
      default: out = smoothstep(float(-1), 1, pick('f32', d)).add(step(0.25, pick('f32', d))); break;
    }
    if (next() < 0.1) out = (out as Node<'f32'>).neg();
    if (next() < 0.1) {
      const x = out as Node<'f32'>;
      out = [
        () => x.mod(abs(pick(t, d) as Node<'f32'>).add((t === 'f32' ? float(1) : t === 'vec2f' ? vec2(1) : t === 'vec3f' ? vec3(1) : vec4(1)) as Node<'f32'>)), () => ceil(x), () => saturate(x), () => exp(fract(x)), () => log(abs(x).add(1)),
        () => pow(abs(x as Node<NumType>).add(1), fract(pick(t, d))) as Node<'f32'>,
      ][int(6)]();
    }
    if (t === 'f32' && next() < 0.05) out = distance(pick('vec3f', d), pick('vec3f', d));
    // Now and then a value goes through another width, and back.
    if (next() < 0.15) {
      if (t === 'vec2f') out = pick('vec3f', d).swizzle('zx');
      else if (t === 'vec3f') out = next() < 0.5 ? vec3(pick('vec2f', d), pick('f32', d)) : normalize(pick('vec3f', d).add(vec3(9)));
      else if (t === 'f32') out = pick('vec3f', d).swizzle('y');
    }
    if (t === 'vec4f' && next() < 0.5) out = vec4(pick('vec3f', d), pick('f32', d));
    pool[t].push(out);
    return out as Node<T>;
  };
  return { base: pick('vec3f', 5), alpha: pick('f32', 5), emissive: pick('vec3f', 4).add(pick('vec4f', 3).swizzle('wzy')) };
}

test('random graphs: the CPU reading agrees with the emitted text', () => {
  let lets = 0, helpers = 0, total = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const next = random(seed * 2654435761);
    const outputs = randomGraph(next);
    const { hook } = compileMaterialHook({ surface: outputs });
    assert.deepEqual(compileMaterialHook({ surface: outputs }).hook, hook);
    const module = accepted(hook);
    total += hook.wgsl.length;
    lets += hook.wgsl.match(/\blet\b/g)?.length ?? 0;
    helpers += hook.wgsl.includes('fn helper') ? 1 : 0;
    const vector = (n: number): number[] => Array.from({ length: n }, () => f(next() * 4 - 2));
    const fields: { [field: string]: V } = {
      alpha: f(next()), roughness: f(next()), time: f(next() * 8), uv: vector(2), base: vector(3), world: vector(3), normal: vector(3),
      emissive: vector(3), params: { pa: f(next()), pb: vector(3) },
    };
    const result = run(functionOf(module, 'surface'), [fields]) as { [field: string]: V };
    const inputs = { input: (_: string, name: string) => fields[name] as Value, param: (name: string) => (fields.params as { [k: string]: Value })[name] };
    for (const [name, node] of Object.entries(outputs)) close(evaluate(node, inputs), result[name], `seed ${seed} ${name}\n${hook.wgsl}`);
  }
  assert.ok(lets > 300 && helpers > 30, `the graphs reached lets (${lets}) and helpers (${helpers}), ${total} characters`);
});

test('the three graphs and their handwritten hooks compute the same values', () => {
  const next = random(77);
  const vector = (n: number): number[] => Array.from({ length: n }, () => f(next()));
  const pair = (graph: HookDesc, hand: HookDesc, name: string, input: () => { [field: string]: V }, outputs: string[]): void => {
    const a = functionOf(accepted(graph), name), b = functionOf(accepted(hand), name);
    for (let i = 0; i < 200; i++) {
      const fields = input();
      const x = run(a, [fields]) as { [field: string]: V }, y = run(b, [fields]) as { [field: string]: V };
      for (const o of outputs) close(x[o], y[o], `${hand.name} ${o}`);
    }
  };
  pair(dissolveGraph().hook, DISSOLVE_HAND, 'surface', () => ({
    uv: vector(2), alpha: 1, emissive: vector(3), params: { scale: 7, amount: f(next()), width: 0.08, glow: [3, 1.2, 0.2] },
  }), ['alpha', 'emissive']);
  pair(windGraph().hook, WIND_HAND, 'vertex', () => ({
    position: vector(3), normal: vector(3), tangent: vector(3), uv: vector(2), time: f(next() * 10), user: vector(3), params: { speed: 2.5, strength: 0.35 },
  }), ['position', 'normal', 'tangent']);
  const graph = acceptedScreen(vignetteGraph().hook), hand = acceptedScreen(VIGNETTE_HAND);
  for (let i = 0; i < 200; i++) {
    const c = { uv: vector(2), size: [320, 240], params: { saturation: f(next()), tint: vector(3), strength: f(next()) } };
    const colour = vector(3);
    for (const name of ['grade', 'display']) close(run(functionOf(graph, name), [c, colour]), run(functionOf(hand, name), [c, colour]), name);
  }
});
