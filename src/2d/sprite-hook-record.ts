import { fail } from '../core/assert.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { finite32 } from './camera.ts';
import type { HookModule } from '../gpu/hooks/wgsl-subset.ts';
import type { Texture2D, TextureRecord } from './scene.ts';
import { textureFormatInfo, type TextureFormat2D } from './texture-formats.ts';

export type SpriteHookParamType2D = 'f32' | 'vec2f' | 'vec3f' | 'vec4f';

export interface SpriteHookDesc2D {
  readonly name: string;
  /** Portable WGSL with a `fn sprite(input: SpriteHookIn) -> vec4f` entry. */
  readonly wgsl: string;
  /** Format of the implicit `source` texture. Default `rgba8`. */
  readonly sourceFormat?: TextureFormat2D;
  /** Up to three additional named textures, for four including `source`. */
  readonly textures?: Readonly<Record<string, TextureFormat2D>>;
  /** Up to 16 floats including packing. The hook reads them through `input.params`. */
  readonly params?: Readonly<Record<string, SpriteHookParamType2D>>;
}

export interface SpriteHookBinding2D {
  readonly name: string;
  readonly textures?: Readonly<Record<string, Texture2D>>;
  readonly params?: Readonly<Record<string, number | readonly number[]>>;
}

interface HookTexture2D { readonly name: string; readonly format: TextureFormat2D }

export interface HookParam2D {
  readonly name: string;
  readonly type: SpriteHookParamType2D;
  readonly offset: number;
  readonly width: number;
}

export interface SpriteHookDef2D {
  readonly name: string;
  readonly wgsl: string;
  readonly module: HookModule;
  readonly textures: readonly HookTexture2D[];
  readonly params: readonly HookParam2D[];
  readonly blocks: number;
}

export interface SpriteHookRecord<R extends TextureRecord> {
  readonly kind: 'hook';
  readonly definition: SpriteHookDef2D;
  /** The source followed by additional textures in declaration order. */
  readonly textures: readonly R[];
  readonly words: Float32Array<ArrayBuffer>;
}

/** What a scene draws hooks with: an engine that declared hooks loads this module and hands its definitions over. */
export interface SceneHooks2D {
  readonly attachFeatures: typeof import('./scene-features.ts')['attachFeatures'];
  readonly sceneEffects: typeof import('./scene-effects.ts')['createSceneEffects'];
  readonly definitions: ReadonlyMap<string, SpriteHookDef2D>;
  readonly retain: typeof retainHook;
  readonly release: typeof releaseHook;
  readonly write: typeof writeHookField;
  readonly read: typeof readHookField;
  /** The params object of a sprite drawn through `definition`: one accessor per declared parameter. */
  readonly params: (definition: SpriteHookDef2D, owner: HookParamOwner2D) => HookParams2D;
}

/** A hook's parameters by name: a number for 'f32', an array of 2 to 4 numbers for a vector. */
export type HookParams2D = Record<string, number | readonly number[]>;

/** What a params object writes and reads through: the sprite, which checks that it is live and drawn by the hook. */
export interface HookParamOwner2D {
  writeParam(field: HookParam2D, value: unknown): void;
  readParam(field: HookParam2D): number | number[];
}

export interface SpriteHookBackend<R extends TextureRecord> {
  /** Binds a hook's textures and parameters; its pipeline variants compiled with the engine and the scene. */
  prepareSpriteHook(scope: GpuMemory, hook: SpriteHookRecord<R>): void;
  /** Uploads a prepared hook's parameter words after they changed in place, into the storage it is bound with. */
  writeSpriteHook(hook: SpriteHookRecord<R>): void;
  releaseSpriteHook(scope: GpuMemory, hook: SpriteHookRecord<R>): void;
}

/** Reads the packed parameter fields in their declaration order. */
export function spriteHookArguments(definition: SpriteHookDef2D, uv: string, tint: string, emission: string): string {
  const values = definition.params.map(({ offset, width }) =>
    `spriteWords[${offset >> 2}].${'xyzw'.slice(offset & 3, (offset & 3) + width)}`);
  const params = values.length ? `, SpriteHookParams(${values.join(', ')})` : '';
  return `SpriteHookIn(${uv}, ${tint}, ${emission}${params})`;
}

export function checkedHookFormat(format: TextureFormat2D): TextureFormat2D {
  textureFormatInfo(format);
  return format;
}

export function createSpriteHookRecord<R extends TextureRecord>(
  binding: SpriteHookBinding2D, source: R, definitions: ReadonlyMap<string, SpriteHookDef2D> | undefined, textures: ReadonlyMap<Texture2D, R>,
): SpriteHookRecord<R> {
  const definition = definitions?.get(binding.name);
  if (!definition) fail(`2D sprite hook: unknown hook '${binding.name}'`);
  if ((source.format ?? 'rgba8') !== definition.textures[0].format || source.renderTarget) {
    fail('2D sprite hook: source texture does not match the declared format');
  }
  const sources: R[] = [source];
  for (let i = 1; i < definition.textures.length; i++) {
    const { name, format } = definition.textures[i];
    const handle = binding.textures?.[name];
    const texture = handle && textures.get(handle);
    if (!texture || texture.renderTarget || (texture.format ?? 'rgba8') !== format) {
      fail(`2D sprite hook: missing or incompatible texture '${name}'`);
    }
    sources.push(texture);
  }
  if (binding.textures !== undefined) {
    for (const name of Object.keys(binding.textures)) {
      if (!definition.textures.some((texture, i) => i > 0 && texture.name === name)) fail(`2D sprite hook: undeclared texture '${name}'`);
    }
  }
  const words = new Float32Array(definition.blocks * 4);
  if (binding.params !== undefined) {
    for (const [name, value] of Object.entries(binding.params)) {
      const field = hookParam(definition, name);
      if (typeof value === 'number') writeParam(words, field, 1, value);
      else if (Array.isArray(value)) writeParam(words, field, value.length, value[0], value[1], value[2], value[3]);
      else writeParam(words, field, 0);
    }
  }
  return { kind: 'hook', definition, textures: sources, words };
}

/** Writes `value` (a number, or an array of the parameter's width) into a hook's words, validating first. */
export function writeHookField(hook: SpriteHookRecord<TextureRecord>, field: HookParam2D, value: unknown): void {
  if (typeof value === 'number') writeParam(hook.words, field, 1, value);
  else if (Array.isArray(value)) writeParam(hook.words, field, value.length, value[0], value[1], value[2], value[3]);
  else writeParam(hook.words, field, 0);
}

/** A parameter's current value: a number, or a new array for a vector. */
export function readHookField(hook: SpriteHookRecord<TextureRecord>, field: HookParam2D): number | number[] {
  const o = field.offset, words = hook.words;
  return field.width === 1 ? words[o] : Array.from(words.subarray(o, o + field.width));
}

function hookParam(definition: SpriteHookDef2D, name: string): HookParam2D {
  const params = definition.params;
  for (let i = 0; i < params.length; i++) if (params[i].name === name) return params[i];
  return fail(`2D sprite hook: unknown parameter '${name}'`);
}

function writeParam(words: Float32Array, field: HookParam2D, count: number, x?: unknown, y?: unknown, z?: unknown, w?: unknown): void {
  const width = field.width;
  if (count !== width || !component(x) || (width > 1 && !component(y)) || (width > 2 && !component(z)) ||
    (width > 3 && !component(w))) {
    fail(`2D sprite hook: invalid parameter '${field.name}'`);
  }
  const o = field.offset;
  words[o] = x as number;
  if (width > 1) words[o + 1] = y as number;
  if (width > 2) words[o + 2] = z as number;
  if (width > 3) words[o + 3] = w as number;
}

function component(value: unknown): boolean {
  return typeof value === 'number' && finite32(value);
}

export function retainHook<R extends TextureRecord>(
  definition: SpriteHookBinding2D, source: R, definitions: ReadonlyMap<string, SpriteHookDef2D>,
  lookup: ReadonlyMap<Texture2D, R>, mem: GpuMemory, backend?: SpriteHookBackend<R>,
): SpriteHookRecord<R> {
  const effect = createSpriteHookRecord(definition, source, definitions, lookup);
  backend?.prepareSpriteHook(mem, effect);
  for (let i = 1; i < effect.textures.length; i++) effect.textures[i].users++;
  return effect;
}

export function releaseHook<R extends TextureRecord>(effect: SpriteHookRecord<R>, mem: GpuMemory, backend?: SpriteHookBackend<R>): void {
  backend?.releaseSpriteHook(mem, effect);
  for (let i = 1; i < effect.textures.length; i++) effect.textures[i].users--;
}
