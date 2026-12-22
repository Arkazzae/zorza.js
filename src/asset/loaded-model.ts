// The model a game loads (zorzajs/pack loadGlb, and a packed file's loader): its name, its opened pack and the events
// the game adds to its clips. Types only: the scene reads the pack's content when it is made, where the device's
// block-compressed formats are known, so nothing here loads the reader's code or the packer's.
import type { Pack } from './pack-reader.ts';

/**
 * An event a game puts on a model's clip: in clip `walk`, at 0.3 seconds, event `step`.
 * @experimental
 */
export interface ModelEvent {
  /** The clip's name in the pack. */
  readonly clip: string;
  /** Seconds from the start of the clip, 0 or more. */
  readonly time: number;
  /** The event's name, as the game listens for it. */
  readonly name: string;
}

/**
 * A loaded model: an opened pack of one model, ready for `createScene({ models })`.
 * @experimental
 */
export interface LoadedModel {
  /** The model's name in the pack: the name the file gives itself, else the file name without `.glb`. */
  readonly name: string;
  /** The opened pack: its table of contents, clips and nodes. `await model.pack.content([model.name])` reads its meshes, textures and materials. */
  readonly pack: Pack;
  /** What the packer could not use (an extension, a texture), as buildPack reports it. Empty for a file packed before. */
  readonly warnings: readonly string[];
  /** Events on the model's clips. Empty when loaded; the game adds its own. */
  readonly events: ModelEvent[];
  /**
   * MeshDesc.pick for every mesh of the model, from 0.9.0: Scene.pick hits its objects; 'posed' for a model that skins
   * or morphs. Set it before createScene: `models: { hero: { ...hero, pick: 'posed' } }`.
   * @default false
   */
  pick?: boolean | 'posed';
}
