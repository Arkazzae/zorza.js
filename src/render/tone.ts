// Package entry `zorzajs/tone`: a game's own automatic exposure and film curve. createExposureMeter weighs the meter and
// lets it correct only a part of a change; createFilmCurve draws the picture through a tone curve the game wrote. Each
// loads the started renderer's half (tone-webgpu.ts, gl/tone.ts), so a game that imports nothing from here fetches none
// of it, and the stock meter and output shaders keep their text.

import { fail } from '../core/assert.ts';
import { COUNT_NONE, createMemory, record, release, releaseScope, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import type { SceneCore } from './backend.ts';
import type { GlBackend } from './gl/renderer.ts';
import { writeFieldValue } from './instance-fields.ts';
import type { RenderScene } from './renderer.ts';
import { checkFilm, filmParam, type FilmCurveOptions, type FilmHalf, type MeterValues } from './tone-shared.ts';
import type { WebGpuBackend } from './webgpu-backend.ts';

export type { HookParamType } from './hook-core.ts';
export type { FilmCurveOptions } from './tone-shared.ts';

/** What the functions of zorzajs/tone take: the scene createScene returned. */
export interface ToneScene {
  readonly destroyed: boolean;
}

/** What createExposureMeter may be given besides the scene. */
export interface ExposureMeterOptions {
  /** ExposureMeter.strength at the start. @default 1 */
  readonly strength?: number;
  /** ExposureMeter.centerWeight at the start. @default 0 */
  readonly centerWeight?: number;
}

/**
 * How the engine's automatic exposure (PostSettings.autoExposure) meters and corrects, in place of the stock way. It
 * applies to the frames of the scene and its camera views; the other exposure settings stay as they are.
 */
export interface ExposureMeter {
  /**
   * The part of a change the exposure takes back, 0 to 1: the correction is (key / metered) ^ strength, before
   * exposureCompensation and the limits. 1 is the stock correction, 0 none.
   */
  strength: number;
  /**
   * How much more the middle of the picture counts, 0 to 1. At 0 the stock weights; at 1 a point's weight falls to
   * nothing at the circle that touches the picture's sides, so the corners and edges are not metered.
   */
  centerWeight: number;
  /** Gives the engine the stock meter back. */
  remove(): void;
}

/** A game's tone curve, which draws the scene's picture in place of PostSettings.toneMapper. */
export interface FilmCurve {
  /** Set false to draw with PostSettings.toneMapper again. True at the start. */
  enabled: boolean;
  /** Sets one of the live numbers. Allocation-free. */
  set(name: string, value: number | ArrayLike<number>): void;
  /** Releases what createFilmCurve made. */
  remove(): void;
}

/** The scene's backend and core, checked. */
function open(scene: ToneScene, what: string): { backend: WebGpuBackend | GlBackend; core: SceneCore } {
  if (scene === null || typeof scene !== 'object') fail(`${what}: give the scene createScene returned`);
  if (scene.destroyed) fail(`${what}: the scene was destroyed`);
  const core = (scene as unknown as { readonly internal?: SceneCore }).internal;
  if (core?.host === undefined) fail(`${what}: give the scene createScene returned`);
  return { backend: core.host[0] as WebGpuBackend | GlBackend, core };
}

/** `stop` runs once: by the returned call, or when the scene is destroyed. `mem` goes with it. */
function keep(core: SceneCore, mem: GpuMemory, label: string, stop: () => void): () => void {
  let live = true;
  const owned = {
    label,
    destroy: () => {
      if (!live) return;
      live = false;
      stop();
      releaseScope(mem);
    },
  } as unknown as OwnedGpuObject;
  record(core.mem, owned, COUNT_NONE, 0);
  return () => { if (live) release(core.mem, owned); };
}

function unit(value: unknown, what: string): number {
  if (!Number.isFinite(value) || (value as number) < 0 || (value as number) > 1) fail(`${what} must be a number from 0 to 1, not ${String(value)}`);
  return value as number;
}

/** One meter and one film curve an engine at a time. */
const meters = new WeakSet<object>(), films = new WeakSet<object>();

/**
 * Gives the engine of `scene` an exposure meter of its own. Load-time work; it goes with the scene, or earlier with
 * `remove()`. It takes effect where the engine's automatic exposure runs (PostSettings.autoExposure).
 *
 * @example
 * engine.post.autoExposure = true;
 * const meter = await createExposureMeter(scene, { strength: 0.32, centerWeight: 0.5 });
 */
export async function createExposureMeter(scene: ToneScene, options: ExposureMeterOptions = {}): Promise<ExposureMeter> {
  if (options === null || typeof options !== 'object') fail('createExposureMeter: expected an options object');
  const values: MeterValues = {
    strength: unit(options.strength ?? 1, 'createExposureMeter: strength'),
    centerWeight: unit(options.centerWeight ?? 0, 'createExposureMeter: centerWeight'),
  };
  const { backend, core } = open(scene, 'createExposureMeter');
  if (meters.has(backend)) fail('createExposureMeter: the engine has a meter; remove() it first');
  meters.add(backend);
  const mem = createMemory(core.mem);
  let detach: () => void;
  try {
    detach = backend.backend === 'webgpu'
      ? await (await import('./tone-webgpu.ts')).attachMeter((backend as WebGpuBackend).renderer, core as unknown as RenderScene, values)
      : (await import('./gl/tone.ts')).attachGlMeter(backend as GlBackend, values);
    if (scene.destroyed) { detach(); fail('createExposureMeter: the scene was destroyed'); }
  } catch (error) {
    meters.delete(backend);
    releaseScope(mem);
    throw error;
  }
  const remove = keep(core, mem, 'exposure meter', () => { detach(); meters.delete(backend); });
  return {
    get strength() { return values.strength; },
    set strength(v) { values.strength = unit(v, 'ExposureMeter.strength'); },
    get centerWeight() { return values.centerWeight; },
    set centerWeight(v) { values.centerWeight = unit(v, 'ExposureMeter.centerWeight'); },
    remove,
  };
}

/**
 * Draws the picture of `scene` through the game's own tone curve, in place of the engine's tone mapper: after bloom and
 * exposure, before a screen hook's `display`, the colour table, grain and dither. It compiles here, as load work; it goes
 * with the scene, or earlier with `remove()`. A scene with display-space fog tone-maps in its forward pass and is refused.
 * The camera views of the scene that draw to the canvas use it too. sceneColorForDisplay does not know the curve.
 *
 * @example
 * const film = await createFilmCurve(scene, {
 *   wgsl: 'fn film(color: vec3f, p: FilmParams) -> vec3f { return max(color / (color + vec3f(1.0)), vec3f(p.black)); }',
 *   params: { black: 'f32' }, values: { black: 0.02 },
 * });
 * film.set('black', 0.03);
 */
export async function createFilmCurve(scene: ToneScene, options: FilmCurveOptions): Promise<FilmCurve> {
  const def = checkFilm(options);
  const { backend, core } = open(scene, 'createFilmCurve');
  if (core.fog?.space === 'srgb') fail('createFilmCurve: a scene with display-space fog tone-maps in its forward pass, so a film curve cannot draw it');
  if (films.has(core)) fail('createFilmCurve: the scene has a film curve; remove() it first');
  films.add(core);
  const mem = createMemory(core.mem);
  let half: FilmHalf;
  try {
    half = backend.backend === 'webgpu'
      ? await (await import('./tone-webgpu.ts')).attachFilm((backend as WebGpuBackend).renderer, core as unknown as RenderScene, mem, def)
      : (await import('./gl/tone.ts')).attachGlFilm(backend as GlBackend, core, mem, def);
    if (scene.destroyed) { half.release(); fail('createFilmCurve: the scene was destroyed'); }
  } catch (error) {
    films.delete(core);
    releaseScope(mem);
    throw error;
  }
  let enabled = true, live = true;
  half.use(true);
  const remove = keep(core, mem, 'film curve', () => { live = false; half.release(); films.delete(core); });
  return {
    get enabled() { return enabled; },
    set enabled(on) {
      if (typeof on !== 'boolean') fail('FilmCurve.enabled must be a boolean');
      enabled = on;
      if (live) half.use(on);
    },
    set(name, value) {
      writeFieldValue(def.data, 0, filmParam(def.params, name, 'FilmCurve.set'), value, 'FilmCurve.set');
      if (live) half.write();
    },
    remove,
  };
}
