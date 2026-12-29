// Screen hooks (RFC 20 rung 1, `screen`): WGSL a scene enables (SceneOptions.screen) that the output pass runs, fused
// into its one full-screen draw (shaders/output.wgsl.ts), so a hook adds no pass. The hooked output pipeline is made
// while the scene loads, one per hook and canvas variant, shared by every scene that enables the hook; a scene without
// one draws with the engine's output pipeline, whose text this module never changes.
//
// A screen hook's WGSL declares any of
//   fn distort(c: ScreenHookIn) -> vec2f                the canvas uv to read the scene at for this pixel: the scene
//                                                        tap and its sharpening neighbourhood, depth of field and bloom
//                                                        move together; vignette, grain and dither stay where they are
//   fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f       the scene's radiance after the bloom mix, before vignette,
//                                                        exposure and tone mapping
//   fn display(c: ScreenHookIn, color: vec3f) -> vec3f   display colour after tone mapping and the LUT, before grain
//                                                        and dither
// with any helpers, in the portable subset (wgsl-subset.ts), so the WebGL 2 renderer can run it translated
// (gl/wgsl-glsl.ts). ScreenHookIn holds the pixel's canvas uv (origin top left), its centre in pixels, the canvas size
// in pixels, the frame's time in seconds and, for a hook that declares parameters, their values (`c.params.<name>`,
// 16 floats at most, a uniform block of the scene's). sceneColorAt(uv) reads the
// scene's radiance at a canvas uv: bilinear, within the rendered sub-rectangle, straight colour on a transparent
// canvas. A scene whose forward pass writes display colour (display-space fog) has no radiance to grade, so it takes
// no `grade`.
//
// A hook that reads depth (`depth: true`) is not fused into the output pass: it runs as a pass of its own at render
// size (screen-depth-pass.ts, gl/screen-depth-pass.ts) right after the depth resolve, before the temporal resolve,
// depth of field and bloom, which read the scene colour it writes. Its `distort` and `grade` see the frame's jittered
// matrices and depth there, so the temporal resolve accumulates the result with the scene. Such a hook declares no
// `display`, which runs on display colour after all of those.

import { editText } from '../../shaders/edit-text.ts';
import { packNamedFloats } from './named-floats.ts';
import { fail } from '../core/assert.ts';
import { glslReserves, RESERVED_WORDS } from '../gpu/hooks/glsl-reserved.ts';
import { SCREEN_PARAMS_GROUP, type ForwardEffect, type HookParam, type ScreenHookDesc } from './hook-core.ts';
import type { TexelDimension } from '../scene-contract/content-types.ts';
import { writeFieldValue } from './instance-fields.ts';
import { checkHook, sameType, typeName, type FnDecl, type HookModule, type WType } from '../gpu/hooks/wgsl-subset.ts';

/** Floats a screen hook's parameters take at most: one uniform block of four vec4f. */
export const SCREEN_PARAM_FLOATS = 16;
/** Screen hooks an engine registers at most in its life: each keeps an output pipeline for that life. */
export const MAX_SCREEN_HOOKS = 64;

export type { ScreenHookDesc } from './hook-core.ts';

/**
 * A screen hook whose WGSL is still loading (water.ts createWater): its name, depth and parameters stand, `wgsl` is a
 * placeholder, and `loaded` gives the whole description. sceneScreenHook waits for it inside the backend's build, so the
 * backend still begins in Engine.createScene's call.
 */
export interface PendingScreenHook extends ScreenHookDesc {
  readonly loaded: Promise<ScreenHookDesc>;
}

export interface ScreenTexture {
  readonly name: string;
  readonly dimension: TexelDimension;
}

export interface ScreenHookDef {
  readonly name: string;
  readonly wgsl: string;
  readonly params: readonly HookParam[];
  /** vec4f the parameters take; 0 for a hook without a parameter block. */
  readonly blocks: number;
  readonly depth: boolean;
  readonly distort: boolean;
  readonly grade: boolean;
  /** Its display, or else grade, returns vec4f: only a pass with an output of four channels stores it. */
  readonly four?: boolean;
  readonly display: boolean;
  /** The typed textures of the pass of a list it is planned for, in binding order; absent without any. */
  readonly textures?: readonly ScreenTexture[];
  readonly module: HookModule;
  /** An engine-owned pass (ScreenEffect): its source in the backend's language, drawn in place of the hook. */
  readonly effect?: { readonly motion: boolean; readonly source: string; readonly forward?: ForwardEffect };
}

/**
 * The names the output pass's WGSL declares (hooks.ts engineModuleNames of both canvas variants of
 * shaders/output.wgsl.ts), which a screen hook's own may not take on either backend. Written out so the WebGL 2 renderer,
 * which loads no WGSL, accepts the screen hooks WebGPU accepts; test/render/screen-hooks.test.ts holds the list equal
 * to what the WGSL declares. Names its GLSL output shader declares besides, it gives the hook's another spelling.
 */
export const SCREEN_ENGINE_NAMES: readonly string[] = [
  'FLAG_AUTO_EXPOSURE', 'FLAG_BLOOM', 'FLAG_DEBUG_RAMP', 'FLAG_DISPLAY_COLOR', 'FLAG_DITHER', 'FLAG_DOF', 'FLAG_GRAIN',
  'FLAG_LUT', 'FLAG_SHARPEN', 'FLAG_VIGNETTE', 'Frame', 'FullscreenOut', 'LIGHT_LAYERS', 'Post', 'TM_ACES', 'TM_AGX',
  'TM_LINEAR', 'TONEMAP_NONE', 'TONEMAP_PBR_NEUTRAL', 'acesFitted', 'agx', 'alpha', 'bloomTex', 'c', 'debugRamp',
  'dofTex', 'e', 'expo', 'exposureState', 'frame', 'fs_output', 'hash01', 'hdr', 'hues', 'ign', 'linearSampler',
  'linearToSrgb', 'lutTex', 'maxOf', 'n', 'o', 'pbrNeutral', 'post', 's', 'sceneAlpha', 'sceneColor', 'sceneTap',
  'sceneToDisplay', 'sharpenedTap', 'srgb', 'toneMap', 'v', 'vs_fullscreen', 'w',
];

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Names the composition adds to the output module; a hook may not declare them. */
const DEPTH_NAMES = ['sceneDepthAt', 'sceneWorldAt', 'sceneProject', 'screenDepth'];
const COMPOSED_NAMES = ['ScreenHookIn', 'ScreenHookParams', 'sceneColorAt', 'screenHookIn', 'screenParams'];

/** The structs a screen hook's functions take, with its parameters' when it declares any. */
export function screenStructs(params: readonly HookParam[]): string {
  const p = params.length > 0;
  return `${p ? `struct ScreenHookParams { ${params.map((q) => `${q.name}: ${q.type}`).join(', ')} }\n` : ''}`
    + `struct ScreenHookIn { uv: vec2f, pixel: vec2f, size: vec2f, time: f32${p ? ', params: ScreenHookParams' : ''} }\n`;
}

/**
 * What the subset checker and the device compile check see: the structs, and sceneColorAt's signature. Its body
 * here is a stand-in, never emitted; the composed module defines it over the output pass's scene tap.
 */
export function screenEnvironment(params: readonly HookParam[], depth = false): string {
  const extra = depth ? `fn sceneDepthAt(uv: vec2f) -> f32 { return uv.x; }
fn sceneWorldAt(uv: vec2f, depth: f32) -> vec3f { return vec3f(uv, depth); }
fn sceneProject(world: vec3f) -> vec4f { return vec4f(world, 1.0); }
` : '';
  return `${screenStructs(params)}fn sceneColorAt(uv: vec2f) -> vec3f { return vec3f(uv, 0.0); }\n${extra}`;
}

/**
 * Checks a screen hook's description and source and returns its definition. `engineNames`: the names the output
 * modules declare at module scope (hooks.ts engineModuleNames), which the hook's own may not take.
 */
export function checkScreenHookDesc(d: ScreenHookDesc, engineNames: ReadonlySet<string>, chain?: ScreenHookChain): ScreenHookDef {
  if (d === null || typeof d !== 'object' || Array.isArray(d)) fail('screen: expected { name, wgsl, params? }');
  if (typeof d.name !== 'string' || !NAME.test(d.name)) fail(`screen: name ${String(d.name)} is not a letter followed by up to 63 letters, digits, _ or -`);
  if (typeof d.wgsl !== 'string') fail(`screen hook ${d.name}: wgsl must be a string`);
  const where = `screen hook ${d.name}`;
  if (d.depth !== undefined && typeof d.depth !== 'boolean') fail(`${where}: depth must be a boolean`);
  if (d.effect !== undefined && chain === undefined) fail(`${where}: a screen effect belongs in a list of passes: screen: [...]`);
  if (d.params !== undefined && (d.params === null || typeof d.params !== 'object' || Array.isArray(d.params))) {
    fail(`${where}: params must be an object of name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  }
  const params = d.params === undefined ? [] : packNamedFloats(where, 'parameter', d.params, SCREEN_PARAM_FLOATS, RESERVED_WORDS);
  const module = checkHook({ name: d.name, source: d.wgsl, environment: screenEnvironment(params, d.depth) + (chain?.environment ?? '') });
  const own = module.decls.filter((x) => !x.env);
  for (const x of own) {
    if (engineNames.has(x.name) || COMPOSED_NAMES.includes(x.name) || ((d.depth || chain !== undefined) && DEPTH_NAMES.includes(x.name))
      || (chain !== undefined && x.name.startsWith('screenInput'))) {
      fail(`${where}: ${x.pos.line}:${x.pos.col}: '${x.name}' is a name of the engine's output shader; rename it`);
    }
    // The WebGL 2 glue calls the stage functions by name and declares the composed ones as spelled.
    if (glslReserves(x.name)) fail(`${where}: ${x.pos.line}:${x.pos.col}: '${x.name}' is a word GLSL reserves, so the hook could not run on WebGL 2`);
  }
  const fn = (n: string): FnDecl | undefined => own.find((x): x is FnDecl => x.kind === 'fn' && x.name === n);
  const distort = fn('distort'), grade = fn('grade'), display = fn('display');
  if (distort === undefined && grade === undefined && display === undefined) fail(`${where}: declares none of fn distort, fn grade and fn display`);
  if (chain !== undefined && chain.afterOutput && grade !== undefined) {
    fail(`${where}: ${grade.pos.line}:${grade.pos.col}: an 'after-output' pass works on display colour, so it declares fn display, not fn grade`);
  }
  if (chain !== undefined && !chain.afterOutput && display !== undefined) {
    fail(`${where}: ${display.pos.line}:${display.pos.col}: fn display works on display colour, so its pass needs stage 'after-output'`);
  }
  if (chain === undefined && d.depth === true && display !== undefined) {
    fail(`${where}: ${display.pos.line}:${display.pos.col}: a hook that reads depth runs before the temporal resolve and tone mapping, so it cannot declare fn display`);
  }
  const input = (module.decls.find((x) => x.kind === 'struct' && x.name === 'ScreenHookIn') as { type: WType }).type;
  const V2: WType = { k: 'vec', n: 2, s: 'f32' }, V3: WType = { k: 'vec', n: 3, s: 'f32' };
  const signature = (f: FnDecl, args: readonly WType[], ret: WType, text: string): void => {
    if (f.params.length !== args.length || f.params.some((p, i) => !sameType(p.type, args[i])) || !sameType(f.ret, ret)) {
      fail(`${where}: ${f.pos.line}:${f.pos.col}: ${f.name} must be ${text}, not (${f.params.map((p) => typeName(p.type)).join(', ')}) -> ${typeName(f.ret)}`);
    }
  };
  if (distort !== undefined) signature(distort, [input], V2, 'fn distort(c: ScreenHookIn) -> vec2f');
  // In a list, the function whose colour is stored, display or else grade, may return four values (ScreenHookDef.four).
  const V4: WType = { k: 'vec', n: 4, s: 'f32' }, stored = display ?? grade;
  const four = chain !== undefined && stored !== undefined && sameType(stored.ret, V4);
  const returns = (f: FnDecl): WType => (four && f === stored ? V4 : V3);
  if (grade !== undefined) signature(grade, [input, V3], returns(grade), 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f');
  if (display !== undefined) signature(display, [input, V3], returns(display), 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f');
  const last = params[params.length - 1];
  return {
    name: d.name, wgsl: d.wgsl, params, blocks: last === undefined ? 0 : (last.offset + last.width + 3) >> 2,
    depth: d.depth === true, distort: distort !== undefined, grade: grade !== undefined, display: display !== undefined, module,
    ...(four ? { four } : {}),
  };
}

/** What a pass of a screen pass chain adds to the check: its input functions, and whether it works on display colour. */
export interface ScreenHookChain {
  readonly environment: string;
  readonly afterOutput: boolean;
}

/** Whether two descriptions of one name make the same hook (a name keeps its hook for the engine's life). */
export function sameScreenHook(a: ScreenHookDef, b: ScreenHookDef): boolean {
  return a.depth === b.depth && a.wgsl === b.wgsl && a.params.length === b.params.length && a.params.every((p, i) => p.name === b.params[i].name && p.type === b.params[i].type);
}

/**
 * The engine's screen hook of `checked`'s name: the one registered before, which must be the same hook, or, for a new
 * name, `checked` once `add` registers it (null before). A new name past MAX_SCREEN_HOOKS is refused.
 */
export function screenHookOf(registry: Map<string, ScreenHookDef>, checked: ScreenHookDef, add: boolean): ScreenHookDef | null {
  const known = registry.get(checked.name);
  if (known !== undefined) {
    if (!sameScreenHook(known, checked)) fail(`screen hook ${checked.name}: another scene registered this name with other source or parameters; screen hooks keep their name for the engine's life`);
    return known;
  }
  if (registry.size >= MAX_SCREEN_HOOKS) fail(`screen hook ${checked.name}: an engine registers at most ${MAX_SCREEN_HOOKS} screen hooks in its life`);
  if (!add) return null;
  registry.set(checked.name, checked);
  return checked;
}

/**
 * A scene's screen hook (SceneOptions.screen), on either backend: checked by the portable subset against
 * `engineNames`, refused when it grades in a scene with display-space fog (`fogSpace` 'srgb': the forward pass writes
 * display colour, so there is no radiance), then the engine's hook of that name, registered for the engine's life.
 * `compile` checks a name not seen before on the backend's compiler first, so one it refuses keeps no name.
 */
export async function sceneScreenHook(
  registry: Map<string, ScreenHookDef>, desc: ScreenHookDesc, fogSpace: string | null, engineNames: ReadonlySet<string>,
  compile: ((def: ScreenHookDef) => Promise<void>) | null,
): Promise<ScreenHookDef> {
  const checked = checkScreenHookDesc(desc !== null && typeof desc === 'object' && 'loaded' in desc ? await (desc as PendingScreenHook).loaded : desc, engineNames);
  if (checked.grade && fogSpace === 'srgb') {
    fail(`screen hook ${checked.name}: grade reads the scene's radiance, which a scene with display-space fog does not keep (its forward pass writes display colour)`);
  }
  const before = screenHookOf(registry, checked, false);
  if (before !== null) return before;
  if (compile !== null) await compile(checked);
  // A scene loading beside this one may have registered the name meanwhile.
  return screenHookOf(registry, checked, true)!;
}

/** Refuses SceneOptions.screenParams in a scene without a screen hook. */
export function checkScreenParamsHook(options: { readonly screen?: unknown; readonly screenParams?: unknown }): void {
  if (Array.isArray(options.screen) && options.screenParams !== undefined) {
    fail('screenParams: a list of screen passes takes each pass\'s values in its params, not screenParams');
  }
  if (options.screen === undefined && options.screenParams !== undefined) fail('screenParams: the scene has no screen hook (SceneOptions.screen) whose parameters they set');
}

/**
 * Compiles a screen hook's WGSL with its environment on the device and throws an EngineError with WebGPU's messages,
 * at the hook's own lines, if it refuses it.
 */
export async function checkScreenHookCompiles(device: GPUDevice, def: ScreenHookDef, environment = ''): Promise<void> {
  const env = screenEnvironment(def.params, def.depth) + environment;
  const envLines = env.split('\n').length - 1;
  const module = device.createShaderModule({ label: `screen hook ${def.name}`, code: `${env}${def.wgsl}` });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    fail(`screen hook ${def.name}: WebGPU refuses it: ${errors.map((m) => `${m.lineNum - envLines}:${m.linePos}: ${m.message}`).join('; ')}`);
  }
}

// ---------------------------------------------------------------------------
// Composition into the output pass's WGSL

/** fs_output's line that maps the canvas uv to the scene texture's: a distort hook's uv takes its place. */
export const OUTPUT_UV_ANCHOR: string = '  let uv = v.uv * post.sceneUv.xy;\n';
/** Depth of field's four taps and the bloom tap, at the canvas uv. */
export const OUTPUT_DOF_TAP: string = 'textureSampleLevel(dofTex, linearSampler, v.uv + ';
export const OUTPUT_BLOOM_TAP: string = 'textureSampleLevel(bloomTex, linearSampler, v.uv, 0.0)';
/** The debug ramp's line, which follows the bloom mix (both canvas variants begin it so): grade goes before it. */
export const OUTPUT_GRADE_ANCHOR: string = '  if (debugRampOn) { hdr = debugRamp(v.uv);';
/** The line after the LUT, where grain and dither begin: display goes before it. */
export const OUTPUT_DISPLAY_ANCHOR: string = '  let p = v.position.xy;\n';
/** fs_output's entry, before which the hook's text goes. */
export const OUTPUT_ENTRY_ANCHOR: string = '@fragment\nfn fs_output(';

/** The group and binding of a screen hook's parameter block (group 0 stays the engine's output group). */
export { SCREEN_PARAMS_GROUP } from './hook-core.ts';

/**
 * A depth hook's three functions over `screenDepth` (the single-sample scene depth) and the frame uniform's viewport
 * and matrices, used by screen-depth-pass.ts before temporal resolve.
 */
export const SCREEN_DEPTH_FUNCTIONS: string = `fn sceneDepthAt(uv: vec2f) -> f32 {
  let pixel = clamp(vec2i(uv * frame.viewport.xy), vec2i(0), vec2i(frame.viewport.xy) - vec2i(1));
  return textureLoad(screenDepth, pixel, 0);
}
fn sceneWorldAt(uv: vec2f, depth: f32) -> vec3f {
  let p = frame.invViewProj * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), depth, 1.0);
  return p.xyz / max(p.w, 1e-8);
}
fn sceneProject(world: vec3f) -> vec4f {
  let p = frame.viewProj * vec4f(world, 1.0);
  return vec4f(p.xy * vec2f(0.5, -0.5) + vec2f(0.5 * p.w), p.zw);
}`;

/**
 * The output pass's module (`base`: shaders/output.wgsl.ts, either canvas variant) with `def` composed in. Every
 * anchor must occur as often as expected, or composing throws, so a change to the output shader cannot drop a stage.
 */
export function composeScreenHook(base: string, def: ScreenHookDef): string {
  const p = def.params.length > 0;
  const fields = def.params.map((q) => `screenParams[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`);
  const text = `// ---- screen hook ${def.name}
${screenStructs(def.params)}${p ? `@group(${SCREEN_PARAMS_GROUP}) @binding(0) var<uniform> screenParams: array<vec4f, ${def.blocks}>;\n` : ''}
// The scene's radiance at a canvas uv (the output pass's scene tap, on the scene texture's sub-rectangle).
fn sceneColorAt(uv: vec2f) -> vec3f { return sceneTap(uv * post.sceneUv.xy); }

fn screenHookIn(v: FullscreenOut) -> ScreenHookIn {
  return ScreenHookIn(v.uv, v.position.xy, frame.output.xy, frame.time.x${p ? `, ScreenHookParams(${fields.join(', ')})` : ''});
}

${def.wgsl}

`;
  const edits: [string, string, number][] = [
    [OUTPUT_ENTRY_ANCHOR, `${text}${OUTPUT_ENTRY_ANCHOR}`, 1],
    [OUTPUT_UV_ANCHOR, `  let hc = screenHookIn(v);\n${def.distort ? '  let tapUv = distort(hc);\n  let uv = tapUv * post.sceneUv.xy;\n' : OUTPUT_UV_ANCHOR}`, 1],
  ];
  if (def.distort) {
    edits.push([OUTPUT_DOF_TAP, editText(OUTPUT_DOF_TAP, [['v.uv', 'tapUv', 1]], 'screen DoF tap'), 4]);
    edits.push([OUTPUT_BLOOM_TAP, editText(OUTPUT_BLOOM_TAP, [['v.uv', 'tapUv', 1]], 'screen bloom tap'), 1]);
  }
  if (def.grade) edits.push([OUTPUT_GRADE_ANCHOR, `  hdr = grade(hc, hdr);\n${OUTPUT_GRADE_ANCHOR}`, 1]);
  if (def.display) edits.push([OUTPUT_DISPLAY_ANCHOR, `  srgb = display(hc, srgb);\n${OUTPUT_DISPLAY_ANCHOR}`, 1]);
  return editText(base, edits, `screen hook ${def.name}`);
}

// ---------------------------------------------------------------------------
// The scene's parameter values

/** A scene's screen hook parameters: their values as uploaded, and whether they changed since. */
export interface ScreenParamValues {
  /** Set only on a block owned by a Water, regardless of the user-supplied hook name. */
  water?: boolean;
  readonly def: ScreenHookDef;
  /** blocks × 4 floats. */
  readonly data: Float32Array;
  dirty: boolean;
}

/** The values of SceneOptions.screenParams over zeros; refuses a name the hook does not declare. */
export function screenParamValues(def: ScreenHookDef, given: unknown): ScreenParamValues {
  const data = new Float32Array(def.blocks * 4);
  if (given !== undefined) {
    if (given === null || typeof given !== 'object' || Array.isArray(given)) fail('screenParams: expected an object of values by parameter name');
    for (const [name, value] of Object.entries(given)) {
      const p = def.params.find((q) => q.name === name);
      if (p === undefined) fail(`screenParams: '${name}' is not a parameter of screen hook '${def.name}' (${def.params.map((q) => q.name).join(', ') || 'it declares none'})`);
      writeFieldValue(data, 0, p, value, 'screenParams');
    }
  }
  return { def, data, dirty: true };
}
