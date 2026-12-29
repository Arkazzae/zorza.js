// Package entry of `zorzajs/volume-hooks`: volumes whose medium is a function written in WGSL. Nothing of it is part of
// `zorzajs`: a box's description carries the code that draws it, so a scene without one downloads none of it.

import { fail } from '../core/assert.ts';
import { RESERVED_WORDS } from '../gpu/hooks/glsl-reserved.ts';
import { checkHook, sameType, typeName, type FnDecl, type HookModule, type WType } from '../gpu/hooks/wgsl-subset.ts';
import type { HookParamType } from '../render/hook-core.ts';
import { writeFieldValue } from '../render/instance-fields.ts';
import { PARAM_NAME, packNamedFloats } from '../render/named-floats.ts';
import type { VolumeDesc } from '../render/volume-fields.ts';
import type { TexelDimension } from '../scene-contract/content-types.ts';
import { MARCH_NAMES, mediumEnvironment, PARAM_VECTORS, type MediumTexture } from './compose.ts';
import type { MediumDefinition, MediumState } from './definition.ts';
import { glMedium } from './gl.ts';
import { gpuMedium } from './gpu.ts';

export type { VolumeHook } from '../render/volume-hook.ts';

/** Values by parameter name: a number for an f32, else as many numbers as the type has. @experimental */
export type VolumeHookValues = Readonly<Record<string, number | ArrayLike<number>>>;

/** How finely a box of a hook is marched. @experimental */
export interface VolumeSteps {
  /** Metres between samples along the ray. Absent: the quality tier's count over the box's density grid. */
  readonly stepLength?: number;
  /** The most samples a ray takes with a stepLength, 1 to 256. Default 64. */
  readonly maxSteps?: number;
}

/** What volumeHook takes. `stepLength` and `maxSteps` are the default of its boxes. @experimental */
export interface VolumeHookDesc extends VolumeSteps {
  /** Names the hook in errors and in GPU labels. */
  readonly name: string;
  /**
   * The portable WGSL subset, declaring `fn medium(c: MediumIn) -> Medium` and any helpers. `MediumIn` holds `uvw`
   * (the point in the box, 0 to 1), `world` (metres), `time` (seconds), `density` (the box's grid at the point) and
   * `params`. `Medium` holds `extinction` (per metre), `scattering` (albedo, 0 to 1) and `emission` (per metre).
   */
  readonly wgsl: string;
  /** Live numbers of each box, read as `c.params.<name>`: 16 floats at most, each within one vec4f. */
  readonly params?: Readonly<Record<string, HookParamType>>;
  /** The values a box starts with where its own give none; the rest are 0. */
  readonly values?: VolumeHookValues;
  /**
   * Textures the function samples, 4 at most: its name for each, and the texture's index in SceneContent.textures.
   * `name` is declared with the sampler `nameSampler`; sample with textureSampleLevel.
   */
  readonly textures?: Readonly<Record<string, number>>;
  /** The shape of a texture that is not 2D (texelTexture of zorzajs/texels). */
  readonly textureTypes?: Readonly<Record<string, TexelDimension>>;
  /** The textures that repeat outside 0 to 1; the others clamp to their edges. */
  readonly repeat?: readonly string[];
}

/**
 * A box that a hook fills: a VolumeDesc without the constant medium, with the box's own parameters and steps. The
 * density grid is optional and full by default; the function reads it as `c.density`. @experimental
 */
export type HookedVolume = Omit<VolumeDesc, 'size' | 'medium' | 'hook'> & VolumeSteps & {
  readonly size?: VolumeDesc['size'];
  /** Henyey–Greenstein asymmetry of what scatters, strictly between -1 and 1. Default 0. */
  readonly anisotropy?: number;
  /** This box's parameters, over the hook's. */
  readonly values?: VolumeHookValues;
};

/** The description of one hooked box, and the handle of its live parameters. @experimental */
export interface HookedVolumeDesc extends VolumeDesc {
  /** Changes the named parameters of this box, from the next frame. */
  set(values: VolumeHookValues): void;
}

/** A medium that is a function. Its boxes share one shader. @experimental */
export interface VolumeMediumHook {
  /** One box of this medium, for SceneOptions.volumes and addVolume. Each call makes a box with values of its own. */
  volume(box: HookedVolume): HookedVolumeDesc;
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_TEXTURES = 4;
/** Calls a march cannot make: they take gradients from neighbouring pixels, which a loop of samples does not have. */
const IMPLICIT = /\b(textureSample|textureSampleBias|dpd[xy](?:Coarse|Fine)?|fwidth(?:Coarse|Fine)?)\s*\(|\bdiscard\b/;
/** An id for each distinct shader, which names its march pipelines. */
const ids = new Map<string, number>();

function checkTextures(where: string, d: VolumeHookDesc): MediumDefinition['textures'] {
  const given = d.textures ?? {}, types = d.textureTypes ?? {}, repeat = d.repeat ?? [];
  const names = Object.keys(given);
  for (const name of [...Object.keys(types), ...repeat]) {
    if (!names.includes(name)) fail(`${where}: '${name}' of textureTypes or repeat is not one of its textures (${names.join(', ') || 'it declares none'})`);
  }
  if (names.length > MAX_TEXTURES) fail(`${where}: samples at most ${MAX_TEXTURES} textures, not ${names.length}`);
  return names.map((name) => {
    if (!PARAM_NAME.test(name) || RESERVED_WORDS.wgsl.has(name) || RESERVED_WORDS.glsl(name) || MARCH_NAMES.has(name)) {
      fail(`${where}: texture name ${name} is not a lower-case letter followed by up to 31 letters or digits that neither WGSL, GLSL nor the march shader takes`);
    }
    const index = given[name];
    if (!Number.isInteger(index) || index < 0) fail(`${where}: textures.${name} must be an index in SceneContent.textures`);
    const dimension = (types[name] ?? '2d') as MediumTexture['dimension'];
    if (dimension !== '2d' && dimension !== '3d' && dimension !== '2d-array') fail(`${where}: textureTypes.${name} must be '3d' or '2d-array'`);
    return { name, index, dimension, repeat: repeat.includes(name) };
  });
}

function checkMedium(name: string, wgsl: string, environment: string, textures: readonly MediumTexture[]): HookModule {
  const where = `volume hook ${name}`;
  const module = checkHook({ name, source: wgsl, environment });
  const own = module.decls.filter((x) => !x.env);
  for (const x of own) {
    if (MARCH_NAMES.has(x.name)) fail(`${where}: ${x.pos.line}:${x.pos.col}: '${x.name}' is a name of the march shader; rename it`);
  }
  const code = wgsl.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  const implicit = IMPLICIT.exec(code);
  if (implicit !== null) fail(`${where}: ${implicit[1] ?? 'discard'} is not for a march; sample with textureSampleLevel`);
  for (const [, texture, sampler] of code.matchAll(/textureSample(?:Level|Grad)\s*\(\s*(\w+)\s*,\s*(\w+)/g)) {
    // WebGL 2 samples a texture with the state of its own unit, whichever sampler the call names.
    if (textures.some((t) => t.name === texture) && sampler !== `${texture}Sampler`) fail(`${where}: sample ${texture} with ${texture}Sampler, not ${sampler}`);
  }
  const medium = own.find((x): x is FnDecl => x.kind === 'fn' && x.name === 'medium');
  if (medium === undefined) fail(`${where}: declares no fn medium(c: MediumIn) -> Medium`);
  const struct = (n: string): WType => (module.decls.find((x) => x.kind === 'struct' && x.name === n) as { type: WType }).type;
  if (medium.params.length !== 1 || !sameType(medium.params[0].type, struct('MediumIn')) || !sameType(medium.ret, struct('Medium'))) {
    fail(`${where}: ${medium.pos.line}:${medium.pos.col}: medium must be fn medium(c: MediumIn) -> Medium, not (${medium.params.map((p) => typeName(p.type)).join(', ')}) -> ${typeName(medium.ret)}`);
  }
  return module;
}

/** The steps of `d`, checked, over `under`. */
function steps(where: string, d: VolumeSteps, under: VolumeSteps): VolumeSteps {
  const { stepLength = under.stepLength, maxSteps = under.maxSteps } = d;
  if (stepLength !== undefined && !(Number.isFinite(Math.fround(stepLength)) && Math.fround(stepLength) > 0)) fail(`${where}: stepLength must be a positive number of metres`);
  if (d.maxSteps !== undefined && stepLength === undefined) fail(`${where}: maxSteps bounds the steps of a stepLength; give one`);
  if (maxSteps !== undefined && !(Number.isInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 256)) fail(`${where}: maxSteps must be an integer from 1 to 256`);
  return { stepLength, maxSteps };
}

/**
 * A medium for volumes that is a function: its own density, colour and glow at every point of a box. The march keeps
 * everything else of a volume: scene depth, shadows, lamps, fog, order and temporal history. createScene and addVolume
 * compile it, one pipeline for each hook and set of volume options.
 *
 * @throws {EngineError} For WGSL outside the portable subset, a wrong signature, parameter, texture or step.
 * @experimental
 * @example
 * const flame = volumeHook({ name: 'flame', wgsl, params: { heat: 'f32' }, stepLength: 0.01 });
 * const candle = flame.volume({ position: [0, 1, 0], halfSize: [0.05, 0.1, 0.05], values: { heat: 1 } });
 * await engine.createScene(content, { volumes: [candle] });
 * candle.set({ heat: 0.8 });
 */
export function volumeHook(desc: VolumeHookDesc): VolumeMediumHook {
  if (desc === null || typeof desc !== 'object') fail('volumeHook: expected { name, wgsl }');
  const { name, wgsl } = desc;
  if (typeof name !== 'string' || !NAME.test(name)) fail(`volumeHook: name ${String(name)} is not a letter followed by up to 63 letters, digits, _ or -`);
  const where = `volume hook ${name}`;
  if (typeof wgsl !== 'string') fail(`${where}: wgsl must be a string`);
  const params = desc.params === undefined ? [] : packNamedFloats(where, 'parameter', desc.params, PARAM_VECTORS * 4, RESERVED_WORDS);
  const textures = checkTextures(where, desc);
  const environment = mediumEnvironment(params, textures);
  const module = checkMedium(name, wgsl, environment, textures);
  const defaultSteps = steps(where, desc, {});

  const write = (out: Float32Array, values: VolumeHookValues): void => {
    if (values === null || typeof values !== 'object') fail(`${where}: expected an object of values by parameter name`);
    for (const key in values) {
      const param = params.find((p) => p.name === key);
      if (param === undefined) fail(`${where}: '${key}' is not one of its parameters (${params.map((p) => p.name).join(', ') || 'it declares none'})`);
      writeFieldValue(out, 0, param, values[key], where);
    }
  };
  const defaults = new Float32Array(PARAM_VECTORS * 4);
  if (desc.values !== undefined) write(defaults, desc.values);

  const key = `${environment}\n${wgsl}`;
  let id = ids.get(key);
  if (id === undefined) ids.set(key, id = ids.size + 1);
  const def: MediumDefinition = { name, id, wgsl, module, params, textures };

  return {
    volume({ anisotropy, values, stepLength, maxSteps, ...box }) {
      const own = steps(where, { stepLength, maxSteps }, defaultSteps);
      const state: MediumState = { values: defaults.slice(), stepLength: own.stepLength ?? 0, maxSteps: own.maxSteps ?? 64 };
      if (values !== undefined) write(state.values, values);
      const size = box.size ?? { width: 1, height: 1, depth: 1 };
      return {
        ...box, size, density: box.density ?? new Uint8Array(size.width * size.height * size.depth).fill(255),
        medium: { scattering: [0, 0, 0], extinction: 0, anisotropy },
        hook: { id, gpu: (cache, scene) => gpuMedium(def, state, cache, scene), gl: (owner, scene) => glMedium(def, state, owner, scene) },
        set: (next) => write(state.values, next),
      };
    },
  };
}
