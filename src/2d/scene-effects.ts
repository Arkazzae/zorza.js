import { fail } from '../core/assert.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { ColorMap2D, ColorMapBackend, ColorMapRecord, ColorMapSource2D } from './color-map.ts';
import type {
  HookParam2D, HookParamOwner2D, HookParams2D, SceneHooks2D, SpriteHookBackend, SpriteHookBinding2D, SpriteHookRecord,
} from './sprite-hook-record.ts';
import type { Texture2D, TextureRecord } from './scene.ts';
import type { TextureFormat2D } from './texture-formats.ts';

export type EffectDefinition2D = ColorMap2D | SpriteHookBinding2D;
export type SpriteEffect2D<R extends TextureRecord> = ColorMapRecord<R> | SpriteHookRecord<R>;
export type EffectBackend2D<R extends TextureRecord> = ColorMapBackend<R> & { readonly hookBackend?: SpriteHookBackend<R> };

export interface RetainedEffect2D<R extends TextureRecord> {
  readonly definition: EffectDefinition2D;
  readonly effect: SpriteEffect2D<R>;
  readonly source: R;
  users: number;
}

/** What the effects take of the scene that made them. */
export interface EffectScene2D {
  readonly mem: GpuMemory;
  readonly mapFormats: readonly TextureFormat2D[] | undefined;
  touch(): void;
}

/** Only the data formats declared for a scene have compiled colour-map variants. */
export function checkColorMap(formats: readonly TextureFormat2D[] | undefined, format: TextureFormat2D): void {
  if (format !== 'rgba8' && !formats?.includes(format)) fail(`2D scene: colour maps over ${format} textures were not declared`);
}

/**
 * The colour maps and hooks of a scene's sprites: one record per definition and texture, shared by the sprites that
 * draw them. It loads with the first object that asks for an effect (createColorMap, or a scene's declared hooks), so a
 * scene of plain sprites downloads none of it.
 */
export class SceneEffects2D<R extends TextureRecord> {
  /** Layers track hook parameter writes separately because they need no new quad upload. */
  revision = 0;
  /** The effect of each slot, or null. */
  readonly slots: (RetainedEffect2D<R> | null)[];
  readonly #cache = new WeakMap<EffectDefinition2D, WeakMap<R, RetainedEffect2D<R>>>();
  readonly #scene: EffectScene2D;
  readonly #lookup: ReadonlyMap<Texture2D, R>;
  readonly #backend?: EffectBackend2D<R>;
  readonly #hooks?: SceneHooks2D;

  constructor(
    scene: EffectScene2D, capacity: number, lookup: ReadonlyMap<Texture2D, R>, backend?: EffectBackend2D<R>, hooks?: SceneHooks2D,
  ) {
    this.slots = Array<RetainedEffect2D<R> | null>(capacity).fill(null);
    this.#scene = scene;
    this.#lookup = lookup;
    this.#backend = backend;
    this.#hooks = hooks;
  }

  retain(definition: EffectDefinition2D, texture: R): RetainedEffect2D<R> {
    let bySource = this.#cache.get(definition);
    if (!bySource) this.#cache.set(definition, bySource = new WeakMap());
    let retained = bySource.get(texture);
    if (!retained) {
      const mem = this.#scene.mem, backend = this.#backend;
      let effect: SpriteEffect2D<R>;
      if ('mode' in definition) {
        // The scene loads no colour-map code: the map, from createColorMap, validates and makes its record.
        const map = definition as ColorMapSource2D;
        if (typeof map.record !== 'function') fail('2D sprite: a colour map comes from createColorMap');
        const format = texture.format ?? 'rgba8';
        const record = map.record(format, this.#lookup);
        effect = record;
        checkColorMap(this.#scene.mapFormats, format);
        backend?.prepareColorMap(mem, texture, record);
        map.retain(record, backend);
        record.palette.users++;
        if (record.emission) record.emission.users++;
      } else {
        // An engine that declared no hooks did not load their records.
        const hooks = this.#hooks;
        if (!hooks) fail(`2D sprite hook: unknown hook '${definition.name}'`);
        effect = hooks.retain(definition, texture, hooks.definitions, this.#lookup, mem, backend?.hookBackend);
      }
      retained = { definition, source: texture, effect, users: 0 };
      bySource.set(texture, retained);
    }
    retained.users++;
    return retained;
  }

  release(retained: RetainedEffect2D<R>): void {
    if (--retained.users > 0) return;
    const effect = retained.effect, mem = this.#scene.mem, backend = this.#backend;
    if (effect.kind === 'map') {
      (retained.definition as ColorMapSource2D).release(effect);
      backend?.releaseColorMap(mem, effect);
      effect.palette.users--;
      if (effect.emission) effect.emission.users--;
    } else {
      this.#hooks!.release(effect, mem, backend?.hookBackend);
    }
    this.#cache.get(retained.definition)!.delete(retained.source);
  }

  /** Releases the effect of a freed slot. */
  free(slot: number): void {
    const effect = this.slots[slot];
    if (!effect) return;
    this.release(effect);
    this.slots[slot] = null;
  }

  /** Another definition of the same kind for a sprite, over the same texture. */
  replace(slot: number, definition: EffectDefinition2D, kind: SpriteEffect2D<R>['kind'], texture: R): void {
    const previous = this.slots[slot];
    if (!previous || previous.effect.kind !== kind) fail('2D sprite: replacement requires an item with the same effect kind');
    if (previous.definition === definition) return;
    this.slots[slot] = this.retain(definition, texture);
    this.release(previous);
    this.#scene.touch();
  }

  #hookOf(slot: number): SpriteHookRecord<R> {
    const effect = this.slots[slot]?.effect;
    if (effect?.kind !== 'hook') fail('2D sprite: expected a sprite drawn through a hook');
    return effect;
  }

  /** The params object of the hook a sprite draws through. */
  params(slot: number, owner: HookParamOwner2D): HookParams2D {
    const hook = this.#hookOf(slot);
    return this.#hooks!.params(hook.definition, owner);
  }

  /** Writes one parameter of a sprite's hook in place, without allocating; shared with sprites of the same binding and texture. */
  write(slot: number, field: HookParam2D, value: unknown): void {
    const hook = this.#hookOf(slot);
    if (!hook.definition.params.includes(field)) fail('2D sprite: expected a sprite drawn through a hook');
    this.#hooks!.write(hook, field, value);
    this.#backend?.hookBackend?.writeSpriteHook(hook);
    this.revision++;
  }

  read(slot: number, field: HookParam2D): number | number[] {
    const hook = this.#hookOf(slot);
    if (!hook.definition.params.includes(field)) fail('2D sprite: expected a sprite drawn through a hook');
    return this.#hooks!.read(hook, field);
  }
}

/** Made by the first sprite with an effect: the colour map, or the scene's hooks, hands this to the scene. */
export function createSceneEffects<R extends TextureRecord>(
  scene: EffectScene2D, capacity: number, lookup: ReadonlyMap<Texture2D, R>, backend?: EffectBackend2D<R>, hooks?: SceneHooks2D,
): SceneEffects2D<R> {
  return new SceneEffects2D(scene, capacity, lookup, backend, hooks);
}
