// Portable vertex hooks on points and lines (RFC 20 rung 1; plan-0.6.0, vertex streams and 3D primitives): a line set
// (line-pass.ts createLineSet, LineSetOptions.hook) may name one of the scene's hooks (SceneOptions.hooks) that the
// scene declares for its line sets (SceneOptions.lineHooks). The hook's `fn vertex` moves each point, each segment end
// and each strip vertex (its joins too) in the set's model space, before the set's world matrix and the screen-facing
// expansion, so sizes and widths stay in output pixels. VertexHookIn holds the vertex's position, a zero normal,
// tangent and uv (a line has none), the frame's time, and the set's `user` values and parameters
// (LineSetOptions.user and hookParams; LineSet.hook.setUser and setParam). A hook that declares a surface function,
// vertex attributes, instance fields or textures is refused for line sets: points and lines have no surface, no
// attribute streams, no instance blocks and no material. A hooked set is not pickable (picking reads the description's
// positions, which the hook moves on the GPU).
//
// The set's hook values live in a block of their own (LINE_HOOK_FLOATS), bound at group 1 binding 1 by the hooked
// pipelines only: a scene or set without a hook keeps the line module, its pipelines and its group 1 layout.

import { fail } from '../core/assert.ts';
import { LINE_HOOK_ENGINE_NAMES } from './hook-engine-names.ts';
import { hookEnvironment, type HookDef, type HookParam } from './hooks.ts';
import { writeFieldValue } from './instance-fields.ts';

/** Floats of a hooked set's hook block: user (xyz, w unused), then the 12 parameter floats (hooks.ts HOOK_PARAM_FLOATS). */
export const LINE_HOOK_FLOATS = 16;
/** Where a hook block's parameters start, in floats. */
export const LINE_HOOK_PARAMS_AT = 4;
const PARAMS_AT = LINE_HOOK_PARAMS_AT;

/** The group 1 binding of the hook block in a hooked line pipeline (binding 0 is the set's block, LINE_SET_GROUP). */
export const LINE_HOOK_BINDING = 1;

/** Names the composition adds to the line module; a line hook may not declare them. */
const COMPOSED = ['LineHook', 'lineHook', 'lineHookMove'];

/** The line module's position lines a vertex hook rewrites: a point's centre and a segment's two ends. */
export const LINE_POINT_ANCHOR: string = 'var clip = frame.viewProj * (lineSet.world * vec4f(position.xyz, 1.0));';
export const LINE_SEGMENT_A_ANCHOR: string = 'var p0 = frame.viewProj * (lineSet.world * vec4f(a.xyz, 1.0));';
export const LINE_SEGMENT_B_ANCHOR: string = 'var p1 = frame.viewProj * (lineSet.world * vec4f(b.xyz, 1.0));';
/** The point entry, before which the hook's text goes. */
export const LINE_ENTRY_ANCHOR: string = '@vertex\nfn vs_point(';

let lineNames: Set<string> | null = null;

/**
 * SceneOptions.lineHooks: the scene's hooks its line sets may name, each one points and lines can run, on either
 * backend: the names a hook may not take are the WGSL line module's on both (hook-engine-names.ts, so the WebGL 2
 * renderer loads no WGSL), and the WebGL 2 translation renames a hook's name its GLSL also uses.
 */
export function lineHooksOf(opts: { readonly lineHooks?: readonly string[]; readonly lines?: boolean }, hooks: ReadonlyMap<string, HookDef>): HookDef[] {
  const names = opts.lineHooks;
  if (names === undefined) return [];
  if (!Array.isArray(names)) fail('lineHooks: expected an array of hook names');
  if (opts.lines !== true) fail('lineHooks: the scene draws no points or lines (SceneOptions.lines)');
  lineNames ??= new Set(LINE_HOOK_ENGINE_NAMES);
  const out: HookDef[] = [];
  for (const name of names) {
    const def = hooks.get(name);
    if (def === undefined) fail(`lineHooks: '${String(name)}' is not one of the scene's hooks (SceneOptions.hooks)`);
    if (out.includes(def)) fail(`lineHooks: '${name}' is given twice`);
    checkLineHook(def, lineNames);
    out.push(def);
  }
  return out;
}

/**
 * Refuses a hook line sets cannot run (see the header), or one whose own names the line module takes. `lineNames`:
 * the names the line module declares at module scope (hooks.ts engineModuleNames).
 */
export function checkLineHook(def: HookDef, lineNames: ReadonlySet<string>, where = 'lineHooks'): void {
  const why = !def.vertex ? 'declares no fn vertex' : def.surface ? 'declares fn surface, which points and lines do not run'
    : def.attributes.length > 0 ? 'reads vertex attributes, which points and lines do not have'
      : def.instance.length > 0 ? 'reads instance fields, which points and lines do not have'
        : def.textures.length > 0 ? 'samples textures, which line sets do not give' : null;
  if (why !== null) fail(`${where}: hook '${def.name}' ${why}`);
  for (const d of def.module.decls) {
    if (d.env) continue;
    if (lineNames.has(d.name) || COMPOSED.includes(d.name)) {
      fail(`${where}: hook '${def.name}': ${d.pos.line}:${d.pos.col}: '${d.name}' is a name of the engine's line shader; rename it`);
    }
  }
}

/**
 * The line module (shaders/lines.wgsl.ts) with `def`'s vertex hook composed in: its environment and source, the
 * hook block at group 1 binding LINE_HOOK_BINDING, and the three position lines moved through it. Each anchor must
 * occur once, or composing throws, so a change to the line shader cannot drop the hook silently.
 */
export function composeLineHook(base: string, def: HookDef): string {
  const params = def.params.length > 0;
  const fields = def.params.map((p) => `lineHook.v[${(PARAMS_AT + p.offset) >> 2}].${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
  const text = `// ---- line hook ${def.name}
${hookEnvironment(def.params)}${def.wgsl}

// The set's hook values: user (v[0].xyz), then its parameters (v[1] to v[3]).
struct LineHook { v: array<vec4f, ${LINE_HOOK_FLOATS / 4}> }
@group(1) @binding(${LINE_HOOK_BINDING}) var<uniform> lineHook: LineHook;

// A vertex of the set moved by the hook, in model space: no normal, tangent or uv.
fn lineHookMove(p: vec3f) -> vec3f {
  let o = vertex(VertexHookIn(p, vec3f(0.0), vec3f(0.0), vec2f(0.0), frame.time.x, lineHook.v[0].xyz${params ? `, HookParams(${fields.join(', ')})` : ''}));
  return o.position;
}

`;
  const edits: [string, string][] = [
    [LINE_ENTRY_ANCHOR, `${text}${LINE_ENTRY_ANCHOR}`],
    [LINE_POINT_ANCHOR, LINE_POINT_ANCHOR.replace('vec4f(position.xyz, 1.0)', 'vec4f(lineHookMove(position.xyz), 1.0)')],
    [LINE_SEGMENT_A_ANCHOR, LINE_SEGMENT_A_ANCHOR.replace('vec4f(a.xyz, 1.0)', 'vec4f(lineHookMove(a.xyz), 1.0)')],
    [LINE_SEGMENT_B_ANCHOR, LINE_SEGMENT_B_ANCHOR.replace('vec4f(b.xyz, 1.0)', 'vec4f(lineHookMove(b.xyz), 1.0)')],
  ];
  for (const [anchor, by] of edits) {
    const parts = base.split(anchor);
    if (parts.length !== 2) fail(`line hook ${def.name}: the line shader has ${JSON.stringify(anchor)} ${parts.length - 1} times, not once; line-hooks.ts and the shader disagree`);
    base = parts.join(by);
  }
  return base;
}

/** A set's hook block from LineSetOptions.user and hookParams: user 0, 0, 0 and parameters 0 where not given. */
export function lineHookBlock(def: HookDef, user: unknown, params: unknown, where: string): Float32Array {
  const block = new Float32Array(LINE_HOOK_FLOATS);
  if (user !== undefined) {
    if (user === null || typeof user !== 'object' || (user as ArrayLike<number>).length !== 3) fail(`${where}: user must be three numbers`);
    for (let k = 0; k < 3; k++) {
      const x = (user as ArrayLike<number>)[k];
      if (typeof x !== 'number' || !Number.isFinite(x)) fail(`${where}: user[${k}] is ${String(x)}, not a finite number`);
      block[k] = x;
    }
  }
  if (params !== undefined) {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) fail(`${where}: hookParams must be an object of values by parameter name`);
    for (const [name, value] of Object.entries(params)) {
      const p = paramOf(def, name);
      if (p === undefined) fail(`${where}: '${name}' is not a parameter of hook '${def.name}' (${def.params.map((q) => q.name).join(', ') || 'it declares none'})`);
      writeFieldValue(block, PARAMS_AT, p, value, `${where}: hookParams`);
    }
  }
  return block;
}

/**
 * LineSet.hook.setParam: writes parameter `name` (x for an f32 up to x, y, z, w for a vec4f) into `block`. Returns
 * whether a value changed. Allocation-free.
 */
export function setLineHookParam(def: HookDef, block: Float32Array, name: string, x: number, y?: number, z?: number, w?: number, where = 'setParam'): boolean {
  const p = paramOf(def, name);
  if (p === undefined) fail(`${where}: hook '${def.name}' has no parameter ${String(name)}`);
  if (!Number.isFinite(x) || (p.width > 1 && !Number.isFinite(y)) || (p.width > 2 && !Number.isFinite(z)) || (p.width > 3 && !Number.isFinite(w))) {
    fail(`${where}: ${name} is a ${p.type}: ${p.width} finite numbers`);
  }
  let changed = false;
  for (let k = 0; k < p.width; k++) {
    const v = Math.fround(k === 0 ? x : k === 1 ? y! : k === 2 ? z! : w!);
    if (block[PARAMS_AT + p.offset + k] !== v) { block[PARAMS_AT + p.offset + k] = v; changed = true; }
  }
  return changed;
}

/** LineSet.hook.setUser: writes the set's three user values into `block`; returns whether one changed. Allocation-free. */
export function setLineHookUser(block: Float32Array, a: number, b: number, c: number, where = 'setUser'): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) fail(`${where}: user values must be three finite numbers`);
  const x = Math.fround(a), y = Math.fround(b), z = Math.fround(c);
  if (block[0] === x && block[1] === y && block[2] === z) return false;
  block[0] = x; block[1] = y; block[2] = z;
  return true;
}

function paramOf(def: HookDef, name: string): HookParam | undefined {
  const params = def.params;
  for (let k = 0; k < params.length; k++) if (params[k].name === name) return params[k];
  return undefined;
}
