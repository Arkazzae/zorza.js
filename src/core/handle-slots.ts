// What the owners of handle spaces count slots with, beside the shape and the splits of handle.ts: the generation that
// follows one, and the fixed split of the small spaces (anchors, animation instances). A module of its own: animation
// loads without the renderer, and would otherwise hold handle.ts in a file apart from the rest of the 3D start.

import type { HandleSplit } from './handle.ts';

/** Slots of a small handle space: 16 slot bits, 14 generation bits. */
export const MAX_SMALL_SLOTS = 65535;
/** handleSplit(MAX_SMALL_SLOTS): generations repeat after 16 383 reuses. */
export const SMALL_SPLIT: HandleSplit = { slotBits: 16, genLimit: 16383 };
export const SMALL_SLOT_MASK = 65535;

/** The generation after `gen` in a space whose generations end at genLimit (skips 0). */
export function nextGeneration(gen: number, genLimit: number): number {
  return gen >= genLimit ? 1 : gen + 1;
}
