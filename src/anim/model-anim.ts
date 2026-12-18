// A loaded model's animation for its players (player.ts): its skeleton, its clips in pack order and the game's clip
// events. Loaded by createScene for a model with a skeleton or clips only.

import type { Pack } from '../asset/pack-reader.ts';
import { fail } from '../core/assert.ts';
import { createClip } from './clip.ts';
import type { EventDesc } from './graph.ts';
import { createAnimModel, type AnimModel } from './player.ts';
import { createSkeleton } from './skeleton.ts';

/**
 * The animation of model `name` of `pack`, named `key` in messages: its skeleton, its clips on that skeleton (clips of
 * other skeletons of the model are left out) and `events`, which name clips of it. Throws for a model without a
 * skeleton, and for an event on a clip it does not have, listing its clips. Load time.
 */
export async function loadAnimModel(pack: Pack, name: string, key: string, events: readonly EventDesc[]): Promise<AnimModel> {
  const model = pack.toc.models[pack.modelIndex(name)];
  if (model.skeleton < 0) fail(`model '${key}' has no skeleton`);
  const skeleton = createSkeleton(await pack.skeleton(model.skeleton));
  const own = model.clips.filter((index) => pack.toc.clips[index].skeleton === model.skeleton);
  const clips = await Promise.all(own.map(async (index) => {
    const data = pack.toc.clips[index].encoding === 'reduced-q16' ? await pack.reducedClip(index) : await pack.clip(index);
    return createClip(skeleton, data);
  }));
  const names = clips.map((c) => c.name);
  for (const e of events) {
    if (!names.includes(e.clip)) {
      fail(names.length === 0
        ? `model '${key}': event '${e.name}' names clip '${e.clip}', but the model has no clips`
        : `model '${key}': event '${e.name}' names clip '${e.clip}'; its clips are ${names.map((n) => `'${n}'`).join(', ')}`);
    }
  }
  return createAnimModel(key, skeleton, clips, events);
}
