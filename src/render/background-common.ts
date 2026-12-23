// What both backends' backgrounds share (background.ts, gl/background.ts): the checks of a description, the pixels in
// their upload form, the hook's subset check, the live record with its uniform block, and the fit maths. No WGSL and no
// GPU objects.

import { fail } from '../core/assert.ts';
import { RESERVED_WORDS } from '../gpu/hooks/glsl-reserved.ts';
import { checkHook, sameType, typeName, type FnDecl, type HookModule, type WType } from '../gpu/hooks/wgsl-subset.ts';
import type { Background, BackgroundDesc, BackgroundFit, BackgroundHookDesc, BackgroundSource } from './background-types.ts';
import { checkEnvironmentSource, halfPixels } from './environment-source.ts';
import type { EnvironmentImage } from './environments.ts';
import type { HookParam } from './hook-core.ts';
import { writeFieldValue } from './instance-fields.ts';
import { packNamedFloats } from './named-floats.ts';

export const MODE_IMAGE = 0, MODE_PANORAMA = 1, MODE_CUBE = 2;
/** Background hooks an engine registers at most in its life: each keeps a pipeline or program for that life. */
export const MAX_BACKGROUND_HOOKS = 64;
export const BACKGROUND_PARAM_FLOATS = 16;
/** Floats of the uniform block: (intensity, cos, sin, mode), (image aspect, fit, range compressed, 0), 16 parameters. */
export const BACKGROUND_UNIFORM_FLOATS = 8 + BACKGROUND_PARAM_FLOATS;
const FITS: readonly BackgroundFit[] = ['cover', 'contain', 'stretch'];
/** Names the composition adds to a hook's module. */
const ENGINE_NAMES = ['BackgroundHookIn', 'BackgroundHookParams', 'Frame', 'frame', 'bg', 'BackgroundUniform', 'vs_background', 'fs_background', 'BgOut', 'worldDir'];
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export interface BackgroundHookDef {
  readonly name: string;
  readonly wgsl: string;
  readonly params: readonly HookParam[];
  readonly module: HookModule;
}

/** A background's pixels in upload form: RGBA half floats (float sources) or sRGB bytes, one image or six faces. */
export interface BackgroundPixels {
  readonly mode: number;
  readonly width: number;
  readonly height: number;
  readonly float: boolean;
  readonly faces: readonly (Uint16Array | Uint8Array)[];
}

export function hookStructs(params: readonly HookParam[]): string {
  const p = params.length > 0;
  return `${p ? `struct BackgroundHookParams { ${params.map((q) => `${q.name}: ${q.type}`).join(', ')} }\n` : ''}`
    + `struct BackgroundHookIn { dir: vec3f, uv: vec2f, time: f32${p ? ', params: BackgroundHookParams' : ''} }\n`;
}

/** Checks a hook's description and source against the portable subset; fails naming the line. */
export function checkBackgroundHook(d: BackgroundHookDesc): BackgroundHookDef {
  if (d === null || typeof d !== 'object') fail('background: hook must be { name, wgsl, params? }');
  if (typeof d.name !== 'string' || !NAME.test(d.name)) fail(`background hook: name ${String(d.name)} is not a letter followed by up to 63 letters, digits, _ or -`);
  const where = `background hook ${d.name}`;
  if (typeof d.wgsl !== 'string') fail(`${where}: wgsl must be a string`);
  if (d.params !== undefined && (d.params === null || typeof d.params !== 'object' || Array.isArray(d.params))) {
    fail(`${where}: params must be an object of name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  }
  const params = d.params === undefined ? [] : packNamedFloats(where, 'parameter', d.params, BACKGROUND_PARAM_FLOATS, RESERVED_WORDS);
  const module = checkHook({ name: d.name, source: d.wgsl, environment: hookStructs(params) });
  const own = module.decls.filter((x) => !x.env);
  for (const x of own) {
    if (ENGINE_NAMES.includes(x.name)) fail(`${where}: ${x.pos.line}:${x.pos.col}: '${x.name}' is a name of the engine's background shader; rename it`);
  }
  const fn = own.find((x): x is FnDecl => x.kind === 'fn' && x.name === 'background');
  if (fn === undefined) fail(`${where}: declares no fn background`);
  const input = (module.decls.find((x) => x.kind === 'struct' && x.name === 'BackgroundHookIn') as { type: WType }).type;
  const v3: WType = { k: 'vec', n: 3, s: 'f32' };
  if (fn.params.length !== 1 || !sameType(fn.params[0].type, input) || !sameType(fn.ret, v3)) {
    fail(`${where}: ${fn.pos.line}:${fn.pos.col}: background must be fn background(c: BackgroundHookIn) -> vec3f, not (${fn.params.map((p) => typeName(p.type)).join(', ')}) -> ${typeName(fn.ret)}`);
  }
  return { name: d.name, wgsl: d.wgsl, params, module };
}

/** The engine's hook of `checked`'s name: the one registered before, which must be the same, or `checked` added. */
export function backgroundHookOf<T extends { readonly def: BackgroundHookDef }>(
  registry: Map<string, T>, checked: BackgroundHookDef, make: (def: BackgroundHookDef) => T,
): T {
  const known = registry.get(checked.name);
  if (known !== undefined) {
    const k = known.def;
    if (k.wgsl !== checked.wgsl || k.params.length !== checked.params.length
      || k.params.some((p, i) => p.name !== checked.params[i].name || p.type !== checked.params[i].type)) {
      fail(`background hook ${checked.name}: another scene registered this name with other source or parameters`);
    }
    return known;
  }
  if (registry.size >= MAX_BACKGROUND_HOOKS) fail(`background hook ${checked.name}: an engine registers at most ${MAX_BACKGROUND_HOOKS} background hooks`);
  const made = make(checked);
  registry.set(checked.name, made);
  return made;
}

function checkSource(source: BackgroundSource, limit: number): BackgroundPixels {
  const sky = source.sky !== undefined;
  let checked: ReturnType<typeof checkEnvironmentSource>;
  try {
    checked = checkEnvironmentSource(sky ? source.sky! : source.image!, limit);
    if (!sky && checked.isCube) fail('createEnvironment: an image background is one image, not cube faces');
  } catch (error) {
    throw error instanceof Error ? Object.assign(error, { message: `background${error.message.slice('createEnvironment'.length)}` }) : error;
  }
  const faces = checked.images.map((image: EnvironmentImage) => image.data instanceof Float32Array
    ? halfPixels(image.data, 65504)
    : new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength));
  return { mode: !sky ? MODE_IMAGE : checked.isCube ? MODE_CUBE : MODE_PANORAMA, width: checked.width, height: checked.height, float: checked.float, faces };
}

/** A checked description: what to draw (a hook, or pixels) and the initial record. */
export interface CheckedBackground {
  readonly hook: BackgroundHookDef | null;
  readonly pixels: BackgroundPixels | null;
  readonly state: BackgroundState;
}

export function checkBackground(desc: BackgroundDesc, limit: number, rangeCompressed = false): CheckedBackground {
  if (desc === null || typeof desc !== 'object') fail('createScene: background must be { image }, { sky } or { hook }');
  const given = ['image', 'sky', 'hook'].filter((k) => (desc as unknown as Record<string, unknown>)[k] !== undefined);
  if (given.length !== 1) fail(`background: give exactly one of image, sky and hook, not ${given.length === 0 ? 'none' : given.join(' and ')}`);
  const hook = desc.hook === undefined ? null : checkBackgroundHook(desc.hook);
  if (hook === null && desc.params !== undefined) fail('background: params belong to a hook');
  const pixels = hook === null ? checkSource(desc, limit) : null;
  const state = new BackgroundState(pixels, hook, limit, rangeCompressed);
  if (desc.intensity !== undefined) state.intensity = desc.intensity;
  if (desc.rotation !== undefined) state.rotation = desc.rotation;
  if (desc.fit !== undefined) state.fit = desc.fit;
  if (desc.params !== undefined) for (const [name, value] of Object.entries(desc.params)) state.setParam(name, value);
  return { hook, pixels, state };
}

/** The live record behind Scene.background: it keeps the uniform block, and the backend uploads it when dirty. */
export class BackgroundState implements Background {
  readonly data = new Float32Array(BACKGROUND_UNIFORM_FLOATS);
  dirty = true;
  /** The backend's: uploads a replacement image or sky. */
  upload: ((pixels: BackgroundPixels) => void) | null = null;
  /** The backends' draws (forward-pass.ts encodeSolids, gl/renderer.ts). */
  encode: ((p: GPURenderPassEncoder) => void) | null = null;
  draw: (() => void) | null = null;
  /** createBackground's: releases the background and takes it off the scene. */
  remove: () => void = () => {};
  removed = false;
  private yaw = 0;
  private readonly hook: BackgroundHookDef | null;
  private readonly limit: number;

  constructor(pixels: BackgroundPixels | null, hook: BackgroundHookDef | null, limit: number, rangeCompressed: boolean) {
    this.hook = hook; this.limit = limit;
    this.data[0] = 1; this.data[1] = 1; this.data[6] = rangeCompressed ? 1 : 0;
    if (pixels !== null) this.describe(pixels);
    else this.data[3] = -1;
  }

  /** The mode and image aspect of the pixels now drawn. */
  describe(pixels: BackgroundPixels): void {
    this.data[3] = pixels.mode; this.data[4] = pixels.width / pixels.height; this.dirty = true;
  }

  /**
   * The canvas resolve's reprojection `m` for a screen image, which stays where it is when the camera turns: the rows of
   * x, y and w become an identity's, so a background pixel reads history where it lies. A sky and a hook leave `m` as it
   * is, and so does a camera view (`view` above 0), whose depth test reads the other rows. Background pixels are the only
   * ones at depth 0, and a surface keeps its motion vectors, so nothing else moves. `m` is made again each frame.
   */
  lock(m: Float32Array, view = 0): void {
    if (view > 0 || this.data[3] !== MODE_IMAGE) return;
    for (let column = 0; column < 4; column++) {
      for (const row of [0, 1, 3]) m[column * 4 + row] = column === row ? 1 : 0;
    }
  }

  get intensity(): number { return this.data[0]; }
  set intensity(v: number) {
    if (!(Number.isFinite(v) && v >= 0)) fail(`background.intensity must be a finite number of at least 0, not ${v}`);
    this.data[0] = v; this.dirty = true;
  }

  get rotation(): number { return this.yaw; }
  set rotation(v: number) {
    if (!Number.isFinite(v)) fail(`background.rotation must be finite, not ${v}`);
    this.yaw = v; this.data[1] = Math.cos(v); this.data[2] = Math.sin(v); this.dirty = true;
  }

  get fit(): BackgroundFit { return FITS[this.data[5]]; }
  set fit(v: BackgroundFit) {
    const i = FITS.indexOf(v);
    if (i < 0) fail(`background.fit must be 'cover', 'contain' or 'stretch', not ${String(v)}`);
    this.data[5] = i; this.dirty = true;
  }

  set(source: { readonly image: EnvironmentImage } | { readonly sky: BackgroundSource['sky'] }): void {
    if (this.hook !== null) fail('background.set: a hook background takes no image');
    if (this.upload === null) fail('background.set: the scene was destroyed');
    if (source === null || typeof source !== 'object' || (source as { hook?: unknown }).hook !== undefined) {
      fail('background.set: give { image } or { sky }');
    }
    const pixels = checkSource(source as BackgroundSource, this.limit);
    this.upload(pixels);
    this.describe(pixels);
  }

  setParam(name: string, value: number | readonly number[]): void {
    const p = this.hook?.params.find((q) => q.name === name);
    if (p === undefined) fail(`background.setParam: '${name}' is not a parameter of ${this.hook === null ? 'an image or sky background' : `hook '${this.hook.name}'`}`);
    writeFieldValue(this.data, 8, p, value, 'background.setParam');
    this.dirty = true;
  }
}

/**
 * The part of a screen image a view shows: the scale of the view's centred uv into image uv (image = (view − ½) · scale
 * + ½). Above 1 on an axis leaves bars there (contain), below 1 crops (cover). The shaders compute the same.
 */
export function backgroundFitScale(out: Float64Array | number[], imageAspect: number, viewAspect: number, fit: BackgroundFit): void {
  const wider = viewAspect > imageAspect;
  let x = 1, y = 1;
  if (fit === 'cover') { if (wider) y = imageAspect / viewAspect; else x = viewAspect / imageAspect; }
  else if (fit === 'contain') { if (wider) x = viewAspect / imageAspect; else y = imageAspect / viewAspect; }
  out[0] = x; out[1] = y;
}
