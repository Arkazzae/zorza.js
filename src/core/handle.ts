// The one handle shape (ARCHITECTURE §15). Every module that hands out
// handles uses it: a non-negative integer holding a slot index in its low
// bits and a generation above them. The generation is never 0, so 0 is never
// a live handle (it can mean "none"), and a handle kept after its slot was
// freed fails one comparison with the slot's current handle. Each owner
// chooses its slot width; audio voices use 10 bits (src/audio/voice.ts),
// scene instances, anchors and animation instances use INSTANCE_SLOT_BITS.
//
// The whole handle stays below 2^30, so it is a small integer in V8 on every
// platform (31-bit Smis with pointer compression): passing or storing one
// never allocates. That leaves INSTANCE_GEN_BITS for the generation, so a
// slot's generations repeat after GEN_LIMIT reuses; owners hand out free
// slots oldest first to make that as late as possible.

/** Slot bits of instance-like handles: up to 1 048 576 slots. */
export const INSTANCE_SLOT_BITS = 20;
export const INSTANCE_SLOT_MASK = (1 << INSTANCE_SLOT_BITS) - 1;
/** Generation bits of instance-like handles (generations 1 … 1023). */
export const INSTANCE_GEN_BITS = 30 - INSTANCE_SLOT_BITS;
export const GEN_LIMIT = (1 << INSTANCE_GEN_BITS) - 1;

/** The handle of `slot` at generation `gen` (gen in 1 … GEN_LIMIT). */
export function instanceHandle(slot: number, gen: number): number {
  return (gen << INSTANCE_SLOT_BITS) | slot;
}

/** Slot index of a handle (no liveness check: compare with the owner's current handle). */
export function handleSlot(handle: number): number {
  return handle & INSTANCE_SLOT_MASK;
}

export function handleGen(handle: number): number {
  return handle >>> INSTANCE_SLOT_BITS;
}

/** The generation after `gen`, skipping 0. */
export function nextGeneration(gen: number): number {
  return gen >= GEN_LIMIT ? 1 : gen + 1;
}
