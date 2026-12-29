// What zorzajs/tone (tone.ts) and its two backend halves share: the check of a film curve and the records between them.

import { fail } from '../core/assert.ts';
import { glslReserves, RESERVED_WORDS } from '../gpu/hooks/glsl-reserved.ts';
import { checkHook, sameType, typeName, type FnDecl, type HookModule, type WType } from '../gpu/hooks/wgsl-subset.ts';
import type { HookParam, HookParamType } from './hook-core.ts';
import { writeFieldValue } from './instance-fields.ts';
import { packNamedFloats } from './named-floats.ts';
import { SCREEN_ENGINE_NAMES, SCREEN_PARAM_FLOATS } from './screen-hooks.ts';

const FILM_STRUCT = 'FilmParams';

/** What createFilmCurve takes besides the scene. */
export interface FilmCurveOptions {
  /**
   * WGSL of the portable subset that declares `fn film(color: vec3f) -> vec3f`, or, with `params`,
   * `fn film(color: vec3f, p: FilmParams) -> vec3f`, and any helpers. `color` is linear light after bloom and exposure;
   * the result is linear too, and is cut to 0 … 1 before the sRGB encoding.
   */
  readonly wgsl: string;
  /** Live numbers of the curve, by name, 16 floats at most. */
  readonly params?: Readonly<Record<string, HookParamType>>;
  /** Their values at the start, by name; the others are 0. */
  readonly values?: Readonly<Record<string, number | readonly number[]>>;
}

/** A checked film curve, for either backend's half. */
export interface FilmDef {
  readonly wgsl: string;
  readonly module: HookModule;
  readonly params: readonly HookParam[];
  /** vec4f the params take; 0 without any. */
  readonly blocks: number;
  /** The params' values as uploaded. */
  readonly data: Float32Array;
}

/** A backend's half of a film curve. */
export interface FilmHalf {
  /** Draws the scene with the film (true) or as without it. */
  use(on: boolean): void;
  /** Uploads FilmDef.data. */
  write(): void;
  release(): void;
}

/** The meter's two numbers, read by the backend's half each time it draws with them. */
export interface MeterValues {
  strength: number;
  centerWeight: number;
}

/** Checks a film curve's source and params, with its values at the start. */
export function checkFilm(options: FilmCurveOptions): FilmDef {
  const where = 'createFilmCurve';
  if (options === null || typeof options !== 'object') fail(`${where}: expected { wgsl, params?, values? }`);
  if (typeof options.wgsl !== 'string') fail(`${where}: wgsl must be a string`);
  const { params: declared, values } = options;
  if (declared !== undefined && (declared === null || typeof declared !== 'object' || Array.isArray(declared))) {
    fail(`${where}: params must be an object of name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  }
  const params = declared === undefined ? [] : packNamedFloats(where, 'parameter', declared, SCREEN_PARAM_FLOATS, RESERVED_WORDS);
  const struct = params.length > 0 ? `struct ${FILM_STRUCT} { ${params.map(p => `${p.name}: ${p.type}`).join(', ')} }\n` : '';
  const module = checkHook({ name: 'film', source: options.wgsl, environment: struct });
  const own = module.decls.filter(d => !d.env);
  const engine = new Set(SCREEN_ENGINE_NAMES);
  for (const d of own) {
    if (engine.has(d.name) || d.name === 'filmValues' || d.name === 'filmed') fail(`${where}: ${d.pos.line}:${d.pos.col}: '${d.name}' is a name of the engine's output shader; rename it`);
    if (glslReserves(d.name)) fail(`${where}: ${d.pos.line}:${d.pos.col}: '${d.name}' is a word GLSL reserves, so the curve could not run on WebGL 2`);
  }
  const film = own.find((d): d is FnDecl => d.kind === 'fn' && d.name === 'film');
  const signature = `fn film(color: vec3f${params.length > 0 ? `, p: ${FILM_STRUCT}` : ''}) -> vec3f`;
  if (film === undefined) fail(`${where}: declares no ${signature}`);
  const V3: WType = { k: 'vec', n: 3, s: 'f32' };
  const input = module.decls.find(d => d.kind === 'struct' && d.name === FILM_STRUCT) as { type: WType } | undefined;
  const wanted = input === undefined ? [V3] : [V3, input.type];
  if (film.params.length !== wanted.length || film.params.some((p, i) => !sameType(p.type, wanted[i])) || !sameType(film.ret, V3)) {
    fail(`${where}: film must be ${signature}, not (${film.params.map(p => typeName(p.type)).join(', ')}) -> ${typeName(film.ret)}`);
  }
  const last = params[params.length - 1];
  const blocks = last === undefined ? 0 : (last.offset + last.width + 3) >> 2;
  const data = new Float32Array(blocks * 4);
  for (const [name, value] of Object.entries(values ?? {})) writeFieldValue(data, 0, filmParam(params, name, `${where}: values`), value, `${where}: values`);
  return { wgsl: options.wgsl, module, params, blocks, data };
}

/** The declared param of `name`. Allocation-free for a declared one. */
export function filmParam(params: readonly HookParam[], name: string, where: string): HookParam {
  for (const p of params) if (p.name === name) return p;
  return fail(`${where}: '${name}' is not a parameter of the film curve (${params.map(p => p.name).join(', ') || 'it declares none'})`);
}

