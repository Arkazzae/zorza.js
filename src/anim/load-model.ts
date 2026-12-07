import type { Pack } from '../asset/pack-reader.ts';
import { fail } from '../core/assert.ts';
import { createClip, type AnimClip } from './clip.ts';
import { modelNodes, type ModelNodes } from './model-nodes.ts';
import { createSkeleton, type Skeleton } from './skeleton.ts';

/**
 * Loads one model's skeleton and its joint/morph clips in pack order, ready for compileGraph, and its selected
 * nodes (nodeJoint finds one's joint; the list is empty when none were selected).
 */
export async function loadModelAnimations(pack: Pack, name: string): Promise<{ skeleton: Skeleton; clips: AnimClip[]; nodes: ModelNodes }> {
  const model = pack.toc.models[pack.modelIndex(name)];
  if (model.skeleton < 0) fail(`loadModelAnimations: model '${name}' has no skeleton`);
  const skeleton = createSkeleton(await pack.skeleton(model.skeleton));
  const clips = await Promise.all(model.clips.filter(index => pack.toc.clips[index].skeleton === model.skeleton).map(async index => {
    const data = pack.toc.clips[index].encoding === 'reduced-q16' ? await pack.reducedClip(index) : await pack.clip(index);
    return createClip(skeleton, data);
  }));
  return { skeleton, clips, nodes: modelNodes(pack, name) };
}
