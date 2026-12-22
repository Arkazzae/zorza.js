// A loaded model's animation for its players (player.ts): its skeleton, its clips in pack order and the game's clip
// events. Loaded by createScene for a model with a skeleton or clips only.

import type { Pack, SkeletonData } from '../asset/pack-reader.ts';
import { fail } from '../core/assert.ts';
import { createClip } from './clip.ts';
import type { EventDesc } from './graph.ts';
import { createAnimModel, type AnimModel } from './player.ts';
import { createSkeleton, type SkeletonInput } from './skeleton.ts';

/**
 * The animation of model `name` of `pack`, named `key` in messages: its skeleton, its clips on that skeleton (clips of
 * other skeletons of the model are left out) and `events`, which name clips of it. Throws for a model without a
 * skeleton, and for an event on a clip it does not have, listing its clips. Load time.
 */
export async function loadAnimModel(pack: Pack, name: string, key: string, events: readonly EventDesc[]): Promise<AnimModel> {
  const model = pack.toc.models[pack.modelIndex(name)];
  // A clip that moves only properties has no skeleton (−1) and plays with the model's.
  const animatesProperties = model.clips.some((index) => pack.toc.clips[index].properties !== undefined);
  if (model.skeleton < 0 && !animatesProperties) fail(`model '${key}' has no skeleton`);
  const own = model.clips.filter((index) => pack.toc.clips[index].skeleton === model.skeleton
    || pack.toc.clips[index].properties !== undefined && pack.toc.clips[index].skeleton < 0);
  let data = await Promise.all(own.map((index) => pack.toc.clips[index].encoding === 'reduced-q16' ? pack.reducedClip(index) : pack.clip(index)));
  let input: SkeletonInput | null = model.skeleton < 0 ? null : await pack.skeleton(model.skeleton);
  let properties: AnimModel['properties'];
  if (animatesProperties) {
    const { propertyWeights } = await import('./property-tracks.ts');
    ({ skeleton: input, clips: data, properties } = propertyWeights(input as SkeletonData | null, data,
      own.map((index) => pack.toc.clips[index]), model.materials.length));
  }
  const skeleton = createSkeleton(input!);
  const clips = data.map((d) => createClip(skeleton, d));
  const names = clips.map((c) => c.name);
  for (const e of events) {
    if (!names.includes(e.clip)) {
      fail(names.length === 0
        ? `model '${key}': event '${e.name}' names clip '${e.clip}', but the model has no clips`
        : `model '${key}': event '${e.name}' names clip '${e.clip}'; its clips are ${names.map((n) => `'${n}'`).join(', ')}`);
    }
  }
  const out = createAnimModel(key, skeleton, clips, events);
  return properties ? Object.assign(out, { properties }) : out;
}
