import { fail } from '../core/assert.ts';
import type { Engine2D } from './engine.ts';
import type { DrawScene, Texture2D, TextureRecord } from './scene.ts';
import { Group2D } from './sprite-objects.ts';
import { effectTargets, layerDraws } from './group-layer-hook.ts';

export interface GroupLayerOptions2D {
  /** Local width in texels. */
  width: number;
  /** Local height in texels. */
  height: number;
  /** Sprite slots in the layer. @default 1024 */
  spriteCapacity?: number;
  /** Line slots in the layer. @default 128 */
  lineCapacity?: number;
}

export interface GroupLayer2D {
  readonly group: LayerGroup;
  readonly texture: Texture2D;
  readonly ready: Promise<void>;
  invalidate(): void;
  update(): boolean;
  remove(): void;
}

export const filterChanged = Symbol('filterChanged');

class LayerGroup extends Group2D {
  declare [filterChanged]?: () => boolean;
  declare dispose: () => void;
  override remove(): void { this.dispose(); }
}

/** One offscreen source for a cached panel, a mask or a filter. The caller owns any downstream passes. */
export function createGroupLayer(engine: Engine2D, options: GroupLayerOptions2D): GroupLayer2D {
  const draw = layerDraws.get(engine) ?? fail('2D group layer requires transparent: true');
  const { width, height, spriteCapacity, lineCapacity } = options;
  const texture = engine.createRenderTarget(width, height);
  let source: DrawScene;
  try {
    source = engine.createScene({ spriteCapacity, lineCapacity, clearColor: [0, 0, 0, 0] }) as DrawScene;
  } catch (error) {
    engine.destroyTexture(texture);
    throw error;
  }
  const projection = new Float32Array([2 / width, -2 / height, -1, 1]);
  source.view.set([0, 0, width, height, 1, 1]);
  const tables = source.tables(), { textures, order } = tables;
  const target = effectTargets.get(engine)!.textures.get(texture)!;
  const inputs: TextureRecord[] = [], versions: number[] = [];
  let dirty = true, retryUpload = false;
  let hookRevision = 0, outputRevision = 0;
  const group = new LayerGroup(source.objects, null);
  group.dispose = remove;
  function update(): boolean {
    source.checkOpen();
    source.checkCompiled();
    const changed = source.prepareView();
    if (!changed && !dirty && hookRevision === (source.effects?.revision ?? 0) && outputRevision === target.revision) {
      let i = 0;
      while (i < inputs.length && versions[i] === (inputs[i].revision ?? 0)) i++;
      if (i === inputs.length && !group[filterChanged]?.()) return false;
    }
    if (target.layer?.motion && (dirty || outputRevision !== target.revision)) target.layer.motion.valid = false;
    dirty = true;
    try {
      // A text scene compares gathered records against its previous upload. After a
      // failed write those records may never have reached the device.
      if (retryUpload) {
        source.firstUpload = 0;
        source.uploadCount = source.visible;
      }
      draw(source, texture, projection, changed || retryUpload);
      retryUpload = false;
    } catch (error) {
      retryUpload = true;
      source.touch();
      throw error;
    }
    if (changed) {
      // Visit allocated slots only. A hook's other textures are not in the sprite table.
      // Consecutive sprites can share both the primary texture and the whole binding.
      const effects = source.effects?.slots;
      let n = 0;
      for (let i = 0; i < tables.count; i++) {
        const slot = order[i], input = textures[slot]!, binding = effects?.[slot];
        if (i && input === textures[order[i - 1]] && binding === effects?.[order[i - 1]]) continue;
        inputs[n++] = input;
        const effect = binding?.effect;
        if (effect?.kind === 'hook') {
          for (let j = 1; j < effect.textures.length; j++) inputs[n++] = effect.textures[j];
        }
      }
      inputs.length = versions.length = n;
    }
    outputRevision = target.revision!;
    hookRevision = source.effects?.revision ?? 0;
    for (let i = 0; i < inputs.length; i++) versions[i] = inputs[i].revision ?? 0;
    dirty = false;
    return true;
  }
  function remove(): void {
    if (source.destroyed) return;
    if (!source.link!.gone()) engine.destroyTexture(texture);
    source.destroy();
    inputs.length = versions.length = 0;
  }
  return { group, texture, ready: source.ready, update, invalidate() { dirty = true; }, remove };
}
