// Preallocated animation event queue. The world clears it at the start of
// every update, moves in what crossfade calls made since the last one, and
// appends events in a fixed order (instance, layer, state, clip); the game
// reads `count` entries after update. Overflow drops events and counts them in
// `dropped` (no allocation in the frame loop).

export const EVENT_CLIP = 0;
export const EVENT_STATE_ENTER = 1;
export const EVENT_STATE_EXIT = 2;

export interface AnimEventQueue {
  readonly capacity: number;
  count: number;
  /** Events lost to overflow since the last clear. */
  dropped: number;
  /** EVENT_CLIP: index into graph.eventNames; state events: the state index. */
  readonly id: Int32Array;
  readonly kind: Uint8Array;
  /** Instance id (AnimInstance.id) and layer. */
  readonly instance: Int32Array;
  readonly layer: Uint8Array;
  /** Clip time in seconds of the event (state events: 0). */
  readonly time: Float32Array;
}

export function createEventQueue(capacity = 256): AnimEventQueue {
  return {
    capacity, count: 0, dropped: 0,
    id: new Int32Array(capacity), kind: new Uint8Array(capacity), instance: new Int32Array(capacity),
    layer: new Uint8Array(capacity), time: new Float32Array(capacity),
  };
}

export function clearEvents(q: AnimEventQueue): void {
  q.count = 0;
  q.dropped = 0;
}

/** Moves the events of `from`, and what it dropped, to the end of `to`; `from` is left empty. */
export function moveEvents(from: AnimEventQueue, to: AnimEventQueue): void {
  for (let i = 0; i < from.count; i++) {
    const slot = pushEvent(to, from.kind[i], from.id[i], from.instance[i], from.layer[i]);
    if (slot >= 0) to.time[slot] = from.time[i];
  }
  to.dropped += from.dropped;
  clearEvents(from);
}

/** Takes the events of one instance out of the queue; the others keep their order. */
export function dropEvents(q: AnimEventQueue, instance: number): void {
  let kept = 0;
  for (let i = 0; i < q.count; i++) {
    if (q.instance[i] === instance) continue;
    q.kind[kept] = q.kind[i]; q.id[kept] = q.id[i]; q.instance[kept] = q.instance[i]; q.layer[kept] = q.layer[i]; q.time[kept] = q.time[i];
    kept++;
  }
  q.count = kept;
}

/** Appends an event (time 0) and returns its slot, or −1 when the queue is full; callers set `time[slot]`. */
export function pushEvent(q: AnimEventQueue, kind: number, id: number, instance: number, layer: number): number {
  if (q.count >= q.capacity) { q.dropped++; return -1; }
  const i = q.count++;
  q.kind[i] = kind; q.id[i] = id; q.instance[i] = instance; q.layer[i] = layer; q.time[i] = 0;
  return i;
}
