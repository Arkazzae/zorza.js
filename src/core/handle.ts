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
// MAX_SMALL_SLOTS; audio voices use 10 slot bits (src/audio/voice.ts).
//
// The limit: a slot's generation wraps after genLimit reuses of that slot,
// and a handle kept that long names whatever lives in the slot then. Owners
// hand out free slots oldest first, so a slot is reused as late as possible;
// a game that keeps handles of things that may be removed for longer than
// genLimit reuses of one slot must drop or re-check them (for example when it
// removes them, or with isAlive at a fixed interval shorter than that).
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

/** The split for an owner with at most `maxSlots` live slots (slot 0 reserved): the fewest slot bits, the rest for the generation. */
export function handleSplit(maxSlots: number): HandleSplit {
  if (!(maxSlots >= 1 && maxSlots <= 2 ** 24 - 1)) throw new Error(`handles: ${maxSlots} slots is outside 1 … 16 777 215`);
  const slotBits = Math.max(1, Math.ceil(Math.log2(maxSlots + 1)));
  return { slotBits, genLimit: 2 ** (HANDLE_BITS - slotBits) - 1 };
}

/** Split of the small handle spaces: 65 535 slots, generations repeat after 16 383 reuses. */
export const SMALL_SPLIT = handleSplit(MAX_SMALL_SLOTS);
export const SMALL_SLOT_MASK = 2 ** SMALL_SPLIT.slotBits - 1;

/** The generation after `gen` in a space whose generations end at genLimit (skips 0). */
export function nextGeneration(gen: number, genLimit: number): number {
  return gen >= genLimit ? 1 : gen + 1;
}
