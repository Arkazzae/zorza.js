import { fail } from '../core/assert.ts';
import { createGroupLayer, type GroupLayerOptions2D, type GroupLayer2D } from './group-layer.ts';
import type { Engine2D } from './engine.ts';
import type { DrawScene, Scene2D } from './scene.ts';
import type { Group2D, Sprite2D } from './sprite-objects.ts';

export interface CachedGroup2D {
  /** Add content here, in local pixels from the top left. */
  readonly group: Group2D;
  /** Move, rotate or fade the panel as one sprite. Keep its texture attached. */
  readonly sprite: Sprite2D;
  /** Wait before rendering the first frame. */
  readonly ready: Promise<void>;
  /** Refresh on the next render after an external effect changes. */
  invalidate(): void;
  /** Release the display sprite, group, scene and both target surfaces. */
  remove(): void;
}

class Panels {
  readonly entries: { slot: number; layer: GroupLayer2D }[] = [];
  update(): void {
    for (let i = 0; i < this.entries.length; i++) this.entries[i].layer.update();
  }
  removed(slot: number): void {
    const list = this.entries;
    for (let i = 0; i < list.length; i++) {
      if (list[i].slot !== slot) continue;
      const entry = list[i];
      list[i] = list[list.length - 1];
      list.pop();
      entry.layer.remove();
      return;
    }
  }
  release(): void {
    for (const entry of this.entries) entry.layer.remove();
    this.entries.length = 0;
  }
}

/** Cache a fixed rectangle on an engine created with transparent: true. Picks address the display sprite. */
export function addCachedGroup(scene: Scene2D, options: GroupLayerOptions2D): CachedGroup2D {
  const parent = scene as DrawScene;
  const link = parent.link ?? fail('2D cached group requires an engine scene');
  link.check(parent);
  const layer = createGroupLayer(link.engine as Engine2D, options);
  try {
    const sprite = scene.addSprite({ texture: layer.texture });
    const panels = (parent.layers ??= new Panels()) as Panels;
    panels.entries.push({ slot: sprite.slot, layer });
    const remove = () => sprite.remove();
    layer.group.dispose = remove;
    return { sprite, group: layer.group, ready: layer.ready, invalidate: layer.invalidate, remove };
  } catch (error) {
    layer.remove();
    throw error;
  }
}
