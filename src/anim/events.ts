// Preallocated animation event queue. The world clears it at the start of
// every update and appends events in a fixed order (instance, layer, state,
// clip); the game reads `count` entries after update. Overflow drops events
// and counts them in `dropped` (no allocation in the frame loop).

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

/** Appends an event (time 0) and returns its slot, or −1 when the queue is full; callers set `time[slot]`. */
export function pushEvent(q: AnimEventQueue, kind: number, id: number, instance: number, layer: number): number {
  if (q.count >= q.capacity) { q.dropped++; return -1; }
  const i = q.count++;
  q.kind[i] = kind; q.id[i] = id; q.instance[i] = instance; q.layer[i] = layer; q.time[i] = 0;
  return i;
}
