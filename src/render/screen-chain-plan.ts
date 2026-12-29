// The plan of a screen pass chain (SceneOptions.screen given as a list), made once at createScene for both backends:
// every pass checked, the order they run in, what each binds, and which scratch targets they share. No GPU objects.
//
// A pass either writes the scene colour (no `output`), reading the colour as it was from a copy, or a target of its
// own. A pass runs after the passes of earlier stages and, within its stage, in the list's order, so an input names a
// pass that has run: the graph cannot hold a cycle, and one the list describes is reported as such.
//
// An input '<pass>@last' reads what a pass left in the last frame, so it names any pass with an output, whatever the
// order. Such a pass, like one with history, has two textures of its own and draws into them by turns.
//
// Scratch targets: the output of a pass is needed from the pass to its last reader, the copy of the scene colour a
// writing pass reads only during the pass. Targets of one size and format whose spans do not overlap share a slot.

import { fail } from '../core/assert.ts';
import type { ScreenInputs } from './screen-inputs.ts';
import type { ScreenHookDesc, ScreenPassDesc, ScreenPassFormat, ScreenStage } from './hook-core.ts';
import type { TextureDesc } from '../scene-contract/content-types.ts';
import {
  checkScreenHookDesc, screenHookOf, screenParamValues, type PendingScreenHook, type ScreenHookDef, type ScreenParamValues,
} from './screen-hooks.ts';

export const SCREEN_STAGES: readonly ScreenStage[] = ['before-temporal', 'after-temporal', 'after-output'];
const FORMATS: readonly ScreenPassFormat[] = ['color', 'rgba8unorm', 'rgba16float', 'r8unorm'];
/** The end of an input that reads a pass's output of the last frame. */
const LAST = '@last';
/** The pass an input names, without the end that asks for its last frame. */
const named = (from: string): string => (from.endsWith(LAST) ? from.slice(0, -LAST.length) : from);
/** The input that reads the scene colour as it was before the volumes and the blended surfaces. */
const BEFORE_VOLUMES_INPUT = 'beforeVolumes';
/** ScreenSource.pass of that input: no pass writes it, the forward pass does (opaqueColor). */
export const BEFORE_VOLUMES = -1;
const PASS_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ALIAS = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const SOURCES = ['color', 'depth', 'history', BEFORE_VOLUMES_INPUT];
/** Aliases whose function would take the name of one the pass declares. */
const TAKEN_ALIASES = ['sceneColor', 'sceneDepth', 'sceneWorld', 'sceneProject'];

/** What the context the chain is planned for can run. */
export interface ScreenChainContext {
  readonly engineNames: ReadonlySet<string>;
  /** 'srgb': the forward pass writes display colour, so no pass can grade radiance. */
  readonly fogSpace: string | null;
  /** Sampled textures a fragment stage takes. */
  readonly maxTextures: number;
  /** Whether rgba16float can be drawn into (WebGL 2: EXT_color_buffer_float). */
  readonly floatTargets: boolean;
  readonly maxSize: number;
  /** Temporal antialiasing is on and can run, so there is per-pixel velocity to read. */
  readonly velocity?: boolean;
  /** The main pass can split and keep its opaque picture (exact opaqueColor and an HDR target): input 'beforeVolumes'. */
  readonly splits?: boolean;
}

/** A texture a pass binds besides the scene colour and depth: an earlier pass's output, its own history, or '@last'. */
export interface ScreenSource {
  readonly history: boolean;
  /** The pass's place in ScreenChainPlan.passes, or BEFORE_VOLUMES. */
  readonly pass: number;
  /** An input '<pass>@last': what that pass left in the last frame. */
  readonly last?: true;
}

export interface ScreenInput {
  readonly alias: string;
  readonly kind: 'color' | 'depth' | 'source';
  /** The place in PlannedPass.sources for 'source', else -1. */
  readonly source: number;
}

export interface PlannedPass {
  readonly name: string;
  readonly def: ScreenHookDef;
  readonly values: ScreenParamValues;
  readonly stage: ScreenStage;
  /** No output of its own: it writes the scene colour. */
  readonly writesColor: boolean;
  readonly format: ScreenPassFormat;
  readonly scale: number;
  /** A fixed size, or null for `scale`. */
  readonly size: readonly [number, number] | null;
  /** The pass reads its own last output through 'history'. */
  readonly history: boolean;
  /** Its output is kept over cuts, missed frames and view lists (ScreenPassOutput.keep). */
  readonly keep: boolean;
  /** Its output has two textures, read a frame late by 'history' or '@last'. */
  pair: boolean;
  readonly textureViews: boolean;
  /** compat: 'skip': an effect inside the main pass may be left out where it cannot run. */
  readonly skippable: boolean;
  readonly inputs: readonly ScreenInput[];
  readonly sources: readonly ScreenSource[];
  /** The description of each of its textures (ScreenHookDef.textures), in their order; absent without any. */
  readonly textures?: readonly TextureDesc[];
  /** The slot of its output, -1 when it writes the colour or has two textures of its own (pair). */
  slot: number;
  /** The slot of the copy of the scene colour a writing pass reads, else -1. */
  copySlot: number;
}

/** A scratch target: sized from the render size, or from the view's output size after the output pass. */
export interface ScreenSlot {
  readonly display: boolean;
  readonly format: ScreenPassFormat;
  readonly scale: number;
  readonly size: readonly [number, number] | null;
}

export interface ScreenChainPlan {
  /** In the order they run. */
  readonly passes: readonly PlannedPass[];
  readonly slots: readonly ScreenSlot[];
  readonly needsDepth: boolean;
  /** Some pass runs in views into textures; one of those reads depth. */
  readonly textureViews: boolean;
  readonly textureDepth: boolean;
  /** A pass before the output pass writes the scene colour, so the colour is copied. */
  readonly copiesColor: boolean;
  /** The output pass draws into a target of the chain's, which its after-output passes work on. */
  readonly afterOutput: boolean;
  /** A pass reads 'beforeVolumes': the forward pass of a view that runs the chain keeps its opaque picture. */
  readonly beforeVolumes: boolean;
  /** The list's effects inside the main pass, on WebGPU (screen-inputs.ts); its passes are not in `passes`. */
  readonly inputs?: ScreenInputs;
  /** The frame set bit of the pipelines that write their outputs. */
  readonly frame?: number;
}

/** The input functions a pass's aliases declare, for the subset checker and the device's compile check. */
export function inputEnvironment(aliases: readonly string[]): string {
  return aliases.map((a) => `fn ${a}At(uv: vec2f) -> vec4f { return vec4f(uv, 0.0, 1.0); }\n`).join('');
}

interface Draft {
  readonly desc: ScreenPassDesc;
  readonly index: number;
  readonly stage: number;
  readonly aliases: readonly string[];
  readonly from: readonly string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function readDraft(desc: ScreenPassDesc, index: number): Draft {
  if (!isRecord(desc)) fail(`screen pass ${index}: expected { name, hook, ... }`);
  if (typeof desc.name !== 'string' || !PASS_NAME.test(desc.name) || SOURCES.includes(desc.name)) {
    fail(`screen pass ${index}: name '${String(desc.name)}' is not a letter followed by up to 63 letters, digits, _ or -, or is 'color', 'depth', 'history' or 'beforeVolumes'`);
  }
  const where = `screen pass ${desc.name}`;
  if (!isRecord(desc.hook)) fail(`${where}: hook must be a screen hook { name, wgsl }`);
  const stage = SCREEN_STAGES.indexOf(desc.stage ?? 'before-temporal');
  if (stage < 0) fail(`${where}: stage '${String(desc.stage)}' is not one of ${SCREEN_STAGES.join(', ')}`);
  if (desc.compat !== undefined && desc.compat !== 'refuse' && desc.compat !== 'skip') fail(`${where}: compat must be 'refuse' or 'skip'`);
  for (const k of ['history', 'textureViews'] as const) {
    if (desc[k] !== undefined && typeof desc[k] !== 'boolean') fail(`${where}: ${k} must be a boolean`);
  }
  if (desc.textureViews === true && SCREEN_STAGES[stage] === 'after-output') fail(`${where}: a view into a texture has no output pass, so textureViews cannot be used after it`);
  const o = desc.output;
  if (o !== undefined) {
    if (!isRecord(o)) fail(`${where}: output must be { scale?, size?, format?, keep? }`);
    if (o.format !== undefined && !FORMATS.includes(o.format as ScreenPassFormat)) fail(`${where}: output format '${String(o.format)}' is not one of ${FORMATS.join(', ')}`);
    if (o.keep !== undefined && typeof o.keep !== 'boolean') fail(`${where}: output.keep must be a boolean`);
    if (o.keep === true && o.size === undefined) fail(`${where}: output.keep needs a fixed output.size, which no resize or render scale changes`);
    if (o.scale !== undefined && o.size !== undefined) fail(`${where}: give output.scale or output.size, not both`);
    if (o.scale !== undefined && !(typeof o.scale === 'number' && o.scale > 0 && o.scale <= 1)) fail(`${where}: output.scale must be above 0 and at most 1`);
    if (o.size !== undefined && !(Array.isArray(o.size) && o.size.length === 2 && o.size.every((n) => Number.isInteger(n) && n > 0))) {
      fail(`${where}: output.size must be two positive whole numbers`);
    }
  }
  if (desc.history === true && o === undefined) fail(`${where}: history keeps the pass's own target, so it needs output`);
  if (desc.inputs !== undefined && !isRecord(desc.inputs)) fail(`${where}: inputs must be an object of alias: 'color' | 'depth' | 'history' | pass name`);
  const aliases = Object.keys(desc.inputs ?? {}), from = aliases.map((a) => desc.inputs![a]);
  for (const [i, a] of aliases.entries()) {
    if (!ALIAS.test(a) || TAKEN_ALIASES.includes(a)) fail(`${where}: input alias '${a}' is not a letter followed by up to 31 letters, digits or _, or names a scene function`);
    if (typeof from[i] !== 'string') fail(`${where}: input ${a}: expected 'color', 'depth', 'history' or a pass name`);
  }
  return { desc, index, stage, aliases, from };
}

/** Fails on a cycle among the inputs, naming it. Self-reads are reported before this. */
function checkCycles(drafts: readonly Draft[], byName: ReadonlyMap<string, Draft>): void {
  const state = new Map<Draft, 1 | 2>(), path: string[] = [];
  const visit = (d: Draft): void => {
    state.set(d, 1);
    path.push(d.desc.name);
    for (const name of d.from) {
      const next = byName.get(name);
      if (next === undefined || next === d) continue;
      if (state.get(next) === 1) fail(`screen pass ${next.desc.name}: its inputs form a cycle: ${[...path.slice(path.indexOf(name)), name].join(' reads ')}`);
      if (state.get(next) === undefined) visit(next);
    }
    path.pop();
    state.set(d, 2);
  };
  for (const d of drafts) if (state.get(d) === undefined) visit(d);
}

/**
 * Plans a list of screen passes. `registry`: the engine's screen hooks by name, which each pass's hook joins once the
 * whole list is valid. `compile`: the backend's check of a hook's WGSL with its input functions, or null.
 */
export async function planScreenChain(
  list: readonly ScreenPassDesc[], context: ScreenChainContext, registry: Map<string, ScreenHookDef>,
  compile: ((def: ScreenHookDef, environment: string) => Promise<void>) | null,
): Promise<ScreenChainPlan> {
  if (list.length === 0) fail('screen: an empty list of passes; leave screen out instead');
  const drafts = list.map(readDraft);
  const byName = new Map<string, Draft>();
  for (const d of drafts) {
    if (byName.has(d.desc.name)) fail(`screen pass ${d.desc.name}: two passes have this name`);
    byName.set(d.desc.name, d);
  }
  for (const d of drafts) for (const [i, name] of d.from.entries()) {
    const where = `screen pass ${d.desc.name}`;
    if (name === d.desc.name) fail(`${where}: input ${d.aliases[i]} reads and writes the same target; read the last frame as '${name}@last'`);
    if (name !== named(name)) {
      const from = byName.get(named(name));
      if (from === undefined) fail(`${where}: input ${d.aliases[i]} names an unknown pass '${named(name)}'`);
      if (from.desc.output === undefined) fail(`${where}: pass '${named(name)}' writes the scene colour and has no output, so there is no last frame of it to read`);
      if (d.desc.textureViews === true && from.desc.textureViews !== true) fail(`${where}: it runs in views into textures, so its input '${name}' needs textureViews too`);
      continue;
    }
    if (name === 'history' && d.desc.history !== true) fail(`${where}: input ${d.aliases[i]} reads 'history', which needs history: true`);
    if (!SOURCES.includes(name) && !byName.has(name)) fail(`${where}: input ${d.aliases[i]} names an unknown pass '${name}'`);
  }
  checkCycles(drafts, byName);
  // The checks and declarations of typed textures, for a list that names any.
  const typed = drafts.some((d) => d.desc.textures !== undefined) ? await import('./screen-textures.ts') : null;
  const order = [...drafts].sort((a, b) => a.stage - b.stage || a.index - b.index);
  for (const [at, d] of order.entries()) for (const name of d.from) {
    const from = byName.get(name);
    if (from === undefined) continue;
    const where = `screen pass ${d.desc.name}`;
    if (order.indexOf(from) > at) fail(`${where}: input '${name}' runs after it (passes run by stage, then in the list's order)`);
    if (from.desc.output === undefined) fail(`${where}: pass '${name}' writes the scene colour and has no output; read it as 'color'`);
    if (d.desc.textureViews === true && from.desc.textureViews !== true) fail(`${where}: it runs in views into textures, so its input '${name}' needs textureViews too`);
  }

  // Each hook checked with the pass's input functions; then what this context cannot run.
  const checked: ScreenHookDef[] = [], checkedDescs: TextureDesc[][] = [], skipped = new Set<Draft>();
  for (const d of order) {
    const where = `screen pass ${d.desc.name}`, hook = d.desc.hook as ScreenHookDesc | PendingScreenHook;
    const desc = 'loaded' in hook ? await hook.loaded : hook;
    const { textures, descs } = typed?.passTextures(where, d.desc.textures, context.engineNames) ?? { textures: [], descs: [] };
    const environment = inputEnvironment(d.aliases) + (typed?.textureEnvironment(textures) ?? '');
    let def = checkScreenHookDesc(d.from.includes('depth') ? { ...desc, depth: true } : desc, context.engineNames,
      { environment, afterOutput: d.stage === 2 });
    if (textures.length > 0) def = { ...def, textures };
    for (const a of d.aliases) {
      if (context.engineNames.has(`${a}At`)) fail(`${where}: input alias '${a}' makes '${a}At', a name of the engine's shader`);
    }
    if (def.grade && context.fogSpace === 'srgb' && desc.effect === undefined) {
      fail(`${where}: grade reads the scene's radiance, which a scene with display-space fog does not keep (its forward pass writes display colour)`);
    }
    const format = d.desc.output?.format;
    if (def.four === true && d.desc.output === undefined) {
      fail(`${where}: it returns vec4f, which only a pass with an output stores; the scene colour keeps its own alpha`);
    }
    if (def.four === true && format !== 'rgba8unorm' && format !== 'rgba16float') {
      fail(`${where}: it returns vec4f, and output.format '${format ?? 'color'}' keeps no fourth value; give 'rgba8unorm' or 'rgba16float'`);
    }
    const effect = desc.effect;
    // Only the WebGPU renderer gives a compile check, so its absence is the WebGL 2 renderer.
    if (effect !== undefined) def = { ...def, effect: { motion: effect.motion, source: await effect.load(compile === null ? 'glsl' : 'wgsl'), ...(effect.forward ? { forward: effect.forward } : {}) } };
    checked.push(def);
    checkedDescs.push(descs);
    const size = d.desc.output?.size;
    if (size !== undefined && (size[0] > context.maxSize || size[1] > context.maxSize)) fail(`${where}: output.size is above the context's ${context.maxSize} texels`);
    const bindings = 1 + (def.depth ? 1 : 0) + new Set(d.from.filter((n) => n !== 'color' && n !== 'depth')).size + textures.length;
    // A pass read a frame late may come later in the order: it is looked at again below.
    const dependency = d.from.find((n) => { const f = byName.get(n); return f !== undefined && skipped.has(f); });
    const before = d.from.includes(BEFORE_VOLUMES_INPUT);
    const reason = before && d.stage === 2 ? "it reads 'beforeVolumes', the scene's radiance, which a pass after the output pass does not work in"
      : before && context.splits !== true ? "it reads 'beforeVolumes', which this tier keeps no picture for (opaqueColor 'previous', or no HDR target)"
      : effect?.motion === true && context.velocity !== true
      ? 'it reads the per-pixel velocity that only temporal antialiasing writes: set engine.post.taa = true before createScene (engine.caps.taa says whether this device draws it)'
      : d.desc.output?.format === 'rgba16float' && !context.floatTargets ? 'this context cannot draw into rgba16float'
      : bindings > context.maxTextures ? `it binds ${bindings} textures and this context takes ${context.maxTextures}`
        : dependency !== undefined ? `its input '${dependency}' is left out here` : null;
    if (reason === null) {
      if (compile !== null) await compile(def, environment);
      continue;
    }
    if (d.desc.compat !== 'skip') fail(`${where}: ${reason} (compat: 'skip' leaves the pass out)`);
    skipped.add(d);
  }

  // Readers of a pass left out, through '@last' too, which may name a pass decided after them.
  for (let more = skipped.size > 0; more;) {
    more = false;
    for (const d of order) {
      if (skipped.has(d)) continue;
      const gone = d.from.find((n) => { const f = byName.get(named(n)); return f !== undefined && skipped.has(f); });
      if (gone === undefined) continue;
      if (d.desc.compat !== 'skip') fail(`screen pass ${d.desc.name}: its input '${gone}' is left out here (compat: 'skip' leaves the pass out)`);
      skipped.add(d);
      more = true;
    }
  }

  const kept = order.filter((d) => !skipped.has(d));
  const defs = order.flatMap((d, i) => skipped.has(d) ? [] : [checked[i]]);
  const bound = order.flatMap((d, i) => skipped.has(d) ? [] : [checkedDescs[i]]);
  for (const def of defs) screenHookOf(registry, def, false);
  const passes: PlannedPass[] = kept.map((d, at): PlannedPass => {
    const def = defs[at], o = d.desc.output;
    screenHookOf(registry, def, true);
    const sources: ScreenSource[] = [];
    const inputs: ScreenInput[] = d.from.map((name, i): ScreenInput => {
      const alias = d.aliases[i];
      if (name === 'color' || name === 'depth') return { alias, kind: name, source: -1 };
      const history = name === 'history', last = name !== named(name);
      const pass = history ? at : name === BEFORE_VOLUMES_INPUT ? BEFORE_VOLUMES : kept.indexOf(byName.get(named(name))!);
      let source = sources.findIndex((s) => s.history === history && (s.last === true) === last && s.pass === pass);
      if (source < 0) source = sources.push(last ? { history, pass, last } : { history, pass }) - 1;
      return { alias, kind: 'source', source };
    });
    return {
      ...(bound[at].length === 0 ? {} : { textures: bound[at] }),
      name: d.desc.name, def, values: screenParamValues(def, d.desc.params), stage: SCREEN_STAGES[d.stage],
      writesColor: o === undefined, format: o?.format ?? 'color', scale: o?.scale ?? 1, size: o?.size ?? null,
      history: d.desc.history === true, keep: o?.keep === true, pair: d.desc.history === true, textureViews: d.desc.textureViews === true,
      skippable: d.desc.compat === 'skip',
      inputs, sources, slot: -1, copySlot: -1,
    };
  });
  for (const p of passes) for (const s of p.sources) if (s.last === true) passes[s.pass].pair = true;
  for (const p of passes) {
    if (p.keep && !p.pair) fail(`screen pass ${p.name}: output.keep keeps what is read a frame late, and nothing reads it through 'history' or '${p.name}@last'`);
  }
  return {
    passes, slots: assignSlots(passes), needsDepth: passes.some((p) => p.def.depth),
    textureViews: passes.some((p) => p.textureViews), textureDepth: passes.some((p) => p.textureViews && p.def.depth),
    beforeVolumes: passes.some((p) => p.sources.some((s) => s.pass === BEFORE_VOLUMES)),
    copiesColor: passes.some((p) => p.writesColor && p.stage !== 'after-output'), afterOutput: passes.some((p) => p.stage === 'after-output'),
  };
}

/**
 * `plan` without its effects inside the main pass (ScreenEffect.forward), which are not passes of the chain: inputs that
 * name a pass by its place keep naming it, and the slots are given anew.
 */
export function chainOnly(plan: ScreenChainPlan): ScreenChainPlan {
  const kept = plan.passes.filter((p) => p.def.effect?.forward === undefined);
  const place = (at: number): number => at < 0 ? at : kept.indexOf(plan.passes[at]);
  const passes = kept.map((p): PlannedPass => ({
    ...p, slot: -1, copySlot: -1, sources: p.sources.map((s) => ({ ...s, pass: place(s.pass) })),
  }));
  return {
    passes, slots: assignSlots(passes), needsDepth: passes.some((p) => p.def.depth),
    textureViews: passes.some((p) => p.textureViews), textureDepth: passes.some((p) => p.textureViews && p.def.depth),
    beforeVolumes: plan.beforeVolumes,
    copiesColor: passes.some((p) => p.writesColor && p.stage !== 'after-output'), afterOutput: passes.some((p) => p.stage === 'after-output'),
  };
}

/** Gives each output and copy a slot: one a pass before has finished with, of the same size and format, or a new one. */
export function assignSlots(passes: readonly PlannedPass[]): ScreenSlot[] {
  const slots: ScreenSlot[] = [], keys: string[] = [], busyUntil: number[] = [];
  const take = (slot: ScreenSlot, from: number, until: number): number => {
    const key = `${slot.display}.${slot.format}.${slot.size === null ? slot.scale : slot.size.join('x')}`;
    let i = keys.findIndex((k, j) => k === key && busyUntil[j] < from);
    if (i < 0) { i = slots.push(slot) - 1; keys.push(key); }
    busyUntil[i] = until;
    return i;
  };
  for (const [at, p] of passes.entries()) {
    const display = p.stage === 'after-output';
    if (p.writesColor) {
      p.copySlot = take({ display, format: 'color', scale: 1, size: null }, at, at);
    } else if (!p.pair) {
      let last = at;
      for (const [j, other] of passes.entries()) if (other.sources.some((s) => !s.history && s.pass === at)) last = j;
      p.slot = take({ display, format: p.format, scale: p.scale, size: p.size }, at, last);
    }
  }
  return slots;
}
