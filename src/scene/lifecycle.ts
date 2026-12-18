// The frame's one removal point (ARCHITECTURE §15): after the game's update,
// before the attachment resolver and the uploads. Every slot despawned since
// the last flush is processed here in the order it was queued; attachment
// policies may queue more (children removed with their parent), and the same
// loop takes them, so chains go in one flush.

import { checkHoles, releaseDynamic, type DynamicSet, type MeshArena } from '../render/dynamic-draws.ts';
import { onInstanceRemoved, type Attachments } from './attachments.ts';

/** Releases every queued slot; returns how many. Allocation-free. */
export function flushRemovals(dyn: DynamicSet, arena: MeshArena, att: Attachments): number {
  let k = 0;
  while (k < dyn.pendingCount) {
    const slot = dyn.pending[k++];
    onInstanceRemoved(att, dyn, slot);
    dyn.releasePlayer?.(slot);
    dyn.releaseObject?.(slot);
    releaseDynamic(dyn, arena, slot);
  }
  dyn.pendingCount = 0;
  if (k > 0) checkHoles(dyn);
  return k;
}
