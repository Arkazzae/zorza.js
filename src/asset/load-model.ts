// A packed model in one call, and the shape of scene content with loaded models:
//
//   const hero = await loadModel('hero.zpack')                       // or loadGlb('hero.glb') from zorzajs/pack
//   const scene = await engine.createScene({ models: { hero, room }, statics: [{ model: 'room' }], lights })
//
// loadModel opens the pack and reads nothing else of it: createScene reads each model's meshes, textures and
// materials (merge-models.ts, loaded with the first scene that has models), because only there the block-compressed
// formats of the device are known (engine.caps). Import the same reader the package entry already exports so a
// bundler can drop it completely from games that never read a pack.

import { fail } from '../core/assert.ts';
import type { MeshDesc, SceneContent, StaticInstanceDesc } from '../scene-contract/content-types.ts';
import type { LoadedModel } from './loaded-model.ts';
import { fetchPackStream } from './pack-reader.ts';

/** How loadModel opens a packed file. */
export interface LoadModelOptions {
  /**
   * The model to take from a pack that holds several, by its name in the pack. Without it, a pack of one model gives
   * that one and a pack of several throws and lists them.
   */
  readonly name?: string;
  /** Passed to `fetch` (credentials, headers, a signal). */
  readonly init?: RequestInit;
}

/**
 * Loads a packed model (`npx zorzajs pack hero.glb`) for `createScene({ models: { hero } })`. The pack is opened and
 * its sections stream in while the scene loads; nothing of its content is read here. A failed request throws and
 * names the address and the status.
 * @experimental
 */
export async function loadModel(url: string | URL, options: LoadModelOptions = {}): Promise<LoadedModel> {
  const address = String(url);
  const { init, name: requested } = options;
  const controller = new AbortController();
  const parent = init?.signal;
  const abort = () => controller.abort(parent?.reason);
  const detach = () => parent?.removeEventListener('abort', abort);
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  try {
    const pack = await fetchPackStream(address, { init: Object.create(init ?? null, { signal: { value: controller.signal, enumerable: true } }) });
    // The caller can still abort while sections stream in after the TOC.
    if (parent) void pack.done.then(detach, detach);
    const names = pack.toc.models.map((m) => m.name);
    const list = names.map((n) => `'${n}'`).join(', ');
    let name = requested;
    if (name === undefined) {
      if (names.length !== 1) fail(names.length === 0 ? `loadModel: ${address} holds no model` : `loadModel: ${address} holds ${names.length} models (${list}); pick one with { name }`);
      name = names[0];
    } else if (!names.includes(name)) {
      fail(`loadModel: ${address} has no model '${name}'; its models are ${list}`);
    }
    return { name, pack, warnings: [], events: [] };
  } catch (error) {
    // A rejected selection leaves no consumer for the remaining sections.
    detach();
    controller.abort();
    throw error;
  }
}

/** A static that places a whole loaded model (SceneContent.statics). */
export interface ModelStaticDesc extends Omit<StaticInstanceDesc, 'mesh' | 'materials'> {
  /** The model's key in SceneContent.models. */
  readonly model: string;
}

/** Scene content with loaded models, as createScene takes it. */
export interface ModelSceneContent extends Omit<SceneContent, 'meshes' | 'statics'> {
  /** Defaults to an empty list. */
  readonly meshes?: readonly MeshDesc[];
  /** Loaded models by key (loadModel, loadGlb); their names in the scene start with the key and a slash. */
  readonly models?: Readonly<Record<string, LoadedModel>>;
  /** Placements of meshes, or of every mesh of a model (`{ model: 'room', position }`). */
  readonly statics?: readonly (StaticInstanceDesc | ModelStaticDesc)[];
}
