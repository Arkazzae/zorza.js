// The plan of a scene's compute passes (zorzajs/compute), made once by createCompute for both backends: buffer
// layouts after WGSL's host-shareable rules (W3C WGSL, "Memory Layout", the storage address space, which is std430's),
// every pass checked against the budgets, the order frame passes run in, and the WGSL module of each. No GPU objects.
//
// Order: a pass that only reads a buffer runs after every frame pass that writes it. Two frame passes writing one
// buffer must be ordered through `after` (directly or through others), else what is left depends on an order nobody
// declared, and the plan refuses it. A cycle is refused.

import { fail } from '../core/assert.ts';
import { RESERVED_WORDS } from '../gpu/hooks/glsl-reserved.ts';
import type { HookParam } from './hook-core.ts';
import { writeFieldValue } from './instance-fields.ts';
import { packNamedFloats } from './named-floats.ts';
import type {
  ComputeAccess, ComputeBufferDesc, ComputeCpu, ComputeDesc, ComputeFields, ComputeFieldType, ComputeLayout,
  ComputeLeaf, ComputePassDesc, ComputeScalarType,
} from './compute-types.ts';

/** Storage buffers a pass may bind: the hook budgets' cap per shader stage (docs/design/20-custom-shaders.md). */
export const MAX_PASS_BUFFERS = 8;
/** Floats of a pass's parameters, as a screen hook's. */
export const COMPUTE_PARAM_FLOATS = 16;
/** Frame passes: each has a timestamp pair, and the timer's mask has a bit a pass. */
export const MAX_FRAME_PASSES = 32;

/** The device limits a pass is checked against (GPUSupportedLimits; absent ones take WebGPU's defaults). */
export interface ComputeLimits {
  readonly maxStorageBuffersPerShaderStage?: number;
  readonly maxStorageBufferBindingSize?: number;
  readonly maxBufferSize?: number;
  readonly maxComputeWorkgroupSizeX?: number;
  readonly maxComputeInvocationsPerWorkgroup?: number;
  readonly maxComputeWorkgroupsPerDimension?: number;
}

export interface PlannedBuffer {
  readonly name: string;
  readonly layout: ComputeLayout;
  /** stride × count. */
  readonly bytes: number;
  /** The WGSL structs of one element, `<name>_element` last. */
  readonly wgsl: string;
  /** The initial bytes. */
  readonly data: ArrayBuffer;
}

export interface PlannedPass {
  readonly name: string;
  /** In binding order: binding 1 + index. */
  readonly buffers: readonly { readonly buffer: PlannedBuffer; readonly access: ComputeAccess }[];
  readonly params: readonly HookParam[];
  /** vec4s of parameter values. */
  readonly blocks: number;
  /** Their initial values, blocks × 4 floats. */
  readonly values: Float32Array;
  readonly workgroupSize: number;
  dispatch: number;
  /** The largest dispatch the device takes at this workgroup size. */
  readonly maxDispatch: number;
  readonly manual: boolean;
  readonly compat: 'refuse' | 'skip' | ComputeCpu;
  /** The module's text, and the lines before the game's body in it. */
  readonly code: string;
  readonly bodyLine: number;
}

export interface ComputePlan {
  readonly buffers: ReadonlyMap<string, PlannedBuffer>;
  readonly passes: ReadonlyMap<string, PlannedPass>;
  /** The frame passes in the order they run. */
  readonly frame: readonly PlannedPass[];
}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** A compute body is never translated to GLSL, so only WGSL keeps words from it. */
const WGSL_ONLY = { wgsl: RESERVED_WORDS.wgsl, glsl: (): boolean => false };
const PASS_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** [alignment, size, components] of each type. */
const TYPES: Readonly<Record<ComputeScalarType, readonly [number, number, number]>> = {
  f32: [4, 4, 1], u32: [4, 4, 1], i32: [4, 4, 1],
  vec2f: [8, 8, 2], vec3f: [16, 12, 3], vec4f: [16, 16, 4],
  vec2u: [8, 8, 2], vec3u: [16, 12, 3], vec4u: [16, 16, 4],
  vec2i: [8, 8, 2], vec3i: [16, 12, 3], vec4i: [16, 16, 4],
  mat4x4f: [16, 64, 16],
};

const roundUp = (align: number, n: number): number => Math.ceil(n / align) * align;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkName(where: string, what: string, name: unknown): asserts name is string {
  if (typeof name !== 'string' || !NAME.test(name)) fail(`${where}: ${what} '${String(name)}' is not a letter followed by up to 63 letters, digits or _`);
  if (RESERVED_WORDS.wgsl.has(name)) fail(`${where}: ${what} '${name}' is a word WGSL reserves`);
  if (name.startsWith('zorza') || name.startsWith('Compute') || name === 'compute') fail(`${where}: ${what} '${name}' is a name of the engine's compute module`);
}

interface TypeLayout {
  readonly align: number;
  readonly size: number;
  readonly wgsl: string;
  readonly leaves: readonly [path: string, leaf: ComputeLeaf][];
}

/** Lays out `type`; a struct it holds is named `name` and its declaration appended to `structs`, inner ones first. */
function layoutType(where: string, name: string, type: ComputeFieldType, structs: string[]): TypeLayout {
  if (typeof type === 'string') {
    if (!Object.hasOwn(TYPES, type)) fail(`${where}: '${type}' is not a field type (${Object.keys(TYPES).join(', ')})`);
    const [align, size] = TYPES[type];
    return { align, size, wgsl: type, leaves: [['', { offset: 0, type, arrays: [] }]] };
  }
  if (Array.isArray(type)) {
    const [element, length] = type as readonly [ComputeFieldType, number];
    if (type.length !== 2 || !Number.isInteger(length) || length < 1) fail(`${where}: an array is [type, length] with a whole length of 1 or more`);
    const e = layoutType(where, name, element, structs);
    const stride = roundUp(e.align, e.size);
    return {
      align: e.align, size: stride * length, wgsl: `array<${e.wgsl}, ${length}>`,
      leaves: e.leaves.map(([path, l]) => [path, { offset: l.offset, type: l.type, arrays: [{ length, stride }, ...l.arrays] }]),
    };
  }
  if (!isRecord(type) || Object.keys(type).length === 0) fail(`${where}: a struct needs at least one field`);
  let end = 0, align = 4;
  const lines: string[] = [], leaves: [string, ComputeLeaf][] = [];
  for (const [field, t] of Object.entries(type as ComputeFields)) {
    checkName(where, 'field', field);
    const f = layoutType(`${where}.${field}`, `${name}_${field}`, t, structs);
    const offset = roundUp(f.align, end);
    end = offset + f.size;
    align = Math.max(align, f.align);
    lines.push(`  ${field}: ${f.wgsl},`);
    for (const [path, l] of f.leaves) leaves.push([path === '' ? field : `${field}.${path}`, { offset: offset + l.offset, type: l.type, arrays: l.arrays }]);
  }
  structs.push(`struct ${name} {\n${lines.join('\n')}\n}\n`);
  return { align, size: roundUp(align, end), wgsl: name, leaves };
}

/** Writes `values` for one leaf over every element, in element, array and component order. */
function fill(where: string, data: ArrayBuffer, layout: ComputeLayout, leaf: ComputeLeaf, values: ArrayLike<number>): void {
  const components = TYPES[leaf.type][2], offsets = [leaf.offset];
  for (const a of leaf.arrays) {
    const n = offsets.length;
    for (let k = 1; k < a.length; k++) for (let i = 0; i < n; i++) offsets.push(offsets[i] + k * a.stride);
  }
  // Outer arrays vary slowest.
  offsets.sort((x, y) => x - y);
  const length = layout.count * offsets.length * components;
  if (values === null || typeof values !== 'object' || values.length !== length) {
    fail(`${where}: expected ${length} numbers (${layout.count} elements of ${offsets.length * components})`);
  }
  const signed = leaf.type === 'i32' || leaf.type.endsWith('i');
  const unsigned = leaf.type === 'u32' || leaf.type.endsWith('u');
  const view = unsigned ? new Uint32Array(data) : signed ? new Int32Array(data) : new Float32Array(data);
  const low = unsigned ? 0 : -(2 ** 31), high = unsigned ? 2 ** 32 - 1 : 2 ** 31 - 1;
  let at = 0;
  for (let e = 0; e < layout.count; e++) {
    for (const offset of offsets) {
      const word = (e * layout.stride + offset) / 4;
      for (let c = 0; c < components; c++, at++) {
        const v = values[at];
        if (!Number.isFinite(v) || ((signed || unsigned) && !(Number.isInteger(v) && v >= low && v <= high))) {
          fail(`${where}: value ${at} is ${String(v)}, not ${unsigned ? 'a u32' : signed ? 'an i32' : 'a finite number'}`);
        }
        view[word + c] = v;
      }
    }
  }
}

/**
 * The bytes of the elements `data` gives by field path: every list must cover the same whole number of elements, and
 * fields not named stay 0.
 */
export function encodeElements(where: string, layout: ComputeLayout, data: Readonly<Record<string, ArrayLike<number>>>): ArrayBuffer {
  if (!isRecord(data) || Object.keys(data).length === 0) fail(`${where}: expected bytes, or an object of field path: values`);
  const entries = Object.entries(data).map(([path, values]) => {
    if (!Object.hasOwn(layout.fields, path)) fail(`${where}: data names '${path}', which is no field (${Object.keys(layout.fields).join(', ')})`);
    const leaf = layout.fields[path];
    const per = leaf.arrays.reduce((n, a) => n * a.length, TYPES[leaf.type][2]);
    return { path, leaf, values: values as ArrayLike<number>, elements: (values as ArrayLike<number>)?.length / per };
  });
  const count = entries[0].elements;
  if (!Number.isInteger(count) || entries.some((e) => e.elements !== count)) {
    fail(`${where}: the lists do not cover one whole number of elements (${entries.map((e) => `${e.path}: ${e.elements}`).join(', ')})`);
  }
  const bytes = new ArrayBuffer(count * layout.stride);
  for (const e of entries) fill(`${where} data.${e.path}`, bytes, { ...layout, count }, e.leaf, e.values);
  return bytes;
}

export function planBuffer(desc: ComputeBufferDesc, limits: ComputeLimits | null): PlannedBuffer {
  if (!isRecord(desc)) fail('compute: a buffer is { name, fields, count, data? }');
  checkName('compute', 'buffer name', desc.name);
  const where = `compute buffer ${desc.name}`;
  if (!isRecord(desc.fields)) fail(`${where}: fields must be an object of name: type`);
  if (!Number.isInteger(desc.count) || desc.count < 1) fail(`${where}: count must be a whole number of 1 or more, not ${String(desc.count)}`);
  const structs: string[] = [];
  const element = layoutType(where, `${desc.name}_element`, desc.fields, structs);
  const stride = roundUp(element.align, element.size), bytes = stride * desc.count;
  if (limits !== null) {
    const binding = limits.maxStorageBufferBindingSize ?? 134_217_728, size = limits.maxBufferSize ?? 268_435_456;
    if (bytes > Math.min(binding, size)) {
      fail(`${where}: ${bytes} bytes (${desc.count} × ${stride}) exceed the device's ${binding <= size ? `maxStorageBufferBindingSize of ${binding}` : `maxBufferSize of ${size}`}`);
    }
  }
  const layout: ComputeLayout = { stride, count: desc.count, fields: Object.fromEntries(element.leaves) };
  const data = allocate(where, bytes);
  if (desc.data !== undefined) {
    if (!isRecord(desc.data)) fail(`${where}: data must be an object of field path: values`);
    for (const [path, values] of Object.entries(desc.data)) {
      if (!Object.hasOwn(layout.fields, path)) fail(`${where}: data names '${path}', which is no field (${Object.keys(layout.fields).join(', ')})`);
      fill(`${where} data.${path}`, data, layout, layout.fields[path], values as ArrayLike<number>);
    }
  }
  return { name: desc.name, layout, bytes, wgsl: structs.join(''), data };
}

/** A buffer of `bytes`, refused by name where the runtime gives none: the CPU path has no device limit to check first. */
export function allocate(where: string, bytes: number): ArrayBuffer {
  try {
    return new ArrayBuffer(bytes);
  } catch {
    return fail(`${where}: cannot allocate ${bytes} bytes`);
  }
}

/** The body without its comments, for the checks on its text. */
const uncommented = (wgsl: string): string => wgsl.split(/(\/\/.*|\/\*[\s\S]*?\*\/)/).filter((_, i) => (i & 1) === 0).join(' ');

function composePass(
  buffers: PlannedPass['buffers'], params: readonly HookParam[], blocks: number, workgroupSize: number, body: string,
): { code: string; bodyLine: number } {
  const p = params.length > 0;
  const head = [
    ...buffers.map((b) => b.buffer.wgsl),
    p ? `struct ComputeParams {\n${params.map((q) => `  ${q.name}: ${q.type},`).join('\n')}\n}\n` : '',
    `struct ComputeIn {\n  index: u32,\n  count: u32,\n${p ? '  params: ComputeParams,\n' : ''}}\n`,
    `struct zorza_uniforms {\n  count: vec4u,\n  values: array<vec4f, ${Math.max(1, blocks)}>,\n}\n`,
    '@group(0) @binding(0) var<uniform> zorza: zorza_uniforms;\n',
    ...buffers.map((b, i) => `@group(0) @binding(${i + 1}) var<storage, ${b.access === 'read' ? 'read' : 'read_write'}> ${b.buffer.name}: array<${b.buffer.name}_element>;\n`),
  ].join('');
  const args = params.map((q) => `zorza.values[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`);
  const code = `${head}${body}
@compute @workgroup_size(${workgroupSize})
fn zorza_main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= zorza.count.x) { return; }
  compute(ComputeIn(id.x, zorza.count.x${p ? `, ComputeParams(${args.join(', ')})` : ''}));
}
`;
  return { code, bodyLine: head.split('\n').length - 1 };
}

/** Refuses a dispatch `pass` cannot take. */
export function checkDispatch(where: string, dispatch: number, max: number): void {
  if (!Number.isInteger(dispatch) || dispatch < 0 || dispatch > max) {
    fail(`${where}: dispatch must be a whole number from 0 to ${max} (maxComputeWorkgroupsPerDimension × the workgroup size), not ${String(dispatch)}`);
  }
}

function planPass(desc: ComputePassDesc, buffers: ReadonlyMap<string, PlannedBuffer>, limits: ComputeLimits | null): PlannedPass {
  if (!isRecord(desc)) fail('compute: a pass is { name, buffers, wgsl, ... }');
  // A label, not a WGSL name: WGSL's reserved words are free here.
  if (typeof desc.name !== 'string' || !PASS_NAME.test(desc.name)) fail(`compute: pass name '${String(desc.name)}' is not a letter followed by up to 63 letters, digits, _ or -`);
  const where = `compute pass ${desc.name}`;
  if (!isRecord(desc.buffers) || Object.keys(desc.buffers).length === 0) fail(`${where}: buffers must name at least one buffer as 'read' or 'read-write'`);
  const bound = Object.entries(desc.buffers).map(([name, access]) => {
    const buffer = buffers.get(name) ?? fail(`${where}: '${name}' is not a declared buffer (${[...buffers.keys()].join(', ')})`);
    if (access !== 'read' && access !== 'read-write') fail(`${where}: buffer ${name}: access must be 'read' or 'read-write', not '${String(access)}'`);
    return { buffer, access: access as ComputeAccess };
  });
  const max = Math.min(MAX_PASS_BUFFERS, limits?.maxStorageBuffersPerShaderStage ?? MAX_PASS_BUFFERS);
  if (bound.length > max) {
    fail(`${where}: binds ${bound.length} storage buffers; ${max < MAX_PASS_BUFFERS ? `the device's maxStorageBuffersPerShaderStage is ${max}` : `a pass takes ${max} at most`}`);
  }
  if (typeof desc.wgsl !== 'string') fail(`${where}: wgsl must be a string`);
  const text = uncommented(desc.wgsl);
  if (!/\bfn\s+compute\s*\(/.test(text)) fail(`${where}: wgsl declares no fn compute(c: ComputeIn)`);
  const attribute = /@\s*(group|binding|compute|vertex|fragment)\b/.exec(text);
  if (attribute !== null) fail(`${where}: wgsl declares @${attribute[1]}; the engine writes the bindings and the entry point, so the pass stays within its budget`);
  if (desc.params !== undefined && !isRecord(desc.params)) fail(`${where}: params must be an object of name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  const params = desc.params === undefined ? [] : packNamedFloats(where, 'parameter', desc.params, COMPUTE_PARAM_FLOATS, WGSL_ONLY);
  const last = params[params.length - 1];
  const blocks = last === undefined ? 0 : (last.offset + last.width + 3) >> 2;
  const values = new Float32Array(Math.max(1, blocks) * 4);
  if (desc.values !== undefined) {
    if (!isRecord(desc.values)) fail(`${where}: values must be an object of values by parameter name`);
    for (const [name, value] of Object.entries(desc.values)) {
      const param = params.find((q) => q.name === name) ?? fail(`${where}: values names '${name}', which is no parameter`);
      writeFieldValue(values, 0, param, value, where);
    }
  }
  const workgroupSize = desc.workgroupSize ?? 64;
  if (!Number.isInteger(workgroupSize) || workgroupSize < 1) fail(`${where}: workgroupSize must be a whole number of 1 or more`);
  const sizeX = limits?.maxComputeWorkgroupSizeX ?? 256, invocations = limits?.maxComputeInvocationsPerWorkgroup ?? 256;
  if (workgroupSize > Math.min(sizeX, invocations)) {
    fail(`${where}: workgroupSize ${workgroupSize} exceeds the device's ${sizeX <= invocations ? `maxComputeWorkgroupSizeX of ${sizeX}` : `maxComputeInvocationsPerWorkgroup of ${invocations}`}`);
  }
  const maxDispatch = (limits?.maxComputeWorkgroupsPerDimension ?? 65535) * workgroupSize;
  const dispatch = desc.dispatch ?? (bound.find((b) => b.access === 'read-write') ?? bound[0]).buffer.layout.count;
  checkDispatch(where, dispatch, maxDispatch);
  if (desc.when !== undefined && desc.when !== 'frame' && desc.when !== 'manual') fail(`${where}: when must be 'frame' or 'manual'`);
  const compat = desc.compat ?? 'refuse';
  if (compat !== 'refuse' && compat !== 'skip' && typeof compat !== 'function') fail(`${where}: compat must be 'refuse', 'skip' or a function`);
  return {
    name: desc.name, buffers: bound, params, blocks, values, workgroupSize, dispatch, maxDispatch, manual: desc.when === 'manual', compat,
    ...composePass(bound, params, blocks, workgroupSize, desc.wgsl),
  };
}

/** The frame passes in order: a stable topological sort of the list by `after` and by writers before readers. */
function order(passes: readonly PlannedPass[], descs: ReadonlyMap<string, ComputePassDesc>): PlannedPass[] {
  const frame = passes.filter((p) => !p.manual);
  // Before the ordering, which a list far over the limit would make slow.
  if (frame.length > MAX_FRAME_PASSES) fail(`compute: ${frame.length} frame passes exceed the limit of ${MAX_FRAME_PASSES}`);
  const before = new Map<PlannedPass, Set<PlannedPass>>(frame.map((p) => [p, new Set<PlannedPass>()]));
  for (const p of passes) {
    const after = descs.get(p.name)!.after;
    if (after === undefined) continue;
    const where = `compute pass ${p.name}`;
    if (p.manual) fail(`${where}: after orders frame passes; a manual pass runs when Compute.run names it`);
    if (!Array.isArray(after)) fail(`${where}: after must be a list of pass names`);
    for (const name of after) {
      before.get(p)!.add(frame.find((q) => q.name === name) ?? fail(`${where}: after names '${String(name)}', which is no frame pass`));
    }
  }
  const uses = (p: PlannedPass, buffer: string, access: ComputeAccess): boolean => p.buffers.some((b) => b.buffer.name === buffer && b.access === access);
  for (const reader of frame) for (const { buffer, access } of reader.buffers) {
    if (access !== 'read') continue;
    for (const writer of frame) if (uses(writer, buffer.name, 'read-write')) before.get(reader)!.add(writer);
  }
  const sorted: PlannedPass[] = [], done = new Set<PlannedPass>(), path: PlannedPass[] = [];
  const visit = (p: PlannedPass): void => {
    if (done.has(p)) return;
    const at = path.indexOf(p);
    if (at >= 0) fail(`compute: the passes' reads, writes and after form a cycle: ${[...path.slice(at), p].map((q) => q.name).join(' runs after ')}`);
    path.push(p);
    for (const q of frame) if (before.get(p)!.has(q)) visit(q);
    path.pop();
    done.add(p);
    sorted.push(p);
  };
  for (const p of frame) visit(p);
  // Sorted, so every pass a pass runs after has its own set already.
  const ancestors = new Map<PlannedPass, Set<PlannedPass>>();
  for (const p of sorted) {
    const all = new Set<PlannedPass>();
    for (const q of before.get(p)!) {
      all.add(q);
      for (const r of ancestors.get(q)!) all.add(r);
    }
    ancestors.set(p, all);
  }
  for (const [i, a] of sorted.entries()) for (const b of sorted.slice(i + 1)) {
    const shared = a.buffers.find((x) => x.access === 'read-write' && uses(b, x.buffer.name, 'read-write'));
    if (shared !== undefined && !ancestors.get(b)!.has(a)) {
      fail(`compute passes ${a.name} and ${b.name}: both write buffer ${shared.buffer.name} and nothing orders them; name one in the other's after`);
    }
  }
  return sorted;
}

/**
 * A pass's module declares each buffer's name and the structs of its elements, `<buffer>_element` and on, in one scope:
 * refuses two of them with one name.
 */
function checkModuleNames(buffers: ReadonlyMap<string, PlannedBuffer>): void {
  const owners = new Map<string, string>([...buffers.keys()].map((name) => [name, `buffer ${name}`]));
  for (const b of buffers.values()) {
    for (const [, name] of b.wgsl.matchAll(/^struct (\w+)/gm)) {
      const other = owners.get(name);
      if (other !== undefined) fail(`compute buffer ${b.name}: its element struct '${name}' has the name of ${other === `buffer ${name}` ? other : `a struct of ${other}`}; rename one`);
      owners.set(name, `buffer ${b.name}`);
    }
  }
}

/** Checks createCompute's description and plans it. `limits`: the device's, or null for the CPU path, which has none. */
export function planCompute(desc: ComputeDesc, limits: ComputeLimits | null): ComputePlan {
  if (!isRecord(desc) || !Array.isArray(desc.buffers) || !Array.isArray(desc.passes)) fail('compute: expected { buffers: [...], passes: [...] }');
  if (desc.buffers.length === 0) fail('compute: no buffers');
  const buffers = new Map<string, PlannedBuffer>();
  for (const d of desc.buffers) {
    const b = planBuffer(d, limits);
    if (buffers.has(b.name)) fail(`compute buffer ${b.name}: two buffers have this name`);
    buffers.set(b.name, b);
  }
  checkModuleNames(buffers);
  const passes = new Map<string, PlannedPass>(), descs = new Map<string, ComputePassDesc>();
  for (const d of desc.passes) {
    const p = planPass(d, buffers, limits);
    if (passes.has(p.name)) fail(`compute pass ${p.name}: two passes have this name`);
    passes.set(p.name, p);
    descs.set(p.name, d);
  }
  const frame = order([...passes.values()], descs);
  return { buffers, passes, frame };
}
