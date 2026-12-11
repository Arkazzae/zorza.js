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

export interface SpriteHookBackend<R extends TextureRecord> {
  /** Binds a hook's textures and parameters; its pipeline variants compiled with the engine and the scene. */
  prepareSpriteHook(scope: GpuMemory, hook: SpriteHookRecord<R>): void;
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
      const field = definition.params.find(param => param.name === name);
      if (!field) fail(`2D sprite hook: unknown parameter '${name}'`);
      if (typeof value === 'number' && field.width === 1 && finite32(value)) {
        words[field.offset] = value;
      } else if (Array.isArray(value) && value.length === field.width && value.every(n => typeof n === 'number' && finite32(n))) {
        words.set(value, field.offset);
      } else {
        fail(`2D sprite hook: invalid parameter '${name}'`);
      }
    }
  }
  return { kind: 'hook', definition, textures: sources, words };
}
