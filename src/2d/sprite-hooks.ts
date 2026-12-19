import { createSceneEffects } from './scene-effects.ts';
import { fail } from '../core/assert.ts';
import { glslReserves } from '../gpu/hooks/glsl-reserved.ts';
import { WGSL_RESERVED } from '../gpu/hooks/wgsl-reserved.ts';
import { checkHook, sameType, type FnDecl, type StructDecl } from '../gpu/hooks/wgsl-subset.ts';
import {
  checkedHookFormat, readHookField, retainHook, releaseHook, writeHookField, type HookParam2D, type HookParamOwner2D, type HookParams2D,
  type SceneHooks2D, type SpriteHookDef2D,
  type SpriteHookDesc2D, type SpriteHookParamType2D,
} from './sprite-hook-record.ts';

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const RESERVED = new Set([
  'Vertex', 'camera', 'corners', 'vertex', 'fragment', 'nearest', 'SpriteHookBlock', 'spriteWords',
  'uv', 'color', 'glow', 'fragColor', 'bloomEmission', 'main', 'spriteDerivativeY',
]);
const WIDTHS: Readonly<Record<SpriteHookParamType2D, number>> = { f32: 1, vec2f: 2, vec3f: 3, vec4f: 4 };

function checkName(name: string): void {
  if (!NAME.test(name) || WGSL_RESERVED.has(name) || glslReserves(name)) fail(`2D sprite hook: invalid name '${name}'`);
}

/** The scene's side of the declared hooks (scene.ts): their records load with the declarations. */
export function sceneHooks(definitions: ReadonlyMap<string, SpriteHookDef2D>): SceneHooks2D {
  return { definitions, sceneEffects: createSceneEffects, retain: retainHook, release: releaseHook, write: writeHookField, read: readHookField, params };
}

// One prototype per hook: an accessor per parameter, which hands the write to the sprite that owns the object. The
// owner sits under a symbol, so that a parameter may have any name, `owner` too.
const prototypes = new WeakMap<SpriteHookDef2D, object>();
// Only sprites whose params are read need a cache entry. A change of hook changes the prototype.
const byOwner = new WeakMap<HookParamOwner2D, HookParams2D>();
const OWNER = Symbol('owner');

function params(definition: SpriteHookDef2D, owner: HookParamOwner2D): HookParams2D {
  let prototype = prototypes.get(definition);
  if (!prototype) {
    prototype = Object.create(null) as object;
    for (const field of definition.params) {
      Object.defineProperty(prototype, field.name, {
        enumerable: true,
        get(this: { [OWNER]: HookParamOwner2D }) {
          const sprite = this[OWNER], slot = sprite.live();
          return sprite.h.scene.spriteEffects().read(slot, field);
        },
        set(this: { [OWNER]: HookParamOwner2D }, value: unknown) {
          const sprite = this[OWNER], slot = sprite.live();
          sprite.h.scene.spriteEffects().write(slot, field, value);
        },
      });
    }
    prototypes.set(definition, Object.freeze(prototype));
  }
  const cached = byOwner.get(owner);
  if (cached && Object.getPrototypeOf(cached) === prototype) return cached;
  // The owner is not enumerable, so the object lists the parameters alone; it refuses names the hook does not declare.
  const result = Object.preventExtensions(Object.create(prototype, { [OWNER]: { value: owner } })) as HookParams2D;
  byOwner.set(owner, result);
  return result;
}

export function checkSpriteHooks(descs: readonly SpriteHookDesc2D[]): ReadonlyMap<string, SpriteHookDef2D> {
  if (!Array.isArray(descs)) fail('2D sprite hook: declarations must be an array');
  const definitions = new Map<string, SpriteHookDef2D>();
  for (const desc of descs as readonly SpriteHookDesc2D[]) {
    if (!desc || typeof desc.name !== 'string' || typeof desc.wgsl !== 'string') fail('2D sprite hook: expected a name and WGSL source');
    checkName(desc.name);
    if (definitions.has(desc.name)) fail(`2D sprite hook: duplicate name '${desc.name}'`);
    const textureNames = Object.entries(desc.textures ?? {});
    if (textureNames.length > 3) fail('2D sprite hook: at most four textures including the source');
    const textures = [{ name: 'source', format: checkedHookFormat(desc.sourceFormat ?? 'rgba8') }];
    for (const [name, format] of textureNames) {
      checkName(name);
      if (RESERVED.has(name) || name === 'sprite' || name === 'source' || name === 'spriteSampler' || name === 'SpriteHookIn' || name === 'SpriteHookParams') {
        fail(`2D sprite hook: reserved texture name '${name}'`);
      }
      textures.push({ name, format: checkedHookFormat(format) });
    }
    let used = 0;
    const params: HookParam2D[] = [];
    for (const [name, type] of Object.entries(desc.params ?? {})) {
      checkName(name);
      if (!Object.hasOwn(WIDTHS, type)) fail(`2D sprite hook: invalid parameter type '${type}'`);
      const width = WIDTHS[type];
      if ((used & 3) + width > 4) used = (used + 3) & ~3;
      params.push({ name, type, offset: used, width });
      used += width;
      if (used > 16) fail('2D sprite hook: parameters exceed a 64-byte block');
    }
    const blocks = Math.ceil(used / 4);
    const input = `struct SpriteHookIn { uv: vec2f, tint: vec4f, emission: f32${blocks ? ', params: SpriteHookParams' : ''} }\n`;
    const paramStruct = blocks ? `struct SpriteHookParams { ${params.map(p => `${p.name}: ${p.type}`).join(', ')} }\n` : '';
    const textureSource = textures.map(({ name, format }, index) =>
      `@group(1) @binding(${index}) var ${name}: texture_2d<${format === 'r16uint' ? 'u32' : 'f32'}>;\n`).join('');
    const environment = paramStruct + input + textureSource + '@group(0) @binding(1) var spriteSampler: sampler;\n';
    const module = checkHook({ name: desc.name, source: desc.wgsl, environment });
    const fn = module.decls.find((d): d is FnDecl => d.kind === 'fn' && d.name === 'sprite' && !d.env);
    const inputType = module.decls.find((d): d is StructDecl => d.kind === 'struct' && d.env && d.name === 'SpriteHookIn')!.type;
    if (!fn || fn.params.length !== 1 || !sameType(fn.params[0].type, inputType) ||
      !sameType(fn.ret, { k: 'vec', n: 4, s: 'f32' })) {
      fail('2D sprite hook: expected fn sprite(input: SpriteHookIn) -> vec4f');
    }
    for (const d of module.decls) {
      if (!d.env && RESERVED.has(d.name)) fail(`2D sprite hook: reserved declaration '${d.name}'`);
    }
    const words = blocks ? `@group(1) @binding(${textures.length}) var<uniform> spriteWords: array<vec4f, ${blocks}>;\n` : '';
    definitions.set(desc.name, { name: desc.name, wgsl: environment + words + desc.wgsl, module, textures, params, blocks });
  }
  return definitions;
}
