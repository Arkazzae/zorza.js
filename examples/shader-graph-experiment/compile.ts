// From shader graph nodes (nodes.ts) to portable hook text (RFC 20 rung 1). The result is a plain HookDesc or
// ScreenHookDesc, which SceneOptions takes and the engine checks as it checks handwritten text. The text depends on
// the graph's shape only: not on param values, and not on the order in which nodes were constructed.

import type { HookDesc, HookParamType, ScreenHookDesc } from '../../src/render/hook-core.ts';
import { graphError, Node, widthOf, type FnDef, type ParamValue, type Stage, type ValueType } from './nodes.ts';

/** What a vertex graph writes (VertexHookOut); an output left out passes the input through. */
export interface VertexOutputs {
  readonly position: Node<'vec3f'>;
  readonly normal?: Node<'vec3f'>;
  readonly tangent?: Node<'vec3f'>;
}
/** The fields of SurfaceHookIn a surface graph replaces. */
export interface SurfaceOutputs {
  readonly base?: Node<'vec3f'>;
  readonly alpha?: Node<'f32'>;
  readonly normal?: Node<'vec3f'>;
  readonly roughness?: Node<'f32'>;
  readonly metallic?: Node<'f32'>;
  readonly occlusion?: Node<'f32'>;
  readonly emissive?: Node<'vec3f'>;
}
/** One material hook: a vertex graph, a surface graph or both, with the HookDesc options a graph cannot derive. */
export interface MaterialGraph {
  readonly vertex?: VertexOutputs;
  readonly surface?: SurfaceOutputs;
  /** HookDesc.maxDisplacement: a graph cannot bound its own movement, as params and time are open. */
  readonly maxDisplacement?: number;
  readonly castShadows?: boolean;
}
/** One screen hook: each output becomes the function of its name. */
export interface ScreenGraph {
  readonly distort?: Node<'vec2f'>;
  readonly grade?: Node<'vec3f'>;
  readonly display?: Node<'vec3f'>;
}

export interface Compiled<D> {
  /** Named after a hash of everything else in it, so equal graphs give one name and share its pipelines. */
  readonly hook: D;
  /** The starting values of the params that have one. */
  readonly values: Record<string, ParamValue>;
}

/** The param floats of a material's block and of a screen hook's (RFC 20 hard budgets). */
const MATERIAL_FLOATS = 12, SCREEN_FLOATS = 16;
const NAME = /^[a-z][A-Za-z0-9]{0,31}$/;
/** Names the emitter gives its own lets. */
const TEMPORARY = /^g[0-9]+$/;

interface Entry {
  readonly node: Node;
  readonly args: readonly Entry[];
  label: string | undefined;
  uses: number;
  text: string;
}

/** What the module being built has collected. */
interface Module {
  readonly floats: number;
  readonly params: Map<string, { type: HookParamType; value: ParamValue | undefined }>;
  readonly attributes: Map<string, HookParamType>;
  readonly fields: Map<string, HookParamType>;
  readonly textures: Set<string>;
  readonly helpers: string[];
  /** Built helper functions: what each needs of the stage that calls it. */
  readonly built: Map<FnDef, { readonly implicit: boolean; readonly scene: boolean; readonly textures: boolean }>;
  readonly names: Map<string, FnDef>;
  /** Functions whose bodies are being built, for naming a cycle. */
  readonly building: FnDef[];
  depth: boolean;
}

interface Scope {
  readonly stage: Stage | null;
  /** The entry function ('vertex', 'surface', 'distort', …) or helper. */
  readonly where: string;
  readonly fn: FnDef | null;
  readonly needs: { implicit: boolean; scene: boolean; textures: boolean };
}

const floatText = (v: number): string => {
  let text = String(v);
  if (!/[.e]/.test(text)) text += '.0';
  return v < 0 || Object.is(v, -0) ? `(${text})` : text;
};

function declare(map: Map<string, HookParamType>, what: string, name: string, type: ValueType): void {
  const known = map.get(name);
  if (known !== undefined && known !== type) graphError(`${what} ${name} is used as ${known} and as ${type}`);
  if (type === 'bool') graphError(`${what} ${name} cannot be a bool`);
  map.set(name, type);
}

/** Checks a node against its scope and notes what it declares; returns what tells it apart from its siblings. */
function visit(node: Node, scope: Scope, m: Module): string {
  const d = node.data;
  const inFn = (what: string): void => {
    if (scope.fn !== null) graphError(`function ${scope.fn.name} reads ${what}; pass it as an argument`);
  };
  switch (d.op) {
    case 'const': return floatText(d.value);
    case 'input':
      inFn(`the ${d.stage} input '${d.name}'`);
      if (d.stage !== scope.stage) graphError(`the ${d.stage} input '${d.name}' is used in ${scope.where}, which is in the ${scope.stage} stage`);
      if (d.only !== undefined && d.only !== scope.where) graphError(`'${d.name}' belongs to ${d.only}, not to ${scope.where}`);
      return d.name;
    case 'param': {
      inFn(`param '${d.name}'`);
      if (!NAME.test(d.name)) graphError(`param name ${d.name} is not a lower-case letter and up to 31 letters or digits`);
      const known = m.params.get(d.name);
      if (known === undefined) {
        if (node.type === 'bool') graphError(`param ${d.name} cannot be a bool`);
        m.params.set(d.name, { type: node.type, value: d.value });
      } else if (known.type !== node.type || String(known.value) !== String(d.value)) {
        graphError(`param ${d.name} is declared twice with another type or value`);
      }
      return d.name;
    }
    case 'attribute': case 'field':
      inFn(`the ${d.op} '${d.name}'`);
      if (scope.stage === 'screen') graphError(`${d.op} '${d.name}' is used in ${scope.where}: a screen hook has no mesh or instance`);
      declare(d.op === 'attribute' ? m.attributes : m.fields, d.op, d.name, node.type);
      return d.name;
    case 'arg':
      if (scope.fn !== d.fn) graphError(`argument ${d.index} of function ${d.fn.name} is used in ${scope.where}, outside it`);
      return String(d.index);
    case 'sample':
      if (scope.stage === 'screen') graphError(`texture '${d.texture}' is sampled in ${scope.where}: a screen hook has no textures`);
      if (!d.level) {
        if (scope.stage === 'vertex') graphError(`sample('${d.texture}') takes its mip level from derivatives, which ${scope.where} has none of; use sampleLevel`);
        scope.needs.implicit = true;
      }
      if (!NAME.test(d.texture) || TEMPORARY.test(d.texture)) graphError(`texture name ${d.texture} is not usable`);
      m.textures.add(d.texture);
      scope.needs.textures = true;
      return `${d.texture}${d.level}`;
    case 'scene':
      if (scope.stage !== null && scope.stage !== 'screen') graphError(`${d.name} is used in ${scope.where}; only a screen hook reads the scene`);
      scope.needs.scene = true;
      if (d.name !== 'sceneColorAt') m.depth = true;
      return d.name;
    case 'call': {
      const needs = build(d.fn, m);
      if (needs.implicit && scope.stage === 'vertex') graphError(`function ${d.fn.name} samples with derivatives and is called from ${scope.where}`);
      if (needs.scene && scope.stage !== 'screen' && scope.stage !== null) graphError(`function ${d.fn.name} reads the scene and is called from ${scope.where}`);
      if (needs.textures && scope.stage === 'screen') graphError(`function ${d.fn.name} samples a texture and is called from ${scope.where}: a screen hook has no textures`);
      scope.needs.implicit ||= needs.implicit;
      scope.needs.textures ||= needs.textures;
      scope.needs.scene ||= needs.scene;
      return d.fn.name;
    }
    case 'binary': return d.symbol;
    case 'builtin': return d.name;
    case 'swizzle': return d.lanes;
    case 'neg': case 'construct': return '';
  }
}

/** Emits a helper function once. Its body is checked without a stage: each caller checks what it needs. */
function build(fn: FnDef, m: Module): { implicit: boolean; scene: boolean; textures: boolean } {
  const done = m.built.get(fn);
  if (done !== undefined) return done;
  const cycle = m.building.indexOf(fn);
  if (cycle >= 0) graphError(`cycle: ${[...m.building.slice(cycle), fn].map((f) => f.name).join(' -> ')}; WGSL has no recursion`);
  if (!NAME.test(fn.name) || TEMPORARY.test(fn.name) || ['vertex', 'surface', 'light', 'distort', 'grade', 'display'].includes(fn.name)) {
    graphError(`function name ${fn.name} is not usable`);
  }
  if ((m.names.get(fn.name) ?? fn) !== fn) graphError(`two functions are named ${fn.name}`);
  m.names.set(fn.name, fn);
  m.building.push(fn);
  const args = fn.params.map((type, index) => new Node(type, { op: 'arg', fn, index }));
  const result = fn.body(...args);
  if (result.type !== fn.returns) graphError(`function ${fn.name} returns ${result.type}, not ${fn.returns}`);
  const needs = { implicit: false, scene: false, textures: false };
  const body = emit([result], { stage: null, where: `function ${fn.name}`, fn, needs }, m);
  m.building.pop();
  m.built.set(fn, needs);
  m.helpers.push(`fn ${fn.name}(${fn.params.map((t, i) => `a${i}: ${t}`).join(', ')}) -> ${fn.returns} {\n${body.lets}  return ${body.results[0]};\n}\n`);
  return needs;
}

const SIMPLE: ReadonlySet<string> = new Set(['const', 'input', 'param', 'attribute', 'field', 'arg']);
const isSimple = (e: Entry): boolean => SIMPLE.has(e.node.data.op) || (e.node.data.op === 'swizzle' && isSimple(e.args[0]));

function expression(e: Entry, prefix: string): string {
  const d = e.node.data;
  // An operand that is itself an operator keeps its parentheses, so the graph's order is the order of evaluation.
  const operand = (a: Entry): string => (a.text !== '' ? a.text : a.node.data.op === 'binary' || a.node.data.op === 'neg' ? `(${expression(a, prefix)})` : expression(a, prefix));
  const list = (): string => e.args.map((a) => (a.text !== '' ? a.text : expression(a, prefix))).join(', ');
  switch (d.op) {
    case 'const': return floatText(d.value);
    case 'input': return d.only !== undefined ? d.name : `${prefix}.${d.name}`;
    case 'param': return `${prefix}.params.${d.name}`;
    case 'attribute': return `${prefix}.attributes.${d.name}`;
    case 'field': return `${prefix}.instance.${d.name}`;
    case 'arg': return `a${d.index}`;
    case 'binary': return `${operand(e.args[0])} ${d.symbol} ${operand(e.args[1])}`;
    case 'neg': return `-${operand(e.args[0])}`;
    case 'builtin': return `${d.name}(${list()})`;
    case 'construct': return `${e.node.type}(${list()})`;
    case 'swizzle': {
      const a = e.args[0];
      // A literal or an operator needs parentheses before a member access.
      return `${operand(a)}.${d.lanes}`;
    }
    case 'sample': return d.level
      ? `textureSampleLevel(${d.texture}, hookSampler, ${list()})`
      : `textureSample(${d.texture}, hookSampler, ${list()})`;
    case 'scene': return `${d.name}(${list()})`;
    case 'call': return `${d.fn.name}(${list()})`;
  }
}

/** The lets and result expressions of one function. Structurally equal nodes are one value. */
function emit(roots: readonly Node[], scope: Scope, m: Module): { lets: string; results: string[] } {
  const seen = new Map<Node, Entry>(), byKey = new Map<string, Entry>(), ids = new Map<Entry, number>(), order: Entry[] = [];
  const intern = (node: Node): Entry => {
    let entry = seen.get(node);
    if (entry === undefined) {
      const own = visit(node, scope, m);
      const args = node.args.map(intern);
      const key = `${node.data.op}|${node.type}|${own}|${args.map((a) => ids.get(a)).join(',')}`;
      entry = byKey.get(key);
      if (entry === undefined) {
        entry = { node, args, label: undefined, uses: 0, text: '' };
        ids.set(entry, order.length);
        byKey.set(key, entry);
        order.push(entry);
        for (const a of args) a.uses++;
      }
      seen.set(node, entry);
    }
    entry.label ??= node.label;
    return entry;
  };
  const results = roots.map(intern);
  for (const r of results) r.uses++;
  const prefix = scope.stage === 'vertex' ? 'v' : scope.stage === 'surface' ? 's' : 'c';
  const taken = new Set<string>(['o', prefix, 'hdr', 'color', ...m.textures, ...m.names.keys()]);
  let lets = '', temporaries = 0;
  // `order` lists a value after its operands, so each let follows what it reads.
  for (const e of order) {
    if (e.label === undefined && (e.uses < 2 || isSimple(e))) continue;
    let name = e.label;
    if (name === undefined) name = `g${++temporaries}`;
    else if (!NAME.test(name) || TEMPORARY.test(name) || /^a[0-9]+$/.test(name) || taken.has(name)) {
      graphError(`label ${name} in ${scope.where} is taken or not a lower-case name`);
    }
    taken.add(name);
    lets += `  let ${name} = ${expression(e, prefix)};\n`;
    e.text = name;
  }
  return { lets, results: results.map((r) => (r.text !== '' ? r.text : expression(r, prefix))) };
}

function newModule(floats: number): Module {
  return {
    floats, params: new Map(), attributes: new Map(), fields: new Map(), textures: new Set(), helpers: [],
    built: new Map(), names: new Map(), building: [], depth: false,
  };
}

const entry = (stage: Stage, where: string): Scope => ({ stage, where, fn: null, needs: { implicit: false, scene: false, textures: false } });

/** The params in declaration order, refused past the block the engine packs them into (each within one vec4f). */
function paramsOf(m: Module): { params: Record<string, HookParamType>; values: Record<string, ParamValue> } | null {
  if (m.params.size === 0) return null;
  const params: Record<string, HookParamType> = {}, values: Record<string, ParamValue> = {};
  let at = 0;
  for (const [name, p] of m.params) {
    const width = widthOf(p.type);
    if ((at & 3) + width > 4) at = (at + 3) & ~3;
    at += width;
    if (at > m.floats) graphError(`params take at most ${m.floats} floats; ${name} does not fit`);
    params[name] = p.type;
    if (p.value !== undefined) values[name] = p.value;
  }
  return { params, values };
}

/** FNV-1a, 32 bits: two different hooks under one name would be refused by the engine, not confused. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Compiles a material graph; throws an Error starting `shader graph:` for a cycle, scope, stage, type or budget mistake. */
export function compileMaterialHook(graph: MaterialGraph): Compiled<HookDesc> {
  const m = newModule(MATERIAL_FLOATS);
  const functions: string[] = [];
  const { vertex, surface } = graph;
  if (vertex === undefined && surface === undefined) graphError('a material graph has a vertex or a surface output');
  if (vertex !== undefined) {
    const given = [vertex.position, vertex.normal, vertex.tangent];
    const roots = given.filter((n): n is Node<'vec3f'> => n !== undefined);
    for (const r of roots) if (r.type !== 'vec3f') graphError(`a vertex output is ${r.type}, not vec3f`);
    const body = emit(roots, entry('vertex', 'vertex'), m);
    let next = 0;
    const [position, normal, tangent] = given.map((n, i) => (n === undefined ? `v.${['position', 'normal', 'tangent'][i]}` : body.results[next++]));
    functions.push(`fn vertex(v: VertexHookIn) -> VertexHookOut {\n${body.lets}  return VertexHookOut(${position}, ${normal}, ${tangent});\n}\n`);
  }
  if (surface !== undefined) {
    const fields = (['base', 'alpha', 'normal', 'roughness', 'metallic', 'occlusion', 'emissive'] as const).filter((f) => surface[f] !== undefined);
    if (fields.length === 0) graphError('the surface graph has no output');
    for (const f of fields) {
      const want = f === 'base' || f === 'normal' || f === 'emissive' ? 'vec3f' : 'f32';
      if (surface[f]!.type !== want) graphError(`surface output ${f} is ${surface[f]!.type}, not ${want}`);
    }
    const body = emit(fields.map((f) => surface[f]!), entry('surface', 'surface'), m);
    functions.push(`fn surface(s: SurfaceHookIn) -> SurfaceHookIn {\n${body.lets}  var o = s;\n${fields.map((f, i) => `  o.${f} = ${body.results[i]};\n`).join('')}  return o;\n}\n`);
  }
  const p = paramsOf(m);
  const options: Omit<HookDesc, 'name'> = {
    wgsl: [...m.helpers, ...functions].join(''),
    ...(graph.maxDisplacement !== undefined ? { maxDisplacement: graph.maxDisplacement } : {}),
    ...(graph.castShadows !== undefined ? { castShadows: graph.castShadows } : {}),
    ...(p ? { params: p.params } : {}),
    ...(m.attributes.size > 0 ? { attributes: Object.fromEntries(m.attributes) } : {}),
    ...(m.fields.size > 0 ? { instance: Object.fromEntries(m.fields) } : {}),
    ...(m.textures.size > 0 ? { textures: [...m.textures] } : {}),
  };
  return { hook: { name: `graph-${hash(JSON.stringify(options))}`, ...options }, values: p?.values ?? {} };
}

/** Compiles a screen graph; throws as compileMaterialHook does. */
export function compileScreenHook(graph: ScreenGraph): Compiled<ScreenHookDesc> {
  const m = newModule(SCREEN_FLOATS);
  const functions: string[] = [];
  const stages = [
    ['distort', 'vec2f', ''], ['grade', 'vec3f', ', hdr: vec3f'], ['display', 'vec3f', ', color: vec3f'],
  ] as const;
  for (const [stage, returns, extra] of stages) {
    const root = graph[stage];
    if (root === undefined) continue;
    if (root.type !== returns) graphError(`screen output ${stage} is ${root.type}, not ${returns}`);
    const body = emit([root], entry('screen', stage), m);
    functions.push(`fn ${stage}(c: ScreenHookIn${extra}) -> ${returns} {\n${body.lets}  return ${body.results[0]};\n}\n`);
  }
  if (functions.length === 0) graphError('a screen graph has a distort, grade or display output');
  if (m.depth && graph.display !== undefined) graphError('a screen hook that reads depth runs before tone mapping, so it has no display output');
  const p = paramsOf(m);
  const options: Omit<ScreenHookDesc, 'name'> = {
    wgsl: [...m.helpers, ...functions].join(''),
    ...(p ? { params: p.params } : {}),
    ...(m.depth ? { depth: true } : {}),
  };
  return { hook: { name: `graph-${hash(JSON.stringify(options))}`, ...options }, values: p?.values ?? {} };
}
