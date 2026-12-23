// Raises and lowers textures of a live editable scene through its edits (Scene.edit, replaceTexture): the one way both
// backends offer from outside the renderer. Bounded three ways: fetches in flight, upload bytes per edit, and one
// edit at a time (an edit publishes between frames, so at most one batch is uploaded between two frames).
//
// The engine is not imported: a SceneTextures adapter gives the edit, so the logic runs under Node.

import { bytesFrom, byPriority, planResidency, type ResidencyItem } from './residency.ts';

export interface SceneTextures<D> {
  /**
   * Replaces the textures at once. `data` is what `load` returned for the level. Resolves once published; rejects
   * when the scene is gone.
   */
  replace(changes: readonly { readonly index: number; readonly level: number; readonly data: D }[]): Promise<void>;
}

export interface StreamerOptions<D> {
  readonly items: ResidencyItem[];
  readonly scene: SceneTextures<D>;
  /** The data of a texture from `level` down. Rejects when it is missing or corrupt. */
  readonly load: (index: number, level: number, signal: AbortSignal) => Promise<D>;
  /** Texture bytes allowed, old and new copies of a batch included. */
  readonly cap: number;
  /** Bytes one edit uploads at most (one texture always goes, however large). */
  readonly budget: number;
  /** Loads in flight or waiting for their edit. */
  readonly jobs: number;
  /** Frees data that was loaded and will not be uploaded. */
  readonly discard?: (data: D) => void;
  /** Told once for each texture that cannot be raised; it stays at the level it holds. */
  readonly onFailure: (index: number, error: unknown) => void;
}

interface Loaded<D> { readonly index: number; readonly level: number; readonly data: D }

export class TextureStreamer<D> {
  readonly items: ResidencyItem[];
  readonly targets: Int32Array;
  /** Edits published, and the textures they replaced. */
  edits = 0;
  replaced = 0;
  #options: StreamerOptions<D>;
  #order: number[] = [];
  #loading = 0;
  #ready: Loaded<D>[] = [];
  /** Textures loading, loaded or in the edit being published: none of them is asked for again meanwhile. */
  #pending = new Set<number>();
  #abort = new AbortController();
  #committing = false;
  #idle = false;

  constructor(options: StreamerOptions<D>) {
    this.#options = options;
    this.items = options.items;
    this.targets = new Int32Array(options.items.length);
    this.replan();
  }

  get destroyed(): boolean { return this.#abort.signal.aborted; }

  /** True when every texture holds its target and nothing is in flight. */
  get settled(): boolean { return this.#idle; }

  /** Call after changing priorities or wanted levels. Allocates (it sorts): not for every frame of a moving camera. */
  replan(): void {
    byPriority(this.items, this.#order);
    // A replacement holds old and new at once until it publishes, so a batch's bytes are kept free.
    planResidency(this.items, this.#order, Math.max(0, this.#options.cap - this.#options.budget), this.targets);
    this.#idle = false;
  }

  /** Starts what can start. Call once a frame; does nothing, and allocates nothing, once settled or destroyed. */
  tick(): void {
    if (this.#idle || this.destroyed) return;
    this.#startLoads();
    if (!this.#committing) this.#commit();
    if (this.#pending.size === 0 && this.#settledNow()) this.#idle = true;
  }

  /** Aborts loads; nothing is uploaded afterwards. The scene may already be destroyed. */
  destroy(): void {
    this.#abort.abort();
    for (const r of this.#ready) this.#options.discard?.(r.data);
    this.#ready.length = 0;
    this.#pending.clear();
    this.#idle = true;
  }

  #settledNow(): boolean {
    for (let i = 0; i < this.items.length; i++) if (this.items[i].resident !== this.targets[i]) return false;
    return true;
  }

  /** True while any texture still has to be lowered: raises wait, so that the cap holds while memory is freed. */
  #lowering(): boolean {
    for (let i = 0; i < this.items.length; i++) if (this.targets[i] > this.items[i].resident) return true;
    return false;
  }

  #startLoads(): void {
    const lowering = this.#lowering();
    // Lowerings first, then raises by priority.
    for (let pass = 0; pass < 2; pass++) {
      if (pass === 1 && lowering) return;
      for (const index of this.#order) {
        if (this.#loading + this.#ready.length >= this.#options.jobs) return;
        const item = this.items[index], level = this.targets[index];
        if (pass === 0 ? level <= item.resident : level >= item.resident) continue;
        if (this.#pending.has(index)) continue;
        this.#load(index, level);
      }
    }
  }

  #load(index: number, level: number): void {
    this.#loading++;
    this.#pending.add(index);
    this.#options.load(index, level, this.#abort.signal).then(
      (data) => {
        this.#loading--;
        if (this.destroyed) this.#options.discard?.(data);
        else this.#ready.push({ index, level, data });
      },
      (error: unknown) => {
        this.#loading--;
        if (this.destroyed) return;
        this.#pending.delete(index);
        const item = this.items[index];
        item.finest = item.resident;
        this.replan();
        this.#options.onFailure(index, error);
      },
    );
  }

  #commit(): void {
    const batch: Loaded<D>[] = [];
    let bytes = 0;
    const lowering = this.#lowering();
    for (let i = 0; i < this.#ready.length; i++) {
      const r = this.#ready[i], item = this.items[r.index];
      // The plan moved on while it loaded.
      if (r.level !== this.targets[r.index] || r.level === item.resident) {
        this.#ready.splice(i--, 1);
        this.#pending.delete(r.index);
        this.#options.discard?.(r.data);
        continue;
      }
      if (lowering !== r.level > item.resident) continue;
      const size = bytesFrom(item, r.level);
      if (batch.length > 0 && bytes + size > this.#options.budget) break;
      bytes += size;
      batch.push(r);
      this.#ready.splice(i--, 1);
    }
    if (batch.length === 0) return;
    this.#committing = true;
    this.#options.scene.replace(batch).then(
      () => {
        this.#committing = false;
        if (this.destroyed) return;
        for (const r of batch) {
          this.items[r.index].resident = r.level;
          this.#pending.delete(r.index);
        }
        this.edits++;
        this.replaced += batch.length;
      },
      (error: unknown) => {
        this.#committing = false;
        if (this.destroyed) return;
        // An edit the engine refuses will be refused again.
        for (const r of batch) {
          this.items[r.index].finest = this.items[r.index].resident;
          this.#pending.delete(r.index);
        }
        this.replan();
        for (const r of batch) this.#options.onFailure(r.index, error);
      },
    );
  }
}
