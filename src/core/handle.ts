// The one handle shape (ARCHITECTURE §15). Every module that hands out
// handles uses it: a non-negative integer holding a slot index in its low
// bits and a generation above them. The generation is never 0, so 0 is never
// a live handle (it can mean "none"), and a handle kept after its slot was
// freed fails one comparison with the slot's current handle.
//
// The whole handle stays below 2^30, so it is a small integer in V8 on every
// platform (31-bit Smis with pointer compression): passing or storing one
// never allocates. Slot and generation share those bits, and each owner picks
// the split from the most slots it will ever need (handleSplit): a scene from
// SceneOptions.maxInstances, anchors and animation instances from
// MAX_SMALL_SLOTS, a physics world from the largest of its body, collider and
// joint capacities (its slots start at 0, so it passes the largest slot
// index); audio voices use 10 slot bits (src/audio/voice.ts). handleSplit uses
// integer arithmetic only (no Math.log2 or **), so the deterministic physics
// module (ARCHITECTURE §12) gets the same split in every JavaScript engine.
//
// The limit: a slot's generation wraps after genLimit reuses of that slot,
// and a handle kept that long names whatever lives in the slot then. Scenes,
// anchors and animation instances hand out free slots oldest first, so a slot
// is reused as late as possible (physics keeps its last-in-first-out free
// lists: slot order decides its iteration order, ARCHITECTURE §12); a game
// that keeps handles of things that may be removed for longer than genLimit
// reuses of one slot must drop or re-check them (for example when it removes
// them, or with isAlive at a fixed interval shorter than that).
//
// Epochs (scene instances): the slot itself counts its generations without
// wrapping, in the 32-bit word that holds its generation anyway; the handle
// carries that count modulo genLimit, and the quotient is the handle's epoch.
// A game that keeps a handle for long also keeps scene.handleEpoch(handle),
// taken while the instance lives (a small integer), and tests the pair with
// scene.isAliveSince(handle, epoch): one more comparison than isAlive, no
// allocation, no extra storage. The pair stays exact until one slot has been
// spawned into 2^31 − 1 times (about 1.1 years of one reuse per frame at 60 Hz).
// Anchors and animation instances keep plain handles.

/** Bits for slot and generation together: handles stay below 2^30. */
import { EngineError } from './assert.ts';
export const HANDLE_BITS = 30;
/** Default for the most scene instances alive at once (SceneOptions.maxInstances). */
export const DEFAULT_MAX_INSTANCES = 65535;
/** Slots of the small handle spaces (anchors, animation instances): 16 slot bits, 14 generation bits. */
export const MAX_SMALL_SLOTS = 65535;

export interface HandleSplit {
  /** Bits of the slot index: slots 0 … 2^slotBits − 1, slot 0 never handed out. */
  readonly slotBits: number;
  /** Highest generation: a slot's handles repeat after this many reuses. */
  readonly genLimit: number;
}

/** Most slots a split allows: 24 slot bits, leaving 6 for the generation. */
export const MAX_HANDLE_SLOTS = 0xffffff;

/**
 * The split for an owner with at most `maxSlots` live slots (slot 0 reserved): the fewest slot bits, the rest for the generation.
 * An owner whose slots start at 0 passes its largest slot index instead (the bits are the same).
 * Integer arithmetic only: the slot bits are the bit length of ⌈maxSlots⌉, which is ⌈log2(maxSlots + 1)⌉.
 */
export function handleSplit(maxSlots: number): HandleSplit {
  if (!(maxSlots >= 1 && maxSlots <= MAX_HANDLE_SLOTS)) throw new EngineError(`handles: ${maxSlots} slots is outside 1 … 16 777 215`);
  const slotBits = 32 - Math.clz32(Math.ceil(maxSlots));
  return { slotBits, genLimit: (1 << (HANDLE_BITS - slotBits)) - 1 };
}

/** Split of the small handle spaces: 65 535 slots, generations repeat after 16 383 reuses. */
export const SMALL_SPLIT = handleSplit(MAX_SMALL_SLOTS);
export const SMALL_SLOT_MASK = (1 << SMALL_SPLIT.slotBits) - 1;

/** The generation after `gen` in a space whose generations end at genLimit (skips 0). */
export function nextGeneration(gen: number, genLimit: number): number {
  return gen >= genLimit ? 1 : gen + 1;
}
